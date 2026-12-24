// Failure text normalization, secret scrubbing, signature extraction, git remote tagging, and fix linking.
// Portions adapted from AshNicolus/mimir (MIT License, Copyright (c) AshNicolus).
import fs from 'node:fs';
import path from 'node:path';

const EXIT_LINE_RE = /^\s*Exit code \d+\s*$/i;
const ERROR_WORDS_RE = /error|fail|denied|not found|no such|refused|permission|traceback|invalid|cannot|can't|unable|fatal|timed out|timeout|unknown|missing|exception|not recognized|verification|forbidden|unauthori|conflict|rejected|doesn't want|not allowed|blocked|assert|not ok\b|ts\d{4}|npm err!/i;
const ERROR_SHAPE_RE = /<tool_use_error>|denied|doesn't want to proceed|^traceback|^(?:e\s+)?\w*(?:error|exception)\b|^[\w.()\\/-]+(?::\w+)*(?::<?\d*>?)?:\s|^fatal\b|failed\.?$|failed because|"message":|^found \d+ error|command not found|not recognized as an internal|commandnotfoundexception|error\s+ts\d{4}:|^npm err!|^not ok\s+\d+|assertionerror/i;
const HARNESS_FILE_ERR_RE = /\b(file has not been read yet|string to replace not found|old_string not found|no changes to make)\b/i;

