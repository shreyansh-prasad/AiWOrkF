#!/usr/bin/env node
// Launch Chrome with AI Brain Autonomous Extension
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..');
const EXTENSION_DIR = join(PROJECT_ROOT, 'extension');

const CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
];

function findChrome() {
  for (const p of CHROME_PATHS) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function main() {
  console.log('\n======================================================');
  console.log('🤖 AI BRAIN — AUTONOMOUS CLAUDE RUNNER');
  console.log('======================================================\n');

  // 1. Check daemon status
  try {
    const res = await fetch('http://127.0.0.1:4100/api/status');
    if (res.ok) {
      const data = await res.json();
      console.log(`✅ AI Brain Daemon is ONLINE`);
      console.log(`   Pending Consultations : ${data.pendingCount}`);
      console.log(`   Claimed Consultations : ${data.claimedCount}`);
      console.log(`   Ready for Antigravity : ${data.readyAntigravityCount}\n`);
    } else {
      console.warn(`⚠️ Daemon responded with HTTP ${res.status}`);
    }
  } catch (err) {
    console.warn(`⚠️ AI Brain Daemon is not responding on http://127.0.0.1:4100`);
    console.warn(`   Run "npm start" in another terminal to start the daemon.\n`);
  }

  // 2. Locate Chrome
  const chromePath = findChrome();
  if (!chromePath) {
    console.error('❌ Google Chrome executable not found in standard paths.');
    process.exit(1);
  }

  // 3. Launch Chrome with extension
  console.log('🚀 Launching Chrome with Autonomous Extension...');
  console.log(`   Chrome Path   : ${chromePath}`);
  console.log(`   Extension Path: ${EXTENSION_DIR}`);
  console.log(`   Target        : https://claude.ai/new\n`);

  const args = [
    `--load-extension=${EXTENSION_DIR}`,
    'https://claude.ai/new'
  ];

  const child = spawn(chromePath, args, {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();

  console.log('======================================================');
  console.log('✨ Chrome launched successfully!');
  console.log('   The "AI Brain — Autonomous Claude Bridge" extension');
  console.log('   is now running in the background of Chrome.');
  console.log('   Whenever Antigravity creates a task/consultation:');
  console.log('   1. Extension receives the prompt automatically');
  console.log('   2. Extension inputs it into Claude.ai');
  console.log('   3. Claude answers using Sonnet');
  console.log('   4. Extension submits response back to Antigravity');
  console.log('   5. Antigravity executes code & updates Obsidian');
  console.log('======================================================\n');
}

main().catch(console.error);
