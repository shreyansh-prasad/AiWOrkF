// 11-Step Context Compiler with Token Budgeting & Knapsack Fusion
import { createHash } from 'node:crypto';
import { searchTasks, searchNotes } from '../storage/fts.js';
import { readNote, extractHeadings } from '../storage/vault.js';
import { searchRepository, getGitStatus, redactSecrets } from './code-intel.js';
import { packContextFiles } from './context-packer.js';

export const TARGET_TOKEN_BUDGET = 1800; // Default budget for Claude Web
export const GEMINI_TOKEN_BUDGET = 750000; // Expanded 1M-class budget for Gemini Neon

/**
 * Computes deterministic SHA-256 hash of context payload (Anti-Staleness Anchor)
 * @param {Object} context - Compiled context object
 * @returns {string} pack_<hex16>
 */
export function computePackHash(context) {
  const hash = createHash('sha256');
  hash.update(context.question || '');
  if (context.taskContext) hash.update(JSON.stringify(context.taskContext));
  if (context.projectContext) hash.update(JSON.stringify(context.projectContext));
  if (context.codeFiles) {
    for (const f of context.codeFiles) {
      hash.update(f.path + (f.sha256 || ''));
    }
  }
  if (context.memorySnippets) {
    for (const m of context.memorySnippets) {
      hash.update(m.notePath + m.heading);
    }
  }
  return `pack_${hash.digest('hex').slice(0, 16)}`;
}

/**
 * Validates that Claude's response echoed back the exact context pack hash
 * @param {string} responseText - Raw response text from Claude
 * @param {string} expectedPackHash - Target pack hash
 * @returns {Object} { valid: boolean, reason?: string, echoedHash?: string }
 */
export function validateResponsePackHash(responseText, expectedPackHash) {
  if (!responseText) {
    return { valid: false, reason: 'empty_response' };
  }

  const match = responseText.match(/pack_hash=["']([^"']+)["']/i);
  if (!match) {
    return { valid: false, reason: 'missing_pack_hash' };
  }

  const echoedHash = match[1].trim();
  if (echoedHash !== expectedPackHash) {
    return {
      valid: false,
      reason: 'stale_context_hash_mismatch',
      echoedHash,
      expectedPackHash
    };
  }

  return { valid: true, echoedHash };
}

/**
 * Approximate token count (rough heuristic: 1 token ≈ 4 characters)
 * @param {string} text - Text to count
 * @returns {number} Approximate token count
 */
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Compile context for a consultation request using knapsack budgeting
 * @param {Object} request - Consultation request
 * @param {string} request.question - The question to answer
 * @param {string} [request.taskId] - Related task ID
 * @param {string} [request.projectId] - Project context
 * @param {string} [request.repositoryPath] - Code repository path
 * @param {Array<string>} [request.filePaths] - Target code files to pack
 * @returns {Object} Compiled context with token budget
 */
