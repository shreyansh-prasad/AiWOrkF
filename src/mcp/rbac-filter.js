// RBAC Filter: Restrict Remote Tools to Consultation Workflow Only
import * as stateMachines from '../core/state-machines.js';
import { searchNotes } from '../storage/fts.js';
import { compileContext, formatContext } from '../core/context-compiler.js';
import { formatRepoTree, readRepoFile, outlineRepoFile, searchRepoText } from '../core/repo-explorer.js';
import { getDatabase } from '../storage/db.js';

/**
 * Allowlisted tools for Claude remote access
 * STRICTLY LIMITED to consultation workflow + read-only repo exploration
 */
const ALLOWED_TOOLS = new Set([
  'brain.list_pending_consultations',
  'brain.get_consultation_context',
  'brain.submit_consultation_response',
  'brain.search_memory', // Read-only memory search only
  'brain.repo_tree',
  'brain.repo_read_file',
  'brain.repo_search',
  'brain.repo_outline'
]);

/**
 * Blocked tools (never exposed remotely)
 */
const BLOCKED_TOOLS = new Set([
  'brain.claim_task',
  'brain.submit_execution_report',
  'brain.fetch_note_section', // Can leak full file paths
  'brain.list_tasks' // Internal task management
]);

/**
 * Check if tool is allowed for remote access
 * @param {string} toolName - Tool name to check
 * @returns {boolean} Whether tool is allowed
 */
export function isToolAllowed(toolName) {
  return ALLOWED_TOOLS.has(toolName);
}

/**
 * Get filtered tool list for remote clients
 * @returns {Array} Allowed tools with schemas
 */
export function getRemoteToolsList() {
  return [
    {
      name: 'brain.list_pending_consultations',
      description: 'List consultations awaiting Claude\'s review',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Max results (default: 10)' }
        }
      }
    },
    {
      name: 'brain.get_consultation_context',
      description: 'Get full context for a specific consultation (supports failover reclaim)',
      inputSchema: {
        type: 'object',
        properties: {
          consultationId: { type: 'string', description: 'Consultation ID' },
          force: { type: 'boolean', description: 'Force takeover if another account stalled/hit rate limit (optional)' },
          accountAlias: { type: 'string', description: 'Optional account identifier for audit trail' }
        },
        required: ['consultationId']
      }
    },
    {
      name: 'brain.submit_consultation_response',
      description: 'Submit your analysis and recommendations for a consultation',
      inputSchema: {
        type: 'object',
        properties: {
          consultationId: { type: 'string', description: 'Consultation ID' },
          response: { type: 'string', description: 'Your detailed response' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Confidence level (optional)' },
          references: { type: 'array', items: { type: 'string' }, description: 'Referenced sources (optional)' }
        },
        required: ['consultationId', 'response']
      }
    },
    {
      name: 'brain.search_memory',
      description: 'Search the Obsidian knowledge base (read-only)',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'number', description: 'Max results (default: 5)' }
        },
        required: ['query']
      }
    },
    {
      name: 'brain.repo_tree',
      description: 'List readable workspace files with line counts and sizes (read-only, secrets excluded)',
      inputSchema: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Optional relative subdirectory (e.g. "src/core")' },
          glob: { type: 'string', description: 'Optional glob filter (e.g. "src/**/*.js")' },
          limit: { type: 'number', description: 'Max entries (default: 200)' }
        }
      }
    },
    {
      name: 'brain.repo_read_file',
      description: 'Read a codebase file or line range with line numbers (read-only, path-jailed, secrets excluded)',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside repository' },
          startLine: { type: 'number', description: 'Optional 1-based start line' },
          endLine: { type: 'number', description: 'Optional inclusive end line' }
        },
        required: ['path']
      }
    },
    {
      name: 'brain.repo_search',
      description: 'Search codebase text or regex across readable files (read-only)',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text or regex pattern' },
          glob: { type: 'string', description: 'Optional glob filter' },
          isRegex: { type: 'boolean', description: 'Treat query as regex (default: false)' },
          limit: { type: 'number', description: 'Max matches (default: 30)' }
        },
        required: ['query']
      }
    },
    {
      name: 'brain.repo_outline',
      description: 'List functions, classes, methods, and exports with line numbers for a file',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside repository' }
        },
        required: ['path']
      }
    }
  ];
}

