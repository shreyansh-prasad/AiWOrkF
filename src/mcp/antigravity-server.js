// Antigravity Local MCP Server (stdio JSON-RPC 2.0)
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { initDatabase, getDatabase } from '../storage/db.js';
import * as stateMachines from '../core/state-machines.js';
import { compileContext, formatContext } from '../core/context-compiler.js';
import {
  searchTasks,
  searchNotes,
  recordExperience,
  retrieveRelevantEpisodes,
  recommendAction,
  formatAttemptsForMcp
} from '../storage/fts.js';
import { readProjectIdentity } from '../storage/project-lineage.js';
import { projectOf } from '../storage/failure-text.js';
import { readNote, stageMemoryUpdate } from '../storage/vault.js';
import { parseModelResult, validateAndApplyEdits, commitEditsToDisk } from '../core/edit-validator.js';
import { compileRepairPrompt, compileClarificationReply } from '../core/prompt-compiler.js';
import { extractClarificationRequest } from '../core/clarification.js';
import { getActiveThread } from '../storage/threads.js';
import { computePodCacheKey, getPodCache } from '../storage/pod-cache.js';
import { runTask, consultDual, askDaemonHttp } from '../core/orchestrator.js';
import {
  analyzePeerResponse,
  buildReactiveFollowUpPrompt,
  formatProviderHealthAlert
} from '../core/dialogue.js';
import {
  getInboundHandoff,
  listInboundHandoffs,
  assertWorkspaceMatch,
  buildHandoffQaPlan,
  compileHandoffQaPrompt,
  hydrateStarterFiles
} from '../core/reverse-handoff.js';

/**
 * JSON-RPC 2.0 MCP Server for Antigravity IDE
 * Implements the Model Context Protocol over stdio
 */
class AntigravityMCPServer {
  constructor(options = {}) {
    this.requestId = 0;
    this.db = null;
    this.askFn = options.askFn || askDaemonHttp;
  }

  /**
   * Initialize server and database
   */
  async initialize(id, params = {}) {
    this.db = initDatabase();
    const requestedVersion = typeof params?.protocolVersion === 'string' && params.protocolVersion.trim()
      ? params.protocolVersion.trim()
      : '2024-11-05';
    return {
      protocolVersion: requestedVersion,
      serverInfo: {
        name: 'ai-brain',
        version: '0.1.0'
      },
      capabilities: {
        tools: {}
      }
    };
  }

  /**
   * Send JSON-RPC 2.0 response
   */
  sendResponse(id, result, error = null) {
    const response = {
      jsonrpc: '2.0',
      id,
      ...(error ? { error } : { result })
    };
    process.stdout.write(JSON.stringify(response) + '\n');
  }

