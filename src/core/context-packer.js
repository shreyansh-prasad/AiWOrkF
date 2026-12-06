import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_MAX_FILES = 4;
const DEFAULT_MAX_TOTAL_BYTES = 8192; // 8KB (~2000 tokens)

/**
 * Computes SHA-256 hash of string content
 * @param {string} content - Raw content
 * @returns {string} 64-char hex hash
 */
export function computeSha256(content) {
  return crypto.createHash('sha256').update(content || '').digest('hex');
}

/**
 * Knapsack allocator: packs relevant files into a strict token & byte budget
 * @param {Array<string>} filePaths - Relative or absolute paths to target files
 * @param {Object} options
 * @param {number} [options.maxFiles=4] - Max files to pack
 * @param {number} [options.maxBytes=8192] - Max total bytes allowed
 * @param {string} [options.rootDir=process.cwd()] - Working directory
 * @returns {Array<{path: string, content: string, sha256: string, byteSize: number, truncated: boolean}>}
 */
export function packContextFiles(filePaths, options = {}) {
  const maxFiles = options.maxFiles || DEFAULT_MAX_FILES;
  const maxBytes = options.maxBytes || DEFAULT_MAX_TOTAL_BYTES;
  const rootDir = options.rootDir || process.cwd();

  const packed = [];
  let currentBytes = 0;

  for (const relPath of filePaths) {
    if (packed.length >= maxFiles) break;

    const fullPath = path.isAbsolute(relPath) ? relPath : path.resolve(rootDir, relPath);
    if (!fs.existsSync(fullPath)) continue;

    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) continue;

    const rawContent = fs.readFileSync(fullPath, 'utf-8');
    const contentBytes = Buffer.byteLength(rawContent, 'utf-8');

    // Check remaining budget
    const remainingBudget = maxBytes - currentBytes;
    if (remainingBudget <= 100) break; // Not enough room for useful context

    let contentToPack = rawContent;
    let isTruncated = false;

    if (contentBytes > remainingBudget) {
      // Truncate to fit remaining budget safely at a newline boundary
      const truncatedBuffer = Buffer.from(rawContent, 'utf-8').subarray(0, remainingBudget - 120);
      let truncatedStr = truncatedBuffer.toString('utf-8');
      const lastNewline = truncatedStr.lastIndexOf('\n');
      if (lastNewline > 0) {
        truncatedStr = truncatedStr.slice(0, lastNewline);
      }
      contentToPack = `${truncatedStr}\n\n// ... [TRUNCATED BY CONTEXT KNAPSACK TO PRESERVE TOKEN BUDGET]`;
      isTruncated = true;
    }

    const byteSize = Buffer.byteLength(contentToPack, 'utf-8');
    currentBytes += byteSize;

    // Use normalized relative path
    const normalizedPath = path.isAbsolute(relPath) ? path.relative(rootDir, relPath).replace(/\\/g, '/') : relPath.replace(/\\/g, '/');

    packed.push({
      path: normalizedPath,
      content: contentToPack,
      sha256: computeSha256(rawContent),
      byteSize,
      truncated: isTruncated
    });
  }

  return packed;
}

/**
 * Extracts a specific function, arrow constant, class, or class method block using balanced brace scanning
 * @param {string} content - Full file text
 * @param {string} symbolName - Function, class, or method name to extract
 * @returns {string|null} Extracted slice or null
 */
export function extractSymbolSlice(content, symbolName) {
  if (!content || !symbolName) return null;

  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lines = content.split(/\r?\n/);
  const declRegex = new RegExp(
    `^\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function\\*?\\s+${escaped}\\b|class\\s+${escaped}\\b|(?:const|let|var)\\s+${escaped}\\s*=|${escaped}\\s*\\([^)]*\\)\\s*\\{)`
  );

  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (declRegex.test(lines[i])) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) return null;

  let depth = 0;
  let seenOpenBrace = false;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escapedChar = false;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (escapedChar) { escapedChar = false; continue; }
      if (ch === '\\') { escapedChar = true; continue; }

      if (!inDouble && !inTemplate && ch === '\'') { inSingle = !inSingle; continue; }
      if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
      if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue; }
      if (inSingle || inDouble || inTemplate) continue;

      if (ch === '/' && line[j + 1] === '/') break;
      if (ch === '{') { depth++; seenOpenBrace = true; }
      if (ch === '}' && seenOpenBrace) {
        depth--;
        if (depth === 0) {
          return lines.slice(startIdx, i + 1).join('\n');
        }
      }
    }
    // Single-line const/arrow without braces
    if (!seenOpenBrace && /;\s*$/.test(line)) {
      return lines.slice(startIdx, i + 1).join('\n');
    }
  }

  return lines.slice(startIdx, Math.min(lines.length, startIdx + 120)).join('\n');
}
