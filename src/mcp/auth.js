// Token Authentication Middleware for Remote MCP
import { createHash } from 'node:crypto';

/**
 * Generate a secure random token
 * @returns {string} Random token
 */
export function generateToken() {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(randomBytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Hash token for secure storage comparison
 * @param {string} token - Token to hash
 * @returns {string} SHA-256 hash
 */
export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Extract token from request
 * Supports: Authorization header, query param, URL path segment
 * @param {Object} req - HTTP request object
 * @returns {string|null} Extracted token
 */
export function extractToken(req) {
  // Method 1: Authorization: Bearer <token>
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1];
  }

  // Method 2: Query parameter ?token=<token>
  const url = new URL(req.url, `http://${req.headers.host}`);
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken;

  // Method 3: Path segment /mcp/<token>
  const pathMatch = req.url.match(/^\/mcp\/([a-f0-9]{64})/);
  if (pathMatch) return pathMatch[1];

  return null;
}

/**
 * Create authentication middleware
 * @param {string} validTokenHash - SHA-256 hash of valid token
 * @returns {Function} Middleware function
 */
export function createAuthMiddleware(validTokenHash) {
  return (req, res, next) => {
    const token = extractToken(req);
    
    if (!token) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Unauthorized: Missing authentication token'
        }
      }));
      return;
    }

    const providedHash = hashToken(token);
    if (providedHash !== validTokenHash) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32002,
          message: 'Forbidden: Invalid authentication token'
        }
      }));
      return;
    }

    next();
  };
}

/**
 * Rate limiter using token bucket algorithm
 */
export class RateLimiter {
  constructor(maxRequests = 60, windowMs = 60000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.clients = new Map();
  }

  /**
   * Check if request is allowed
   * @param {string} clientId - Client identifier (IP or token hash)
   * @returns {boolean} Whether request is allowed
   */
  check(clientId) {
    const now = Date.now();
    const client = this.clients.get(clientId) || { count: 0, resetTime: now + this.windowMs };

    if (now > client.resetTime) {
      client.count = 0;
      client.resetTime = now + this.windowMs;
    }

    if (client.count >= this.maxRequests) {
      return false;
    }

    client.count++;
    this.clients.set(clientId, client);
    return true;
  }

  /**
   * Create rate limiting middleware
   */
  middleware() {
    return (req, res, next) => {
      const clientId = req.socket.remoteAddress || 'unknown';
      
      if (!this.check(clientId)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: {
            code: -32003,
            message: 'Too many requests. Please try again later.'
          }
        }));
        return;
      }

      next();
    };
  }
}

export default {
  generateToken,
  hashToken,
  extractToken,
  createAuthMiddleware,
  RateLimiter
};