  /**
   * Handle tools/list request
   */
  async handleToolsList() {
    return {
      tools: [
        {
          name: 'brain.create_claude_consultation',
          description: 'Create a consultation request for Claude to review and provide architectural reasoning',
          inputSchema: {
            type: 'object',
            properties: {
              taskId: { type: 'string', description: 'Related task ID (optional)' },
              title: { type: 'string', description: 'Consultation title' },
              question: { type: 'string', description: 'Question for Claude' },
              idempotencyKey: { type: 'string', description: 'Idempotency key (optional)' }
            },
            required: ['title', 'question']
          }
        },
        {
          name: 'brain.get_consultation_status',
          description: 'Check the status of a consultation request',
          inputSchema: {
            type: 'object',
            properties: {
              consultationId: { type: 'string', description: 'Consultation ID' }
            },
            required: ['consultationId']
          }
        },
        {
          name: 'brain.get_consultation_response',
          description: 'Retrieve Claude\'s response to a consultation',
          inputSchema: {
            type: 'object',
            properties: {
              consultationId: { type: 'string', description: 'Consultation ID' }
            },
            required: ['consultationId']
          }
        },
        {
          name: 'brain.validate_and_apply_consultation_edits',
          description: 'Validate and apply Claude code edits from consultation response with exact substring matching',
          inputSchema: {
            type: 'object',
            properties: {
              consultationId: { type: 'string', description: 'Consultation ID' },
              dryRun: { type: 'boolean', description: 'If true, only validate without modifying disk' }
            },
            required: ['consultationId']
          }
        },
        {
          name: 'brain.reply_consultation',
          description: 'Send user answers or proposal feedback on the exact same Claude/Gemini thread (pass wait:true for synchronous response)',
          inputSchema: {
            type: 'object',
            properties: {
              consultationId: { type: 'string', description: 'Parent consultation ID requesting input or proposal review' },
              replyText: { type: 'string', description: 'User answers, clarifications, or modifications' },
              mode: { type: 'string', description: 'Optional next mode override (edit|analysis|propose)' },
              provider: { type: 'string', description: 'Optional provider override (claude|gemini)' },
              wait: { type: 'boolean', description: 'If true, dispatch synchronously via daemon and wait for the next response' }
            },
            required: ['consultationId', 'replyText']
          }
        },
        {
          name: 'brain.dialogue_step',
          description: 'Send a dynamic response-reactive follow-up or clarifying answer on the exact SAME Claude/Gemini thread, analyze the next reply for clarity/completeness, and report explicit provider health.',
          inputSchema: {
            type: 'object',
            properties: {
              consultationId: { type: 'string', description: 'Parent consultation ID on the active thread' },
              replyText: { type: 'string', description: 'Response-specific answers, counter-questions, or follow-up prompt' },
              mode: { type: 'string', description: 'Optional mode override (analysis|edit|propose)' },
              provider: { type: 'string', description: 'Optional provider override (claude|gemini)' },
              goal: { type: 'string', description: 'Optional overarching goal for clarity/completeness checking' },
              deliverable: { type: 'string', description: 'Optional expected deliverable specification' }
            },
            required: ['consultationId', 'replyText']
          }
        },
        {
          name: 'brain.list_tasks',
          description: 'List tasks filtered by status',
          inputSchema: {
            type: 'object',
            properties: {
              status: { type: 'string', description: 'Task status filter (OPEN, CLAIMED, COMPLETED)' },
              limit: { type: 'number', description: 'Max results (default: 10)' }
            }
          }
        },
        {
          name: 'brain.claim_task',
          description: 'Claim a task for execution',
          inputSchema: {
            type: 'object',
            properties: {
              taskId: { type: 'string', description: 'Task ID to claim' },
              agentName: { type: 'string', description: 'Agent identifier' }
            },
            required: ['taskId', 'agentName']
          }
        },
        {
          name: 'brain.submit_execution_report',
          description: 'Submit execution report with terminal outputs',
          inputSchema: {
            type: 'object',
            properties: {
              taskId: { type: 'string', description: 'Task ID' },
              consultationId: { type: 'string', description: 'Consultation ID (optional)' },
              agentName: { type: 'string', description: 'Agent name' },
              commandOrAction: { type: 'string', description: 'Command or action executed' },
              stdout: { type: 'string', description: 'Standard output' },
              stderr: { type: 'string', description: 'Standard error' },
              exitCode: { type: 'number', description: 'Exit code' },
              filesChanged: { type: 'string', description: 'Changed files (JSON)' }
            },
            required: ['agentName', 'commandOrAction']
          }
        },
        {
          name: 'brain.search_memory',
          description: 'Search Obsidian vault using full-text search',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Search query' },
              limit: { type: 'number', description: 'Max results (default: 10)' }
            },
            required: ['query']
          }
        },
        {
          name: 'brain.fetch_note_section',
          description: 'Fetch specific note content from Obsidian vault',
          inputSchema: {
            type: 'object',
            properties: {
              notePath: { type: 'string', description: 'Relative path to note' }
            },
            required: ['notePath']
          }
        },
        {
          name: 'brain.run_task',
          description: 'End-to-end automated pipeline: auto-route to Claude Sonnet 5.5 or Gemini Neon, resolve codebase clarifications, validate/apply edits, and run stagnation-guarded auto-repair verification.',
          inputSchema: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'Task or question prompt' },
              provider: { type: 'string', description: 'auto | claude | gemini (default auto)' },
              mode: { type: 'string', description: 'analysis | edit | propose' },
              files: { type: 'array', items: { type: 'string' }, description: 'Explicit file paths to include' },
              fullRepo: { type: 'boolean', description: 'Attach <=150KB indexed repo bundle' },
              apply: { type: 'boolean', description: 'Apply validated edits to disk (default true in edit mode)' },
              repair: { type: 'boolean', description: 'Run auto-repair loop on verification failures' },
              verifyCommand: { type: 'string', description: 'Verification shell command (e.g. npm test)' },
              resumeConsultationId: { type: 'string', description: 'Optional parent consultation ID to resume' },
              sessionKey: { type: 'string', description: 'Bind to persistent normal project chat thread across turns (set for ongoing project work)' },
              persist: { type: 'boolean', description: 'Force persistent normal chat even for stateless one-offs (conflicts with sensitive/ephemeral)' },
              ephemeral: { type: 'boolean', description: 'Explicitly control Claude Incognito / Gemini Temporary Chat (omitted = automatic sweet-spot policy: ephemeral for stateless one-offs, fan-out races, ad-hoc blind reviews; persistent for workspace/file-grounded tasks, edits, sessions)' },
              sensitive: { type: 'boolean', description: 'Flag prompt as sensitive/secret/one-off PII: forces Claude Incognito / Gemini Temporary fail-closed (never persisted in History or Antigravity group)' },
              effort: { type: 'string', description: 'low | medium | high | extra | max' },
              forceEffort: { type: 'boolean', description: 'Bypass quota-aware effort step-down when true' },
              parallel: { type: 'boolean', description: 'Race Claude and Gemini concurrently and return fastest valid response' },
              parallelHypotheses: { type: 'boolean', description: 'Run up to 2 isolated parallel repair hypotheses and apply the smallest passing diff' }
            },
            required: ['question']
          }
        },
        {
          name: 'brain.consult_dual',
          description: 'Consult Claude Sonnet 5.5 and Gemini Neon in parallel (or single best provider with dual:false) and compare responses.',
          inputSchema: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'Architecture/review question' },
              fullRepo: { type: 'boolean', description: 'Attach indexed repo bundle' },
              forceNewChat: { type: 'boolean', description: 'Start fresh chats on both tabs' },
              dual: { type: 'boolean', description: 'Query both Claude and Gemini (default true in MCP, false when single-provider desired)' },
              sessionKey: { type: 'string', description: 'Bind to persistent normal project chat thread across turns' },
              persist: { type: 'boolean', description: 'Force normal persistent chat (conflicts with sensitive/ephemeral)' },
              ephemeral: { type: 'boolean', description: 'Explicitly control Claude Incognito / Gemini Temporary Chat (omitted = automatic sweet-spot policy based on files/fullRepo/sessionKey/sensitive)' },
              sensitive: { type: 'boolean', description: 'Flag prompt as sensitive/secret: forces fail-closed Incognito / Temporary Chat' },
              effort: { type: 'string', description: 'Optional effort level override (low | medium | high | extra | max)' },
              forceEffort: { type: 'boolean', description: 'Bypass quota-aware effort step-down when true' }
            },
            required: ['question']
          }
        },
        {
          name: 'brain.list_handoffs',
          description: 'List reverse handoffs initiated from Claude Web or Gemini Neon, flagging workspace affinity',
          inputSchema: {
            type: 'object',
            properties: {
              workspaceRoot: { type: 'string', description: 'Active IDE workspace path to filter by (optional)' },
              status: { type: 'string', description: 'Optional status filter (READY_FOR_ANTIGRAVITY, CLAIMED, QA_COMPLETE)' }
            }
          }
        },
        {
          name: 'brain.claim_handoff',
          description: 'Claim an inbound Claude/Gemini handoff after enforcing WRONG_WORKSPACE_MISMATCH guard; returns structured briefing & proposed Q&A plan for user confirmation BEFORE contacting peer AI.',
          inputSchema: {
            type: 'object',
            properties: {
              handoffId: { type: 'string', description: 'Inbound handoff ID (handoff_...)' },
              workspaceRoot: { type: 'string', description: 'Exact current Antigravity workspace directory path (required guardrail)' }
            },
            required: ['handoffId', 'workspaceRoot']
          }
        },
        {
          name: 'brain.run_handoff_qa',
          description: 'Execute Mode A (New Project Starter Pack + clarification) or Mode B (Ongoing Project 6-point cross-examination) back in the same Claude/Gemini chat. REQUIRES userApproved:true after asking the user first.',
          inputSchema: {
            type: 'object',
            properties: {
              handoffId: { type: 'string', description: 'Inbound handoff ID' },
              workspaceRoot: { type: 'string', description: 'Exact current Antigravity workspace directory path' },
              userApproved: { type: 'boolean', description: 'MUST be true only after presenting planned Q&A questions to user and receiving explicit confirmation' },
              extraQuestions: { type: 'array', items: { type: 'string' }, description: 'Optional user questions to include' }
            },
            required: ['handoffId', 'workspaceRoot', 'userApproved']
          }
        },
        {
          name: 'brain.hydrate_starter_files',
          description: 'Safely write Starter Pack files inside targetWorkspace after workspace guard check',
          inputSchema: {
            type: 'object',
            properties: {
              handoffId: { type: 'string', description: 'Inbound handoff ID' },
              workspaceRoot: { type: 'string', description: 'Exact current Antigravity workspace directory path' },
              starterFilesMap: { type: 'object', description: 'Map of relative file paths to file contents (e.g. {"GOALS.md": "..."})' }
            },
            required: ['handoffId', 'workspaceRoot', 'starterFilesMap']
          }
        },
        {
          name: 'brain.get_quota',
          description: 'Inspect live remaining token/quota headroom across Claude Switch accounts and Gemini Neon before routing heavy tasks.',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'brain.recall_experiences',
          description: 'Recall past attempts (failures & fixes) for the active project in terse 1-line text. Requires projectId or workspaceRoot.',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              projectId: { type: 'string' },
              workspaceRoot: { type: 'string' },
              outcome: { type: 'string' },
              limit: { type: 'number' }
            },
            required: ['query']
          }
        },
        {
          name: 'brain.record_experience',
          description: 'Save a tried action and outcome (success, failure, or partial) scoped to a project. Self-reports are recall-only (0 Beta weight).',
          inputSchema: {
            type: 'object',
            properties: {
              projectId: { type: 'string' },
              workspaceRoot: { type: 'string' },
              task: { type: 'string' },
              action: { type: 'string' },
              outcome: { type: 'string' },
              errorSignature: { type: 'string' },
              fixedBy: { type: 'string' }
            },
            required: ['action']
          }
        },
        {
          name: 'brain.recommend_action',
          description: 'Recommend best verifier-backed action for a task inside one project (never failure-only; 0 weight on backfill/MCP claims).',
          inputSchema: {
            type: 'object',
            properties: {
              task: { type: 'string' },
              projectId: { type: 'string' },
              workspaceRoot: { type: 'string' }
            },
            required: ['task']
          }
        }
      ]
    };
  }

  /**
   * Handle tools/call request
   */
  async handleToolCall(params) {
    const { name, arguments: args } = params;

    try {
      switch (name) {
        case 'brain.create_claude_consultation':
          return await this.createClaudeConsultation(args);
        
        case 'brain.get_consultation_status':
          return await this.getConsultationStatus(args);
        
        case 'brain.get_consultation_response':
          return await this.getConsultationResponse(args);

        case 'brain.validate_and_apply_consultation_edits':
          return await this.validateAndApplyConsultationEdits(args);

        case 'brain.reply_consultation':
          return await this.replyConsultation(args);

        case 'brain.dialogue_step':
          return await this.dialogueStep(args);
        
        case 'brain.list_tasks':
          return await this.listTasks(args);
        
        case 'brain.claim_task':
          return await this.claimTask(args);
        
        case 'brain.submit_execution_report':
          return await this.submitExecutionReport(args);
        
        case 'brain.search_memory':
          return await this.searchMemory(args);
        
        case 'brain.fetch_note_section':
          return await this.fetchNoteSection(args);

        case 'brain.run_task':
          return await this.runAutomatedTask(args);

        case 'brain.consult_dual':
          return await this.consultDualModels(args);

        case 'brain.list_handoffs':
          return await this.listHandoffsTool(args);

        case 'brain.claim_handoff':
          return await this.claimHandoffTool(args);

        case 'brain.run_handoff_qa':
          return await this.runHandoffQaTool(args);

        case 'brain.hydrate_starter_files':
          return await this.hydrateStarterFilesTool(args);

        case 'brain.get_quota':
          return await this.getQuotaTool();

        case 'brain.recall_experiences':
          return await this.recallExperiencesTool(args);

        case 'brain.record_experience':
          return await this.recordExperienceTool(args);

        case 'brain.recommend_action':
          return await this.recommendActionTool(args);
        
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (error) {
      throw {
        code: -32603,
        message: error.message
      };
    }
  }

  // Tool implementations
  async createClaudeConsultation(args) {
    const { taskId, title, question, idempotencyKey } = args;
    
    // Compile context
    const context = await compileContext({
      question,
      taskId
    });
    
    const consultation = stateMachines.createConsultation({
      taskId,
      title,
      question,
      contextSnapshot: formatContext(context),
      idempotencyKey
    });

    return {
      content: [{
        type: 'text',
        text: `✅ Consultation created: ${consultation.id}\n\nStatus: ${consultation.status}\n\nClaude can now pick this up via the remote MCP endpoint.`
      }]
    };
  }

  async getConsultationStatus(args) {
    const db = getDatabase();
    const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(args.consultationId);
    
    if (!consultation) {
      throw new Error('Consultation not found');
    }

    return {
      content: [{
        type: 'text',
        text: `Consultation Status: ${consultation.status}\n\nTitle: ${consultation.title}\nCreated: ${new Date(consultation.created_at * 1000).toISOString()}\n${consultation.answered_at ? `Answered: ${new Date(consultation.answered_at * 1000).toISOString()}` : ''}`
      }]
    };
  }

  async getConsultationResponse(args) {
    const db = getDatabase();
    const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(args.consultationId);
    
    if (!consultation) {
      throw new Error('Consultation not found');
    }

    if (consultation.status !== 'READY_FOR_ANTIGRAVITY' && consultation.status !== 'APPLIED') {
      return {
        content: [{
          type: 'text',
          text: `Consultation not yet answered. Current status: ${consultation.status}`
        }]
      };
    }

    let meta = {};
    try { meta = JSON.parse(consultation.response_metadata || '{}'); } catch {}
    const clarification = extractClarificationRequest(consultation.response_text);

    if (meta.needsClarification || clarification.needsClarification) {
      const kind = meta.clarificationKind || clarification.kind;
      const statusLabel = kind === 'PROPOSAL' ? 'PROPOSAL_READY' : 'NEEDS_USER_INPUT';
      const proposal = meta.proposal || clarification.proposal || '';
      const questions = (Array.isArray(meta.userQuestions) && meta.userQuestions.length > 0)
        ? meta.userQuestions
        : [...clarification.userQuestions, ...clarification.codeQuestions];

      const lines = [`[${statusLabel}] Consultation ${consultation.id}`];
      if (meta.threadId) lines.push(`Thread: ${meta.threadId}`);
      if (meta.chatUrl) lines.push(`Chat URL: ${meta.chatUrl}`);
      if (proposal) lines.push(`\nProposal:\n${proposal}`);
      if (questions.length > 0) {
        lines.push('\nQuestions needing input:');
        questions.forEach((q, idx) => lines.push(`${idx + 1}. ${q.text || q.query || q.path}`));
      }
      lines.push('\nUse `brain.reply_consultation` to reply on this exact thread.');
      lines.push(`\n---\n${consultation.response_text}`);

      return {
        content: [{
          type: 'text',
          text: lines.join('\n')
        }]
      };
    }

    return {
      content: [{
        type: 'text',
        text: `# Claude's Response\n\n${consultation.response_text}\n\n---\nAnswered at: ${new Date(consultation.answered_at * 1000).toISOString()}`
      }]
    };
  }

  async replyConsultation(args) {
    if (args?.wait === true) {
      return await this.dialogueStep(args);
    }
    const { consultationId, replyText, mode, provider } = args;
    const db = getDatabase();
    const parent = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
    if (!parent) {
      throw new Error(`Consultation not found: ${consultationId}`);
    }

    let pSnap = {};
    let pMeta = {};
    try { pSnap = JSON.parse(parent.context_snapshot || '{}'); } catch {}
    try { pMeta = JSON.parse(parent.response_metadata || '{}'); } catch {}

    const resolvedProvider = provider || pMeta.provider || pSnap.provider || 'claude';
    const rawThread = pMeta.threadId || pSnap.threadId || parent.task_id || parent.id;
    const threadId = rawThread.includes(':') ? rawThread : `${resolvedProvider}:${rawThread}`;
    const storedThread = getActiveThread(threadId);
    const chatUrl = pMeta.chatUrl || storedThread?.chat_url || pSnap.chatUrl || null;
    const resumeMode = mode || pMeta.mode || (pSnap.mode === 'propose' ? 'edit' : pSnap.mode) || 'edit';

    const prompt = compileClarificationReply({
      consultationId,
      userReply: replyText,
      resumeMode
    });

    const child = stateMachines.createConsultation({
      taskId: parent.task_id || null,
      title: `Reply: ${parent.title}`.slice(0, 60),
      question: prompt,
      skipCache: true,
      contextSnapshot: JSON.stringify({
        provider: resolvedProvider,
        mode: resumeMode,
        rawPrompt: true,
        threadId,
        chatUrl: chatUrl || undefined,
        continueChat: true,
        forceNewChat: false,
        parentConsultationId: consultationId
      })
    });

    return {
      content: [{
        type: 'text',
        text: `✅ Follow-up queued: ${child.id}\nThread: ${threadId}\nChat URL: ${chatUrl || 'pending active tab'}\nStatus: ${child.status}`
      }]
    };
  }

  async dialogueStep(args) {
    const { consultationId, replyText, mode, provider, goal = '', deliverable = '' } = args;
    const db = getDatabase();
    const parent = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
    if (!parent) {
      throw new Error(`Consultation not found: ${consultationId}`);
    }

    let pSnap = {};
    let pMeta = {};
    try { pSnap = JSON.parse(parent.context_snapshot || '{}'); } catch {}
    try { pMeta = JSON.parse(parent.response_metadata || '{}'); } catch {}

    const resolvedProvider = (provider || pMeta.provider || pSnap.provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
    const resumeMode = mode || pMeta.mode || (pSnap.mode === 'propose' ? 'edit' : pSnap.mode) || 'analysis';
    const compiledReply = compileClarificationReply({
      consultationId,
      userReply: replyText,
      resumeMode,
      provider: resolvedProvider
    });

    try {
      const outcome = await this.askFn({
        question: compiledReply,
        provider: resolvedProvider,
        mode: resumeMode,
        resumeConsultationId: consultationId,
        maxAutoHops: 5,
        noBridge: true,
        modelPreference: resolvedProvider === 'gemini' ? 'Neon' : undefined
      });
      const analysis = analyzePeerResponse({
        provider: outcome?.provider || resolvedProvider,
        responseText: outcome?.responseText || '',
        goal,
        deliverable,
        mode: resumeMode,
        error: outcome && outcome.success === false ? (outcome.error || 'Provider failed') : null,
        errorClass: outcome?.errorClass || null,
        chatUrl: outcome?.chatUrl || pMeta.chatUrl || null
      });
      const suggestedFollowUp = analysis.outcomeClass === 'INCOMPLETE_OR_SHALLOW'
        ? buildReactiveFollowUpPrompt({
            provider: resolvedProvider,
            previousResponse: outcome?.responseText || '',
            analysis,
            goal,
            deliverable
          })
        : '';

      const lines = [
        analysis.health?.alert ? `⚠️ ${analysis.health.alert}` : null,
        `[${analysis.outcomeClass}] Consultation ${outcome?.consultationId || consultationId} (${resolvedProvider})`,
        outcome?.chatUrl ? `Chat URL: ${outcome.chatUrl}` : null,
        analysis.questionsForAntigravity?.length
          ? `Questions from peer:\n${analysis.questionsForAntigravity.map((q, idx) => `${idx + 1}. ${q.text || q.query || q.path}`).join('\n')}`
          : null,
        suggestedFollowUp ? `\nSuggested Reactive Follow-Up:\n${suggestedFollowUp}` : null,
        outcome?.responseText ? `\n${outcome.responseText}` : null
      ].filter(Boolean);

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (err) {
      const errHealth = formatProviderHealthAlert({
        provider: resolvedProvider,
        ok: false,
        errorClass: err?.errorClass || null,
        error: err?.message || String(err),
        chatUrl: err?.chatUrl || pMeta.chatUrl || null
      });
      return {
        content: [{
          type: 'text',
          text: `⚠️ ${errHealth.alert}\nParent Consultation: ${consultationId}`
        }]
      };
    }
  }

  async validateAndApplyConsultationEdits(args) {
    const { consultationId, dryRun = false } = args;
    const db = getDatabase();
    const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
    
    if (!consultation || !consultation.response_text) {
      throw new Error('Consultation or response not found');
    }

    const parsed = parseModelResult(consultation.response_text);
    const clarification = extractClarificationRequest(consultation.response_text);
    if (parsed.edits.length === 0 && parsed.creates.length === 0) {
      if (clarification.needsClarification) {
        return {
          content: [{
            type: 'text',
            text: `⏸️ Consultation ${consultationId} paused (${clarification.kind}) and cannot apply edits yet.\nSummary: ${parsed.summary || clarification.proposal || 'Clarification needed'}\nUse \`brain.reply_consultation\` to continue on the same thread.`
          }]
        };
      }
      return {
        content: [{
          type: 'text',
          text: `ℹ️ No code edits or file creates found in consultation ${consultationId} (mode may be analysis).\nStatus: ${parsed.status}\nSummary: ${parsed.summary || 'None'}`
        }]
      };
    }

    const validation = validateAndApplyEdits(parsed.edits, (relPath) => {
      const fullPath = path.resolve(process.cwd(), relPath);
      return fs.readFileSync(fullPath, 'utf-8');
    });

    if (!validation.valid) {
      const repairPrompt = compileRepairPrompt({ error: validation.error });
      return {
        content: [{
          type: 'text',
          text: `❌ Edit validation failed!\n${validation.error}\n\nSuggested Repair Turn Prompt:\n\`\`\`\n${repairPrompt}\n\`\`\``
        }]
      };
    }

    if (!dryRun) {
      commitEditsToDisk(validation.modifiedFiles, parsed.creates, process.cwd());
      db.prepare("UPDATE consultations SET status = 'APPLIED' WHERE id = ?").run(consultationId);
    }

    return {
      content: [{
        type: 'text',
        text: `✅ ${dryRun ? 'Validated successfully (dry run)' : 'Applied successfully'}: ${parsed.edits.length} edit(s), ${parsed.creates.length} create(s).\nStatus: APPLIED`
      }]
    };
  }

  async listTasks(args) {
    const db = getDatabase();
    const { status, limit = 10 } = args;
    
    let query = 'SELECT * FROM tasks';
    const params = [];
    
    if (status) {
      query += ' WHERE status = ?';
      params.push(status);
    }
    
    query += ' ORDER BY priority DESC, created_at DESC LIMIT ?';
    params.push(limit);
    
    const tasks = db.prepare(query).all(...params);

    const taskList = tasks.map(t => 
      `- ${t.id}: ${t.title} [${t.status}] (Priority: ${t.priority})`
    ).join('\n');

    return {
      content: [{
        type: 'text',
        text: `Found ${tasks.length} task(s):\n\n${taskList}`
      }]
    };
  }

  async claimTask(args) {
    const result = stateMachines.claimTask(args.taskId, args.agentName);
    
    if (!result) {
      throw new Error('Task not available for claiming');
    }

    return {
      content: [{
        type: 'text',
        text: `✅ Task claimed: ${result.title}\n\nLease expires at: ${new Date(result.lease_expires_at * 1000).toISOString()}`
      }]
    };
  }

  async submitExecutionReport(args) {
    const report = stateMachines.submitExecutionReport(args);

    return {
      content: [{
        type: 'text',
        text: `✅ Execution report submitted: ${report.id}\n\nCommand: ${report.command_or_action}\nExit Code: ${report.exit_code || 'N/A'}`
      }]
    };
  }

  async searchMemory(args) {
    const results = searchNotes(args.query, args.limit || 10);
    
    if (results.length === 0) {
      return {
        content: [{
          type: 'text',
          text: 'No results found.'
        }]
      };
    }

    const formatted = results.map((r, i) => 
      `${i + 1}. **${r.note_path}**${r.heading ? ` > ${r.heading}` : ''}\n   ${r.content_snippet.replace(/<\/?mark>/g, '')}`
    ).join('\n\n');

    return {
      content: [{
        type: 'text',
        text: `Found ${results.length} result(s):\n\n${formatted}`
      }]
    };
  }

  async fetchNoteSection(args) {
    const note = readNote(args.notePath);

    return {
      content: [{
        type: 'text',
        text: note.fullContent
      }]
    };
  }

  async runAutomatedTask(args) {
    const res = await runTask(args);
    const lines = [
      res.alerts?.length ? res.alerts.map(a => `⚠️ ${a}`).join('\n') : null,
      `[${res.status || (res.ok ? 'DONE' : 'FAILED')}] Provider: ${res.provider || 'auto'} (verified=${Boolean(res.verified)}, turns=${res.turnsUsed || 1}, repairs=${res.repairsUsed || 0})`,
      res.quotaPlan ? `Quota: ${res.quotaPlan.zone} (${res.quotaPlan.remainingPct ?? '?'}% left) — ${res.quotaPlan.reason}` : null,
      res.chatUrl ? `Chat URL: ${res.chatUrl}` : null,
      res.consultationId ? `Consultation ID: ${res.consultationId}` : null,
      res.filesModified?.length ? `Modified: ${res.filesModified.join(', ')}` : null,
      res.error ? `Error: ${res.error}` : null,
      res.userQuestions?.length ? `Questions from peer:\n${res.userQuestions.map((q, idx) => `${idx + 1}. ${q.text || q.query || q.path}`).join('\n')}` : null,
      res.proposal ? `Proposal:\n${res.proposal}` : null,
      res.responseText ? `\n${res.responseText}` : null
    ].filter(Boolean);
    return {
      content: [{ type: 'text', text: lines.join('\n') }]
    };
  }

  async consultDualModels(args) {
    const res = await consultDual(args);
    const alertBlock = Array.isArray(res.alerts) && res.alerts.length > 0
      ? `⚠️ PROVIDER HEALTH ALERTS\n${res.alerts.map(a => `- ${a}`).join('\n')}\n`
      : null;
    const formatSection = (title, entry) => {
      const metaLine = entry.ok
        ? `Status: ${entry.status || 'DONE'} | Turns: ${entry.turnsUsed || 1}${entry.chatUrl ? ` | Chat: ${entry.chatUrl}` : ''}${entry.consultationId ? ` | ID: ${entry.consultationId}` : ''}`
        : `Unavailable: ${entry.error}`;
      const qs = entry.questionsForAntigravity?.length
        ? `\nQuestions from peer:\n${entry.questionsForAntigravity.map((q, i) => `${i + 1}. ${q.text || q.query || q.path}`).join('\n')}`
        : '';
      return `${title}\n${metaLine}${qs}\n\n${entry.ok ? (entry.responseText || '') : (entry.health?.alert || entry.error || '')}`;
    };
    const lines = [
      alertBlock,
      formatSection('## Claude Sonnet 5.5', res.claude),
      formatSection('## Gemini Neon', res.gemini)
    ].filter(Boolean);
    return {
      content: [{ type: 'text', text: lines.join('\n\n') }]
    };
  }

  async listHandoffsTool(args = {}) {
    const handoffs = listInboundHandoffs({ workspaceRoot: args.workspaceRoot || null, status: args.status || null });
    if (handoffs.length === 0) {
      return { content: [{ type: 'text', text: 'No matching inbound handoffs found.' }] };
    }
    const text = handoffs.map((h, i) =>
      `${i + 1}. **${h.id}** — ${h.project_name} (${h.is_new_project ? 'NEW_PROJECT' : 'ONGOING_PROJECT'})\n` +
      `   Workspace: ${h.target_workspace} | Provider: ${h.provider} | Status: ${h.status}\n` +
      `   Summary: ${h.summary}`
    ).join('\n\n');
    return { content: [{ type: 'text', text: text }] };
  }

  async claimHandoffTool(args) {
    const handoff = getInboundHandoff(args.handoffId);
    assertWorkspaceMatch(handoff, args.workspaceRoot);

    const db = getDatabase();
    db.prepare(`UPDATE inbound_handoffs SET status = 'CLAIMED', updated_at = unixepoch() WHERE id = ?`).run(handoff.id);
    const plan = buildHandoffQaPlan(handoff, args.workspaceRoot);

    const lines = [
      `✅ Claimed Handoff **${handoff.id}** (${plan.mode})`,
      `- **Project:** ${handoff.project_name}`,
      `- **Target Workspace:** ${handoff.target_workspace}`,
      `- **Provider:** ${handoff.provider} (${plan.threadStrategy})`,
      handoff.chat_url ? `- **Chat URL:** ${handoff.chat_url}` : null,
      `- **Full Verbatim Transcript File:** ${handoff.handoff_file_path}`,
      `- **Summary:** ${handoff.summary}`,
      '',
      '### Mandatory Pre-Q&A Gate',
      'Ask the user for confirmation BEFORE calling `brain.run_handoff_qa` (`userApproved: true`). Planned Q&A focus:',
      ...plan.plannedQuestions.map((q, idx) => `${idx + 1}. ${q}`)
    ].filter(Boolean);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  async runHandoffQaTool(args) {
    if (args.userApproved !== true) {
      throw new Error('USER_APPROVAL_REQUIRED: Ask the user before starting follow-up Q&A and pass userApproved: true once confirmed.');
    }

    const handoff = getInboundHandoff(args.handoffId);
    assertWorkspaceMatch(handoff, args.workspaceRoot);

    const db = getDatabase();
    db.prepare(`UPDATE inbound_handoffs SET status = 'QA_APPROVED', qa_status = 'APPROVED_BY_USER', updated_at = unixepoch() WHERE id = ?`).run(handoff.id);

    const prompt = compileHandoffQaPrompt(handoff, {
      workspaceRoot: args.workspaceRoot,
      extraQuestions: args.extraQuestions || []
    });

    const isSeedNeeded = Boolean(handoff.is_ephemeral_source);
    const outcome = await this.askFn({
      question: prompt,
      provider: handoff.provider,
      mode: 'propose',
      persist: true,
      ephemeral: false,
      forceNewChat: isSeedNeeded,
      chatUrl: isSeedNeeded ? undefined : (handoff.chat_url || undefined),
      sessionKey: `handoff:${handoff.id}`,
      repoRoot: handoff.target_workspace,
      noBridge: false
    });

    db.prepare(`
      UPDATE inbound_handoffs
      SET status = 'QA_COMPLETE',
          qa_status = 'DONE',
          seed_consultation_id = COALESCE(seed_consultation_id, ?),
          chat_url = COALESCE(?, chat_url),
          updated_at = unixepoch()
      WHERE id = ?
    `).run(outcome.consultationId || null, outcome.chatUrl || null, handoff.id);

    const lines = [
      `[${outcome.status || 'DONE'}] Q&A completed via ${handoff.provider}`,
      outcome.chatUrl ? `Chat URL: ${outcome.chatUrl}` : null,
      outcome.consultationId ? `Consultation ID: ${outcome.consultationId}` : null,
      '',
      outcome.responseText || ''
    ].filter(Boolean);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  async hydrateStarterFilesTool(args) {
    const res = hydrateStarterFiles({
      handoffId: args.handoffId,
      workspaceRoot: args.workspaceRoot,
      starterFilesMap: args.starterFilesMap || {}
    });
    return {
      content: [{
        type: 'text',
        text: `✅ Hydrated ${res.written.length} Starter File(s) in ${res.targetWorkspace}:\n- ${res.written.join('\n- ')}`
      }]
    };
  }

  async getQuotaTool() {
    const lanes = stateMachines.getProviderLaneStates();
    const cq = lanes.claude?.quota || null;
    const gq = lanes.gemini?.quota || null;
    const lines = [
      `Claude Lane: ${lanes.claude?.state || 'READY'} | Zone: ${cq?.zone || 'UNKNOWN'} | Remaining: ${cq?.remainingPct ?? '?'}% (5h=${cq?.sessionPct ?? '?'}%, 7d=${cq?.weeklyPct ?? '?'}%, chatTokens=${cq?.chatTotalTokens ?? 0})`,
      cq?.bestAlternateLabel ? `  Best ClaudeSwitch Alternate: ${cq.bestAlternateLabel} (${cq.bestAlternateRemainingPct ?? '?'}% left, available=${cq.availableAlternates ?? 0})` : '  Best ClaudeSwitch Alternate: none',
      `Gemini Lane: ${lanes.gemini?.state || 'READY'} | Zone: ${gq?.zone || 'UNKNOWN'} | Remaining: ${gq?.remainingPct ?? '?'}% (promptsLeft=${gq?.remainingPrompts ?? '?'}, neonAvailable=${gq?.neonAvailable !== false})`
    ];
    return {
      content: [{ type: 'text', text: lines.join('\n') }]
    };
  }

  resolveExperienceScope(args = {}) {
    const workspace = args.workspaceRoot || null;
    const ident = workspace ? readProjectIdentity(workspace) : null;
    const projectId = args.projectId || ident?.projectId || null;
    const gitRemote = workspace ? projectOf(workspace) : null;
    return { projectId, gitRemote, workspace };
  }

  async recallExperiencesTool(args = {}) {
    const scope = this.resolveExperienceScope(args);
    if (!scope.projectId && !scope.gitRemote && !scope.workspace) {
      return { content: [{ type: 'text', text: 'projectId or workspaceRoot required (fail-closed).' }] };
    }
    const hits = retrieveRelevantEpisodes({
      query: args.query || '',
      projectId: scope.projectId,
      gitRemote: scope.gitRemote,
      workspace: scope.workspace,
      outcome: args.outcome || null,
      limit: Math.max(1, Math.min(10, Number(args.limit) || 3))
    });
    return { content: [{ type: 'text', text: formatAttemptsForMcp(hits) }] };
  }

  async recordExperienceTool(args = {}) {
    const scope = this.resolveExperienceScope(args);
    if (!scope.projectId && !scope.gitRemote && !scope.workspace) {
      return { content: [{ type: 'text', text: 'projectId or workspaceRoot required (fail-closed).' }] };
    }
    const saved = recordExperience({
      projectId: scope.projectId,
      gitRemote: scope.gitRemote,
      workspace: scope.workspace || '',
      task: args.task || '',
      action: args.action || '',
      outcome: args.outcome || 'failure',
      errorSignature: args.errorSignature || '',
      fixedBy: args.fixedBy || null,
      source: 'mcp'
    });
    return {
      content: [{ type: 'text', text: saved ? `Recorded ${saved.outcome} (#${saved.id}, recall-only).` : 'Nothing recorded.' }]
    };
  }

  async recommendActionTool(args = {}) {
    const scope = this.resolveExperienceScope(args);
    if (!scope.projectId && !scope.gitRemote && !scope.workspace) {
      return { content: [{ type: 'text', text: 'projectId or workspaceRoot required (fail-closed).' }] };
    }
    const rec = recommendAction({
      projectId: scope.projectId,
      gitRemote: scope.gitRemote,
      workspace: scope.workspace,
      task: args.task || ''
    });
    if (!rec) {
      return { content: [{ type: 'text', text: 'No verifier-backed experience yet.' }] };
    }
    return {
      content: [{
        type: 'text',
        text: `confidence ${rec.confidence.toFixed(2)} (${rec.successCount} ok, ${rec.failureCount} fail, ${rec.partialCount} partial): ${rec.recommendedAction}`
      }]
    };
  }

  /**
   * Handle incoming JSON-RPC message
   */
  async handleMessage(message) {
    let id = null;
    let isNotification = false;
    try {
      const request = JSON.parse(message);
      const { method, params } = request;
      id = request.id;
      isNotification = id === undefined || id === null;

      // JSON-RPC 2.0 notifications (including notifications/initialized) must not receive a response.
      if (isNotification) {
        return;
      }

      let result;
      switch (method) {
        case 'initialize':
          result = await this.initialize(id, params);
          break;

        case 'ping':
          result = {};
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

      this.sendResponse(id, result);
    } catch (error) {
      if (isNotification) return;
      const errorObj = error.code ? error : { code: -32603, message: error.message };
      this.sendResponse(id ?? null, null, errorObj);
    }
  }

  /**
   * Start stdio server
   */
  start() {
    const rl = createInterface({
      input: process.stdin,
      terminal: false
    });

    let controlQueue = Promise.resolve();
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Parse errors still go through serialized handleMessage error reporting.
      }
      if (parsed && parsed.method === 'tools/call') {
        void this.handleMessage(line);
        return;
      }
      controlQueue = controlQueue.then(() => this.handleMessage(line));
    });
  }
}

// Start server if run directly
if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const server = new AntigravityMCPServer();
  server.start();
}

export default AntigravityMCPServer;
