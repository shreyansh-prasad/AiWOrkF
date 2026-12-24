// Remote Streamable HTTP MCP Server for Claude Web Free
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import { createAuthMiddleware, RateLimiter, extractToken, hashToken } from './auth.js';
import { getRemoteToolsList, executeRemoteTool } from './rbac-filter.js';
import { initDatabase, getDatabase } from '../storage/db.js';
import { createConsultation, listPendingConsultations, claimConsultation, submitConsultationResponse, releaseConsultation, failConsultation, onConsultationCreated, onConsultationCompleted, setProviderLaneState, setProviderQuota, getProviderLaneStates } from '../core/state-machines.js';
import { routeEffort, routeNeonEffort } from '../core/effort-router.js';
import { selectQuotaAwarePlan, normalizeClaudeQuota, normalizeGeminiQuota } from '../core/quota-router.js';
import { resolveCliProvider } from '../cli/supervisor.js';
import { extractClarificationRequest, resolveCodeQuestions } from '../core/clarification.js';
import { formatRepoTree } from '../core/repo-explorer.js';
import { compileClarificationReply, injectInteractiveBridgeHint, lintPeerPrompt } from '../core/prompt-compiler.js';
import { getActiveThread, getRecentActiveThread, recordThreadTurn, retireThread, decideChatLifecycle } from '../storage/threads.js';
import { bindProjectChatHead } from '../storage/project-lineage.js';
import { classifyProviderErrorText, computeRequestSignature, FailureCircuitBreaker } from '../core/circuit-breaker.js';
import { formatProviderHealthAlert, isTurn1NegationResponse } from '../core/dialogue.js';
import { discoverProjects, createInboundHandoff, listInboundHandoffs, DEFAULT_PROJECTS_ROOT } from '../core/reverse-handoff.js';
import {
  normalizeClaudeConversation,
  buildGeminiContinuityPrompt,
  buildClaudeResumePayload,
  compileClaudeConversationFast,
  mergePrecompiledWithDelta,
  computeConversationFingerprint,
  auditHandoffFidelity
} from '../core/claude-continuity.js';
import { WebSocketHub } from './ws-hub.js';

let extensionNeedsReload = false;
const recentExtensionTraces = [];

// Query deduplication cache to prevent re-prompting same questions (5-min TTL)
export const recentQueryCache = new Map();
export const RECENT_QUERY_TTL_MS = 5 * 60 * 1000;

export function clearRecentQueryCache() {
  recentQueryCache.clear();
}

export function computeQueryHash(question, provider, mode) {
  const normQ = String(question || '').trim().replace(/\s+/g, ' ');
  const normP = String(provider || 'claude').toLowerCase();
  const normM = String(mode || 'analysis').toLowerCase();
  return crypto.createHash('sha256').update(`${normQ}::${normP}::${normM}`).digest('hex');
}

/**
 * Remote MCP Server with HTTP/SSE transport
 * Implements Streamable HTTP MCP protocol compatible with Claude Web Free Connectors
 */
export class RemoteMCPServer {
  static activeServer = null;

  constructor(config = {}) {
    this.port = config.port || 4100;
    this.host = config.host || '127.0.0.1';
    this.tokenHash = config.tokenHash;
    this.projectsRoot = config.projectsRoot || DEFAULT_PROJECTS_ROOT;
    this.server = null;
    this.rateLimiter = new RateLimiter(60, 60000); // 60 requests per minute
    this.wsHub = new WebSocketHub();
    this.unsubscribeConsultation = null;
    // In-flight dedup: prevents duplicate consultations for concurrent identical requests
    this.inFlightRequests = new Map();
    // Three-layer circuit breaker + per-session serialization mutex
    this.circuitBreaker = config.circuitBreaker || new FailureCircuitBreaker(config.breakerOptions || {});
    this.sessionLocks = new Map();
    this.pendingDraftResolvers = new Map();
    this.compileContinuityWithGemini = config.compileContinuityWithGemini || null;
    this.continuityCache = new Map();
    this.precompileInFlight = new Map();
  }