export async function compileContext(request) {
  const { question, taskId, projectId, repositoryPath, filePaths = [], provider = 'claude' } = request;
  const isGemini = provider === 'gemini';
  const totalBudget = isGemini ? GEMINI_TOKEN_BUDGET : TARGET_TOKEN_BUDGET;

  // Adaptive Budget Partitioning
  const hasTargetFiles = Array.isArray(filePaths) && filePaths.length > 0;
  const budgets = isGemini
    ? (hasTargetFiles
        ? { metadata: 2000, memory: 20000, code: 700000, git: 5000 }
        : { metadata: 2000, memory: 50000, code: 0, git: 5000 })
    : (hasTargetFiles
        ? { metadata: 200, memory: 450, code: 1050, git: 100 }
        : { metadata: 200, memory: 1200, code: 0, git: 100 });

  const context = {
    question,
    provider,
    taskContext: null,
    projectContext: null,
    memorySnippets: [],
    codeFiles: [],
    codeSnippets: [],
    gitStatus: null,
    totalTokens: 0,
    budgets,
    totalBudget,
    compiledAt: new Date().toISOString()
  };

  // Step 1: Query Analysis (extract key terms)
  const queryTerms = extractQueryTerms(question);

  // Step 2: Task & Project Context Fetch (Metadata Layer)
  if (taskId) {
    const { getDatabase } = await import('../storage/db.js');
    const db = getDatabase();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (task) {
      context.taskContext = {
        id: task.id,
        title: task.title,
        description: task.description,
        status: task.status
      };
      const taskTokens = estimateTokens(JSON.stringify(context.taskContext));
      if (context.totalTokens + taskTokens <= budgets.metadata) {
        context.totalTokens += taskTokens;
      }
    }

    if (task?.project_id) {
      const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(task.project_id);
      if (project) {
        context.projectContext = {
          id: project.id,
          name: project.name,
          description: project.description,
          repositoryPath: project.repository_path
        };
        const projTokens = estimateTokens(JSON.stringify(context.projectContext));
        if (context.totalTokens + projTokens <= budgets.metadata + 100) {
          context.totalTokens += projTokens;
        }
      }
    }
  }

  // Step 3: Code Knapsack Packing (AST Files Layer)
  const repoPath = repositoryPath || context.projectContext?.repositoryPath || process.cwd();
  if (hasTargetFiles && budgets.code > 0) {
    const maxBytes = budgets.code * 4;
    const packed = packContextFiles(filePaths, {
      maxFiles: isGemini ? 200 : 4,
      maxBytes,
      rootDir: repoPath
    });

    for (const f of packed) {
      context.codeFiles.push({
        path: f.path,
        content: redactSecrets(f.content),
        sha256: f.sha256,
        byteSize: f.byteSize,
        truncated: f.truncated
      });
      context.totalTokens += estimateTokens(f.content);
    }
  }

  // Step 4: Memory Search (Obsidian notes via FTS5)
  let memoryTokens = 0;
  try {
    const memoryResults = searchNotes(queryTerms.join(' OR '), isGemini ? 15 : 5);
    for (const result of memoryResults) {
      const snippet = {
        notePath: result.note_path,
        heading: result.heading,
        content: (result.content_snippet || '').replace(/<\/?mark>/g, ''),
        rank: result.rank
      };
      const tokens = estimateTokens(JSON.stringify(snippet));
      
      if (memoryTokens + tokens <= budgets.memory && context.totalTokens + tokens <= totalBudget) {
        context.memorySnippets.push(snippet);
        memoryTokens += tokens;
        context.totalTokens += tokens;
      }
    }
  } catch {}

  // Step 5: Git Status & Fallback Search
  if (repoPath) {
    try {
      const gitStatus = getGitStatus(repoPath);
      if (!gitStatus.error) {
        const statusEntry = {
          modifiedCount: (gitStatus.files || []).filter(f => f.status.includes('M')).length,
          files: (gitStatus.files || []).slice(0, isGemini ? 30 : 5)
        };
        const gitTokens = estimateTokens(JSON.stringify(statusEntry));
        if (context.totalTokens + gitTokens <= totalBudget) {
          context.gitStatus = statusEntry;
          context.totalTokens += gitTokens;
        }
      }

      // If no target files were specified, use fallback query code search
      if (!hasTargetFiles && queryTerms.length > 0 && context.totalTokens + 100 < totalBudget) {
        const codeResults = searchRepository(repoPath, queryTerms[0], {
          maxResults: isGemini ? 15 : 3,
          contextLines: isGemini ? 5 : 2
        });
        for (const result of codeResults) {
          const snippet = {
            file: result.file,
            lineNumber: result.lineNumber,
            text: redactSecrets(result.text)
          };
          const tokens = estimateTokens(JSON.stringify(snippet));
          if (context.totalTokens + tokens <= totalBudget) {
            context.codeSnippets.push(snippet);
            context.totalTokens += tokens;
          }
        }
      }
    } catch {}
  }

  // Senior Engineering Rigor: Attach deterministic context pack hash
  context.packHash = computePackHash(context);

  return context;
}

/**
 * Extract key search terms from question
 * @param {string} question - Question text
 * @returns {Array<string>} Search terms
 */
