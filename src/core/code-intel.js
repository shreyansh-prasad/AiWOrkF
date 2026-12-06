// Safe Code Intelligence via Git and Repository Scanning (Read-Only)
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Execute shell command safely with timeout
 * @param {string} command - Command to execute
 * @param {Object} options - Execution options
 * @returns {Object} { stdout, stderr, exitCode }
 */
function execSafe(command, options = {}) {
  try {
    const stdout = execSync(command, {
      encoding: 'utf-8',
      timeout: options.timeout || 10000,
      maxBuffer: 1024 * 1024, // 1MB
      cwd: options.cwd,
      windowsHide: true
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (error) {
    return {
      stdout: error.stdout || '',
      stderr: error.stderr || error.message,
      exitCode: error.status || 1
    };
  }
}

/**
 * Get git repository status
 * @param {string} repoPath - Path to repository
 * @returns {Object} Git status info
 */
export function getGitStatus(repoPath) {
  if (!existsSync(repoPath)) {
    throw new Error(`Repository path does not exist: ${repoPath}`);
  }

  const result = execSafe('git status --porcelain', { cwd: repoPath });
  
  if (result.exitCode !== 0) {
    return { error: result.stderr, files: [] };
  }

  const files = result.stdout
    .split('\n')
    .filter(line => line.trim())
    .map(line => {
      const status = line.substring(0, 2);
      const path = line.substring(3);
      return { status, path };
    });

  return { files };
}

/**
 * Get git diff for staged or unstaged changes
 * @param {string} repoPath - Repository path
 * @param {boolean} staged - Get staged changes (default: false)
 * @returns {string} Diff output
 */
export function getGitDiff(repoPath, staged = false) {
  if (!existsSync(repoPath)) {
    throw new Error(`Repository path does not exist: ${repoPath}`);
  }

  const command = staged ? 'git diff --staged' : 'git diff';
  const result = execSafe(command, { cwd: repoPath });

  return result.stdout;
}

/**
 * Search repository files using ripgrep
 * @param {string} repoPath - Repository path
 * @param {string} pattern - Search pattern (regex)
 * @param {Object} options - Search options
 * @returns {Array} Search results
 */
export function searchRepository(repoPath, pattern, options = {}) {
  if (!existsSync(repoPath)) {
    throw new Error(`Repository path does not exist: ${repoPath}`);
  }

  const {
    filePattern = '',
    maxResults = 50,
    contextLines = 2
  } = options;

  let command = `rg --json --context ${contextLines}`;
  
  if (filePattern) {
    command += ` --glob "${filePattern}"`;
  }

  command += ` "${pattern}"`;

  const result = execSafe(command, { cwd: repoPath, timeout: 15000 });

  if (result.exitCode !== 0 && result.exitCode !== 1) {
    // Exit code 1 means no matches found (not an error)
    return [];
  }

  // Parse ripgrep JSON output
  const matches = [];
  const lines = result.stdout.split('\n').filter(line => line.trim());

  for (const line of lines) {
    try {
      const json = JSON.parse(line);
      if (json.type === 'match') {
        matches.push({
          file: json.data.path.text,
          lineNumber: json.data.line_number,
          text: json.data.lines.text,
          match: json.data.submatches[0]?.match?.text
        });

        if (matches.length >= maxResults) break;
      }
    } catch {
      // Skip malformed JSON lines
    }
  }

  return matches;
}

/**
 * Get list of recently modified files in repository
 * @param {string} repoPath - Repository path
 * @param {number} limit - Max files to return
 * @returns {Array} Recently modified file paths
 */
export function getRecentFiles(repoPath, limit = 20) {
  if (!existsSync(repoPath)) {
    throw new Error(`Repository path does not exist: ${repoPath}`);
  }

  const result = execSafe(`git log --name-only --pretty=format: --since="7 days ago" | sort -u | head -n ${limit}`, {
    cwd: repoPath,
    timeout: 5000
  });

  if (result.exitCode !== 0) {
    return [];
  }

  return result.stdout
    .split('\n')
    .filter(line => line.trim())
    .slice(0, limit);
}

/**
 * Redact secrets from text content
 * @param {string} content - Content to redact
 * @returns {string} Redacted content
 */
export function redactSecrets(content) {
  if (!content) return content;

  // Redact common secret patterns
  const patterns = [
    // API keys and tokens
    { regex: /\b[a-zA-Z0-9_-]{32,}\b/g, replacement: '[REDACTED_TOKEN]' },
    // Bearer tokens
    { regex: /Bearer\s+[a-zA-Z0-9_.\-]+/gi, replacement: 'Bearer [REDACTED]' },
    // SSH private keys
    { regex: /-----BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY-----[\s\S]+?-----END\s+(?:RSA\s+)?PRIVATE\s+KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
    // Basic auth in URLs
    { regex: /(https?:\/\/)[^:]+:[^@]+@/g, replacement: '$1[REDACTED]:[REDACTED]@' },
    // Email addresses (optional, only in sensitive contexts)
    // { regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g, replacement: '[REDACTED_EMAIL]' }
  ];

  let redacted = content;
  for (const { regex, replacement } of patterns) {
    redacted = redacted.replace(regex, replacement);
  }

  return redacted;
}

export default {
  getGitStatus,
  getGitDiff,
  searchRepository,
  getRecentFiles,
  redactSecrets
};
