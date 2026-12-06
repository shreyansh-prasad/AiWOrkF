import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Calculates SHA-256 hash of string content
 * @param {string} content
 * @returns {string} 64-char hex hash
 */
export function hashContent(content) {
  return crypto.createHash('sha256').update(content || '').digest('hex');
}

/**
 * Writes a file atomically using a temporary swap file and atomic rename
 * @param {string} targetPath - Destination file path
 * @param {string} content - File content
 * @returns {{success: boolean, filePath: string, sha256: string, bytesWritten: number}}
 */
export function atomicWriteFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tmpPath = `${targetPath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');

  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    // Fallback for Windows cross-device or permission race
    try {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      fs.renameSync(tmpPath, targetPath);
    } catch (e) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      throw e;
    }
  }

  const sha256 = hashContent(content);
  const bytesWritten = Buffer.byteLength(content, 'utf-8');

  return {
    success: true,
    filePath: targetPath,
    sha256,
    bytesWritten
  };
}

/**
 * Verifies file on disk against expected SHA-256 hash to detect drift
 * @param {string} filePath - Path to check
 * @param {string} expectedSha256 - Expected 64-char hash
 * @returns {{match: boolean, actualHash?: string, expectedHash: string, error?: string}}
 */
export function verifyFileHash(filePath, expectedSha256) {
  if (!fs.existsSync(filePath)) {
    return {
      match: false,
      expectedHash: expectedSha256,
      error: 'File does not exist on disk'
    };
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const actualHash = hashContent(content);

  return {
    match: actualHash.toLowerCase() === (expectedSha256 || '').toLowerCase(),
    actualHash,
    expectedHash: expectedSha256
  };
}

/**
 * Sweeps directory for stale .tmp files older than maxAgeMs
 * @param {string} dir - Directory to sweep
 * @param {number} [maxAgeMs=300000] - Max age in ms (default 5 minutes)
 * @returns {number} Deleted file count
 */
export function cleanupTempArtifacts(dir, maxAgeMs = 300000) {
  if (!fs.existsSync(dir)) return 0;
  let deletedCount = 0;
  const now = Date.now();

  function scan(currentDir) {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        scan(fullPath);
      } else if (entry.isFile() && (entry.name.endsWith('.tmp') || entry.name.includes('.tmp.'))) {
        try {
          const stat = fs.statSync(fullPath);
          if (now - stat.mtimeMs >= maxAgeMs) {
            fs.unlinkSync(fullPath);
            deletedCount++;
          }
        } catch {}
      }
    }
  }

  scan(dir);
  return deletedCount;
}
