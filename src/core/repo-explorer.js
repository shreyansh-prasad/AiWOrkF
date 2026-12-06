import fs from 'node:fs';
import path from 'node:path';

export const IGNORED_DIRS = new Set(['.git', 'node_modules', '.gemini', 'dist', 'build', 'coverage']);

const BINARY_OR_DB_EXTENSIONS = new Set([
  '.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.pdf', '.zip', '.tar', '.gz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.node',
  '.woff', '.woff2', '.ttf', '.otf', '.eot'
]);

const ENV_ALLOW_EXCEPTIONS = new Set(['.env.example', '.env.sample', '.env.template']);

const HARD_SECRET_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|crt|jks)$/i,
  /(secrets?|credentials?|id_rsa|id_ed25519)(\.[^./\\]+)?$/i
];

export function sanitizeSnippetSecrets(text) {
  if (!text) return text;
  return String(text)
    .replace(/Bearer\s+[a-zA-Z0-9_.\-]+/gi, 'Bearer [REDACTED]')
    .replace(/-----BEGIN\s+(?:[A-Z]+\s+)?PRIVATE\s+KEY-----[\s\S]+?-----END\s+(?:[A-Z]+\s+)?PRIVATE\s+KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/(https?:\/\/)[^:\s]+:[^@\s]+@/g, '$1[REDACTED]:[REDACTED]@')
    .replace(/\b(sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|AIza[a-zA-Z0-9_-]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,})\b/g, '[REDACTED_KEY]');
}

export function isSensitivePath(relPath) {
  if (!relPath) return true;
  const normalized = String(relPath).replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.some(p => IGNORED_DIRS.has(p) || p.startsWith('tests_tmp_'))) return true;

  const base = path.posix.basename(normalized);
  const ext = path.posix.extname(base).toLowerCase();
  if (BINARY_OR_DB_EXTENSIONS.has(ext)) return true;
  if (ENV_ALLOW_EXCEPTIONS.has(base.toLowerCase())) return false;
  return HARD_SECRET_PATTERNS.some(rx => rx.test(base));
}

export function resolveSafeRepoPath(repoRoot, targetPath) {
  if (!targetPath || /^https?:\/\//i.test(targetPath)) return null;
  const root = path.resolve(repoRoot);
  const candidate = path.resolve(root, targetPath);
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (isSensitivePath(rel)) return null;
  return { absPath: candidate, relPath: rel.replace(/\\/g, '/') };
}

function resolveSafeDirPath(repoRoot, subDir = '') {
  const root = path.resolve(repoRoot);
  if (!subDir) return root;
  const candidate = path.resolve(root, subDir);
  const rel = path.relative(root, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (parts.some(p => IGNORED_DIRS.has(p))) return null;
  return candidate;
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function countLinesInBuffer(buf) {
  if (buf.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) count++;
  }
  if (buf[buf.length - 1] === 0x0a) count--;
  return Math.max(1, count);
}

function matchesGlob(relPath, globPattern) {
  if (!globPattern) return true;
  const escaped = globPattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]]/g, '\\$&')
    .replace(/\*\*\//g, '@@DBLSTAR_SLASH@@')
    .replace(/\*\*/g, '@@DBLSTAR@@')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/@@DBLSTAR_SLASH@@/g, '(?:.+/)?')
    .replace(/@@DBLSTAR@@/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(relPath);
}

/**
 * Lists non-secret, non-binary codebase files with line and byte counts
 */
export function listRepoFiles(repoRoot, options = {}) {
  const { dir = '', glob = '', maxEntries = 300 } = options;
  const startDir = resolveSafeDirPath(repoRoot, dir);
  if (!startDir || !fs.existsSync(startDir)) return [];

  const entries = [];
  const walk = (currentDir) => {
    if (entries.length >= maxEntries) return;
    let items;
    try {
      items = fs.readdirSync(currentDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }

    for (const item of items) {
      if (entries.length >= maxEntries) break;
      const fullPath = path.join(currentDir, item.name);
      const relPath = path.relative(repoRoot, fullPath).replace(/\\/g, '/');

      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name) || item.name.startsWith('tests_tmp_')) continue;
        walk(fullPath);
        continue;
      }

      if (isSensitivePath(relPath)) continue;
      if (glob && !matchesGlob(relPath, glob)) continue;

      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        const fd = fs.openSync(fullPath, 'r');
        let lineCount = 0;
        let isBin = false;
        try {
          const sample = Buffer.alloc(Math.min(stat.size, 1024));
          fs.readSync(fd, sample, 0, sample.length, 0);
          isBin = isBinaryBuffer(sample);
          if (!isBin && stat.size <= 1024 * 1024) {
            const fullBuf = stat.size <= sample.length ? sample : fs.readFileSync(fullPath);
            lineCount = countLinesInBuffer(fullBuf);
          }
        } finally {
          fs.closeSync(fd);
        }
        if (isBin) continue;

        entries.push({ path: relPath, bytes: stat.size, lines: lineCount });
      } catch {}
    }
  };

  walk(startDir);
  return entries;
}

