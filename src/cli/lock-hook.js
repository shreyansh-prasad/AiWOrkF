#!/usr/bin/env node
// Antigravity Lifecycle Hook Adapter (PreToolUse, SessionStart, PreInvocation, Stop)
import fs from 'node:fs';
import path from 'node:path';
import { evaluateHookEvent } from './lock.js';

const IS_GLOBAL = process.argv.includes('--global');

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
    return;
  }

  const eventName = payload.hookEventName || '';
  const repoRoot = path.resolve(payload.cwd || payload.workspacePaths?.[0] || process.cwd());

  // When invoked from global config, defer cleanly if workspace defines its own local lock guard
  if (IS_GLOBAL) {
    try {
      const localHooksPath = path.join(repoRoot, '.agents', 'hooks.json');
      if (fs.existsSync(localHooksPath)) {
        const localRaw = fs.readFileSync(localHooksPath, 'utf8');
        if (localRaw.includes('anti-overwrite-lock-guard')) {
          process.stdout.write(JSON.stringify(eventName === 'PreToolUse' ? { decision: 'allow' } : {}) + '\n');
          return;
        }
      }
    } catch {}
  }

  try {
    const result = evaluateHookEvent(eventName, payload);
    process.stdout.write(JSON.stringify(result || {}) + '\n');
  } catch (err) {
    if (eventName === 'PreToolUse') {
      process.stdout.write(JSON.stringify({
        decision: 'force_ask',
        reason: `Lock guard check errored (${err.message}); confirm tool action explicitly.`
      }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({}) + '\n');
    }
  }
}

main();
