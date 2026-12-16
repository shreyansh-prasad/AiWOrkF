// Zero-Loss Claude Account-to-Account Continuity Compiler
import crypto from 'node:crypto';
import { sanitizeSnippetSecrets } from './repo-explorer.js';

const INVISIBLE_UI_GLYPHS_RE = /[\u200B-\u200D\uFEFF\uE000-\uF8FF]/g;
const INLINE_RESUME_CHAR_LIMIT = 6000;
const CHITCHAT_LINE_RE = /^(?:hi|hello|hey(?:\s+claude)?|thanks?|thank you|sure(?:\s+thing)?|happy to help|you'?re welcome|sounds good|got it|okay|ok|great|perfect|awesome|no problem)[!.,\s]*$/i;
const KEY_SIGNAL_RE = /(?:\d|[\/\\]|[a-zA-Z0-9_]+\.[a-zA-Z]{1,6}|=|->|=>|`|\b(?:must|never|always|only|avoid|don'?t|do not|instead|reject|prefer|use|using|port|url|api|db|sqlite|redis|postgres|mysql|error|bug|fix|fail|require|limit|max|min|ttl|config)\b)/i;

function stripInvisibleGlyphs(value) {
  return String(value || '').replace(INVISIBLE_UI_GLYPHS_RE, '').trim();
}

/**
 * Normalizes a captured Claude conversation, deduplicating updated artifacts
 * down to their latest state while cleaning hidden UI font/zero-width glyphs.
 */
export function normalizeClaudeConversation(raw = {}) {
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
    artifactMap.set(key, {
      id: stripInvisibleGlyphs(a.id) || key,
      title,
      type: stripInvisibleGlyphs(a.type || ''),
      content
    });
  }

  const hintSet = new Set();
  for (const h of Array.isArray(raw.attachmentHints) ? raw.attachmentHints : []) {
    const cleanHint = stripInvisibleGlyphs(h);
    if (cleanHint) hintSet.add(cleanHint);
  }

  const title = stripInvisibleGlyphs(raw.title || (turns[0]?.text ? turns[0].text.slice(0, 80) : 'Claude Chat'));
  const chatUrl = stripInvisibleGlyphs(raw.chatUrl || '');
  const pendingPrompt = stripInvisibleGlyphs(raw.pendingPrompt || '');

  return {
    title,
    chatUrl,
    turns,
    artifacts: Array.from(artifactMap.values()),
    attachmentHints: Array.from(hintSet),
    pendingPrompt
  };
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

function compactTurnText(text = '') {
  const lines = sanitizeSnippetSecrets(text).split(/\r?\n/);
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
    if (!trimmed || CHITCHAT_LINE_RE.test(trimmed)) continue;
    kept.push(trimmed);
  }
  return kept.join('\n').trim();
}

/**
 * Sub-10ms deterministic local compactor when instant account switching runs
 * before Gemini pre-compilation has caught up.
 */
export function compileClaudeConversationFast(raw = {}) {
  const data = normalizeClaudeConversation(raw);
  const out = [`## Conversation Context Brief`, `Session: ${data.title}`];

  if (data.attachmentHints.length > 0) {
    out.push(`Referenced Binary Files: ${data.attachmentHints.join(', ')}`);
  }

  const recentWindow = 4;
  const splitIdx = Math.max(0, data.turns.length - recentWindow);
  const olderTurns = data.turns.slice(0, splitIdx);
  const recentTurns = data.turns.slice(splitIdx);

  if (olderTurns.length > 0) {
    out.push('', 'Key Established Details (Earlier Turns):');
    const seen = new Set();
    for (let i = 0; i < olderTurns.length; i++) {
      const t = olderTurns[i];
      const speaker = t.role === 'user' ? 'User' : 'Claude';
      const cleaned = compactTurnText(t.text);
      if (!cleaned) continue;
      for (const seg of cleaned.split(/\n+/)) {
        const trimmed = seg.trim();
        if (!trimmed) continue;
        if (olderTurns.length > 6 && trimmed.length > 260 && !KEY_SIGNAL_RE.test(trimmed)) continue;
        const key = `${speaker}:${trimmed}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(`- [T${i + 1} ${speaker}] ${trimmed}`);
      }
    }
  }

  if (recentTurns.length > 0) {
    out.push('', 'Latest Conversation State:');
    for (let i = 0; i < recentTurns.length; i++) {
      const t = recentTurns[i];
      const speaker = t.role === 'user' ? 'User' : 'Claude';
      const cleaned = compactTurnText(t.text) || sanitizeSnippetSecrets(t.text);
      out.push(`- [T${splitIdx + i + 1} ${speaker}] ${cleaned}`);
    }
  }

  if (data.artifacts.length > 0) {
    out.push('', 'Latest Artifacts / Code Outputs:');
    for (const art of data.artifacts) {
      out.push(`--- ${art.title}${art.type ? ` (${art.type})` : ''} ---`);
      out.push(sanitizeSnippetSecrets(art.content));
    }
  }

  return out.join('\n').replace(INVISIBLE_UI_GLYPHS_RE, '').trim();
}

/**
 * Merges an already pre-compiled Gemini brief (through turn K) with any newer
 * turns K+1..N and latest artifacts locally in <1ms.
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
  const parts = [baseSummary, '', `### New Turns After Pre-Compiled Brief (Turns ${through + 1}..${data.turns.length})`];
  for (let i = 0; i < deltaTurns.length; i++) {
    const t = deltaTurns[i];
    const speaker = t.role === 'user' ? 'User' : 'Claude';
    parts.push(`- [T${through + i + 1} ${speaker}] ${compactTurnText(t.text) || sanitizeSnippetSecrets(t.text)}`);
  }

  if (data.artifacts.length > 0) {
    parts.push('', 'Latest Artifacts Snapshot:');
    for (const art of data.artifacts) {
      parts.push(`--- ${art.title} ---`);
      parts.push(sanitizeSnippetSecrets(art.content));
    }
  }

  return parts.join('\n').replace(INVISIBLE_UI_GLYPHS_RE, '').trim();
}

/**
 * Builds a filter-safe prompt for Gemini (temporary chat) to compress the full Claude
 * conversation into a compact yet lossless structured memory brief.
 */
export function buildGeminiContinuityPrompt(raw = {}) {
  const data = normalizeClaudeConversation(raw);
  if (data.turns.length === 0 && !data.pendingPrompt && data.artifacts.length === 0) {
    throw new Error('Cannot compile continuity brief for an empty Claude conversation.');
  }

  const sections = [
    'Compress the Claude conversation below into the most token-efficient continuation brief possible for a brand-new Claude account, without forgetting ANY minute detail.',
    '',
    'Goal: Let the next Claude account pick up the exact same session with 100% accuracy and minimal token spend.',
    'Rules for your output:',
    '- Choose the tightest structure (dense bullet lists, key-value state blocks, exact rules, compact code/command blocks) so maximum facts fit in minimal tokens.',
    '- NEVER drop exact numbers, ports, limits, file paths, symbol names, config keys, edge cases, error messages, user preferences, decisions made, or approaches explicitly rejected (and why).',
    '- Keep the LATEST final version of active code snippets or artifacts intact, while folding earlier superseded drafts into short change notes.',
    '- Strip greetings, filler, apologies, and redundant repetition.',
    '- Reply ONLY with the ready-to-send markdown brief, starting directly with "## Conversation Context Brief".',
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
      sections.push(`--- Artifact: ${art.title}${art.type ? ` (${art.type})` : ''} ---`);
      sections.push(sanitizeSnippetSecrets(art.content));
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

  const headerLine = title ? `Resuming Claude session "${stripInvisibleGlyphs(title)}" from a previous account after hitting usage limits.` : 'Resuming an active Claude session from a previous account after hitting usage limits.';

  const fullInline = [headerLine, cleanSummary, hintBlock.trim(), tailInstruction].filter(Boolean).join('\n\n').trim();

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
    `# Claude Session Continuation Brief`,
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