export function formatRepoTree(repoRoot, options = {}) {
  const entries = listRepoFiles(repoRoot, options);
  if (entries.length === 0) return '(no matching codebase files)';
  return entries
    .map(e => `${e.path} (${e.lines}L, ${(e.bytes / 1024).toFixed(1)}KB)`)
    .join('\n');
}

/**
 * Reads a safe repo file or explicit line range with optional line numbers and continuation hint
 */
export function readRepoFile(repoRoot, relPath, options = {}) {
  const safe = resolveSafeRepoPath(repoRoot, relPath);
  if (!safe || !fs.existsSync(safe.absPath)) {
    return { ok: false, reason: 'missing_or_restricted_path' };
  }

  let stat;
  try {
    stat = fs.statSync(safe.absPath);
    if (!stat.isFile()) return { ok: false, reason: 'not_a_file' };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }

  let rawBuf;
  try {
    rawBuf = fs.readFileSync(safe.absPath);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }

  if (isBinaryBuffer(rawBuf)) {
    return { ok: false, reason: 'binary_file_blocked' };
  }

  const allLines = rawBuf.toString('utf-8').split(/\r?\n/);
  const totalLines = allLines.length;
  const startLine = Math.max(1, Number(options.startLine) || 1);
  const requestedEnd = options.endLine ? Math.min(totalLines, Math.max(startLine, Number(options.endLine))) : totalLines;
  const maxBytes = options.maxBytes || 32768;
  const lineNumbers = options.lineNumbers !== false;

  const outLines = [];
  let bytesUsed = 0;
  let actualEnd = startLine - 1;
  let truncatedByBudget = false;

  for (let i = startLine; i <= requestedEnd; i++) {
    const rawLine = allLines[i - 1];
    const formatted = lineNumbers ? `${i}: ${rawLine}` : rawLine;
    const lineBytes = Buffer.byteLength(formatted + '\n', 'utf-8');
    if (outLines.length > 0 && bytesUsed + lineBytes > maxBytes) {
      truncatedByBudget = true;
      break;
    }
    outLines.push(formatted);
    bytesUsed += lineBytes;
    actualEnd = i;
  }

  const hasMore = actualEnd < totalLines;
  const continuationHint = hasMore
    ? `Lines ${startLine}-${actualEnd} of ${totalLines}; next: start=${actualEnd + 1} end=${Math.min(totalLines, actualEnd + 300)}`
    : `Lines ${startLine}-${actualEnd} of ${totalLines} (EOF)`;

  return {
    ok: true,
    path: safe.relPath,
    startLine,
    endLine: actualEnd,
    totalLines,
    truncated: truncatedByBudget || actualEnd < requestedEnd,
    continuationHint,
    content: sanitizeSnippetSecrets(outLines.join('\n'))
  };
}

/**
 * Extracts a compact structural symbol outline (functions, classes, methods, exports) with line numbers
 */
export function outlineRepoFile(repoRoot, relPath) {
  const safe = resolveSafeRepoPath(repoRoot, relPath);
  if (!safe || !fs.existsSync(safe.absPath)) {
    return { ok: false, reason: 'missing_or_restricted_path' };
  }

  let rawBuf;
  try {
    rawBuf = fs.readFileSync(safe.absPath);
    if (isBinaryBuffer(rawBuf)) return { ok: false, reason: 'binary_file_blocked' };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }

  const lines = rawBuf.toString('utf-8').split(/\r?\n/);
  const symbols = [];
  const declPatterns = [
    /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/,
    /^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/,
    /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/,
    /^\s*(?:def|class)\s+([A-Za-z_][\w]*)/,
    /^\s*CREATE\s+(?:TABLE|INDEX|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w]*)/i,
    /^(#{1,3}\s+.+)$/
  ];

  const skipNames = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor']);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rx of declPatterns) {
      const m = line.match(rx);
      if (m) {
        const name = (m[1] || '').trim();
        if (!skipNames.has(name)) {
          symbols.push({ line: i + 1, signature: line.trim().slice(0, 120) });
        }
        break;
      }
    }
  }

  return { ok: true, path: safe.relPath, totalLines: lines.length, symbols };
}

