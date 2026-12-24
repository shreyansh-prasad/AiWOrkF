// Idempotent Experience Backfill: bk consultations + Claude Code JSONL transcripts (skips private Antigravity logs).
// Episode splitting and error filtering adapted from AshNicolus/mimir (MIT License, Copyright (c) AshNicolus).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDatabase } from './db.js';
import { readProjectIdentity } from './project-lineage.js';
import { recordExperience, ensureErrorEpisodesSchema } from './fts.js';
import { scrub, errorLine, isRealToolError, failureSignature, projectOf, isFixAfter } from './failure-text.js';

const HARNESS_TAG_RE = /<(system-reminder|task-notification|agent-message|command-name|command-message|local-command-[a-z]+|ide_[a-z_]+|pasted_content|user-prompt-submit-hook)(?:\s[^>]*)?>[\s\S]*?<\/\1(?:\s[^>]*)?>/gi;
const SKIP_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'Read', 'NotebookEdit']);
const GAP_MS = 30 * 60 * 1000;

function stripHarnessTags(text = '') {
  return String(text || '').replace(HARNESS_TAG_RE, '').replace(/\s+/g, ' ').trim();
}

function collectJsonlFiles(rootDir) {
  const files = [];
  if (!rootDir || !fs.existsSync(rootDir)) return files;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(rootDir);
  return files.sort();
}

/**
 * Backfills failed consultations from operational_state.db ONLY when project scope is unambiguously known.
 * All rows are tagged source='backfill' (0 Beta weight; recall only).
 */
export function backfillFromConsultations({ db: explicitDb = null, dryRun = false } = {}) {
  const db = explicitDb || getDatabase();
  ensureErrorEpisodesSchema(db);

  const rows = db.prepare(`
    SELECT id, title, provider, status, context_snapshot, response_metadata, created_at
    FROM consultations
    WHERE status = 'REJECTED'
    ORDER BY created_at ASC, rowid ASC
  `).all();

  let imported = 0;
  let skipped = 0;
  const preview = [];

  for (const row of rows) {
    let snap = {};
    let meta = {};
    try { snap = JSON.parse(row.context_snapshot || '{}'); } catch {}
    try { meta = JSON.parse(row.response_metadata || '{}'); } catch {}

    const workspace = snap.workspaceRoot || null;
    const identity = workspace ? readProjectIdentity(workspace) : null;
    const projectId = snap.projectId || identity?.projectId || null;
    if (!projectId) {
      skipped++;
      continue;
    }

    const rawErr = meta.error || meta.reason || meta.errorClass || '';
    const errLine = errorLine(rawErr, { alwaysFallback: true });
    if (!errLine) {
      skipped++;
      continue;
    }

    const gitRemote = workspace ? projectOf(workspace) : null;
    const action = `${row.provider || 'claude'}: ${scrub(row.title || 'consultation').slice(0, 120)}`;
    const sig = failureSignature(row.provider || 'claude', row.title || 'consultation', errLine);
    const callKey = `consult:${row.id}`;

    if (dryRun) {
      preview.push({ callKey, projectId, gitRemote, errorSignature: errLine });
    } else {
      recordExperience({
        projectId,
        gitRemote,
        workspace: workspace || '',
        action,
        outcome: 'failure',
        score: 0,
        errorSignature: errLine,
        rootCause: scrub(meta.errorClass || 'rejected_consultation'),
        avoidPattern: `Avoid repeating ${errLine.slice(0, 140)}`,
        signature: sig.key,
        source: 'backfill',
        callKey,
        createdAt: row.created_at
      });
    }
    imported++;
  }

  return { scanned: rows.length, imported, skipped, dryRun, ...(dryRun ? { preview: preview.slice(0, 20) } : {}) };
}

function splitIntoEpisodes(turns) {
  if (turns.length === 0) return [];
  const groups = [[turns[0]]];
  for (let i = 1; i < turns.length; i++) {
    if (turns[i].ts - turns[i - 1].ts > GAP_MS) groups.push([]);
    groups[groups.length - 1].push(turns[i]);
  }
  return groups;
}

function formatToolCommand(name, input = {}) {
  if (typeof input === 'string') return `${name}: ${input.slice(0, 200)}`;
  const raw = input.command || input.cmd || input.file_path || input.path || JSON.stringify(input || {});
  return `${name}: ${String(raw).slice(0, 200)}`;
}

/**
 * Backfills real tool failures (+ fixed_by links) from Claude Code ~/.claude/projects JSONL files.
 * Strictly skips private Antigravity brain transcripts and scrubs all secrets before indexing.
 */
