import fs from 'node:fs';
import { parseModelResult } from './edit-validator.js';
import { extractSymbolSlice } from './context-packer.js';
import { getGitStatus } from './code-intel.js';
import { searchNotes } from '../storage/fts.js';
import {
  isSensitivePath,
  resolveSafeRepoPath,
  sanitizeSnippetSecrets,
  formatRepoTree,
  readRepoFile,
  outlineRepoFile,
  searchRepoText
} from './repo-explorer.js';

export { isSensitivePath, resolveSafeRepoPath, sanitizeSnippetSecrets };

const CODE_NEED_TYPES = new Set(['file', 'tree', 'list', 'outline', 'symbol', 'search', 'git', 'memory']);

const CLARIFICATION_LEAD_REGEX = /\b(?:please clarify|could you (?:please )?(?:clarify|confirm|tell me|let me know|share|specify)|can you (?:please )?(?:clarify|confirm|tell me|let me know|share|specify)|before (?:i|we) (?:proceed|implement|edit|continue|start|begin|write|design|propose|finalize|answer|respond)|to (?:give|provide|recommend|build|tailor) (?:you )?(?:the |this )?(?:best|right|exact|accurate|accurately)|which (?:option|approach|thinking|mode|level)|would you prefer|do you want|need(?:s)? (?:a few |some |more |additional )?(?:detail|details|info|information|context|clarification|input|answers?)|(?:i have |with )?(?:a couple of |a few |several |some |the following )?(?:quick )?questions?)\b/i;

const COURTESY_QUESTION_REGEX = /\b(?:any(?:thing)? else|any other questions|if you (?:need|want|have) (?:anything|any (?:more |other )?questions)|would you like me to explain anything)\b/i;

const SQL_OR_CODE_PLACEHOLDER_REGEX = /(?:(?:=|\bWHERE\b|\bSET\b|\bAND\b|\bOR\b|\bVALUES\b|\bLIKE\b)\s*\?|\b(?:SELECT|UPDATE|INSERT|DELETE)\b[\s\S]{0,120}\?|\(\s*\?\s*(?:,|\))|,\s*\?\s*(?:,|\)))/i;

function isLikelyCodeOrSqlQuestion(text) {
  return SQL_OR_CODE_PLACEHOLDER_REGEX.test(text || '');
}

function splitPlainNeeds(rawNeeds) {
  if (!rawNeeds) return [];
  return rawNeeds
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:[-*]|\d+\.)\s*/, '').trim())
    .filter(Boolean)
    .map(text => ({ type: 'user', path: '', query: '', text }));
}

