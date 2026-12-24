// Zero-mutation historical replay evaluator (uses :memory: SQLite; never touches live operational_state.db).
// Methodology adapted from AshNicolus/mimir benchmarks/replay_history.py (MIT License, Copyright (c) AshNicolus).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { recordExperience, retrieveRelevantEpisodes, formatAttemptsForMcp } from '../src/storage/fts.js';
import { scrub, errorLine, isRealToolError, failureSignature, projectOf } from '../src/storage/failure-text.js';

function findJsonl(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...findJsonl(full));
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out.sort();
}

export function runReplayEval({ rootDir = path.join(os.homedir(), '.claude', 'projects'), k = 2 } = {}) {
  const files = findJsonl(rootDir);
  const events = [];
  const seenUuid = new Set();
  const callsById = new Map();

  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.isSidechain || !entry.timestamp || !entry.message) continue;
      if (entry.uuid) {
        if (seenUuid.has(entry.uuid)) continue;
        seenUuid.add(entry.uuid);
      }
      const ts = Date.parse(entry.timestamp);
      if (!Number.isFinite(ts)) continue;
      const sessionId = entry.sessionId || path.basename(file, '.jsonl');
      const content = Array.isArray(entry.message.content) ? entry.message.content : [{ type: 'text', text: String(entry.message.content || '') }];
      const cwd = entry.cwd || '';
      for (const blk of content) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'text' && entry.message.role === 'user' && String(blk.text || '').trim()) {
          events.push({ ts, kind: 'prompt', sessionId, cwd, text: String(blk.text).slice(0, 1500) });
        } else if (blk.type === 'tool_use' && blk.id) {
          const cmd = String(blk.input?.command || blk.input?.cmd || blk.input?.file_path || '');
          callsById.set(blk.id, { name: blk.name || 'Tool', cmd });
        } else if (blk.type === 'tool_result' && blk.is_error) {
          const txt = Array.isArray(blk.content) ? blk.content.map(c => c?.text || '').join('\n') : String(blk.content || '');
          events.push({ ts, kind: 'failure', sessionId, cwd, callId: blk.tool_use_id, text: txt });
        }
      }
    }
  }

  events.sort((a, b) => a.ts - b.ts);
  initDatabase(':memory:');
  const firstSeen = new Map();
  const shownBySession = new Map();
  const shownSigsBySession = new Map();
  let totalFailures = 0;
  let repeatedFailures = 0;
  let crossSessionRepeats = 0;
  let caughtRepeats = 0;
  let promptOverheadChars = 0;

  try {
    for (const ev of events) {
      const scopeKey = projectOf(ev.cwd) || ev.cwd || '';
      if (ev.kind === 'prompt') {
        if (!scopeKey) continue;
        const shown = shownBySession.get(ev.sessionId) || new Set();
        const shownSigs = shownSigsBySession.get(ev.sessionId) || new Set();
        const hits = retrieveRelevantEpisodes({ query: ev.text, gitRemote: projectOf(ev.cwd), workspace: ev.cwd, outcome: 'failure', limit: k })
          .filter(h => !shown.has(h.id));
        if (hits.length > 0) {
          for (const h of hits) {
            shown.add(h.id);
            if (h.signature) shownSigs.add(h.signature);
          }
          shownBySession.set(ev.sessionId, shown);
          shownSigsBySession.set(ev.sessionId, shownSigs);
          promptOverheadChars += formatAttemptsForMcp(hits).length;
        }
      } else {
        const call = callsById.get(ev.callId);
        if (!call || ['Edit', 'MultiEdit', 'Write', 'Read', 'NotebookEdit'].includes(call.name)) continue;
        if (!isRealToolError(ev.text)) continue;
        const err = errorLine(ev.text, { alwaysFallback: false });
        if (!err) continue;
        totalFailures++;
        const sig = failureSignature(call.name, call.cmd, err);
        const prevSession = firstSeen.get(sig.key);
        if (prevSession) {
          repeatedFailures++;
          if (prevSession !== ev.sessionId) crossSessionRepeats++;
          const shownSigs = shownSigsBySession.get(ev.sessionId);
          if (shownSigs && shownSigs.has(sig.key)) caughtRepeats++;
        } else {
          firstSeen.set(sig.key, ev.sessionId);
        }
        recordExperience({
          gitRemote: projectOf(ev.cwd),
          workspace: ev.cwd,
          action: `${call.name}: ${scrub(call.cmd)}`,
          outcome: 'failure',
          errorSignature: err,
          signature: sig.key,
          source: 'backfill',
          callKey: `replay:${ev.sessionId}:${ev.callId}`,
          createdAt: Math.floor(ev.ts / 1000)
        });
      }
    }
  } finally {
    closeDatabase();
  }

  return {
    filesScanned: files.length,
    totalFailures,
    repeatedFailures,
    crossSessionRepeats,
    caughtRepeatsProxy: caughtRepeats,
    estPromptOverheadTokens: Math.ceil(promptOverheadChars / 4),
    note: 'Proxy measurement on :memory: SQLite; assumes agent reads surfaced warnings.'
  };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  console.log(JSON.stringify(runReplayEval(), null, 2));
}