export function backfillFromClaudeCodeLogs({
  rootDir = path.join(os.homedir(), '.claude', 'projects'),
  dryRun = false
} = {}) {
  const files = collectJsonlFiles(rootDir);
  let imported = 0;
  let skipped = 0;
  let scanned = 0;
  const preview = [];

  for (const file of files) {
    const rawLines = fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean);
    const seenUuids = new Set();
    const turns = [];

    for (const line of rawLines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.isSidechain) continue;
      if (entry.uuid) {
        if (seenUuids.has(entry.uuid)) continue;
        seenUuids.add(entry.uuid);
      }
      const msg = entry.message;
      if (!msg || !entry.timestamp) continue;
      const ts = Date.parse(entry.timestamp);
      if (!Number.isFinite(ts)) continue;
      const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.content || '') }];
      const textParts = [];
      const calls = [];
      for (const blk of content) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'text') {
          const cleaned = msg.role === 'user' ? stripHarnessTags(blk.text) : String(blk.text || '').trim();
          if (cleaned) textParts.push(cleaned);
        } else if (blk.type === 'tool_use') {
          calls.push({ kind: 'use', id: blk.id, name: blk.name || 'Tool', cmd: formatToolCommand(blk.name || 'Tool', blk.input || {}) });
        } else if (blk.type === 'tool_result') {
          const txt = Array.isArray(blk.content)
            ? blk.content.map(c => (typeof c === 'string' ? c : c?.text || '')).join('\n')
            : String(blk.content || '');
          calls.push({ kind: 'result', id: blk.tool_use_id, isError: Boolean(blk.is_error), text: txt });
        }
      }
      turns.push({
        sessionId: entry.sessionId || path.basename(file, '.jsonl'),
        cwd: entry.cwd || null,
        ts,
        role: msg.role || 'user',
        text: textParts.join(' '),
        calls
      });
    }

    turns.sort((a, b) => a.ts - b.ts);
    const episodes = splitIntoEpisodes(turns);

    for (const ep of episodes) {
      const taskText = ep.find(t => t.role === 'user' && t.text.length > 4)?.text || 'Claude Code session';
      const callMap = new Map();
      const flatResults = [];
      for (const t of ep) {
        for (const c of t.calls) {
          if (c.kind === 'use' && c.id) callMap.set(c.id, { ...c, cwd: t.cwd, sessionId: t.sessionId, ts: t.ts });
          else if (c.kind === 'result') flatResults.push({ ...c, cwd: t.cwd, sessionId: t.sessionId, ts: t.ts });
        }
      }

      const seenPair = new Set();
      for (let i = 0; i < flatResults.length; i++) {
        const res = flatResults[i];
        const call = callMap.get(res.id);
        if (!call || !res.isError || SKIP_TOOLS.has(call.name)) continue;
        scanned++;

        if (!isRealToolError(res.text)) {
          skipped++;
          continue;
        }
        const err = errorLine(res.text, { alwaysFallback: false });
        if (!err) {
          skipped++;
          continue;
        }
        const cleanCmd = scrub(call.cmd);
        const pairKey = `${cleanCmd}|${err}`;
        if (seenPair.has(pairKey)) {
          skipped++;
          continue;
        }
        seenPair.add(pairKey);

        // Look strictly at the very next tool result to detect corrected retry
        let fixedBy = null;
        if (i + 1 < flatResults.length) {
          const nextRes = flatResults[i + 1];
          const nextCall = callMap.get(nextRes.id);
          const nextOk = !nextRes.isError && !isRealToolError(nextRes.text);
          if (nextCall && isFixAfter(cleanCmd, err, scrub(nextCall.cmd), nextOk)) {
            fixedBy = scrub(nextCall.cmd);
          }
        }

        const gitRemote = call.cwd ? projectOf(call.cwd) : null;
        const identity = call.cwd ? readProjectIdentity(call.cwd) : null;
        const projectId = identity?.projectId || null;
        const sig = failureSignature(call.name, cleanCmd, err);
        const callKey = `cc:${call.sessionId}:${call.id}`;

        if (dryRun) {
          preview.push({ callKey, projectId, gitRemote, errorSignature: err, fixedBy });
        } else {
          recordExperience({
            projectId,
            gitRemote,
            workspace: call.cwd || '',
            task: scrub(taskText).slice(0, 180),
            action: cleanCmd,
            outcome: 'failure',
            score: 0,
            errorSignature: err,
            rootCause: scrub(taskText).slice(0, 180),
            avoidPattern: fixedBy ? `Use ${fixedBy.slice(0, 120)}` : `Avoid repeating ${err.slice(0, 120)}`,
            fixedBy,
            signature: sig.key,
            source: 'backfill',
            callKey,
            createdAt: Math.floor(call.ts / 1000)
          });
        }
        imported++;
      }
    }
  }

  return { files: files.length, scanned, imported, skipped, dryRun, ...(dryRun ? { preview: preview.slice(0, 20) } : {}) };
}

export default {
  backfillFromConsultations,
  backfillFromClaudeCodeLogs
};
