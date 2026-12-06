// Senior Engineering Rigor: Scope Sentry & Blast-Radius Audit
// Enforces path allowlists, file-count ceilings, and LOC budgets

export class ScopeViolationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScopeViolationError';
  }
}

export class BlastRadiusExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlastRadiusExceededError';
  }
}

/**
 * Simple glob matcher for path allowlists without external dependency
 * Supports '*', '**', and exact paths
 * @param {string} path - Target relative file path
 * @param {string} pattern - Glob pattern
 * @returns {boolean}
 */
export function matchGlob(path, pattern) {
  const normPath = path.replace(/\\/g, '/').replace(/^\.\//, '');
  const normPat = pattern.replace(/\\/g, '/').replace(/^\.\//, '');

  if (normPat === normPath) return true;

  // Handle **/ matching zero or more directories
  let regexStr = normPat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape regex special chars
    .replace(/\/\*\*\//g, '(?:/|/.+/)')   // /**/ matches / or /sub/
    .replace(/\*\*\//g, '(?:|.+/)')       // **/ at start matches empty or sub/
    .replace(/\/\*\*/g, '(?:/.*)?')       // /** at end matches empty or /anything
    .replace(/\*/g, '[^/]*');             // Single * matches within path segment

  const regex = new RegExp(`^${regexStr}$`);
  return regex.test(normPath);
}

/**
 * Validates that touched files conform to the slice's allowlist and blast limits
 * @param {Object} params
 * @param {Array<string>} params.touchedFiles - Files touched in this slice
 * @param {Array<string>} params.pathAllowlist - Allowed glob patterns
 * @param {number} [params.maxFiles=8] - Maximum allowable file count
 * @param {number} [params.maxLoc=300] - Maximum allowable changed lines
 * @param {number} [params.changedLoc=0] - Total changed lines of code
 * @returns {Object} { allowed: true, touchedCount: number, changedLoc: number }
 */
export function validateScope(params) {
  const {
    touchedFiles = [],
    pathAllowlist = [],
    maxFiles = 8,
    maxLoc = 300,
    changedLoc = 0
  } = params;

  // 1. Blast Radius: File count check
  if (touchedFiles.length > maxFiles) {
    throw new BlastRadiusExceededError(
      `Slice touched ${touchedFiles.length} files, exceeding max blast limit of ${maxFiles} files.`
    );
  }

  // 2. Blast Radius: Changed LOC check
  if (changedLoc > maxLoc) {
    throw new BlastRadiusExceededError(
      `Slice changed ${changedLoc} LOC, exceeding max blast limit of ${maxLoc} LOC.`
    );
  }

  // 3. Scope Sentry: Path allowlist enforcement
  if (Array.isArray(pathAllowlist) && pathAllowlist.length > 0) {
    const unauthorized = [];

    for (const file of touchedFiles) {
      const isAllowed = pathAllowlist.some(pattern => matchGlob(file, pattern));
      if (!isAllowed) {
        unauthorized.push(file);
      }
    }

    if (unauthorized.length > 0) {
      throw new ScopeViolationError(
        `Scope violation: The following files are outside the slice's path allowlist:\n${unauthorized.map(f => `  - ${f}`).join('\n')}`
      );
    }
  }

  return {
    allowed: true,
    touchedCount: touchedFiles.length,
    changedLoc
  };
}

export default {
  validateScope,
  matchGlob,
  ScopeViolationError,
  BlastRadiusExceededError
};