/**
 * Execute allowed remote tool
 * @param {string} toolName - Tool to execute
 * @param {Object} args - Tool arguments
 * @returns {Object} Tool result
 */
export async function executeRemoteTool(toolName, args) {
  if (!isToolAllowed(toolName)) {
    throw {
      code: -32004,
      message: `Tool '${toolName}' is not available for remote access`
    };
  }

  try {
    switch (toolName) {
      case 'brain.list_pending_consultations':
        return await listPendingConsultations(args);
      
      case 'brain.get_consultation_context':
        return await getConsultationContext(args);
      
      case 'brain.submit_consultation_response':
        return await submitConsultationResponse(args);
      
      case 'brain.search_memory':
        return await searchMemory(args);

      case 'brain.repo_tree':
        return repoTreeTool(args);

      case 'brain.repo_read_file':
        return repoReadFileTool(args);

      case 'brain.repo_search':
        return repoSearchTool(args);

      case 'brain.repo_outline':
        return repoOutlineTool(args);
      
      default:
        throw { code: -32601, message: 'Method not found' };
    }
  } catch (error) {
    throw {
      code: error.code || -32603,
      message: error.message || 'Internal error'
    };
  }
}

// Tool implementations

async function listPendingConsultations(args) {
  const { limit = 10 } = args;
  const consultations = stateMachines.listPendingConsultations(limit);

  if (consultations.length === 0) {
    return {
      content: [{
        type: 'text',
        text: 'No pending consultations at this time.'
      }]
    };
  }

  const formatted = consultations.map((c, i) => 
    `${i + 1}. **${c.id}** — ${c.title}\n   Question: ${c.question.substring(0, 100)}${c.question.length > 100 ? '...' : ''}`
  ).join('\n\n');

  return {
    content: [{
      type: 'text',
      text: `Found ${consultations.length} pending consultation(s):\n\n${formatted}\n\nUse \`brain.get_consultation_context\` to retrieve full details.`
    }]
  };
}

async function getConsultationContext(args) {
  const db = getDatabase();
  const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(args.consultationId);

  if (!consultation) {
    throw { code: -32602, message: 'Consultation not found' };
  }

  const now = Math.floor(Date.now() / 1000);
  const isExpiredClaim = consultation.status === 'CLAIMED_BY_CLAUDE' && consultation.lease_expires_at && consultation.lease_expires_at <= now;
  const canTakeover = consultation.status === 'READY_FOR_CLAUDE' || isExpiredClaim || (consultation.status === 'CLAIMED_BY_CLAUDE' && args.force === true);

  if (!canTakeover) {
    return {
      content: [{
        type: 'text',
        text: `Consultation is not available for review. Current status: ${consultation.status}. If a previous Claude account hit rate limits, pass force=true or run "npm run accounts rotate" to take over immediately.`
      }]
    };
  }

  // Claim consultation with 10-minute failover-friendly lease (600s)
  const agentName = args.accountAlias || 'claude_remote';
  const claimed = stateMachines.claimConsultation(args.consultationId, agentName, 600, args.force === true);
  
  if (!claimed) {
    throw { code: -32603, message: 'Failed to claim consultation (may be already claimed)' };
  }

  return {
    content: [{
      type: 'text',
      text: `# Consultation: ${consultation.title}\n\n${consultation.context_snapshot}\n\n---\n\n**Instructions:**\n1. Review the context above carefully\n2. Provide your analysis and recommendations\n3. Submit your response using \`brain.submit_consultation_response\`\n\nConsultation ID: ${consultation.id}\nClaimed By: ${agentName}\nLease expires in 10 minutes.`
    }]
  };
}