function extractQueryTerms(question) {
  const stopWords = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been', 'how', 'what', 'where', 'when', 'why', 'which', 'who']);
  
  const terms = (question || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(term => term.length > 2 && !stopWords.has(term));

  return terms.slice(0, 3);
}

/**
 * Format compiled context as human-readable text
 * @param {Object} context - Compiled context object
 * @returns {string} Formatted context
 */
export function formatContext(context, { includeFiles = true, includePackDirective = true } = {}) {
  const sections = [];

  // Senior Rigor Pack Header
  if (includePackDirective && context.packHash) {
    sections.push(
      `<!-- CONTEXT PACK: pack_hash="${context.packHash}" -->\n` +
      `> CRITICAL: Echo pack_hash="${context.packHash}" in your <result> block to certify context freshness.`
    );
  }

  if (context.taskContext) {
    sections.push(`## Task: ${context.taskContext.title}\n${context.taskContext.description || ''}`);
  }

  if (context.projectContext) {
    sections.push(`## Project: ${context.projectContext.name}\n${context.projectContext.description || ''}`);
  }

  if (includeFiles && context.codeFiles && context.codeFiles.length > 0) {
    const codeBlocks = context.codeFiles.map(f => `### File: ${f.path} (SHA: ${f.sha256.slice(0, 8)})\n\`\`\`\n${f.content}\n\`\`\``);
    sections.push(`## Code Files\n${codeBlocks.join('\n\n')}`);
  }

  if (context.memorySnippets && context.memorySnippets.length > 0) {
    const memoryBlocks = context.memorySnippets.map(m => `### Note: ${m.notePath} (${m.heading})\n${m.content}`);
    sections.push(`## Relevant Memory & Architecture Notes\n${memoryBlocks.join('\n\n')}`);
  }

  return sections.join('\n\n---\n\n');
}

/**
 * Builds a deterministic file SHA manifest snapshot for Turn 1 thread state.
 */
export function buildFileManifestSnapshot(files = []) {
  const manifest = {};
  const bytes = {};
  let totalBytes = 0;

  for (const f of files || []) {
    if (!f || !f.path) continue;
    const content = String(f.content || '');
    const sha = f.sha256 || createHash('sha256').update(content).digest('hex');
    const len = Buffer.byteLength(content, 'utf8');
    manifest[f.path] = sha;
    bytes[f.path] = len;
    totalBytes += len;
  }

  const treeHash = createHash('sha256')
    .update(Object.keys(manifest).sort().map(p => `${p}:${manifest[p]}`).join('|'))
    .digest('hex')
    .slice(0, 16);

  return { files: manifest, bytes, totalBytes, treeHash };
}

/**
 * Computes changed/added/deleted/unchanged file deltas between Turn 1 manifest and Turn 2+ state.
 * Triggers `shouldRebase: true` when changed payload exceeds `rebaseRatio` (default 40%).
 */
export function computeFileManifestDiff(prevManifest = null, currentFiles = [], options = {}) {
  const rebaseRatio = Number(options.rebaseRatio ?? 0.4);
  if (!prevManifest || !prevManifest.files) {
    const snap = buildFileManifestSnapshot(currentFiles);
    return {
      changedFiles: currentFiles,
      addedPaths: currentFiles.map(f => f.path),
      deletedPaths: [],
      unchangedPaths: [],
      changedBytes: snap.totalBytes,
      deltaRatio: 1,
      shouldRebase: true,
      reason: 'no_previous_manifest',
      nextSnapshot: snap
    };
  }

  const nextSnap = buildFileManifestSnapshot(currentFiles);
  const changedFiles = [];
  const addedPaths = [];
  const unchangedPaths = [];
  const deletedPaths = [];
  let changedBytes = 0;

  for (const f of currentFiles || []) {
    if (!f || !f.path) continue;
    const prevSha = prevManifest.files[f.path];
    const nextSha = nextSnap.files[f.path];
    if (!prevSha) {
      addedPaths.push(f.path);
      changedFiles.push(f);
      changedBytes += nextSnap.bytes[f.path] || 0;
    } else if (prevSha !== nextSha) {
      changedFiles.push(f);
      changedBytes += nextSnap.bytes[f.path] || 0;
    } else {
      unchangedPaths.push(f.path);
    }
  }

  for (const oldPath of Object.keys(prevManifest.files)) {
    if (!(oldPath in nextSnap.files)) {
      deletedPaths.push(oldPath);
      changedBytes += Math.max(200, prevManifest.bytes?.[oldPath] || 200);
    }
  }

  const baseBytes = Math.max(1, prevManifest.totalBytes || nextSnap.totalBytes || 1);
  const deltaRatio = changedBytes / baseBytes;
  const shouldRebase = deltaRatio > rebaseRatio;

  return {
    changedFiles,
    addedPaths,
    deletedPaths,
    unchangedPaths,
    changedBytes,
    deltaRatio,
    shouldRebase,
    reason: shouldRebase ? 'context_delta_rebase' : 'incremental_delta',
    nextSnapshot: nextSnap
  };
}

/**
 * Formats a compact delta context block for Turn 2+ follow-ups in the SAME thread.
 */
export function formatDeltaContextUpdate({ question = '', diff = null, anchorNote = '' } = {}) {
  if (!diff || diff.shouldRebase) return question;
  const lines = [
    anchorNote || `Context continuity: Continuing SAME thread (${diff.unchangedPaths.length} unchanged file(s) retained from prior turn; repo tree omitted).`
  ];
  if (diff.deletedPaths.length > 0) {
    lines.push(`Removed files since prior turn: ${diff.deletedPaths.join(', ')}`);
  }
  if (diff.changedFiles.length > 0) {
    lines.push('Updated / newly touched files:');
    for (const f of diff.changedFiles) {
      lines.push(`### File: ${f.path}\n\`\`\`\n${f.content || ''}\n\`\`\``);
    }
  }
  lines.push('', `Follow-up question:\n${String(question || '').trim()}`);
  return lines.join('\n\n');
}

export default {
  compileContext,
  formatContext,
  buildFileManifestSnapshot,
  computeFileManifestDiff,
  formatDeltaContextUpdate,
  computePackHash,
  validateResponsePackHash,
  estimateTokens,
  TARGET_TOKEN_BUDGET,
  GEMINI_TOKEN_BUDGET
};