/**
 * Pure-Node codebase grep supporting literal or regex matching across all readable text files
 */
export function searchRepoText(repoRoot, query, options = {}) {
  const term = String(query || '').trim();
  if (!term) return { ok: false, reason: 'empty_query', matches: [] };

  const {
    glob = '',
    isRegex = false,
    maxMatches = 30,
    contextLines = 1,
    maxFileBytes = 512 * 1024
  } = options;

  let matcher;
  if (isRegex) {
    try {
      matcher = new RegExp(term, 'i');
    } catch {
      return { ok: false, reason: 'invalid_regex', matches: [] };
    }
  }

  const files = listRepoFiles(repoRoot, { glob, maxEntries: 2000 });
  const matches = [];
  let truncated = false;

  for (const entry of files) {
    if (entry.bytes > maxFileBytes) continue;
    const fullPath = path.resolve(repoRoot, entry.path);
    let lines;
    try {
      lines = fs.readFileSync(fullPath, 'utf-8').split(/\r?\n/);
    } catch {
      continue;
    }

    for (let i = 0; i < lines.length; i++) {
      const hit = matcher ? matcher.test(lines[i]) : lines[i].includes(term);
      if (!hit) continue;

      const before = contextLines > 0
        ? lines.slice(Math.max(0, i - contextLines), i).map(l => sanitizeSnippetSecrets(l))
        : [];
      const after = contextLines > 0
        ? lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map(l => sanitizeSnippetSecrets(l))
        : [];

      matches.push({
        file: entry.path,
        lineNumber: i + 1,
        line: sanitizeSnippetSecrets(lines[i].trim()),
        before,
        after
      });

      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  return { ok: true, query: term, matches, totalReturned: matches.length, truncated };
}

/**
 * Bundles readable repository files cleanly up to maxBytes (ideal for Gemini Neon 1M --full-repo)
 */
export function packFullRepoForBudget(repoRoot, options = {}) {
  const { maxBytes = 140 * 1024, glob = '' } = options;
  const entries = listRepoFiles(repoRoot, { glob, maxEntries: 1000 });

  const priorityScore = (p) => {
    if (p === 'package.json' || p === 'ARCHITECTURE.md' || p === 'AGENTS.md') return 0;
    if (p.startsWith('src/')) return 1;
    if (p.startsWith('extension/')) return 2;
    if (p.startsWith('scripts/')) return 3;
    if (p.startsWith('tests/')) return 5;
    return 4;
  };
  entries.sort((a, b) => (priorityScore(a.path) - priorityScore(b.path)) || a.path.localeCompare(b.path));

  // Prepend compact repository index within <=20% of budget so models see every path up front
  const indexBudget = Math.min(Math.floor(maxBytes * 0.2), 20 * 1024);
  const indexLines = ['# Repository Index'];
  let indexBytes = Buffer.byteLength(indexLines[0] + '\n\n', 'utf-8');
  for (const e of entries) {
    const line = `- ${e.path} (${e.lines}L, ${e.bytes}B)`;
    const lb = Buffer.byteLength(line + '\n', 'utf-8');
    if (indexBytes + lb > indexBudget) {
      indexLines.push(`... (${entries.length - (indexLines.length - 1)} more files omitted from index)`);
      indexBytes += Buffer.byteLength(indexLines[indexLines.length - 1] + '\n', 'utf-8');
      break;
    }
    indexLines.push(line);
    indexBytes += lb;
  }

  const indexHeader = indexLines.join('\n');
  const files = [];
  const chunks = [indexHeader];
  let usedBytes = Buffer.byteLength(indexHeader + '\n\n', 'utf-8');

  for (const entry of entries) {
    if (usedBytes >= maxBytes) break;
    const remaining = maxBytes - usedBytes;
    if (remaining < 256) break;

    const read = readRepoFile(repoRoot, entry.path, { maxBytes: Math.min(remaining, 64 * 1024), lineNumbers: true });
    if (!read.ok) continue;

    const section = `=== FILE: ${read.path} (${read.continuationHint}) ===\n${read.content}`;
    const sectionBytes = Buffer.byteLength(section + '\n\n', 'utf-8');
    if (files.length > 0 && usedBytes + sectionBytes > maxBytes) continue;

    files.push(read.path);
    chunks.push(section);
    usedBytes += sectionBytes;
  }

  const bundle = chunks.join('\n\n');
  return {
    files,
    totalFiles: entries.length,
    usedBytes: Buffer.byteLength(bundle, 'utf-8'),
    bundle
  };
}
