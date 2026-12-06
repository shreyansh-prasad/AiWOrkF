#!/usr/bin/env node
/**
 * Multi-Account Claude Free Rotation & Chrome Profile Manager CLI
 *
 * Usage:
 *   npm run accounts -- status
 *   npm run accounts -- add <alias> [email-hint]
 *   npm run accounts -- launch [alias]
 *   npm run accounts -- rotate [cooldown-hours]
 *   npm run accounts -- use <alias>
 *   npm run accounts -- reset [alias]
 *   npm run accounts -- remove <alias>
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountPool } from '../core/account-pool.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..');
const URL_FILE = join(PROJECT_ROOT, 'tunnel-url.txt');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
];

function findChrome() {
  for (const path of CHROME_CANDIDATES) {
    if (path && existsSync(path)) return path;
  }
  return null;
}

function getTunnelUrl() {
  try {
    if (existsSync(URL_FILE)) {
      return readFileSync(URL_FILE, 'utf-8').trim();
    }
  } catch {}
  return null;
}

function formatMinutes(mins) {
  if (mins <= 0) return 'ready';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function launchChromeProfile(account, url = 'https://claude.ai/new') {
  const chromePath = findChrome();
  if (!chromePath) {
    console.error('❌ Google Chrome not found in standard Windows paths.');
    console.error('   Install Chrome or update CHROME_CANDIDATES in src/cli/accounts.js');
    process.exit(1);
  }

  const extensionDir = join(PROJECT_ROOT, 'extension');
  const args = [
    `--user-data-dir=${account.profileDir}`,
    `--remote-debugging-port=${account.debugPort}`,
    `--load-extension=${extensionDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    url
  ];

  const child = spawn(chromePath, args, {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();

  console.log(`🚀 Launched isolated Chrome for account: ${account.id}`);
  if (account.email) console.log(`   Account hint : ${account.email}`);
  console.log(`   Profile dir  : ${account.profileDir}`);
  console.log(`   DevTools port: ${account.debugPort} (http://127.0.0.1:${account.debugPort})`);
  console.log(`   Target URL   : ${url}`);

  const tunnelUrl = getTunnelUrl();
  if (tunnelUrl) {
    console.log(`\n   Active MCP Tunnel URL (for first-time connector setup):`);
    console.log(`   ${tunnelUrl}`);
  }
}

function printStatus(pool) {
  const status = pool.getStatus();
  console.log('\n🧠 Claude Free Multi-Account Pool\n');

  if (status.total === 0) {
    console.log('   No accounts registered yet.');
    console.log('   Add your first account with:');
    console.log('     npm run accounts -- add claude-1 personal@gmail.com');
    console.log('     npm run accounts -- add claude-2 backup@gmail.com\n');
    return;
  }

  console.log(`   Total: ${status.total} | Ready: ${status.available} | Exhausted: ${status.exhausted}`);
  console.log('   ─────────────────────────────────────────────────────────────────────');
  for (const acc of status.accounts) {
    const icon = acc.status === 'ACTIVE' ? '🟢' : acc.status === 'AVAILABLE' ? '⚪' : '🔴';
    const cooldown = acc.status === 'EXHAUSTED' ? ` (resets in ${formatMinutes(acc.remainingCooldownMinutes)})` : '';
    const emailTag = acc.email ? ` <${acc.email}>` : '';
    console.log(`   ${icon} ${acc.id.padEnd(12)} [${acc.status.padEnd(9)}] port:${acc.debugPort}${emailTag}${cooldown}`);
  }
  console.log('   ─────────────────────────────────────────────────────────────────────');

  const tunnelUrl = getTunnelUrl();
  if (tunnelUrl) {
    console.log(`   Active Tunnel: ${tunnelUrl}`);
  }
  console.log('');
}

function printHelp() {
  console.log(`
🧠 AI Brain — Claude Multi-Account Manager

Commands:
  npm run accounts -- status                   Show all accounts & cooldown timers
  npm run accounts -- add <id> [email-hint]    Register a new isolated Claude profile
  npm run accounts -- launch [id]              Open Chrome for active (or specific) account
  npm run accounts -- rotate [hours=5]         Mark current account exhausted, release stuck
                                               consultations, switch & launch next account
  npm run accounts -- use <id>                 Switch active account & launch Chrome
  npm run accounts -- reset [id]               Clear cooldown on one or all accounts
  npm run accounts -- remove <id>              Remove account from pool
`);
}

// Main CLI entrypoint
const [, , command, arg1, arg2] = process.argv;
const pool = new AccountPool();

try {
  switch (command) {
    case 'status':
    case undefined:
      printStatus(pool);
      break;

    case 'add': {
      if (!arg1) {
        console.error('❌ Usage: npm run accounts -- add <alias> [email-hint]');
        process.exit(1);
      }
      const acc = pool.addAccount(arg1, arg2 || '');
      console.log(`✅ Registered account '${acc.id}' (port ${acc.debugPort})`);
      console.log(`   Profile folder: ${acc.profileDir}`);
      console.log(`\nNext step: launch it once to sign into claude.ai and add the AI Brain connector:`);
      console.log(`   npm run accounts -- launch ${acc.id}\n`);
      break;
    }

    case 'launch': {
      const target = arg1 ? pool.setActive(arg1) : pool.getActiveAccount();
      if (!target) {
        console.error('❌ No available accounts. Register one with: npm run accounts -- add claude-1');
        process.exit(1);
      }
      launchChromeProfile(target);
      break;
    }

    case 'use': {
      if (!arg1) {
        console.error('❌ Usage: npm run accounts -- use <alias>');
        process.exit(1);
      }
      const target = pool.setActive(arg1);
      launchChromeProfile(target);
      break;
    }

    case 'rotate': {
      const hours = arg1 ? parseFloat(arg1) : 5;
      if (Number.isNaN(hours) || hours <= 0) {
        console.error('❌ Cooldown hours must be a positive number (e.g. 5)');
        process.exit(1);
      }

      const result = pool.rotate({ cooldownMs: hours * 60 * 60 * 1000 });

      if (result.previous) {
        console.log(`🔴 Marked '${result.previous.id}' as EXHAUSTED (${hours}h cooldown)`);
      }

      if (result.releasedConsultations.length > 0) {
        console.log(`🔓 Released ${result.releasedConsultations.length} stalled consultation(s) back to READY_FOR_CLAUDE:`);
        result.releasedConsultations.forEach(id => console.log(`   • ${id}`));
      }

      if (result.allExhausted) {
        console.log('\n⚠️  All registered Claude accounts are currently exhausted!');
        if (result.nextRecoveryAt) {
          const mins = Math.ceil((result.nextRecoveryAt - Date.now()) / 60000);
          console.log(`   Next available: '${result.nextRecoveryAccount}' in ${formatMinutes(mins)}`);
        }
        console.log('   Tip: Add another account with "npm run accounts -- add claude-N"\n');
        process.exit(1);
      }

      console.log(`🟢 Rotated to '${result.current.id}'\n`);
      launchChromeProfile(result.current);
      break;
    }

    case 'reset': {
      pool.resetAccount(arg1 || null);
      console.log(arg1 ? `✅ Reset cooldown for '${arg1}'` : '✅ Reset cooldowns for all accounts');
      printStatus(pool);
      break;
    }

    case 'remove': {
      if (!arg1) {
        console.error('❌ Usage: npm run accounts -- remove <alias>');
        process.exit(1);
      }
      const removed = pool.removeAccount(arg1);
      console.log(`✅ Removed '${removed.id}' from pool (Chrome profile folder preserved at ${removed.profileDir})`);
      break;
    }

    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;

    default:
      console.error(`❌ Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
} catch (err) {
  console.error(`❌ Error: ${err.message}`);
  process.exit(1);
}