const DECLARATIVE_CLARIFY_LEAD_REGEX = /\b(?:please (?:share|provide|attach|supply|send):|i need these(?: from [^:\n]+)?:\s*|send those and i(?:'|’)ll|to (?:produce|provide|give|answer|complete|verify) [^.\n]{0,60},?\s*please (?:share|provide|attach|supply)|cannot verify [^.\n]{0,60} without guessing|once you (?:provide|share|attach|supply) (?:those|these|the))\b/i;

function extractProseQuestions(rawResponse) {
  if (!rawResponse || rawResponse.includes('<result>') || /<(?:edit|create)\b/i.test(rawResponse)) {
    return [];
  }

  // Ignore code blocks / inline code so ternary operators (`a ? b : c`) never trigger false asks
  const proseOnly = rawResponse
    .replace(/````[\s\S]*?````/g, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');

  const lines = proseOnly.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const bulletQuestions = lines
    .filter(l => /^(?:[-*]|\d+\.)\s+.*\?\s*$/.test(l))
    .map(l => l.replace(/^(?:[-*]|\d+\.)\s*/, '').trim())
    .filter(q => !COURTESY_QUESTION_REGEX.test(q) && !isLikelyCodeOrSqlQuestion(q));

  if (bulletQuestions.length > 0 && CLARIFICATION_LEAD_REGEX.test(proseOnly)) {
    return bulletQuestions.map(text => ({ type: 'user', path: '', query: '', text }));
  }

  if (CLARIFICATION_LEAD_REGEX.test(proseOnly)) {
    const matchedSentences = proseOnly.match(/[^.!?\n]*\?/g) || [];
    const cleaned = matchedSentences
      .map(s => s.trim())
      .filter(q => q && !COURTESY_QUESTION_REGEX.test(q) && !isLikelyCodeOrSqlQuestion(q));
    if (cleaned.length > 0) {
      return cleaned.slice(0, 5).map(text => ({ type: 'user', path: '', query: '', text }));
    }
  }

  if (proseOnly.length < 1200 && DECLARATIVE_CLARIFY_LEAD_REGEX.test(proseOnly)) {
    const shareIdx = lines.findIndex(l => /\bplease (?:share|provide|attach|supply):/i.test(l));
    const items = (shareIdx >= 0 ? lines.slice(shareIdx + 1) : lines)
      .filter(l => !/^once you (?:provide|share|attach|supply)\b/i.test(l) && l.length >= 12)
      .slice(0, 5);
    if (items.length > 0) {
      return items.map(text => ({ type: 'user', path: '', query: '', text }));
    }
    return [{ type: 'user', path: '', query: '', text: lines[0] || proseOnly.slice(0, 200) }];
  }

  return [];
}

/**
 * Classifies whether a model reply requests code context, user answers, or a proposal review
 */
export function extractClarificationRequest(rawResponse) {
  const parsed = parseModelResult(rawResponse);
  const codeQuestions = [];
  const userQuestions = [];

  if (Array.isArray(parsed.needItems) && parsed.needItems.length > 0) {
    for (const item of parsed.needItems) {
      if (CODE_NEED_TYPES.has(item.type)) {
        codeQuestions.push(item);
      } else {
        userQuestions.push({ ...item, type: 'user' });
      }
    }
  } else if (parsed.status === 'NEED' && parsed.needs) {
    userQuestions.push(...splitPlainNeeds(parsed.needs));
  }

  const hasEditsOrCreates = (parsed.edits?.length || 0) > 0 || (parsed.creates?.length || 0) > 0;
  if (parsed.proposal && !hasEditsOrCreates && parsed.status !== 'CANNOT') {
    return {
      needsClarification: true,
      kind: 'PROPOSAL',
      proposal: parsed.proposal,
      summary: parsed.summary || '',
      codeQuestions,
      userQuestions,
      rawNeeds: parsed.needs || ''
    };
  }

  if (parsed.status === 'NEED' || codeQuestions.length > 0 || userQuestions.length > 0) {
    if (codeQuestions.length === 0 && userQuestions.length === 0 && parsed.summary) {
      userQuestions.push({ type: 'user', path: '', query: '', text: parsed.summary });
    }
    const kind = (codeQuestions.length > 0 && userQuestions.length > 0)
      ? 'MIXED'
      : (codeQuestions.length > 0 ? 'CODE' : 'USER');

    return {
      needsClarification: true,
      kind,
      proposal: parsed.proposal || '',
      summary: parsed.summary || '',
      codeQuestions,
      userQuestions,
      rawNeeds: parsed.needs || ''
    };
  }

  const proseQuestions = extractProseQuestions(rawResponse);
  if (proseQuestions.length > 0) {
    return {
      needsClarification: true,
      kind: 'USER',
      proposal: '',
      summary: '',
      codeQuestions: [],
      userQuestions: proseQuestions,
      rawNeeds: ''
    };
  }

  return {
    needsClarification: false,
    kind: 'NONE',
    proposal: parsed.proposal || '',
    summary: parsed.summary || '',
    codeQuestions: [],
    userQuestions: [],
    rawNeeds: parsed.needs || ''
  };
}

function resolveSingleCodeQuestion(need, repoRoot, { perFileMaxBytes, isGemini }) {
  if (need.type === 'tree' || need.type === 'list') {
    const dir = need.dir || need.path || '';
    const glob = need.glob || '';
    const tree = formatRepoTree(repoRoot, { dir, glob, maxEntries: isGemini ? 500 : 250 });
    return { ok: true, type: 'tree', ref: dir || glob || 'repo', content: tree };
  }

  if (need.type === 'outline') {
    const targetPath = need.path || need.query;
    const outlined = outlineRepoFile(repoRoot, targetPath);
    if (!outlined.ok) return { ok: false, reason: outlined.reason };
    const body = outlined.symbols.length > 0
      ? outlined.symbols.map(s => `L${s.line}: ${s.signature}`).join('\n')
      : `(No top-level symbols detected across ${outlined.totalLines} lines; use type="file")`;
    return { ok: true, type: 'outline', ref: `${outlined.path} (${outlined.totalLines}L)`, content: body };
  }

  if (need.type === 'file') {
    const read = readRepoFile(repoRoot, need.path || need.query, {
      startLine: need.startLine || 1,
      endLine: need.endLine || null,
      maxBytes: perFileMaxBytes,
      lineNumbers: true
    });
    if (!read.ok) return { ok: false, reason: read.reason };
    return {
      ok: true,
      type: 'file',
      ref: `${read.path} [${read.continuationHint}]`,
      content: read.content
    };
  }

  if (need.type === 'symbol' || need.type === 'search') {
    const term = (need.query || need.text || '').trim();
    if (!term) return { ok: false, reason: 'empty_query' };

    const search = searchRepoText(repoRoot, term, {
      glob: need.glob || '',
      isRegex: Boolean(need.isRegex),
      maxMatches: isGemini ? 40 : 15,
      contextLines: 1
    });
    if (!search.ok || search.matches.length === 0) {
      return { ok: false, reason: 'no_matches' };
    }

    if (need.type === 'symbol') {
      const firstFile = resolveSafeRepoPath(repoRoot, search.matches[0].file);
      if (firstFile && fs.existsSync(firstFile.absPath)) {
        const raw = fs.readFileSync(firstFile.absPath, 'utf-8');
        const slice = extractSymbolSlice(raw, term);
        if (slice) {
          return {
            ok: true,
            type: 'symbol',
            ref: `${firstFile.relPath}#${term}`,
            content: sanitizeSnippetSecrets(slice)
          };
        }
      }
    }

    const formattedHits = search.matches
      .map(h => `${h.file}:${h.lineNumber}: ${h.line}`)
      .join('\n');
    return { ok: true, type: need.type, ref: term, content: formattedHits };
  }

  if (need.type === 'git') {
    const status = getGitStatus(repoRoot);
    if (status.error) return { ok: false, reason: status.error };
    const summary = status.files.length > 0
      ? status.files.map(f => `${f.status} ${f.path}`).join('\n')
      : 'Working tree clean';
    return { ok: true, type: 'git', ref: 'git-status', content: summary };
  }

  if (need.type === 'memory') {
    const term = (need.query || need.text || '').trim().replace(/"/g, '""');
    if (!term) return { ok: false, reason: 'empty_memory_query' };
    try {
      const notes = searchNotes(`"${term}"`, 5);
      if (!notes || notes.length === 0) return { ok: false, reason: 'no_memory_matches' };
      const body = notes
        .map(n => `${n.note_path}${n.heading ? ` > ${n.heading}` : ''}: ${String(n.content_snippet || '').replace(/<\/?mark>/g, '')}`)
        .join('\n');
      return { ok: true, type: 'memory', ref: term, content: sanitizeSnippetSecrets(body) };
    } catch {
      return { ok: false, reason: 'memory_unavailable' };
    }
  }

  return { ok: false, reason: 'unsupported_type' };
}

/**
 * Resolves safe read-only repository and memory lookups scaled by provider budget
 */
export function resolveCodeQuestions(codeQuestions = [], options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const isGemini = String(options.provider || 'claude').toLowerCase() === 'gemini';
  const maxItems = options.maxItems || (isGemini ? 25 : 8);
  const maxTotalBytes = options.maxBytes || (isGemini ? 250 * 1024 : 32 * 1024);
  const perFileMaxBytes = options.perFileMaxBytes || (isGemini ? 100 * 1024 : 16 * 1024);

  const resolved = [];
  const unresolved = [];
  const deferred = [];
  let totalBytes = 0;

  for (const item of codeQuestions) {
    if (resolved.length >= maxItems || totalBytes >= maxTotalBytes) {
      deferred.push({ ...item, reason: 'budget_exceeded' });
      continue;
    }

    const outcome = resolveSingleCodeQuestion(item, repoRoot, { perFileMaxBytes, isGemini });
    if (!outcome.ok) {
      unresolved.push({ ...item, type: 'user', reason: outcome.reason });
      continue;
    }

    const remaining = maxTotalBytes - totalBytes;
    const truncatedContent = Buffer.byteLength(outcome.content, 'utf-8') > remaining
      ? outcome.content.slice(0, Math.max(200, remaining))
      : outcome.content;

    totalBytes += Buffer.byteLength(truncatedContent, 'utf-8');
    resolved.push({
      type: outcome.type,
      ref: outcome.ref,
      content: truncatedContent
    });
  }

  const batchNote = deferred.length > 0
    ? `\n\n<batch_info resolved="${resolved.length}" deferred="${deferred.length}">Resolved ${resolved.length} item(s). ${deferred.length} requested item(s) remain deferred for subsequent batch lookup.</batch_info>`
    : '';

  const formattedContext = resolved.length > 0
    ? `<clarification_context>\n${resolved.map(r => `<lookup type="${r.type}" ref="${r.ref}">\n${r.content}\n</lookup>`).join('\n\n')}${batchNote}\n</clarification_context>`
    : '';

  return { resolved, unresolved, deferred, formattedContext };
}