  async compileWithGeminiForContinuity({ normalized, effort, authorization }) {
    const geminiPrompt = buildGeminiContinuityPrompt(normalized);
    const resolvedEffort = effort || (geminiPrompt.length > 24000 ? 'high' : 'medium');

    let askJson = null;
    if (typeof this.compileContinuityWithGemini === 'function') {
      askJson = await this.compileContinuityWithGemini({
        prompt: geminiPrompt,
        effort: resolvedEffort,
        conversation: normalized
      });
    } else {
      const headers = { 'Content-Type': 'application/json' };
      if (authorization) headers.Authorization = authorization;
      const askRes = await fetch(`http://${this.host}:${this.port}/api/ask`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: 'gemini',
          question: geminiPrompt,
          ephemeral: true,
          persist: false,
          forceNewChat: true,
          noBridge: true,
          allowVerbatim: true,
          effort: resolvedEffort,
          mode: 'analysis',
          estimatedTokens: Math.ceil(geminiPrompt.length / 4)
        })
      });
      askJson = await askRes.json().catch(() => null);
    }

    const compiledSummary = String(askJson?.responseText || '').trim();
    if (!askJson?.success || !compiledSummary) {
      return { ok: false, error: askJson?.error || 'Gemini could not compile the continuation summary.', inputChars: geminiPrompt.length, effort: resolvedEffort };
    }
    if (classifyProviderErrorText(compiledSummary).isError || isTurn1NegationResponse(compiledSummary)) {
      return { ok: false, error: `Gemini returned an invalid summary: ${compiledSummary.slice(0, 140)}`, inputChars: geminiPrompt.length, effort: resolvedEffort };
    }

    const cacheKey = normalized.chatUrl || normalized.title;
    if (cacheKey) {
      this.continuityCache.set(cacheKey, {
        compiledSummary,
        throughTurnCount: normalized.turns.length,
        fingerprint: computeConversationFingerprint(normalized),
        updatedAt: Date.now()
      });
    }

    return { ok: true, compiledSummary, inputChars: geminiPrompt.length, effort: resolvedEffort };
  }

  resolveDraftRequest(payload = {}) {
    const reqId = payload?.requestId;
    if (!reqId || !this.pendingDraftResolvers.has(reqId)) return false;
    const entry = this.pendingDraftResolvers.get(reqId);
    this.pendingDraftResolvers.delete(reqId);
    clearTimeout(entry.timer);
    entry.resolve(payload);
    return true;
  }

  async acquireSessionLock(lockKey, timeoutMs = 120000) {
    if (!lockKey) return () => {};
    const prev = this.sessionLocks.get(lockKey) || Promise.resolve();
    let releaseCurrent;
    const current = new Promise((res) => { releaseCurrent = res; });
    const chained = prev.then(() => current, () => current);
    this.sessionLocks.set(lockKey, chained);
    if (timeoutMs > 0) {
      let timer;
      await Promise.race([
        prev.catch(() => {}),
        new Promise((r) => { timer = setTimeout(r, timeoutMs); })
      ]);
      clearTimeout(timer);
    } else {
      await prev.catch(() => {});
    }
    return () => {
      releaseCurrent();
      if (this.sessionLocks.get(lockKey) === chained) {
        this.sessionLocks.delete(lockKey);
      }
    };
  }

  /**
   * Simple middleware runner
   */
  runMiddleware(middlewares, req, res, finalHandler) {
    let index = 0;

    const next = () => {
      if (index >= middlewares.length) {
        finalHandler(req, res);
        return;
      }

      const middleware = middlewares[index++];
      middleware(req, res, next);
    };

    next();
  }

  /**
   * Handle MCP protocol requests
   */
  async handleMCPRequest(req, res) {
    // Handle GET requests (healthcheck / browser probe)
    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      });
      res.end(JSON.stringify({
        status: 'ok',
        name: 'ai-brain-remote',
        version: '0.1.0',
        protocolVersion: '2024-11-05'
      }));
      return;
    }

    // Only accept POST requests for JSON-RPC
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Method not allowed. Use POST.' }
      }));
      return;
    }

    // Read request body
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', async () => {
      try {
        const request = JSON.parse(body);

        // Allow initialize and ping without auth so MCP handshake / probes pass cleanly
        const isOpenMethod = request.method === 'initialize' || request.method === 'ping';

        if (this.tokenHash && !isOpenMethod) {
          const token = extractToken(req);
          if (!token || hashToken(token) !== this.tokenHash) {
            res.writeHead(401, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Headers': 'Content-Type, Authorization'
            });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: request.id || null,
              error: {
                code: -32001,
                message: 'Unauthorized: Missing or invalid authentication token'
              }
            }));
            return;
          }
        }

        const response = await this.processRequest(request);
        
        res.writeHead(200, { 
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization'
        });
        res.end(JSON.stringify(response));
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: {
            code: -32700,
            message: 'Parse error: ' + error.message
          }
        }));
      }
    });
  }

  /**
   * Handle CORS preflight
   */
  handleOptions(req, res) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
  }

  /**
   * Process MCP JSON-RPC request
   */
  async processRequest(request) {
    const { method, params, id } = request;

    try {
      let result;

      switch (method) {
        case 'initialize':
          result = await this.handleInitialize(params);
          break;

        case 'tools/list':
          result = await this.handleToolsList();
          break;

        case 'tools/call':
          result = await this.handleToolCall(params);
          break;

        default:
          throw { code: -32601, message: `Method not found: ${method}` };
      }

      return {
        jsonrpc: '2.0',
        id,
        result
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: error.code || -32603,
          message: error.message || 'Internal error'
        }
      };
    }
  }

  async handleInitialize(params) {
    return {
      protocolVersion: '2024-11-05',
      serverInfo: {
        name: 'ai-brain-remote',
        version: '0.1.0'
      },
      capabilities: {
        tools: {}
      }
    };
  }

  async handleToolsList() {
    return {
      tools: getRemoteToolsList()
    };
  }

  async handleToolCall(params) {
    const { name, arguments: args } = params;
    return await executeRemoteTool(name, args);
  }

  /**
   * REST API handler for Chrome Extension and automation bridges
   */
  async handleApiRequest(req, res, urlPath) {
    const sendJson = (statusCode, data) => {
      res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      });
      res.end(JSON.stringify(data));
    };

    try {
      if (req.method === 'GET' && urlPath === '/api/pending') {
        const reqUrl = new URL(req.url || '/api/pending', `http://${req.headers.host || '127.0.0.1'}`);
        const filterProvider = reqUrl.searchParams.get('provider');
        const pending = listPendingConsultations(1, filterProvider || null);
        if (!pending || pending.length === 0) {
          sendJson(200, { pending: false, consultation: null });
          return;
        }
        const db = getDatabase();
        const full = db.prepare('SELECT * FROM consultations WHERE id = ?').get(pending[0].id);
        sendJson(200, {
          pending: true,
          consultation: this.formatConsultationForDispatch(full)
        });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/projects') {
        const reqUrl = new URL(req.url || '/api/projects', `http://${req.headers.host || '127.0.0.1'}`);
        const rootOverride = reqUrl.searchParams.get('projectsRoot') || this.projectsRoot;
        const projects = discoverProjects({ projectsRoot: rootOverride });
        sendJson(200, { ok: true, projectsRoot: rootOverride, projects });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/handoffs') {
        const reqUrl = new URL(req.url || '/api/handoffs', `http://${req.headers.host || '127.0.0.1'}`);
        const workspace = reqUrl.searchParams.get('workspace') || null;
        const status = reqUrl.searchParams.get('status') || null;
        const handoffs = listInboundHandoffs({ workspaceRoot: workspace, status });
        sendJson(200, { ok: true, handoffs });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/quota') {
        sendJson(200, { ok: true, lanes: getProviderLaneStates() });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/reload-check') {
        const reload = extensionNeedsReload;
        extensionNeedsReload = false;
        sendJson(200, { reload });
        return;
      }

      if (req.method === 'GET' && urlPath === '/api/traces') {
        sendJson(200, { ok: true, traces: recentExtensionTraces.slice(-50) });
        return;
      }

      if (req.method === 'POST' && urlPath === '/api/trigger-reload') {
        extensionNeedsReload = true;
        sendJson(200, { success: true, message: 'Extension reload signal queued' });
        return;
      }

      if (req.method === 'GET' && (urlPath === '/api/status' || urlPath === '/api/healthz')) {
        const db = getDatabase();
        const pendingCount = db.prepare("SELECT count(*) as count FROM consultations WHERE status = 'READY_FOR_CLAUDE'").get().count;
        const claimedCount = db.prepare("SELECT count(*) as count FROM consultations WHERE status = 'CLAIMED_BY_CLAUDE'").get().count;
        const readyAntigravityCount = db.prepare("SELECT count(*) as count FROM consultations WHERE status = 'READY_FOR_ANTIGRAVITY'").get().count;
        sendJson(200, {
          ok: true,
          status: 'ok',
          pendingCount,
          claimedCount,
          readyAntigravityCount,
          wsClients: this.wsHub ? this.wsHub.clients.size : 0,
          lanes: getProviderLaneStates(),
          uptime: process.uptime()
        });
        return;
      }

      if (req.method === 'POST') {
        const chunks = [];
        req.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); });
        req.on('end', async () => {
          try {
            const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
            const data = body ? JSON.parse(body) : {};

            if (urlPath === '/api/log') {
              if (data && data.msg) {
                recentExtensionTraces.push({ ts: new Date().toISOString(), msg: String(data.msg).slice(0, 400) });
                if (recentExtensionTraces.length > 100) recentExtensionTraces.shift();
              }
              sendJson(200, { ok: true });
              return;
            }

            if (urlPath === '/api/draft-result') {
              this.resolveDraftRequest(data);
              sendJson(200, { ok: true });
              return;
            }

            if (urlPath === '/api/inject-draft') {
              const { provider = 'gemini', text, timeoutMs = 10000 } = data || {};
              if (typeof text !== 'string' || text.length === 0) {
                sendJson(400, { ok: false, error: 'text is required' });
                return;
              }
              if (!this.wsHub || this.wsHub.clients.size === 0) {
                sendJson(503, { ok: false, error: 'Chrome extension not connected on WebSocket' });
                return;
              }
              const requestId = `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              const waitMs = Math.max(1500, Math.min(30000, Number(timeoutMs) || 10000));
              const result = await new Promise((resolve) => {
                const timer = setTimeout(() => {
                  this.pendingDraftResolvers.delete(requestId);
                  resolve({ ok: false, error: 'draft_inject_timeout', sent: false });
                }, waitMs);
                this.pendingDraftResolvers.set(requestId, { resolve, timer });
                this.wsHub.broadcast({ type: 'inject_draft', requestId, provider, text });
              });
              sendJson(result && result.ok ? 200 : 422, result || { ok: false, error: 'unknown_draft_error' });
              return;
            }

            if (urlPath === '/api/claim') {
              const { consultationId, agentName } = data;
              if (!consultationId) {
                sendJson(400, { error: 'consultationId is required' });
                return;
              }
              const claimed = claimConsultation(consultationId, agentName || 'claude_extension', 600, true);
              if (claimed) {
                const cProv = claimed.provider || (String(agentName || '').includes('gemini') ? 'gemini' : 'claude');
                setProviderLaneState(cProv, { state: 'BUSY', cooldownUntil: null, lastError: null });
              }
              sendJson(200, { success: !!claimed, consultation: claimed, leaseToken: claimed?.lease_token ?? null });
              return;
            }

            if (urlPath === '/api/respond') {
              const { consultationId, responseText, metadata, leaseToken } = data;
              if (!consultationId || !responseText) {
                sendJson(400, { error: 'consultationId and responseText are required' });
                return;
              }
              const db = getDatabase();
              const existingRow = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
              let snapshot = {};
              if (existingRow?.context_snapshot) {
                try { snapshot = JSON.parse(existingRow.context_snapshot); } catch {}
              }
              const snapProvider = (existingRow?.provider || snapshot?.provider || metadata?.provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';

              // Fail-closed: reject Gemini/Claude transient error banners instead of saving them as DONE answers
              const classifiedErr = classifyProviderErrorText(responseText, {
                expectedSentinel: metadata?.expectedSentinel || snapshot?.expectedSentinel || '',
                isErrorDomNode: Boolean(metadata?.isErrorDomNode)
              });
              if (metadata?.transientError || classifiedErr.isError) {
                const errReason = metadata?.reason || classifiedErr.reason || 'provider_transient_error';
                const errClass = classifiedErr.errorClass === 'rate_limit' ? 'rate_limit' : 'provider_transient_error';
                const failedRow = failConsultation(consultationId, errReason, {
                  errorClass: errClass,
                  transientError: true,
                  responseTextPreview: String(responseText).slice(0, 240),
                  chatUrl: metadata?.chatUrl || null
                });
                const breakerState = this.circuitBreaker.recordFailure({
                  provider: snapProvider,
                  requestHash: snapshot?.requestHash || null,
                  topicHash: snapshot?.topicHash || null,
                  errorClass: errClass
                });
                const deadThreadTarget = metadata?.threadId || snapshot?.threadId || null;
                if (deadThreadTarget) {
                  try { retireThread(deadThreadTarget, { state: 'dead', errorClass: errClass }); } catch {}
                }
                if (metadata?.chatUrl) {
                  try { retireThread(metadata.chatUrl, { state: 'dead', errorClass: errClass }); } catch {}
                }
                setProviderLaneState(snapProvider, {
                  state: breakerState.state === 'OPEN' ? 'COOLDOWN' : 'READY',
                  cooldownUntil: breakerState.state === 'OPEN' ? Math.ceil(breakerState.openUntil / 1000) : null,
                  lastError: errReason
                });
                sendJson(200, {
                  success: false,
                  failed: true,
                  transientError: true,
                  errorClass: errClass,
                  reason: errReason,
                  consultation: failedRow
                });
                return;
              }

              let recordedTurn = false;
              const persistSuccessMetadata = (rowObj) => {
                if (recordedTurn || !rowObj) return;
                recordedTurn = true;
                this.circuitBreaker.recordSuccess({
                  provider: snapProvider,
                  requestHash: snapshot?.requestHash || null,
                  topicHash: snapshot?.topicHash || null
                });
                setProviderLaneState(snapProvider, { state: 'READY', cooldownUntil: null, lastError: null });
                const rawThread = metadata?.threadId || snapshot?.threadId || rowObj.task_id || rowObj.id;
                const threadId = rawThread && String(rawThread).includes(':') ? rawThread : `${snapProvider}:${rawThread}`;
                if (!snapshot?.ephemeral && rawThread && metadata?.chatUrl) {
                  const promptTok = Number(snapshot?.estimatedTokens || Math.ceil(String(rowObj.question || '').length / 4));
                  const respTok = Math.ceil(String(responseText || '').length / 4);
                  if (snapshot?.projectId) {
                    try {
                      bindProjectChatHead({
                        projectId: snapshot.projectId,
                        provider: snapProvider,
                        role: snapshot?.role || 'author',
                        workspaceRoot: snapshot?.workspaceRoot || null,
                        chatUrl: metadata.chatUrl,
                        threadId,
                        taskId: rowObj.task_id || null,
                        lineageId: snapshot?.lineageId || null,
                        model: metadata?.observedModel || snapshot?.modelPreference || null,
                        mode: snapshot?.mode || null,
                        rotationReason: snapshot?.lifecycleReason || 'daemon_turn'
                      });
                    } catch {}
                  } else {
                    recordThreadTurn(threadId, rowObj.task_id, metadata.chatUrl, {
                      provider: snapProvider,
                      workspace: snapshot?.workspaceRoot || null,
                      role: snapshot?.role || 'author',
                      model: metadata?.observedModel || snapshot?.modelPreference || null,
                      mode: snapshot?.mode || null,
                      threadKey: snapshot?.threadKey || metadata?.threadKey || threadId,
                      scopeKey: snapshot?.scopeKey !== undefined ? snapshot.scopeKey : undefined,
                      tokensEst: Number(metadata?.tokensEst || (promptTok + respTok))
                    });
                  }
                }
              };

              const updated = submitConsultationResponse(consultationId, responseText, metadata || {}, {
                leaseToken,
                onBeforeNotify: persistSuccessMetadata
              });
              if (!updated) {
                sendJson(409, { error: 'stale_lease_token', message: 'Response rejected: stale leaseToken or consultation closed' });
                return;
              }
              persistSuccessMetadata(updated);
              let deferCleanup = false;
              if (snapshot?.ephemeral && Number(snapshot?.remainingAutoHops || 0) > 0) {
                try {
                  const clar = extractClarificationRequest(responseText);
                  deferCleanup = Boolean(
                    clar.needsClarification &&
                    clar.kind !== 'PROPOSAL' &&
                    clar.userQuestions.length === 0 &&
                    clar.codeQuestions.length > 0
                  );
                } catch {}
              }

              sendJson(200, { success: true, deferCleanup, consultation: updated });
              return;
            }

            if (urlPath === '/api/rate-limited') {
              const { consultationId, reason, provider, cooldownSeconds, retryAfterMs } = data;
              const db = getDatabase();
              const existing = consultationId ? db.prepare('SELECT provider, attempt_count FROM consultations WHERE id = ?').get(consultationId) : null;
              const normProv = (provider || existing?.provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
              const attempts = existing?.attempt_count || 1;
              const computedCooldown = cooldownSeconds !== undefined
                ? Math.max(0, Number(cooldownSeconds))
                : (retryAfterMs ? Math.ceil(Number(retryAfterMs) / 1000) : Math.min(300, 15 * Math.pow(2, Math.max(0, attempts - 1))));
              const now = Math.floor(Date.now() / 1000);

              if (consultationId) {
                releaseConsultation(consultationId, reason || 'rate_limited', {
                  cooldownSeconds: computedCooldown,
                  maxAttempts: 3
                });
              }
              setProviderLaneState(normProv, {
                state: 'COOLDOWN',
                cooldownUntil: now + Math.max(5, computedCooldown),
                lastError: reason || 'rate_limited'
              });
              sendJson(200, { success: true, released: true, provider: normProv, cooldownSeconds: computedCooldown });
              return;
            }

            if (urlPath === '/api/fail') {
              const { consultationId, reason, provider, errorClass, transientError, deadThread } = data;
              if (consultationId) {
                const db = getDatabase();
                const effErrClass = errorClass || (transientError ? 'provider_transient_error' : 'execution_failed');
                const isCaptchaOrAuth = effErrClass === 'captcha_gated' || effErrClass === 'auth_required';
                let preSnap = {};
                const preRow = db.prepare('SELECT provider, context_snapshot FROM consultations WHERE id = ?').get(consultationId);
                if (preRow?.context_snapshot) {
                  try { preSnap = JSON.parse(preRow.context_snapshot); } catch {}
                }
                const normProv = (provider || preRow?.provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
                const threadRow = preSnap.threadId ? getActiveThread(preSnap.threadId) : null;
                const isDeadTurn1 = Boolean(deadThread || isCaptchaOrAuth || (!preSnap.continueChat && (!threadRow || (threadRow.turn_count || 0) === 0)));

                const failed = failConsultation(consultationId, reason || 'execution_failed', {
                  errorClass: effErrClass,
                  transientError: Boolean(transientError),
                  deadThread: isDeadTurn1
                });
                let snap = preSnap;
                if (failed?.context_snapshot) {
                  try { snap = JSON.parse(failed.context_snapshot); } catch {}
                }
                if (isDeadTurn1 || String(reason || '').includes('thread_continuity_broken')) {
                  if (snap.threadId) {
                    try { retireThread(snap.threadId, { state: 'dead', errorClass: effErrClass }); } catch {}
                  }
                  if (snap.chatUrl) {
                    try { retireThread(snap.chatUrl, { state: 'dead', errorClass: effErrClass }); } catch {}
                  }
                }
                if (isCaptchaOrAuth) {
                  const nowSec = Math.floor(Date.now() / 1000);
                  const gateMsg = reason || (effErrClass === 'captcha_gated'
                    ? 'CAPTCHA_GATED: Gemini Web hit verification gate (/sorry/index)'
                    : 'AUTH_REQUIRED: Provider session is signed out');
                  try {
                    this.circuitBreaker.recordFailure({
                      provider: normProv,
                      requestHash: snap.requestHash || null,
                      topicHash: snap.topicHash || null,
                      errorClass: effErrClass
                    });
                  } catch {}
                  setProviderLaneState(normProv, {
                    state: 'COOLDOWN',
                    cooldownUntil: nowSec + 120,
                    lastError: gateMsg
                  });
                } else if (transientError || /provider_transient_error|timeout/i.test(String(reason || ''))) {
                  const breakerState = this.circuitBreaker.recordFailure({
                    provider: normProv,
                    requestHash: snap.requestHash || null,
                    topicHash: snap.topicHash || null,
                    errorClass: errorClass || 'transient'
                  });
                  setProviderLaneState(normProv, {
                    state: breakerState.state === 'OPEN' ? 'COOLDOWN' : 'READY',
                    cooldownUntil: breakerState.state === 'OPEN' ? Math.ceil(breakerState.openUntil / 1000) : null,
                    lastError: reason || 'execution_failed'
                  });
                } else {
                  setProviderLaneState(normProv, { state: 'READY', cooldownUntil: null, lastError: reason || 'execution_failed' });
                }
              }
              sendJson(200, { success: true, failed: true });
              return;
            }

            // Synchronous Ask Endpoint with Bounded Repo Clarification Loop & Exact-Thread Resume
            if (urlPath === '/api/ask') {
              const {
                question,
                provider,
                forceNewChat = false,
                effort,
                mode,
                modelPreference,
                maxAutoHops = 5,
                resumeConsultationId = null,
                sessionKey = null,
                taskId = null,
                previousMode = null,
                role = null,
                workspaceRoot = null,
                coalesce = false,
                idleTtlSec = null,
                maxThreadTurns = 16,
                noBridge = false,
                includeTree = null,
                persist = false,
                ephemeral = null,
                sensitive = false,
                parallel = false,
                parallelHypotheses = false,
                files = [],
                filesTouched = 0,
                fullRepo = false,
                rawUserPrompt = '',
                allowVerbatim = false,
                repoRoot = process.cwd()
              } = data;
              const effectiveWorkspaceRoot = workspaceRoot || data.repoRoot || null;
              const effectiveIdleTtl = idleTtlSec !== null && idleTtlSec !== undefined
                ? Number(idleTtlSec)
                : ((effectiveWorkspaceRoot || sessionKey || persist) ? 14400 : 1800);
              if (!question) {
                sendJson(400, { error: 'question is required' });
                return;
              }
              if (rawUserPrompt) {
                const normProv = provider === 'gemini' ? 'gemini' : 'claude';
                const lint = lintPeerPrompt(question, {
                  provider: normProv,
                  rawUserUtterance: rawUserPrompt,
                  allowVerbatim
                });
                if (!lint.ok) {
                  sendJson(400, {
                    success: false,
                    code: 'PROMPT_LINT_FAILED',
                    issues: lint.issues,
                    error: `Prompt blocked by anti-verbatim guard: ${lint.issues.map(i => i.message).join(' | ')}`
                  });
                  return;
                }
              }

              const db = getDatabase();
              const safeMaxHops = Math.max(0, Math.min(10, Number(maxAutoHops ?? 5)));
              let resolvedMode = mode || 'analysis';
              const requestedAuto = !provider || String(provider).toLowerCase() === 'auto';
              const estPromptTokens = data.estimatedTokens || Math.ceil(question.length / 4);
              let normProvider = (!resumeConsultationId && requestedAuto)
                ? resolveCliProvider(null, {
                    question,
                    fileCount: data.filesTouched || 0,
                    estimatedTokens: estPromptTokens,
                    mode: resolvedMode
                  }).provider
                : (String(provider || '').toLowerCase() === 'gemini' ? 'gemini' : 'claude');

              const laneStates = getProviderLaneStates();
              const allowAutoFailover = data.allowProviderFailover !== undefined
                ? Boolean(data.allowProviderFailover)
                : requestedAuto;

              let quotaPlan = null;
              const computeDefaultEffort = () => (normProvider === 'gemini'
                ? routeNeonEffort({
                    text: question,
                    filesTouched: data.filesTouched || 1,
                    estimatedTokens: estPromptTokens,
                    mode: resolvedMode,
                    ambiguous: Boolean(data.ambiguous),
                    irreversible: Boolean(data.irreversible),
                    hasOracle: data.hasOracle !== undefined ? Boolean(data.hasOracle) : true
                  }).toLowerCase()
                : routeEffort({
                    text: question,
                    filesTouched: data.filesTouched || 1,
                    ambiguous: Boolean(data.ambiguous),
                    irreversible: Boolean(data.irreversible),
                    hasOracle: data.hasOracle !== undefined ? Boolean(data.hasOracle) : (resolvedMode === 'edit')
                  }).toLowerCase());
              if (!resumeConsultationId && !data.forceEffort) {
                const baselineEffort = effort
                  ? String(effort).toLowerCase()
                  : computeDefaultEffort();
                quotaPlan = selectQuotaAwarePlan({
                  provider: normProvider,
                  idealEffort: baselineEffort,
                  estimatedTokens: estPromptTokens,
                  isCriticalFloor: Boolean(data.isCriticalFloor),
                  claudeQuota: laneStates.claude?.quota || null,
                  geminiQuota: laneStates.gemini?.quota || null,
                  allowProviderFailover: allowAutoFailover
                });
                normProvider = quotaPlan.provider;
              }

              // Query Deduplication: Return cached response if identical query occurred recently
              // Query Deduplication + Circuit Breaker Guard BEFORE creating consultation
              const { requestHash, topicHash } = computeRequestSignature({
                provider: normProvider,
                sessionKey: sessionKey || effectiveWorkspaceRoot || '',
                prompt: question,
                mode: resolvedMode
              });
              const breakerCheck = this.circuitBreaker.checkAllowed({
                provider: normProvider,
                requestHash,
                topicHash
              });
              if (!breakerCheck.allowed) {
                if (requestedAuto && breakerCheck.failoverProvider) {
                  normProvider = breakerCheck.failoverProvider;
                } else {
                  sendJson(503, {
                    success: false,
                    status: 'FAILED',
                    errorClass: breakerCheck.errorClass,
                    reason: breakerCheck.reason,
                    retryAfterMs: breakerCheck.retryAfterMs,
                    provider: normProvider,
                    failoverProvider: breakerCheck.failoverProvider || null,
                    error: `Circuit breaker open: ${breakerCheck.reason}`
                  });
                  return;
                }
              }

              const queryHash = computeQueryHash(question, normProvider, resolvedMode);
              if (!forceNewChat && !resumeConsultationId) {
                const cached = recentQueryCache.get(queryHash);
                if (cached && (Date.now() - cached.timestamp) < RECENT_QUERY_TTL_MS) {
                  sendJson(200, {
                    ...cached.response,
                    cached: true,
                    latencyMs: 0
                  });
                  return;
                }

                // In-flight dedup: if same query is already being processed, await its result
                if (this.inFlightRequests.has(queryHash)) {
                  try {
                    const inflight = await this.inFlightRequests.get(queryHash);
                    sendJson(200, { ...inflight, cached: true, latencyMs: 0 });
                  } catch (err) {
                    sendJson(500, { success: false, error: err.message });
                  }
                  return;
                }
              }

              let activeThreadId = data.threadId || null;
              let activeThreadKey = null;
              let activeScopeKey = data.scopeKey !== undefined ? data.scopeKey : null;
              let seedFromThreadId = null;
              let activeChatUrl = data.chatUrl || null;
              let currentQuestion = question;
              let effectiveForceNewChat = true;
              let effectiveContinueChat = false;
              let effectiveEphemeral = false;
              let effectiveSensitive = Boolean(sensitive);
              let chatAction = 'NEW';
              let chatActionReason = 'fresh_task';
              let skipCache = !!resumeConsultationId || resolvedMode === 'propose';

              if (resumeConsultationId) {
                const parentRow = db.prepare('SELECT * FROM consultations WHERE id = ?').get(resumeConsultationId);
                if (!parentRow) {
                  sendJson(404, { success: false, error: `Parent consultation not found: ${resumeConsultationId}` });
                  return;
                }
                let parentSnap = {};
                let parentMeta = {};
                try { parentSnap = JSON.parse(parentRow.context_snapshot || '{}'); } catch {}
                try { parentMeta = JSON.parse(parentRow.response_metadata || '{}'); } catch {}

                normProvider = provider ? (provider === 'gemini' ? 'gemini' : 'claude') : ((parentMeta.provider || parentSnap.provider || 'claude') === 'gemini' ? 'gemini' : 'claude');
                resolvedMode = mode || parentMeta.mode || (parentSnap.mode === 'propose' ? 'edit' : parentSnap.mode) || 'analysis';
                activeThreadId = parentMeta.threadId || parentSnap.threadId || `${normProvider}:${parentRow.id}`;
                const storedThread = getActiveThread(activeThreadId);
                activeChatUrl = parentMeta.chatUrl || storedThread?.chat_url || parentSnap.chatUrl || null;
                const isDeadEphemeralSource = Boolean(parentSnap.ephemeral) && (!activeChatUrl || /incognito/i.test(activeChatUrl));
                if (isDeadEphemeralSource) {
                  activeChatUrl = null;
                  effectiveForceNewChat = true;
                  effectiveContinueChat = false;
                  chatAction = 'NEW';
                  chatActionReason = 'auto_seed_after_ephemeral';
                } else {
                  effectiveForceNewChat = false;
                  effectiveContinueChat = true;
                  chatAction = 'SAME';
                  chatActionReason = 'explicit_resume';
                }
                skipCache = true;

                const seededQuestion = isDeadEphemeralSource && parentRow.response_text
                  ? `Prior response summary:\n${String(parentRow.response_text).slice(0, 4000)}\n\nFollow-up:\n${question}`
                  : question;
                if (!seededQuestion.includes('<clarification_reply') && !seededQuestion.includes('<consultation') && !seededQuestion.includes('# Prior Response Anchor')) {
                  currentQuestion = compileClarificationReply({
                    consultationId: resumeConsultationId,
                    userReply: seededQuestion,
                    resumeMode: resolvedMode,
                    provider: normProvider
                  });
                } else {
                  currentQuestion = seededQuestion;
                }
                const parentIdealEffort = effort
                  ? String(effort).toLowerCase()
                  : (parentMeta.effort || parentSnap.reasoningEffort || computeDefaultEffort());
                if (!data.forceEffort) {
                  quotaPlan = selectQuotaAwarePlan({
                    provider: normProvider,
                    idealEffort: parentIdealEffort,
                    estimatedTokens: estPromptTokens,
                    isCriticalFloor: Boolean(data.isCriticalFloor),
                    claudeQuota: laneStates.claude?.quota || null,
                    geminiQuota: laneStates.gemini?.quota || null,
                    allowProviderFailover: false
                  });
                }
              } else {
                const cleanQuestionForFileCheck = String(question || '').replace(/\b(?:node|next|nuxt|react|vue|angular|express|three|electron|backbone)\.js\b/gi, '');
                const wantTree = includeTree === true
                  || (includeTree !== false && (resolvedMode === 'edit' || /\b(?:repo-explorer|codebase|outline|src\/|extension\/|tests\/)\b/i.test(cleanQuestionForFileCheck) || /(?:[\\/][\w.-]+|[a-z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|sql|json))\b/i.test(cleanQuestionForFileCheck)));
                let lifecycle;
                try {
                  lifecycle = decideChatLifecycle({
                    forceNewChat: Boolean(forceNewChat || quotaPlan?.recommendNewChat),
                    chatUrl: activeChatUrl,
                    threadId: activeThreadId,
                    sessionKey,
                    taskId,
                    provider: normProvider,
                    mode: resolvedMode,
                    role,
                    model: modelPreference,
                    workspaceRoot: effectiveWorkspaceRoot,
                    scopeKey: data.scopeKey !== undefined ? data.scopeKey : null,
                    files,
                    filesTouched,
                    fullRepo: Boolean(fullRepo),
                    includeTree: wantTree,
                    parallel: Boolean(parallel),
                    parallelHypotheses: Boolean(parallelHypotheses),
                    sensitive: Boolean(sensitive),
                    coalesce: Boolean(coalesce),
                    title: data.title || '',
                    question,
                    previousMode,
                    ephemeral,
                    persist: Boolean(persist),
                    idleTtlSec: effectiveIdleTtl,
                    maxTurns: maxThreadTurns,
                    ...(data.sprawlWindowSec !== undefined ? { sprawlWindowSec: Number(data.sprawlWindowSec) } : {}),
                    ...(data.sprawlMaxNew !== undefined ? { sprawlMaxNew: Number(data.sprawlMaxNew) } : {})
                  });
                } catch (lcErr) {
                  sendJson(400, { success: false, code: 'LIFECYCLE_CONFLICT', error: lcErr.message });
                  return;
                }
                activeThreadId = lifecycle.threadId || null;
                activeThreadKey = lifecycle.threadKey || activeThreadId;
                activeScopeKey = lifecycle.scopeKey !== undefined ? lifecycle.scopeKey : null;
                seedFromThreadId = lifecycle.seedFrom || null;
                activeChatUrl = lifecycle.chatUrl || activeChatUrl;
                effectiveForceNewChat = lifecycle.forceNewChat;
                effectiveContinueChat = lifecycle.continueChat;
                effectiveEphemeral = Boolean(lifecycle.ephemeral);
                effectiveSensitive = Boolean(lifecycle.sensitive || sensitive);
                chatAction = lifecycle.action;
                chatActionReason = lifecycle.reason;

                const existingThread = (!effectiveEphemeral && activeThreadId) ? getActiveThread(activeThreadId) : null;
                const turnIndex = (effectiveContinueChat && existingThread?.chat_url)
                  ? (existingThread.turn_count || 1) + 1
                  : 1;
                const repoTree = (!noBridge && turnIndex === 1 && wantTree)
                  ? formatRepoTree(repoRoot, { maxEntries: normProvider === 'gemini' ? 250 : 120 })
                  : '';
                currentQuestion = injectInteractiveBridgeHint(currentQuestion, {
                  turnIndex,
                  noBridge: Boolean(noBridge),
                  repoTree,
                  provider: normProvider
                });
              }

              const resolvedEffort = (quotaPlan && !data.forceEffort)
                ? quotaPlan.effort
                : (effort
                    ? effort.toLowerCase()
                    : (normProvider === 'gemini'
                        ? routeNeonEffort({
                            text: currentQuestion,
                            filesTouched: data.filesTouched || 1,
                            estimatedTokens: data.estimatedTokens || Math.ceil(currentQuestion.length / 4),
                            mode: resolvedMode,
                            ambiguous: Boolean(data.ambiguous),
                            irreversible: Boolean(data.irreversible),
                            hasOracle: data.hasOracle !== undefined ? Boolean(data.hasOracle) : true
                          }).toLowerCase()
                        : routeEffort({
                            text: currentQuestion,
                            filesTouched: data.filesTouched || 1,
                            ambiguous: Boolean(data.ambiguous),
                            irreversible: Boolean(data.irreversible),
                            hasOracle: data.hasOracle !== undefined ? Boolean(data.hasOracle) : (resolvedMode === 'edit')
                          }).toLowerCase()));
              const resolvedModel = modelPreference || quotaPlan?.modelPreference || (normProvider === 'gemini' ? 'Neon' : undefined);
              const activeLaneCheck = getProviderLaneStates()[normProvider];
              const laneNowSec = Math.floor(Date.now() / 1000);
              const inActiveCooldown = Boolean(
                activeLaneCheck && activeLaneCheck.state === 'COOLDOWN' && activeLaneCheck.cooldownUntil && Number(activeLaneCheck.cooldownUntil) > laneNowSec
              );
              const isGeminiExhausted = Boolean(
                normProvider === 'gemini' &&
                !data.ignoreQuotaGate &&
                activeLaneCheck?.quota?.rateLimited === true &&
                activeLaneCheck?.quota?.neonAvailable === false
              );
              if (inActiveCooldown || isGeminiExhausted) {
                const errMsg = activeLaneCheck?.lastError || (isGeminiExhausted ? 'Gemini Neon rate limit reached (EXHAUSTED)' : `${normProvider} lane is in cooldown`);
                const errCls = /captcha/i.test(errMsg) ? 'captcha_gated' : (/auth|sign/i.test(errMsg) ? 'auth_required' : 'rate_limit');
                const laneHealth = formatProviderHealthAlert({
                  provider: normProvider,
                  ok: false,
                  errorClass: errCls,
                  error: errMsg,
                  chatUrl: activeChatUrl
                });
                sendJson(503, {
                  success: false,
                  status: 'FAILED',
                  errorClass: errCls,
                  provider: normProvider,
                  retryAfterMs: inActiveCooldown
                    ? Math.max(5000, (Number(activeLaneCheck.cooldownUntil) - laneNowSec) * 1000)
                    : 120000,
                  error: laneHealth.alert || errMsg,
                  health: laneHealth,
                  alerts: laneHealth.alert ? [laneHealth.alert] : []
                });
                return;
              }
              const startTime = Date.now();
              const autoResolved = [];
              let hop = 0;

              // Register in-flight dedup Promise so concurrent identical requests await this result
              let resolveInflight, rejectInflight;
              if (!forceNewChat && !resumeConsultationId) {
                const inflightPromise = new Promise((res, rej) => { resolveInflight = res; rejectInflight = rej; });
                this.inFlightRequests.set(queryHash, inflightPromise);
              }

              const releaseSessionLock = (activeThreadKey || activeThreadId) ? await this.acquireSessionLock(activeThreadKey || activeThreadId) : null;
              try {
                // Re-check thread state inside lock in case a concurrent turn on same sessionKey just bound chatUrl
                if (!effectiveEphemeral && !resumeConsultationId && !forceNewChat && activeThreadId && effectiveForceNewChat) {
                  const lockedLifecycle = decideChatLifecycle({
                    forceNewChat: false,
                    threadId: activeThreadId,
                    sessionKey,
                    taskId,
                    provider: normProvider,
                    mode: resolvedMode,
                    role,
                    model: modelPreference,
                    workspaceRoot: effectiveWorkspaceRoot,
                    scopeKey: activeScopeKey,
                    files,
                    filesTouched,
                    fullRepo: Boolean(fullRepo),
                    parallel: Boolean(parallel),
                    parallelHypotheses: Boolean(parallelHypotheses),
                    sensitive: effectiveSensitive,
                    coalesce: Boolean(coalesce),
                    previousMode,
                    ephemeral,
                    persist: Boolean(persist),
                    idleTtlSec: effectiveIdleTtl,
                    maxTurns: maxThreadTurns
                  });
                  if (lockedLifecycle.action === 'SAME' && lockedLifecycle.chatUrl) {
                    activeChatUrl = lockedLifecycle.chatUrl;
                    activeThreadId = lockedLifecycle.threadId || activeThreadId;
                    activeThreadKey = lockedLifecycle.threadKey || activeThreadId;
                    activeScopeKey = lockedLifecycle.scopeKey !== undefined ? lockedLifecycle.scopeKey : activeScopeKey;
                    seedFromThreadId = null;
                    effectiveForceNewChat = false;
                    effectiveContinueChat = true;
                    chatAction = 'SAME';
                    chatActionReason = lockedLifecycle.reason;
                  }
                }

                if (seedFromThreadId && effectiveForceNewChat && !effectiveContinueChat && !noBridge) {
                  try {
                    const priorThread = db.prepare('SELECT chat_url FROM chat_threads WHERE id = ?').get(seedFromThreadId);
                    const priorConsult = db.prepare(`
                      SELECT response_text FROM consultations
                      WHERE status IN ('ANSWERED', 'READY_FOR_ANTIGRAVITY', 'APPLIED')
                        AND response_text IS NOT NULL
                        AND (
                          (json_valid(response_metadata) AND json_extract(response_metadata, '$.chatUrl') = ?)
                          OR (json_valid(context_snapshot) AND json_extract(context_snapshot, '$.threadId') = ?)
                        )
                      ORDER BY rowid DESC LIMIT 1
                    `).get(priorThread?.chat_url || '', seedFromThreadId);
                    const seedText = String(priorConsult?.response_text || '').trim();
                    if (
                      seedText &&
                      !classifyProviderErrorText(seedText).isError &&
                      !isTurn1NegationResponse(seedText)
                    ) {
                      currentQuestion = `# Prior Generation Context (${seedFromThreadId})\n${seedText.slice(0, 1200)}\n\n---\n\n${currentQuestion}`;
                    }
                  } catch {}
                }

              while (true) {
                const consult = createConsultation({
                  taskId: null,
                  title: currentQuestion.slice(0, 40),
                  question: currentQuestion,
                  skipCache: skipCache || hop > 0,
                  contextSnapshot: JSON.stringify({
                    provider: normProvider,
                    mode: resolvedMode,
                    role: role || undefined,
                    projectId: data.projectId || undefined,
                    lineageId: data.lineageId || undefined,
                    workspaceRoot: effectiveWorkspaceRoot || undefined,
                    requestHash,
                    topicHash,
                    rawPrompt: true,
                    threadId: activeThreadId || undefined,
                    threadKey: activeThreadKey || undefined,
                    scopeKey: activeScopeKey !== null && activeScopeKey !== undefined ? activeScopeKey : undefined,
                    chatUrl: activeChatUrl || undefined,
                    forceNewChat: effectiveForceNewChat,
                    continueChat: effectiveContinueChat,
                    ephemeral: effectiveEphemeral,
                    sensitive: effectiveSensitive,
                    lifecycleReason: chatActionReason,
                    estimatedTokens: Math.max(estPromptTokens, Math.ceil(String(currentQuestion || '').length / 4)),
                    retries: data.retries !== undefined
                      ? Number(data.retries)
                      : ((effectiveEphemeral && (chatActionReason === 'smoke_check' || chatActionReason === 'fanout_branch')) ? 0 : undefined),
                    remainingAutoHops: Math.max(0, safeMaxHops - hop),
                    reasoningEffort: resolvedEffort,
                    modelPreference: resolvedModel,
                    recommendAccountRotation: Boolean(quotaPlan?.recommendAccountRotation),
                    preferredAlternateLabel: quotaPlan?.preferredAlternateLabel || undefined,
                    quotaZone: quotaPlan?.zone || undefined,
                    remainingPct: quotaPlan?.remainingPct ?? undefined
                  })
                });

                const timeoutMs = normProvider === 'gemini'
                  ? 360000
                  : ((resolvedEffort === 'high' || resolvedEffort === 'extra' || resolvedEffort === 'max') ? 240000 : 90000);
                const turnOutcome = await this.awaitConsultationTurn(consult.id, normProvider, timeoutMs);
                if (!turnOutcome.ok) {
                  let failMeta = {};
                  try {
                    const rowFail = db.prepare('SELECT response_metadata FROM consultations WHERE id = ?').get(consult.id);
                    failMeta = JSON.parse(rowFail?.response_metadata || '{}');
                  } catch {}
                  const errClass = failMeta.errorClass || (turnOutcome.statusCode === 504 ? 'timeout' : 'execution_failed');
                  const errHealth = formatProviderHealthAlert({
                    provider: normProvider,
                    ok: false,
                    errorClass: errClass,
                    error: turnOutcome.error,
                    chatUrl: failMeta.chatUrl || activeChatUrl || null
                  });
                  if (resolveInflight) {
                    this.inFlightRequests.delete(queryHash);
                    resolveInflight({
                      success: false,
                      status: 'FAILED',
                      errorClass: errClass,
                      error: turnOutcome.error,
                      health: errHealth,
                      alerts: errHealth.alert ? [errHealth.alert] : [],
                      consultationId: consult.id
                    });
                  }
                  sendJson(failMeta.transientError ? 502 : turnOutcome.statusCode, {
                    success: false,
                    status: 'FAILED',
                    errorClass: errClass,
                    transientError: Boolean(failMeta.transientError),
                    chatUrl: failMeta.chatUrl || activeChatUrl || null,
                    error: turnOutcome.error,
                    health: errHealth,
                    alerts: errHealth.alert ? [errHealth.alert] : [],
                    consultationId: consult.id
                  });
                  return;
                }

                const row = turnOutcome.row;
                let rowMeta = {};
                try { rowMeta = JSON.parse(row.response_metadata || '{}'); } catch {}
                const postErr = classifyProviderErrorText(row.response_text, {
                  expectedSentinel: rowMeta?.expectedSentinel || ''
                });
                if (postErr.isError) {
                  const errClass = postErr.errorClass === 'rate_limit' ? 'rate_limit' : 'provider_transient_error';
                  this.circuitBreaker.recordFailure({
                    provider: normProvider,
                    requestHash,
                    topicHash,
                    errorClass: errClass
                  });
                  if (activeThreadId) {
                    try { retireThread(activeThreadId, { state: 'dead', errorClass: errClass }); } catch {}
                  }
                  if (resolveInflight) {
                    this.inFlightRequests.delete(queryHash);
                    resolveInflight({
                      success: false,
                      status: 'FAILED',
                      errorClass: errClass,
                      error: postErr.reason || 'provider_transient_error',
                      consultationId: consult.id
                    });
                  }
                  sendJson(502, {
                    success: false,
                    status: 'FAILED',
                    errorClass: errClass,
                    transientError: true,
                    chatUrl: rowMeta.chatUrl || activeChatUrl || null,
                    error: postErr.reason || 'provider_transient_error',
                    consultationId: consult.id
                  });
                  return;
                }
                const boundThreadId = rowMeta.threadId || activeThreadId || `${normProvider}:${consult.id}`;
                const storedThread = getActiveThread(boundThreadId);
                const boundChatUrl = rowMeta.chatUrl || storedThread?.chat_url || activeChatUrl || null;
                activeThreadId = boundThreadId;
                activeChatUrl = boundChatUrl;

                const clarification = extractClarificationRequest(row.response_text);
                const canAutoResolve = clarification.needsClarification
                  && clarification.kind !== 'PROPOSAL'
                  && clarification.userQuestions.length === 0
                  && clarification.codeQuestions.length > 0
                  && hop < safeMaxHops;

                if (canAutoResolve) {
                  const resolution = resolveCodeQuestions(clarification.codeQuestions, {
                    repoRoot,
                    provider: normProvider
                  });
                  autoResolved.push(...resolution.resolved.map(r => ({ hop: hop + 1, type: r.type, ref: r.ref })));

                  if (resolution.resolved.length > 0 && resolution.unresolved.length === 0) {
                    currentQuestion = compileClarificationReply({
                      consultationId: consult.id,
                      codeContext: resolution.formattedContext,
                      resumeMode: resolvedMode,
                      provider: normProvider
                    });
                    effectiveForceNewChat = false;
                    effectiveContinueChat = true;
                    skipCache = true;
                    hop++;
                    continue;
                  }

                  // Escalate unresolved repo lookups without guessing
                  return this.parkClarificationResponse(sendJson, consult.id, row, rowMeta, {
                    status: 'NEEDS_USER_INPUT',
                    clarificationKind: 'USER',
                    proposal: clarification.proposal || '',
                    userQuestions: resolution.unresolved,
                    autoResolved,
                    threadId: boundThreadId,
                    chatUrl: boundChatUrl,
                    provider: normProvider,
                    mode: resolvedMode,
                    hopCount: hop,
                    startTime
                  });
                }

                if (clarification.needsClarification) {
                  const clarificationStatus = clarification.kind === 'PROPOSAL' ? 'PROPOSAL_READY' : 'NEEDS_USER_INPUT';
                  const userQuestions = [
                    ...clarification.userQuestions,
                    ...clarification.codeQuestions.map(q => ({ ...q, type: 'user', reason: 'auto_hop_budget_or_mixed' }))
                  ];
                  return this.parkClarificationResponse(sendJson, consult.id, row, rowMeta, {
                    status: clarificationStatus,
                    clarificationKind: clarification.kind,
                    proposal: clarification.proposal || '',
                    userQuestions,
                    autoResolved,
                    threadId: boundThreadId,
                    chatUrl: boundChatUrl,
                    provider: normProvider,
                    mode: resolvedMode,
                    hopCount: hop,
                    startTime
                  });
                }

                const finalResponse = {
                  success: true,
                  status: 'DONE',
                  chatAction,
                  chatActionReason,
                  ephemeral: effectiveEphemeral,
                  sensitive: effectiveSensitive,
                  lifecycleReason: chatActionReason,
                  needsClarification: false,
                  autoResolved,
                  provider: normProvider,
                  consultationId: consult.id,
                  threadId: boundThreadId,
                  threadKey: rowMeta.threadKey || activeThreadKey || boundThreadId,
                  scopeKey: activeScopeKey !== undefined ? activeScopeKey : null,
                  chatUrl: boundChatUrl,
                  reasoningEffort: resolvedEffort,
                  observedEffort: rowMeta.observedEffort || null,
                  effortAppliedInUi: rowMeta.effortAppliedInUi !== undefined ? Boolean(rowMeta.effortAppliedInUi) : null,
                  responseText: row.response_text,
                  quotaAdjusted: Boolean(quotaPlan?.adjusted),
                  quotaZone: quotaPlan?.zone || 'HEALTHY',
                  remainingPct: quotaPlan?.remainingPct ?? null,
                  quotaReason: quotaPlan?.reason || null,
                  recommendAccountRotation: Boolean(quotaPlan?.recommendAccountRotation),
                  latencyMs: Date.now() - startTime
                };
                if (!resumeConsultationId && resolvedMode !== 'propose') {
                  recentQueryCache.set(queryHash, { response: finalResponse, timestamp: Date.now() });
                  if (recentQueryCache.size > 100) {
                    const oldest = recentQueryCache.keys().next().value;
                    recentQueryCache.delete(oldest);
                  }
                  // Resolve in-flight dedup waiters
                  if (resolveInflight) {
                    this.inFlightRequests.delete(queryHash);
                    resolveInflight(finalResponse);
                  }
                }
                sendJson(200, finalResponse);
                return;
              }
              } finally {
                if (releaseSessionLock) releaseSessionLock();
              }
            }

            if (urlPath === '/api/handoff') {
              try {
                const result = createInboundHandoff({
                  ...data,
                  projectsRoot: data.projectsRoot || this.projectsRoot || DEFAULT_PROJECTS_ROOT
                });
                sendJson(200, result);
              } catch (handoffErr) {
                console.error('[API /api/handoff error]', handoffErr?.message || handoffErr);
                sendJson(400, { ok: false, error: handoffErr?.message || 'Handoff failed' });
              }
              return;
            }

            if (urlPath === '/api/claude-precompile') {
              const normalized = normalizeClaudeConversation(data || {});
              if (normalized.turns.length === 0 && normalized.artifacts.length === 0) {
                sendJson(200, { ok: false, skipped: true, reason: 'empty_conversation' });
                return;
              }
              const cacheKey = normalized.chatUrl || normalized.title;
              const fingerprint = computeConversationFingerprint(normalized);
              const existing = cacheKey ? this.continuityCache.get(cacheKey) : null;
              if (existing && existing.fingerprint === fingerprint) {
                sendJson(200, { ok: true, cached: true, alreadyFresh: true, throughTurnCount: existing.throughTurnCount });
                return;
              }
              const inflight = cacheKey ? this.precompileInFlight.get(cacheKey) : null;
              if (inflight && inflight.fingerprint === fingerprint) {
                const outcome = await inflight.promise;
                sendJson(outcome.ok ? 200 : 502, outcome);
                return;
              }
              const jobPromise = this.compileWithGeminiForContinuity({
                normalized,
                effort: data?.effort || 'low',
                authorization: req.headers?.authorization
              }).finally(() => {
                const cur = cacheKey ? this.precompileInFlight.get(cacheKey) : null;
                if (cur && cur.fingerprint === fingerprint) this.precompileInFlight.delete(cacheKey);
              });
              if (cacheKey) this.precompileInFlight.set(cacheKey, { fingerprint, promise: jobPromise });
              const outcome = await jobPromise;
              sendJson(outcome.ok ? 200 : 502, { ok: outcome.ok, throughTurnCount: normalized.turns.length, error: outcome.error });
              return;
            }

            if (urlPath === '/api/claude-continue') {
              const normalized = normalizeClaudeConversation(data || {});
              const instant = Boolean(data?.instant);
              const cacheKey = normalized.chatUrl || normalized.title;
              const fingerprint = computeConversationFingerprint(normalized);
              const cached = cacheKey ? this.continuityCache.get(cacheKey) : null;

              let compiledSummary = '';
              let source = 'gemini_live';
              let inputChars = 0;
              let resolvedEffort = data?.effort || 'medium';

              if (cached && cached.fingerprint === fingerprint) {
                compiledSummary = cached.compiledSummary;
                source = 'cache';
              } else if (instant) {
                if (cached && cached.throughTurnCount > 0 && cached.throughTurnCount <= normalized.turns.length) {
                  compiledSummary = mergePrecompiledWithDelta({ cachedEntry: cached, conversation: normalized });
                  source = 'cache+delta';
                } else {
                  compiledSummary = compileClaudeConversationFast(normalized);
                  source = 'instant_local';
                }
              } else {
                const outcome = await this.compileWithGeminiForContinuity({
                  normalized,
                  effort: data?.effort,
                  authorization: req.headers?.authorization
                });
                inputChars = outcome.inputChars;
                resolvedEffort = outcome.effort;
                if (!outcome.ok) {
                  sendJson(502, { ok: false, error: outcome.error });
                  return;
                }
                compiledSummary = outcome.compiledSummary;
              }

              const resumePayload = buildClaudeResumePayload({
                compiledSummary,
                title: normalized.title,
                chatUrl: normalized.chatUrl,
                pendingPrompt: normalized.pendingPrompt,
                attachmentHints: normalized.attachmentHints
              });
              const audit = auditHandoffFidelity({
                raw: normalized,
                handoffText: compiledSummary
              });

              sendJson(200, {
                ok: true,
                source,
                ...resumePayload,
                audit,
                stats: {
                  turns: normalized.turns.length,
                  artifacts: normalized.artifacts.length,
                  inputChars,
                  summaryChars: compiledSummary.length,
                  effort: resolvedEffort
                }
              });
              return;
            }

            if (urlPath === '/api/quota') {
              const { provider, quota } = data || {};
              const normProv = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
              const normalized = normProv === 'gemini'
                ? normalizeGeminiQuota(quota || {})
                : normalizeClaudeQuota(quota || {});
              const merged = {
                ...(quota && typeof quota === 'object' ? quota : {}),
                ...normalized,
                updatedAt: Math.floor(Date.now() / 1000)
              };
              setProviderQuota(normProv, merged);
              sendJson(200, {
                ok: true,
                provider: normProv,
                zone: merged.zone,
                remainingPct: merged.remainingPct,
                quota: merged
              });
              return;
            }

            if (urlPath === '/api/log') {
              if (data && data.msg) {
                console.log(`[EXT] ${data.msg}`);
              }
              sendJson(200, { ok: true });
              return;
            }

            sendJson(404, { error: 'Endpoint not found' });
          } catch (err) {
            // Clean up in-flight dedup entry on error
            if (typeof rejectInflight === 'function') {
              this.inFlightRequests.delete(queryHash);
              rejectInflight(err);
            }
            sendJson(500, { error: err.message });
          }
        });
        return;
      }

      sendJson(405, { error: 'Method not allowed' });
    } catch (error) {
      sendJson(500, { error: error.message });
    }
  }

  /**
   * Start HTTP server
   */
  start() {
    return new Promise((resolve, reject) => {
      // Initialize database
      initDatabase();

      // Create HTTP server
      this.server = createServer((req, res) => {
        // Handle CORS preflight
        if (req.method === 'OPTIONS') {
          this.handleOptions(req, res);
          return;
        }

        const urlPath = req.url ? req.url.split('?')[0] : '/';

        // REST API for Chrome Extension and Autonomous Bridge
        if (urlPath.startsWith('/api/')) {
          this.handleApiRequest(req, res, urlPath);
          return;
        }

        // Handle GET requests (healthcheck / OAuth metadata / Claude handshake probe)
        if (req.method === 'GET') {
          const origin = `https://${req.headers.host || `127.0.0.1:${this.port}`}`;

          // RFC 9728 — OAuth 2.0 Protected Resource Metadata
          // Claude Web probes this during connector registration
          if (urlPath === '/.well-known/oauth-protected-resource') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type, Authorization'
            });
            res.end(JSON.stringify({
              resource: origin,
              authorization_servers: [],
              bearer_methods_supported: ['header'],
              resource_documentation: 'https://github.com/your-repo/bk',
              introspection_endpoint_auth_methods_supported: []
            }));
            return;
          }

          // OAuth 2.0 Authorization Server Metadata (RFC 8414)
          // Return minimal no-auth metadata so Claude knows no OAuth server is required
          if (urlPath === '/.well-known/oauth-authorization-server') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': 'Content-Type, Authorization'
            });
            res.end(JSON.stringify({
              issuer: origin,
              response_types_supported: [],
              grant_types_supported: [],
              token_endpoint_auth_methods_supported: []
            }));
            return;
          }

          // Health probe / browser root
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization'
          });
          res.end(JSON.stringify({
            status: 'ok',
            name: 'ai-brain-remote',
            version: '0.1.0',
            protocolVersion: '2024-11-05'
          }));
          return;
        }

        // Run rate limiting
        this.runMiddleware([this.rateLimiter.middleware()], req, res, () => {
          this.handleMCPRequest(req, res);
        });
      });

      // Handle WebSocket upgrade for instant Chrome Extension push & keep-alive
      this.server.on('upgrade', (req, socket, head) => {
        const client = this.wsHub.handleUpgrade(req, socket, head);
        if (client) {
          // Immediately flush any pending jobs upon client connect
          try {
            const pending = listPendingConsultations(1);
            if (pending && pending.length > 0) {
              const formatted = this.formatConsultationForDispatch(pending[0]);
              this.wsHub.send(client, { type: 'job', consultation: formatted });
            }
          } catch {}
        }
      });

      this.server.listen(this.port, this.host, () => {
        console.log(`🧠 Remote MCP Server listening on http://${this.host}:${this.port}`);
        console.log(`   Protocol: Streamable HTTP MCP + RFC 6455 WebSocket`);
        console.log(`   RBAC: Consultation workflow only`);
        console.log(`   Auth: ${this.tokenHash ? 'Enabled (Bearer token)' : 'Disabled (local only)'}`);
        
        RemoteMCPServer.activeServer = this;
        this.wsHub.startHeartbeat(20000); // 20s heartbeat resets Chrome 116+ SW 30s idle timer
        this.wsHub.onMessage((data) => {
          if (data && data.type === 'draft_result' && data.requestId) {
            this.resolveDraftRequest(data);
          }
        });

        // Subscribe to newly created consultations for 0ms WebSocket push
        this.unsubscribeConsultation = onConsultationCreated((consultation) => {
          if (consultation && consultation.status === 'READY_FOR_CLAUDE') {
            this.broadcastJob(consultation);
          }
        });

        resolve();
      });

      this.server.on('error', (error) => {
        console.error('Server error:', error);
        reject(error);
      });
    });
  }

  parkClarificationResponse(sendJson, consultId, row, rowMeta, info) {
    const db = getDatabase();
    const parkMeta = {
      ...rowMeta,
      needsClarification: true,
      clarificationKind: info.clarificationKind,
      proposal: info.proposal,
      userQuestions: info.userQuestions,
      autoResolved: info.autoResolved,
      threadId: info.threadId,
      chatUrl: info.chatUrl,
      provider: info.provider,
      mode: info.mode,
      hopCount: info.hopCount
    };
    db.prepare('UPDATE consultations SET response_metadata = ? WHERE id = ?').run(JSON.stringify(parkMeta), consultId);
    sendJson(200, {
      success: true,
      status: info.status,
      needsClarification: true,
      clarificationKind: info.clarificationKind,
      proposal: info.proposal,
      userQuestions: info.userQuestions,
      autoResolved: info.autoResolved,
      provider: info.provider,
      consultationId: consultId,
      threadId: info.threadId,
      chatUrl: info.chatUrl,
      responseText: row.response_text,
      latencyMs: Date.now() - info.startTime
    });
  }

  awaitConsultationTurn(consultationId, provider, timeoutMs) {
    const db = getDatabase();
    const startTime = Date.now();
    return new Promise((resolve) => {
      let settled = false;
      let pollInterval = null;
      let unsubscribe = null;

      const settle = (result) => {
        if (settled) return;
        settled = true;
        if (unsubscribe) { try { unsubscribe(); } catch {} }
        if (pollInterval) clearInterval(pollInterval);
        resolve(result);
      };

      // Fast path: subscribe to in-process EventEmitter (zero polling overhead)
      unsubscribe = onConsultationCompleted(consultationId, (row) => {
        if (row.status === 'READY_FOR_ANTIGRAVITY') {
          settle({ ok: true, row });
        } else if (row.status === 'REJECTED') {
          let reason = 'Consultation rejected';
          try { const m = JSON.parse(row.response_metadata || '{}'); if (m.error || m.reason) reason = m.error || m.reason; } catch {}
          settle({ ok: false, statusCode: 500, error: reason });
        }
      });

      // Safety fallback: 5s SQLite poll (handles extension responses that arrive before listener)
      pollInterval = setInterval(() => {
        const row = db.prepare('SELECT status, response_text, response_metadata FROM consultations WHERE id = ?').get(consultationId);
        if (row && row.status === 'READY_FOR_ANTIGRAVITY') {
          settle({ ok: true, row });
          return;
        }
        if (row && row.status === 'REJECTED') {
          let reason = 'Consultation rejected';
          try { const m = JSON.parse(row.response_metadata || '{}'); if (m.error || m.reason) reason = m.error || m.reason; } catch {}
          settle({ ok: false, statusCode: 500, error: reason });
          return;
        }
        if (Date.now() - startTime > timeoutMs) {
          settle({ ok: false, statusCode: 504, error: `Timeout waiting for ${provider} response (${timeoutMs / 1000}s)` });
        }
      }, 5000);

      // Also check immediately in case it's already done (race with extension)
      setTimeout(() => {
        if (settled) return;
        const row = db.prepare('SELECT status, response_text, response_metadata FROM consultations WHERE id = ?').get(consultationId);
        if (row && (row.status === 'READY_FOR_ANTIGRAVITY' || row.status === 'REJECTED')) {
          if (row.status === 'READY_FOR_ANTIGRAVITY') settle({ ok: true, row });
          else {
            let reason = 'Consultation rejected';
            try { const m = JSON.parse(row.response_metadata || '{}'); if (m.error || m.reason) reason = m.error || m.reason; } catch {}
            settle({ ok: false, statusCode: 500, error: reason });
          }
        }
      }, 50);
    });
  }

  /**
   * Formats raw consultation row with provider routing, model tier, and isolated thread URL
   */
  formatConsultationForDispatch(full) {
    if (!full) return null;
    let contextSnapshot = null;
    if (full.context_snapshot) {
      try {
        contextSnapshot = JSON.parse(full.context_snapshot);
      } catch {}
    }

    const provider = (contextSnapshot?.provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';

    const effortLevel = (contextSnapshot && contextSnapshot.reasoningEffort && contextSnapshot.reasoningEffort !== 'neon')
      ? contextSnapshot.reasoningEffort
      : (provider === 'gemini'
          ? routeNeonEffort({
              text: `${full.title} ${full.question}`,
              filesTouched: contextSnapshot?.filesTouched || 1,
              estimatedTokens: contextSnapshot?.estimatedTokens || Math.ceil((full.question || '').length / 4),
              mode: contextSnapshot?.mode || 'analysis',
              ambiguous: contextSnapshot?.ambiguous || false,
              irreversible: contextSnapshot?.irreversible || false,
              hasOracle: contextSnapshot?.hasOracle !== undefined ? contextSnapshot.hasOracle : true,
              priorFailures: contextSnapshot?.priorFailures || 0
            })
          : routeEffort({
              text: `${full.title} ${full.question}`,
              filesTouched: contextSnapshot?.filesTouched || 1,
              ambiguous: contextSnapshot?.ambiguous || false,
              irreversible: contextSnapshot?.irreversible || false,
              hasOracle: contextSnapshot?.hasOracle !== undefined ? contextSnapshot.hasOracle : true,
              priorFailures: contextSnapshot?.priorFailures || 0
            }));

    const reasoningEffort = String(effortLevel).toLowerCase();
    const modelPreference = contextSnapshot?.modelPreference
      || (provider === 'gemini'
          ? 'Neon'
          : `Sonnet 5.5 ${reasoningEffort.charAt(0).toUpperCase() + reasoningEffort.slice(1)}`);

    // Isolate thread URL tracking per provider so Gemini (/app) and Claude (/chat) never cross
    const rawThread = contextSnapshot?.ephemeral ? null : (contextSnapshot?.threadId || full.task_id || full.id);
    const threadId = rawThread ? (rawThread.startsWith(`${provider}:`) ? rawThread : `${provider}:${rawThread}`) : null;
    const activeThread = threadId ? getActiveThread(threadId) : null;

    let continueChat = false;
    let forceNewChat = false;
    let chatUrl = null;
    let turnIndex = 1;

    if (contextSnapshot?.forceNewChat || (contextSnapshot?.ephemeral && !contextSnapshot?.continueChat)) {
      forceNewChat = true;
      continueChat = false;
    } else if (contextSnapshot?.continueChat || activeThread?.chat_url) {
      continueChat = true;
      forceNewChat = false;
      chatUrl = activeThread?.chat_url || contextSnapshot?.chatUrl || null;
      turnIndex = (activeThread?.turn_count || 0) + 1;
    } else {
      forceNewChat = true;
      continueChat = false;
    }

    return {
      id: full.id,
      taskId: full.task_id,
      provider,
      mode: contextSnapshot?.mode || 'analysis',
      threadId,
      threadKey: contextSnapshot?.threadKey || threadId || null,
      scopeKey: contextSnapshot?.scopeKey !== undefined ? contextSnapshot.scopeKey : null,
      title: full.title,
      question: full.question,
      contextSnapshot,
      forceNewChat,
      continueChat,
      ephemeral: contextSnapshot?.ephemeral !== undefined
        ? Boolean(contextSnapshot.ephemeral)
        : false,
      sensitive: Boolean(contextSnapshot?.sensitive),
      lifecycleReason: contextSnapshot?.lifecycleReason || null,
      retries: contextSnapshot?.retries !== undefined ? Number(contextSnapshot.retries) : undefined,
      chatUrl,
      turnIndex,
      rawPrompt: contextSnapshot?.rawPrompt,
      modelPreference,
      reasoningEffort,
      recommendAccountRotation: Boolean(contextSnapshot?.recommendAccountRotation),
      preferredAlternateLabel: contextSnapshot?.preferredAlternateLabel || null,
      quotaZone: contextSnapshot?.quotaZone || null,
      createdAt: full.created_at
    };
  }

  /**
   * Broadcast a consultation job to all connected WebSocket extensions
   */
  broadcastJob(consultation) {
    if (this.wsHub) {
      const formatted = this.formatConsultationForDispatch(consultation);
      this.wsHub.broadcast({ type: 'job', consultation: formatted });
    }
  }

  static broadcastJob(consultation) {
    if (RemoteMCPServer.activeServer) {
      RemoteMCPServer.activeServer.broadcastJob(consultation);
    }
  }

  /**
   * Stop HTTP server
   */
  stop() {
    return new Promise((resolve) => {
      if (this.unsubscribeConsultation) {
        this.unsubscribeConsultation();
        this.unsubscribeConsultation = null;
      }
      if (this.wsHub) {
        this.wsHub.stop();
      }
      if (RemoteMCPServer.activeServer === this) {
        RemoteMCPServer.activeServer = null;
      }
      if (this.server) {
        this.server.close(() => {
          console.log('Remote MCP Server stopped');
          resolve();
        });
      } else {
        resolve();
      }
    });
  }
}

// CLI entry point
if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const tokenHash = process.env.MCP_TOKEN_HASH;
  
  if (!tokenHash) {
    console.warn('⚠️  WARNING: No MCP_TOKEN_HASH set. Server will run WITHOUT authentication.');
    console.warn('   This is only safe for local testing. Never expose to public internet.');
  }

  const server = new RemoteMCPServer({ tokenHash });
  
  server.start().catch(error => {
    console.error('Failed to start server:', error);
    process.exit(1);
  });

  // Graceful shutdown
  process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    await server.stop();
    process.exit(0);
  });
}

export default RemoteMCPServer;