async function submitConsultationResponse(args) {
  const { consultationId, response, confidence, references } = args;

  const db = getDatabase();
  const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);

  if (!consultation) {
    throw { code: -32602, message: 'Consultation not found' };
  }

  if (consultation.status !== 'CLAIMED_BY_CLAUDE') {
    throw { code: -32605, message: `Cannot submit response. Consultation status: ${consultation.status}` };
  }

  const metadata = {
    confidence: confidence || 'medium',
    references: references || [],
    submittedAt: new Date().toISOString()
  };

  const updated = stateMachines.submitConsultationResponse(consultationId, response, metadata);

  return {
    content: [{
      type: 'text',
      text: `✅ Consultation response submitted successfully.\n\nConsultation ID: ${updated.id}\nStatus: ${updated.status}\n\nAntigravity will retrieve your response and proceed with implementation.`
    }]
  };
}

async function searchMemory(args) {
  const { query, limit = 5 } = args;
  const results = searchNotes(query, limit);

  if (results.length === 0) {
    return {
      content: [{
        type: 'text',
        text: `No results found for: "${query}"`
      }]
    };
  }

  const formatted = results.map((r, i) => 
    `${i + 1}. **${r.note_path}**${r.heading ? ` > ${r.heading}` : ''}\n   ${r.content_snippet.replace(/<\/?mark>/g, '')}`
  ).join('\n\n');

  return {
    content: [{
      type: 'text',
      text: `Found ${results.length} result(s) for: "${query}"\n\n${formatted}`
    }]
  };
}

function repoTreeTool(args = {}) {
  const tree = formatRepoTree(process.cwd(), {
    dir: args.dir || '',
    glob: args.glob || '',
    maxEntries: Math.min(500, Number(args.limit) || 200)
  });
  return { content: [{ type: 'text', text: tree }] };
}

function repoReadFileTool(args = {}) {
  const res = readRepoFile(process.cwd(), args.path, {
    startLine: args.startLine || 1,
    endLine: args.endLine || null,
    maxBytes: 32768,
    lineNumbers: true
  });
  if (!res.ok) {
    return { content: [{ type: 'text', text: `Access restricted or file not found (${res.reason})` }] };
  }
  return {
    content: [{
      type: 'text',
      text: `# ${res.path} (${res.continuationHint})\n\n${res.content}`
    }]
  };
}

function repoSearchTool(args = {}) {
  const res = searchRepoText(process.cwd(), args.query, {
    glob: args.glob || '',
    isRegex: Boolean(args.isRegex),
    maxMatches: Math.min(60, Number(args.limit) || 30),
    contextLines: 1
  });
  if (!res.ok || res.matches.length === 0) {
    return { content: [{ type: 'text', text: `No matches found for: "${args.query || ''}"` }] };
  }
  const formatted = res.matches.map(m => `${m.file}:${m.lineNumber}: ${m.line}`).join('\n');
  return {
    content: [{
      type: 'text',
      text: `Found ${res.matches.length} match(es):\n\n${formatted}`
    }]
  };
}

function repoOutlineTool(args = {}) {
  const res = outlineRepoFile(process.cwd(), args.path);
  if (!res.ok) {
    return { content: [{ type: 'text', text: `Access restricted or file not found (${res.reason})` }] };
  }
  const body = res.symbols.length > 0
    ? res.symbols.map(s => `L${s.line}: ${s.signature}`).join('\n')
    : `No top-level symbols detected across ${res.totalLines} lines.`;
  return {
    content: [{
      type: 'text',
      text: `# Outline: ${res.path} (${res.totalLines}L)\n\n${body}`
    }]
  };
}

export default {
  isToolAllowed,
  getRemoteToolsList,
  executeRemoteTool
};