const SECRET_RULES = [
  // Authorization headers & bearer/basic tokens
  [/\b(bearer|basic|token)\s+[\w.~+/=-]{8,}/gi, '$1 ***'],
  // URL user:pass@host
  [/(https?:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1***@'],
  // Sensitive query parameters (?token=..., &api_key=..., etc.)
  [/([?&](?:access_?token|refresh_?token|id_?token|api[_-]?key|token|key|secret|password|passwd|sig|signature)=)[^&#\s"'\\]+/gi, '$1***'],
  // Escaped JSON key/value (\"apiKey\":\"...\")
  [/(\\"[\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|session[_-]?key)[\w-]*\\"\s*:\s*\\")([^"\\]+)(\\")/gi, '$1***$3'],
  // Standard JSON key/value ("apiKey": "...")
  [/("[\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|session[_-]?key)[\w-]*"\s*:\s*")([^"]+)(")/gi, '$1***$3'],
  // Well-known cookies & assignments (__Secure-1PSID=..., sessionKey=..., password=...)
  [/((?:__Secure-[\w-]+|__Host-[\w-]+|sessionKey|SID|HSID|SSID|SAPISID|APISID|[\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\w-]*)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&#]+)/gi, '$1***'],
  // Bare JWTs (eyJ... . eyJ... . sig)
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '***'],
  // Known provider API key prefixes
  [/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abpr]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35})\b/g, '***']
];

const ERROR_CODE_PRESERVE_RE = /^(?:econnrefused|econnreset|enoent|eacces|eaddrinuse|eperm|etimedout|epipe|eexist|eisdir|enotdir|ts\d{4}|sqlite_[a-z0-9_]+|err_[a-z0-9_]+|400|401|403|404|408|409|422|429|500|502|503|504)$/i;
const remoteCache = new Map();

/**
 * Redacts common secret shapes across headers, JSON (normal & escaped), URLs, cookies, JWTs, and key prefixes.
 */
export function scrub(text = '') {
  let out = String(text ?? '');
  if (!out) return '';
  for (const [pattern, replacement] of SECRET_RULES) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Extracts the most informative error line (max 200 chars).
 * Handles Windows cmd, PowerShell, TypeScript, npm ERR!, Node TAP, and Python tracebacks.
 * When alwaysFallback=true (used for verifier failures), never returns null on non-empty output.
 */
export function errorLine(output = '', { alwaysFallback = true, maxChars = 200 } = {}) {
  const lines = String(output ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !EXIT_LINE_RE.test(l));

  if (lines.length === 0) return null;

  const hits = lines.filter(l => ERROR_WORDS_RE.test(l) && ERROR_SHAPE_RE.test(l));
  if (hits.length > 0) {
    let chosen = hits[0];
    if (/^traceback\b/i.test(chosen)) {
      chosen = lines[lines.length - 1];
    }
    return scrub(chosen).slice(0, maxChars);
  }

  if (!alwaysFallback) return null;
  const fallback = lines[lines.length - 1];
  return scrub(fallback).slice(0, maxChars);
}

/**
 * Strict classifier for transcript/backfill tool results: skips empty grep exits and harness file noise.
 */
export function isRealToolError(output = '') {
  const raw = String(output ?? '').trim();
  if (!raw || HARNESS_FILE_ERR_RE.test(raw)) return false;
  return errorLine(raw, { alwaysFallback: false }) !== null;
}

function maskVolatileErrorText(rawError = '') {
  const scrubbed = scrub(rawError).toLowerCase();
  const masked = scrubbed
    // UUIDs
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<id>')
    // Windows absolute paths (both backslash and forward slash)
    .replace(/\b[a-z]:[\\/][^\s'"`,;()[\]]+/g, '<path>')
    // POSIX temp/home/opt/var paths
    .replace(/\/(?:private\/)?(?:tmp|var|users|home|opt)\/[^\s'"`,;()[\]]+/g, '<path>')
    // Long hex digests (>=7 chars)
    .replace(/\b[0-9a-f]{7,40}\b/g, '<hex>');

  // Mask standalone volatile numbers while keeping HTTP statuses & TS/errno codes intact
  return masked
    .replace(/\b([a-z0-9_]+)\b/g, (tok) => {
      if (ERROR_CODE_PRESERVE_RE.test(tok)) return tok;
      if (/^\d+$/.test(tok)) return '<n>';
      return tok;
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

/**
 * Produces a stable failure signature { head, errorPattern, key } for exact repeat detection.
 */
export function failureSignature(tool = 'Bash', command = '', error = '') {
  const normTool = String(tool || 'Bash').trim() || 'Bash';
  let rest = String(command || '').trim();
  if (normTool.toLowerCase() === 'bash' || normTool.toLowerCase() === 'shell') {
    rest = rest.replace(/^(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*)+/i, '');
  }
  const headTokens = rest
    .split(/\s+/)
    .filter(tok => tok && !tok.startsWith('-') && !tok.includes('='))
    .slice(0, 2);
  const head = headTokens.length > 0 ? `${normTool} ${headTokens.join(' ')}` : normTool;
  const errorPattern = maskVolatileErrorText(error);
  const key = `${head.toLowerCase()}|${errorPattern}`;
  return { head, errorPattern, key };
}

/**
 * Normalizes a git remote URL to lowercase "host/path" with credentials and .git stripped.
 * Returns null for local filesystem paths.
 */
export function normalizeGitRemote(url = '') {
  const trimmed = String(url || '').trim();
  if (!trimmed) return null;
  let match = null;
  if (trimmed.includes('://')) {
    match = trimmed.match(/^[\w.+-]+:\/\/(?:[^@/]*@)?([^/:@]+)(?::\d+)?\/(.+)$/);
  } else {
    match = trimmed.match(/^(?:[^@/:]+@)?([^/:@]{2,}):(?!\\)(.+)$/);
  }
  if (!match) return null;
  const cleanedPath = match[2].trim().replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!cleanedPath) return null;
  return `${match[1].toLowerCase()}/${cleanedPath.toLowerCase()}`;
}

function findGitConfig(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(current, '.git');
    try {
      if (fs.existsSync(dotGit)) {
        const stat = fs.statSync(dotGit);
        if (stat.isDirectory()) return path.join(dotGit, 'config');
        if (stat.isFile()) {
          const raw = fs.readFileSync(dotGit, 'utf-8').trim();
          const m = raw.match(/^gitdir:\s*(.+)$/i);
          if (!m) return null;
          let gitDir = path.resolve(current, m[1].trim());
          const commonDirFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commonDirFile)) {
            gitDir = path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf-8').trim());
          }
          return path.join(gitDir, 'config');
        }
      }
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Reads .git/config directly (no git subprocess) to return normalized "host/path", or null if not in a git repo.
 */
export function projectOf(cwd) {
  if (!cwd) return null;
  const resolved = path.resolve(String(cwd));
  if (remoteCache.has(resolved)) return remoteCache.get(resolved);
  let remote = null;
  try {
    const configPath = findGitConfig(resolved);
    if (configPath && fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf-8');
      const remotes = {};
      const re = /^\s*\[remote\s+"([^"]+)"\]\s*\r?\n((?:(?!\[)[^\r\n]*\r?\n?)*)/gm;
      let m;
      while ((m = re.exec(content)) !== null) {
        const urlMatch = m[2].match(/^\s*url\s*=\s*(\S+)/m);
        if (urlMatch) remotes[m[1]] = urlMatch[1];
      }
      const chosen = remotes.origin || Object.values(remotes)[0] || null;
      remote = chosen ? normalizeGitRemote(chosen) : null;
    }
  } catch {}
  if (remoteCache.size > 256) remoteCache.clear();
  remoteCache.set(resolved, remote);
  return remote;
}

function lastPathSegment(word = '') {
  return String(word || '').replace(/^=+|[/;&|()]+$/g, '').replace(/^[/;&|()]+/, '').split(/[\\/]/).pop() || '';
}

/**
 * Heuristic from Mimir: returns true only when nextCmd succeeded, shares the same tool,
 * shares >1/3 of tokens with prevCmd, and dropped a non-numeric word named in prevError.
 */
export function isFixAfter(prevCmd = '', prevError = '', nextCmd = '', nextSucceeded = false) {
  if (!nextSucceeded) return false;
  const p = String(prevCmd || '').trim();
  const n = String(nextCmd || '').trim();
  if (!p || !n || p === n) return false;

  const splitTool = (s) => {
    const idx = s.indexOf(': ');
    return idx > 0 ? [s.slice(0, idx), s.slice(idx + 2)] : ['', s];
  };
  const [toolA, bodyA] = splitTool(p);
  const [toolB, bodyB] = splitTool(n);
  if (toolA && toolB && toolA.toLowerCase() !== toolB.toLowerCase()) return false;

  const setA = new Set(bodyA.split(/\s+/).filter(Boolean));
  const setB = new Set(bodyB.split(/\s+/).filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return false;

  const named = new Set(
    String(prevError || '')
      .split(/[\s:'"`]+/)
      .map(lastPathSegment)
      .filter(Boolean)
      .map(w => w.toLowerCase())
  );

  let droppedNamed = false;
  for (const w of setA) {
    if (setB.has(w)) continue;
    const base = lastPathSegment(w).toLowerCase();
    if (base && !/^\d+$/.test(base) && named.has(base)) {
      droppedNamed = true;
      break;
    }
  }
  if (!droppedNamed) return false;

  let shared = 0;
  for (const w of setA) {
    if (setB.has(w)) shared++;
  }
  const union = setA.size + setB.size - shared;
  return union > 0 && 3 * shared > union;
}

export default {
  scrub,
  errorLine,
  isRealToolError,
  failureSignature,
  normalizeGitRemote,
  projectOf,
  isFixAfter
};
