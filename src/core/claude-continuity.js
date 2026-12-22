// Zero-Loss Claude Account-to-Account Continuity Compiler (v2: Hybrid XML + Append-Only Ledger + Audit)
import crypto from 'node:crypto';
import { sanitizeSnippetSecrets } from './repo-explorer.js';

const INVISIBLE_UI_GLYPHS_RE = /[\u200B-\u200D\uFEFF\uE000-\uF8FF]/g;
const INLINE_RESUME_CHAR_LIMIT = 6000;

// Drop ONLY exact standalone pleasantries; never drop "yes"/"no"/"ok" that answer a prior turn.
const STANDALONE_GREETING_RE = /^(?:hi|hello|hey(?:\s+claude)?|good\s+(?:morning|afternoon|evening)|thanks?(?:\s+a\s+lot)?|thank\s+you|you'?re\s+welcome|sure(?:\s+thing)?|happy\s+to\s+help|no\s+problem|sounds\s+good|got\s+it)[!.,\s]*$/i;
const ASSISTANT_PLEASANTRY_RE = /^(?:hi|hello|hey|sure(?:\s+thing)?|happy\s+to\s+help|you'?re\s+welcome|great\s+question|of\s+course|certainly|absolutely|no\s+problem|let\s+me\s+know\s+if.*)[!.,\s]*$/i;

// Partial artifact / patch markers that must NEVER overwrite a full base file
const PARTIAL_PATCH_RE = /(?:\/\/\s*(?:\.\.\.|rest\s+(?:remains\s+)?unchanged|existing\s+code|unchanged|same\s+as\s+before|omitted)|\/\*\s*\.\.\.\s*\*\/|#\s*(?:\.\.\.|rest\s+(?:remains\s+)?unchanged)|^update\s*\([^)]*\)\s*:)/im;

// Promotion triggers (English + Hinglish) — promote to <pins>, NEVER used to delete lines
const PIN_TRIGGER_RE = /\b(?:never|must(?:\s+not)?|don'?t|do\s+not|only|always|without|instead(?:\s+of)?|actually|keep|revert|avoid|reject(?:ed)?|prefer|mat|nahi|nhi|sirf)\b/i;
const REJECTION_TRIGGER_RE = /\b(?:never\s+use|don'?t\s+use|do\s+not\s+use|avoid|instead\s+of|reject(?:ed)?|drop|stop\s+using|mat\s+lagana|nahi\s+chahiye)\b/i;
const SUPERSESSION_MARKER_RE = /\b(?:switch|instead|change|replace|update|move|actually|revert|migrate|use\s+\w+\s+instead)\b/i;
const REF_BACK_RE = /\b(?:option\s+\d+|choice\s+\d+|number\s+\d+|that\s+one|not\s+that|the\s+(?:first|second|third|last)\s+one|do\s+(?:it|that|option))\b/i;
const ERROR_LINE_RE = /(?:\bERR_[A-Z0-9_]+\b|\bE[A-Z]{3,}\b|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Error):|\bHTTP\s+[45]\d{2}\b|\bexit\s+code\s+[1-9]\d*\b|^\s*at\s+\S+\s*\()/i;
const SLOT_KV_RE = /\b([a-zA-Z_][a-zA-Z0-9_.-]{1,28})\s*=\s*("[^"\n]{1,64}"|'[^'\n]{1,64}'|[^\s,;)"'`<>|]{1,48})/g;

// Precompiled literal extractors for <5ms anti-loss auditing
const LITERAL_EXTRACTORS = [
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\d{1,3}(?:\.\d{1,3}){3}):\d{2,5}\b/g,
  /\b[\w./-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|json|yaml|yml|toml|sql|md|sh|bat|env)\b/g,
  /\b[A-Z][A-Z0-9_]{2,}(?=\s*=)/g,
  /\b(?:ERR_[A-Z0-9_]+|E[A-Z]{3,})\b/g,
  /\bv?\d+\.\d+\.\d+\b/g,
  /\b\d+(?:\.\d+)?\s*(?:ms|kb|mb|gb|gib|rps|px)\b/gi
];
const LITERAL_TEST_RE = /(?:\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}\b|\b[\w./-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|json|yaml|yml|toml|sql|md|sh|bat|env)\b|\bERR_[A-Z0-9_]+\b|\bv?\d+\.\d+\.\d+\b|\b\d+(?:\.\d+)?\s*(?:ms|kb|mb|gb|gib|rps|px)\b|`[^`]+`|=|->|=>)/i;

function stripInvisibleGlyphs(value) {
  return String(value || '').replace(INVISIBLE_UI_GLYPHS_RE, '').trim();
}

function escapeAttr(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isPartialArtifactPatch(content, previousBase = '') {
  const clean = stripInvisibleGlyphs(content);
  if (!clean) return false;
  if (PARTIAL_PATCH_RE.test(clean)) return true;
  if (previousBase && previousBase.length >= 120 && clean.length < previousBase.length * 0.45 && /\/\/|\.\.\.|patch/i.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Collapses >=3 consecutive identical non-empty log lines to `<line> [xN]`,
 * while leaving error lines and stack frames untouched.
 */
export function collapseRepeatedLogLines(text = '') {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || ERROR_LINE_RE.test(trimmed)) {
      out.push(line);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === trimmed) j++;
    const count = j - i;
    if (count >= 3) {
      out.push(`${line.trimEnd()} [x${count}]`);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  return out.join('\n');
}

const NORMALIZED_FLAG = Symbol.for('bk.claudeContinuity.normalized');

/**
 * Normalizes a captured Claude conversation, preserving full base artifacts
 * (never letting partial snippets overwrite them) and stripping invisible glyphs.
 */
export function normalizeClaudeConversation(raw = {}) {
  if (raw && raw[NORMALIZED_FLAG] === true) return raw;
  const rawTurns = Array.isArray(raw.turns) ? raw.turns : [];
  const turns = [];
  for (const item of rawTurns) {
    if (!item) continue;
    const role = item.role === 'user' ? 'user' : 'assistant';
    const text = stripInvisibleGlyphs(item.text);
    if (!text) continue;
    turns.push({ role, text });
  }

  const artifactMap = new Map();
  const rawArtifacts = Array.isArray(raw.artifacts) ? raw.artifacts : [];
  for (let i = 0; i < rawArtifacts.length; i++) {
    const a = rawArtifacts[i];
    if (!a) continue;
    const content = stripInvisibleGlyphs(a.content);
    if (!content) continue;
    const title = stripInvisibleGlyphs(a.title || a.id || `artifact-${i + 1}`);
    const key = stripInvisibleGlyphs(a.id) || title.toLowerCase();
    const prev = artifactMap.get(key);
    const partial = isPartialArtifactPatch(content, prev?.content || '');

    if (prev && partial) {
      const nextPatches = Array.isArray(prev.patches) ? [...prev.patches, content] : [content];
      artifactMap.set(key, {
        ...prev,
        title: title || prev.title,
        type: stripInvisibleGlyphs(a.type || prev.type || ''),
        patches: nextPatches,
        rev: (prev.rev || 1) + 1
      });
    } else {
      artifactMap.set(key, {
        id: stripInvisibleGlyphs(a.id) || key,
        title,
        type: stripInvisibleGlyphs(a.type || ''),
        content,
        patches: [],
        rev: (prev?.rev || 0) + 1
      });
    }
  }

  const hintSet = new Set();
  for (const h of Array.isArray(raw.attachmentHints) ? raw.attachmentHints : []) {
    const cleanHint = stripInvisibleGlyphs(h);
    if (cleanHint) hintSet.add(cleanHint);
  }

  const title = stripInvisibleGlyphs(raw.title || (turns[0]?.text ? turns[0].text.slice(0, 80) : 'Claude Chat'));
  const chatUrl = stripInvisibleGlyphs(raw.chatUrl || '');
  const pendingPrompt = stripInvisibleGlyphs(raw.pendingPrompt || '');

  const normalized = {
    title,
    chatUrl,
    turns,
    artifacts: Array.from(artifactMap.values()),
    attachmentHints: Array.from(hintSet),
    pendingPrompt
  };
  Object.defineProperty(normalized, NORMALIZED_FLAG, { value: true, enumerable: false });
  return normalized;
}

/**
 * Stable SHA-256 fingerprint over turns + artifacts for O(1) precompile cache hits.
 */
export function computeConversationFingerprint(raw = {}) {
  const data = normalizeClaudeConversation(raw);
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ turns: data.turns, artifacts: data.artifacts }))
    .digest('hex')
    .slice(0, 24);
}

/**
 * Extracts critical literals (host:port, file paths, ENV keys, error codes,
 * semvers, numeric limits with units) deterministically in <2ms.
 */
export function extractCriticalLiterals(raw = {}) {
  const data = normalizeClaudeConversation(raw);
  const found = new Set();
  const scan = (str) => {
    const clean = sanitizeSnippetSecrets(stripInvisibleGlyphs(str));
    if (!clean) return;
    for (const baseRe of LITERAL_EXTRACTORS) {
      const re = new RegExp(baseRe.source, baseRe.flags);
      let m;
      while ((m = re.exec(clean)) !== null) {
        const val = m[0].trim();
        if (!val || val.length > 96) continue;
        // Skip noisy generic decimals like "0.0" or single-letter filenames
        if (/^0\.0\.0\.0$/.test(val)) continue;
        found.add(val);
      }
    }
  };
  for (const t of data.turns) scan(t.text);
  for (const a of data.artifacts) {
    scan(a.title);
    scan(a.content);
    for (const p of a.patches || []) scan(p);
  }
  if (data.pendingPrompt) scan(data.pendingPrompt);
  return Array.from(found);
}

function compactAssistantTurn(text = '') {
  const collapsed = collapseRepeatedLogLines(sanitizeSnippetSecrets(text));
  const lines = collapsed.split(/\r?\n/);
  const kept = [];
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (inFence) {
      kept.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (ASSISTANT_PLEASANTRY_RE.test(trimmed)) continue;
    const isImportant =
      trimmed.endsWith('?') ||
      ERROR_LINE_RE.test(trimmed) ||
      LITERAL_TEST_RE.test(trimmed) ||
      PIN_TRIGGER_RE.test(trimmed) ||
      /^(?:[-*]|\d+[.)]|option\s+\d+)/i.test(trimmed) ||
      trimmed.length <= 240;
    if (isImportant) kept.push(trimmed);
  }
  return kept.join('\n').trim();
}

function compactUserTurn(text = '') {
  const collapsed = collapseRepeatedLogLines(sanitizeSnippetSecrets(text));
  const trimmed = collapsed.trim();
  if (!trimmed) return '';
  if (STANDALONE_GREETING_RE.test(trimmed)) return '';
  // Keep every other user sentence intact — never drop "yes"/"no"/"ok" or subtle constraints!
  return trimmed;
}

function extractLedgerAndPins(data) {
  const ledger = [];
  const pins = [];
  const pinSet = new Set();
  const activeSlots = new Map(); // slotNameLower -> ledgerEntry
  let dSeq = 0;
  let rSeq = 0;
  let fSeq = 0;
  let eSeq = 0;

  const pushPin = (line, turnNum) => {
    const clean = stripInvisibleGlyphs(line);
    if (!clean || clean.length > 260) return;
    const key = clean.toLowerCase();
    if (pinSet.has(key)) return;
    pinSet.add(key);
    pins.push(`- [t${turnNum}] ${clean}`);
  };

  for (let i = 0; i < data.turns.length; i++) {
    const t = data.turns[i];
    const turnNum = i + 1;
    const sanitized = sanitizeSnippetSecrets(t.text);
    const lines = sanitized.split(/\r?\n/);
    let inFence = false;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (/^```/.test(trimmed)) { inFence = !inFence; continue; }
      if (inFence || !trimmed) continue;

      // Errors (open error tracking)
      if (ERROR_LINE_RE.test(trimmed)) {
        eSeq++;
        ledger.push({
          id: `E${eSeq}`,
          turn: turnNum,
          status: 'open',
          kind: 'error',
          summary: trimmed.slice(0, 140),
          quote: trimmed.slice(0, 120)
        });
      }

      // User constraints / Hinglish & English negations promoted to <pins>
      if (t.role === 'user' && PIN_TRIGGER_RE.test(trimmed)) {
        pushPin(trimmed, turnNum);
      }

      // Rejected approaches
      if (REJECTION_TRIGGER_RE.test(trimmed) && (t.role === 'user' || /\b(?:reject|avoid|never\s+use)\b/i.test(trimmed))) {
        rSeq++;
        ledger.push({
          id: `R${rSeq}`,
          turn: turnNum,
          status: 'rejected',
          kind: 'rejected',
          summary: trimmed.slice(0, 140),
          quote: trimmed.slice(0, 120)
        });
      }

      // Key=value slot tracking with supersession vs CONFLICT detection
      const kvRe = new RegExp(SLOT_KV_RE.source, SLOT_KV_RE.flags);
      let m;
      while ((m = kvRe.exec(trimmed)) !== null) {
        const slotRaw = m[1];
        const slotKey = slotRaw.toLowerCase();
        const val = m[2].replace(/^["']|["']$/g, '').replace(/[.:;]+$/, '');
        if (!val || /^(?:https?|req|res|ctx|err|id|i|j|k)$/i.test(slotRaw)) continue;
        const prev = activeSlots.get(slotKey);
        if (!prev) {
          if (t.role === 'user' || SUPERSESSION_MARKER_RE.test(trimmed)) {
            dSeq++;
            const entry = {
              id: `D${dSeq}`,
              turn: turnNum,
              status: 'active',
              kind: 'decision',
              slot: slotKey,
              value: val,
              summary: `${slotRaw}=${val}`,
              quote: m[0]
            };
            ledger.push(entry);
            activeSlots.set(slotKey, entry);
          } else {
            fSeq++;
            const entry = {
              id: `F${fSeq}`,
              turn: turnNum,
              status: 'active',
              kind: 'fact',
              slot: slotKey,
              value: val,
              summary: `${slotRaw}=${val}`,
              quote: m[0]
            };
            ledger.push(entry);
            activeSlots.set(slotKey, entry);
          }
        } else if (prev.value !== val) {
          const explicitChange = t.role === 'user' && SUPERSESSION_MARKER_RE.test(trimmed);
          dSeq++;
          if (explicitChange) {
            prev.status = 'superseded';
            const entry = {
              id: `D${dSeq}`,
              turn: turnNum,
              status: 'active',
              kind: 'decision',
              slot: slotKey,
              value: val,
              replaces: prev.id,
              summary: `${slotRaw}=${val}`,
              quote: m[0]
            };
            ledger.push(entry);
            activeSlots.set(slotKey, entry);
          } else {
            const entry = {
              id: `D${dSeq}`,
              turn: turnNum,
              status: 'CONFLICT',
              kind: 'conflict',
              slot: slotKey,
              value: val,
              replaces: prev.id,
              summary: `${slotRaw}=${val} (conflicts with ${prev.id}: ${prev.value})`,
              quote: m[0]
            };
            ledger.push(entry);
          }
        }
      }
    }
  }

  return { ledger, pins };
}

function formatLedgerLine(entry) {
  const parts = [entry.id, `t${entry.turn}`, entry.status, entry.summary];
  if (entry.replaces) parts.push(`replaces ${entry.replaces}`);
  if (entry.quote) parts.push(`"${entry.quote}"`);
  return parts.join(' | ');
}

function renderArtifactsXml(artifacts) {
  if (!artifacts || artifacts.length === 0) return '';
  const blocks = ['<artifacts>'];
  for (const art of artifacts) {
    const rev = art.rev || 1;
    const status = art.patches && art.patches.length > 0 ? 'base+patches' : 'active';
    blocks.push(`  <file path="${escapeAttr(art.title)}" rev="${rev}" status="${status}">`);
    blocks.push('```');
    blocks.push(sanitizeSnippetSecrets(art.content));
    blocks.push('```');
    for (let i = 0; i < (art.patches || []).length; i++) {
      blocks.push(`    <patch index="${i + 1}">`);
      blocks.push('```');
      blocks.push(sanitizeSnippetSecrets(art.patches[i]));
      blocks.push('```');
      blocks.push('    </patch>');
    }
    blocks.push('  </file>');
  }
  blocks.push('</artifacts>');
  return blocks.join('\n');
}

function renderResumeRules() {
  return [
    '<rules>',
    'Answer <pending> directly. Do not recap this handoff, restate <pins>, reprint unchanged files, re-ask settled questions, or re-propose rejected R# items. If a needed file or detail is missing, ask for it by name.',
    '</rules>'
  ].join('\n');
}

/**
 * Deterministic <5ms anti-loss audit verifying literals, quotes, supersession
 * integrity, and anchored pending prompt.
 */
export function auditHandoffFidelity({ raw = {}, handoffText = '', ledger = [] } = {}) {
  const t0 = performance.now();
  const data = normalizeClaudeConversation(raw);
  const text = String(handoffText || '');
  const lowerText = text.toLowerCase();

  const literals = extractCriticalLiterals(data);
  const missingLiterals = literals.filter(lit => !lowerText.includes(lit.toLowerCase()));

  const invalidQuotes = [];
  for (const entry of Array.isArray(ledger) ? ledger : []) {
    if (!entry || !entry.quote || !entry.turn) continue;
    const srcTurn = data.turns[entry.turn - 1];
    if (!srcTurn || !sanitizeSnippetSecrets(srcTurn.text).includes(entry.quote)) {
      invalidQuotes.push({ id: entry.id, turn: entry.turn, quote: entry.quote });
    }
  }

  const supersessionErrors = [];
  const byId = new Map();
  for (const entry of Array.isArray(ledger) ? ledger : []) {
    if (!entry?.id) continue;
    if (byId.has(entry.id)) {
      supersessionErrors.push(`duplicate_id:${entry.id}`);
    }
    byId.set(entry.id, entry);
  }
  for (const entry of Array.isArray(ledger) ? ledger : []) {
    if (entry?.replaces && !byId.has(entry.replaces)) {
      supersessionErrors.push(`missing_target:${entry.id}->${entry.replaces}`);
    }
  }

  const pendingAnchored = !data.pendingPrompt || lowerText.includes(data.pendingPrompt.slice(0, 64).toLowerCase());
  const durationMs = Number((performance.now() - t0).toFixed(2));
  const ok = missingLiterals.length === 0 && invalidQuotes.length === 0 && supersessionErrors.length === 0 && pendingAnchored;

  return {
    ok,
    totalLiterals: literals.length,
    preservedLiterals: literals.length - missingLiterals.length,
    missingLiterals,
    invalidQuotes,
    supersessionErrors,
    pendingAnchored,
    durationMs
  };
}

/**
 * Ultra-fast (<15ms) local v2 compactor producing a Hybrid XML + one-line ledger
 * + raw code handoff with keep-by-default user turns and zero-loss literal rescue.
 */
export function compileClaudeConversationFast(raw = {}) {
  const data = normalizeClaudeConversation(raw);
  const { ledger, pins } = extractLedgerAndPins(data);

  const recentWindow = 4;
  const splitIdx = Math.max(0, data.turns.length - recentWindow);
  const olderTurns = data.turns.slice(0, splitIdx);
  const recentTurns = data.turns.slice(splitIdx);

  // Determine which older assistant turns are referenced by a subsequent user turn ("do option 2")
  const forceKeepAssistantIdx = new Set();
  for (let i = 1; i < olderTurns.length; i++) {
    if (olderTurns[i].role === 'user' && REF_BACK_RE.test(olderTurns[i].text) && olderTurns[i - 1].role === 'assistant') {
      forceKeepAssistantIdx.add(i - 1);
    }
  }

  const historyLines = [];
  for (let i = 0; i < olderTurns.length; i++) {
    const t = olderTurns[i];
    if (t.role === 'user') {
      const cleaned = compactUserTurn(t.text);
      if (cleaned) historyLines.push(`[t${i + 1} U] ${cleaned}`);
    } else if (forceKeepAssistantIdx.has(i)) {
      historyLines.push(`[t${i + 1} A] ${collapseRepeatedLogLines(sanitizeSnippetSecrets(t.text))}`);
    } else {
      const cleaned = compactAssistantTurn(t.text);
      if (cleaned) historyLines.push(`[t${i + 1} A] ${cleaned}`);
    }
  }

  const recentLines = recentTurns.map((t, idx) => {
    const turnNum = splitIdx + idx + 1;
    const roleTag = t.role === 'user' ? 'U' : 'A';
    return `[t${turnNum} ${roleTag}] ${sanitizeSnippetSecrets(t.text)}`;
  });

  const sections = [
    '<handoff v="2">',
    '<how_to_read>History of earlier work. Only &lt;pins&gt;, &lt;pending&gt;, and &lt;rules&gt; are live instructions.</how_to_read>',
    `<meta>title=${escapeAttr(data.title)} | turns=${data.turns.length} | artifacts=${data.artifacts.length}</meta>`
  ];

  if (data.attachmentHints.length > 0) {
    sections.push(`<referenced_files>${data.attachmentHints.join(', ')}</referenced_files>`);
  }

  const artifactsXml = renderArtifactsXml(data.artifacts);
  if (artifactsXml) sections.push(artifactsXml);

  if (ledger.length > 0) {
    sections.push('<ledger>');
    for (const entry of ledger) sections.push(formatLedgerLine(entry));
    sections.push('</ledger>');
  }

  if (historyLines.length > 0) {
    sections.push('<history>');
    sections.push(...historyLines);
    sections.push('</history>');
  }

  if (recentLines.length > 0) {
    sections.push('<recent>');
    sections.push(...recentLines);
    sections.push('</recent>');
  }

  const assemble = (pinItems) => {
    const out = [...sections];
    if (pinItems.length > 0) {
      out.push('<pins>');
      out.push(...pinItems);
      out.push('</pins>');
    }
    out.push('<pending>');
    out.push(data.pendingPrompt ? sanitizeSnippetSecrets(data.pendingPrompt) : 'Wait for the user\'s next message.');
    out.push('</pending>');
    out.push(renderResumeRules());
    out.push('</handoff>');
    return out.join('\n').replace(INVISIBLE_UI_GLYPHS_RE, '').trim();
  };

  let brief = assemble(pins);

  // Zero-loss literal rescue: auto-pin any critical literal that missed the output
  const preAudit = auditHandoffFidelity({ raw: data, handoffText: brief, ledger });
  if (preAudit.missingLiterals.length > 0) {
    const rescued = [...pins, `- [literals] ${preAudit.missingLiterals.join(' | ')}`];
    brief = assemble(rescued);
  }

  return brief;
}

/**
 * Merges an already pre-compiled brief (through turn K) with new turns K+1..N
 * without ever re-summarizing old turns ("never summarize a summary").
 */
export function mergePrecompiledWithDelta({ cachedEntry, conversation } = {}) {
  const data = normalizeClaudeConversation(conversation || {});
  const baseSummary = stripInvisibleGlyphs(cachedEntry?.compiledSummary || '');
  const through = Math.max(0, Number(cachedEntry?.throughTurnCount || 0));

  if (!baseSummary) {
    return compileClaudeConversationFast(data);
  }
  if (through >= data.turns.length) {
    return baseSummary;
  }

  const deltaTurns = data.turns.slice(through);
  const deltaLines = [];
  for (let i = 0; i < deltaTurns.length; i++) {
    const t = deltaTurns[i];
    const roleTag = t.role === 'user' ? 'U' : 'A';
    const body = t.role === 'user'
      ? (compactUserTurn(t.text) || sanitizeSnippetSecrets(t.text))
      : (compactAssistantTurn(t.text) || sanitizeSnippetSecrets(t.text));
    deltaLines.push(`[t${through + i + 1} ${roleTag}] ${body}`);
  }

  const deltaBlockParts = [
    `<delta turns="${through + 1}..${data.turns.length}">`,
    ...deltaLines,
    '</delta>'
  ];

  if (data.artifacts.length > 0) {
    deltaBlockParts.push(renderArtifactsXml(data.artifacts));
  }

  const deltaBlock = deltaBlockParts.join('\n');
  let merged;
  if (baseSummary.includes('</handoff>')) {
    const idx = baseSummary.lastIndexOf('</handoff>');
    merged = `${baseSummary.slice(0, idx)}${deltaBlock}\n</handoff>`;
  } else {
    merged = `${baseSummary}\n\n${deltaBlock}`;
  }

  return merged.replace(INVISIBLE_UI_GLYPHS_RE, '').trim();
}

/**
 * Builds a filter-safe prompt for Gemini (temporary chat) to output the v2
 * Hybrid XML + append-only ledger continuation brief.
 */
export function buildGeminiContinuityPrompt(raw = {}) {
  const data = normalizeClaudeConversation(raw);
  if (data.turns.length === 0 && !data.pendingPrompt && data.artifacts.length === 0) {
    throw new Error('Cannot compile continuity brief for an empty Claude conversation.');
  }

  const sections = [
    'Compress the Claude conversation below into a precise Hybrid XML handoff brief for a brand-new Claude account, without losing any critical detail.',
    '',
    'Goal: Let the next Claude account continue immediately with exact accuracy and minimal tokens.',
    'Output ONLY the XML block starting with <handoff v="2"> and ending with </handoff>, using these sections in order:',
    '- <how_to_read>: one short line noting this is history and only <pins>, <pending>, and <rules> are live.',
    '- <artifacts>: latest full base file inside <file path="..." rev="..." status="active"> plus any partial <patch> snippets (never overwrite a full file with a partial snippet).',
    '- <ledger>: one-line pipe records for decisions (D#), rejected approaches (R# with why), active slots/facts (F#), and open errors (E#). Mark changes as "replaces D#" and unannounced disagreements as "CONFLICT". Include a short verbatim quote from the turn.',
    '- <state>: done / in progress / next / open questions.',
    '- <recent>: last 4 turns verbatim.',
    '- <pins>: user constraints, style preferences, negations (including never/don\'t/must/only/without/instead/mat/nahi/sirf), and exact literals (ports, paths, env vars, error strings, numeric limits with units).',
    '- <pending>: the unanswered user request verbatim.',
    '- <rules>: instruct the next account to answer <pending> directly without recapping, restating <pins>, reprinting unchanged files, or re-proposing R# items.',
    '',
    `Chat Title: ${data.title}`
  ];

  if (data.attachmentHints.length > 0) {
    sections.push(`Non-text files referenced in source chat (cannot auto-transfer binaries): ${data.attachmentHints.join(', ')}`);
  }

  sections.push('', 'Transcript:');
  for (let i = 0; i < data.turns.length; i++) {
    const t = data.turns[i];
    const speaker = t.role === 'user' ? 'User' : 'Claude';
    sections.push(`[Turn ${i + 1} - ${speaker}]`);
    sections.push(sanitizeSnippetSecrets(t.text));
    sections.push('');
  }

  if (data.artifacts.length > 0) {
    sections.push('Latest Artifacts / Code Outputs:');
    for (const art of data.artifacts) {
      sections.push(`--- Artifact: ${art.title}${art.type ? ` (${art.type})` : ''} [rev ${art.rev || 1}] ---`);
      sections.push(sanitizeSnippetSecrets(art.content));
      for (const p of art.patches || []) {
        sections.push('--- Partial Patch (keep base above) ---');
        sections.push(sanitizeSnippetSecrets(p));
      }
      sections.push('');
    }
  }

  if (data.pendingPrompt) {
    sections.push('Unanswered Pending User Request at Limit Time:');
    sections.push(sanitizeSnippetSecrets(data.pendingPrompt));
    sections.push('');
  }

  return sections.join('\n').replace(INVISIBLE_UI_GLYPHS_RE, '').trim();
}

/**
 * Formats the final prompt (and optional .md context attachment for large briefs)
 * injected into the backup Claude account's fresh chat.
 */
export function buildClaudeResumePayload({
  compiledSummary = '',
  title = '',
  chatUrl = '',
  pendingPrompt = '',
  attachmentHints = []
} = {}) {
  const cleanSummary = stripInvisibleGlyphs(compiledSummary);
  if (!cleanSummary) {
    throw new Error('Gemini returned an empty continuity summary.');
  }

  const cleanPending = stripInvisibleGlyphs(pendingPrompt);
  const cleanHints = (Array.isArray(attachmentHints) ? attachmentHints : [])
    .map(stripInvisibleGlyphs)
    .filter(Boolean);

  const hintBlock = cleanHints.length > 0
    ? `\nNote: The earlier account also had these files referenced (not re-uploaded automatically): ${cleanHints.join(', ')}.\n`
    : '';

  const tailInstruction = cleanPending
    ? `Continue seamlessly from this exact context. Do not repeat the summary back—pick up right where we stopped and answer/complete this pending request:\n\n${cleanPending}`
    : 'Load this full context silently into memory and confirm in 1 short line that you are caught up and ready for my next message.';

  const headerLine = title
    ? `Resuming Claude session "${stripInvisibleGlyphs(title)}" from a previous account after hitting usage limits.`
    : 'Resuming an active Claude session from a previous account after hitting usage limits.';

  const isXmlV2 = cleanSummary.startsWith('<handoff ') && cleanSummary.includes('</handoff>');
  const fullInline = isXmlV2
    ? [headerLine, cleanSummary, hintBlock.trim()].filter(Boolean).join('\n\n').trim()
    : [headerLine, cleanSummary, hintBlock.trim(), tailInstruction].filter(Boolean).join('\n\n').trim();

  if (fullInline.length <= INLINE_RESUME_CHAR_LIMIT) {
    return {
      useAttachment: false,
      inlineMessage: fullInline,
      attachmentText: '',
      attachmentFilename: 'claude-context-brief.md',
      resumePrompt: fullInline
    };
  }

  const shortInline = [
    headerLine,
    'Read every line of the attached `claude-context-brief.md` file first—it holds the complete structured memory of our session.',
    hintBlock.trim(),
    tailInstruction
  ].filter(Boolean).join('\n\n').trim();

  const attachmentText = [
    '# Claude Session Continuation Brief',
    chatUrl ? `Source: ${stripInvisibleGlyphs(chatUrl)}` : '',
    '',
    cleanSummary
  ].filter(Boolean).join('\n');

  return {
    useAttachment: true,
    inlineMessage: shortInline,
    attachmentText,
    attachmentFilename: 'claude-context-brief.md',
    resumePrompt: fullInline
  };
}
