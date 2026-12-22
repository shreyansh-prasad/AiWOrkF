// Reverse Handoff Engine: Capture Claude / Gemini Neon Conversations -> Antigravity IDE
import fs from 'node:fs';
import path from 'node:path';
import { getDatabase, transaction, generateId } from '../storage/db.js';
import {
  ensureProjectIdentity,
  computeHandoffSha256,
  bindProjectChatHead,
  stageProposedDecisionsFromTranscript
} from '../storage/project-lineage.js';
import { scaffoldRepository } from '../cli/scaffold.js';
import { formatRepoTree, readRepoFile, resolveSafeRepoPath, sanitizeSnippetSecrets } from './repo-explorer.js';
import { compilePeerPrompt } from './prompt-compiler.js';

export const DEFAULT_PROJECTS_ROOT = 'C:/Projects';

/**
 * Normalizes a file system path for reliable cross-separator / Windows case-insensitive comparison.
 */
export function normalizeWorkspacePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Checks whether a browser chatUrl points to a resumable persistent thread vs Incognito/Temporary UI.
 */
export function isResumableChatUrl(provider, chatUrl) {
  const url = String(chatUrl || '').trim();
  if (!url || /incognito/i.test(url)) return false;
  if (provider === 'gemini') {
    return /gemini\.google\.com(?:\/u\/\d+)?\/app\/[a-zA-Z0-9_-]{4,}/i.test(url);
  }
  return /claude\.ai\/chat\/[a-zA-Z0-9_-]{4,}/i.test(url);
}

/**
 * Discovers registered SQLite projects merged with workspace folders under projectsRoot.
 */
export function discoverProjects({ projectsRoot = DEFAULT_PROJECTS_ROOT } = {}) {
  const map = new Map();
  const addEntry = (entry) => {
    if (!entry.repositoryPath) return;
    const normKey = normalizeWorkspacePath(entry.repositoryPath);
    const existing = map.get(normKey) || {};
    map.set(normKey, {
      id: entry.id || existing.id || `proj_${path.basename(entry.repositoryPath).toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`,
      name: entry.name || existing.name || path.basename(entry.repositoryPath),
      repositoryPath: path.resolve(entry.repositoryPath),
      hasAgentsMd: Boolean(entry.hasAgentsMd || existing.hasAgentsMd),
      hasPackageJson: Boolean(entry.hasPackageJson || existing.hasPackageJson),
      hasGit: Boolean(entry.hasGit || existing.hasGit),
      registered: Boolean(entry.registered || existing.registered)
    });
  };

  try {
    const db = getDatabase();
    const rows = db.prepare('SELECT id, name, repository_path FROM projects WHERE repository_path IS NOT NULL').all();
    for (const r of rows) {
      const rp = path.resolve(r.repository_path);
      addEntry({
        id: r.id,
        name: r.name,
        repositoryPath: rp,
        hasAgentsMd: fs.existsSync(path.join(rp, 'AGENTS.md')),
        hasPackageJson: fs.existsSync(path.join(rp, 'package.json')),
        hasGit: fs.existsSync(path.join(rp, '.git')),
        registered: true
      });
    }
  } catch {}

  if (projectsRoot && fs.existsSync(projectsRoot)) {
    try {
      const dirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter(d => d.isDirectory());
      for (const d of dirs) {
        if (d.name.startsWith('.')) continue;
        const full = path.join(projectsRoot, d.name);
        addEntry({
          name: d.name,
          repositoryPath: full,
          hasAgentsMd: fs.existsSync(path.join(full, 'AGENTS.md')),
          hasPackageJson: fs.existsSync(path.join(full, 'package.json')),
          hasGit: fs.existsSync(path.join(full, '.git')),
          registered: false
        });
      }
    } catch {}
  }

  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function slugifyProjectName(name) {
  return String(name || 'new-project')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || `project-${Date.now().toString(36)}`;
}

function buildTranscriptMarkdown(handoffId, { provider, chatUrl, isNewProject, isEphemeralSource, projectName, targetWorkspace, summary, transcript }) {
  const lines = [
    `# Reverse Handoff: ${projectName} (${handoffId})`,
    '',
    `- **Source Provider:** ${provider === 'gemini' ? 'Gemini Neon' : 'Claude Web'}`,
    `- **Mode:** ${isNewProject ? 'NEW_PROJECT' : 'ONGOING_PROJECT'}`,
    `- **Target Workspace:** \`${targetWorkspace}\``,
    `- **Source URL:** ${chatUrl || 'N/A'}`,
    `- **Ephemeral Source:** ${isEphemeralSource ? 'Yes (will auto-seed persistent thread on Q&A)' : 'No (resumable same-chat URL)'}`,
    `- **Summary / Latest Intent:** ${summary}`,
    '',
    '---',
    '',
    '## Full Verbatim Conversation Transcript',
    ''
  ];

  for (let i = 0; i < transcript.length; i++) {
    const turn = transcript[i];
    const speaker = turn.role === 'user' ? 'USER' : (provider === 'gemini' ? 'GEMINI NEON' : 'CLAUDE');
    lines.push(`### Turn ${i + 1} — ${speaker}`);
    lines.push(sanitizeSnippetSecrets(turn.text || ''));
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Writes immediately-visible workspace entrypoints (CONTEXT.md, .agent-state/HANDOFF.md,
 * and GOALS.md when uncustomized) so opening the target folder shows all transferred data right away.
 */
export function syncWorkspaceVisibleHandoffDocs({
  handoffId,
  provider = 'claude',
  chatUrl = '',
  isNewProject = false,
  isEphemeralSource = false,
  projectName = '',
  targetWorkspace = '',
  summary = '',
  transcript = []
} = {}) {
  const resolvedWorkspace = path.resolve(targetWorkspace);
  const relHandoffFile = `.agent-state/handoffs/${handoffId}.md`;
  const sourceLabel = provider === 'gemini' ? 'Gemini Neon' : 'Claude Web';
  const cleanTranscript = Array.isArray(transcript) ? transcript : [];
  const firstUserTurn = cleanTranscript.find(t => t.role === 'user')?.text || cleanTranscript[0]?.text || summary || '';
  const today = new Date().toISOString().slice(0, 10);

  // 1. Write visible root CONTEXT.md with complete transferred conversation
  const contextLines = [
    `# Context Handoff: ${projectName || path.basename(resolvedWorkspace)}`,
    '',
    `- **Handoff ID:** \`${handoffId}\``,
    `- **Source:** ${sourceLabel} (${chatUrl || 'ephemeral/local'})`,
    `- **Captured Turns:** ${cleanTranscript.length}`,
    `- **Verbatim Archive:** [${handoffId}.md](${relHandoffFile})`,
    '',
    '## Summary / Latest Intent',
    summary || '(See conversation transcript below)',
    '',
    '## Transferred Conversation',
    ''
  ];
  for (let i = 0; i < cleanTranscript.length; i++) {
    const turn = cleanTranscript[i];
    const speaker = turn.role === 'user' ? 'USER' : (provider === 'gemini' ? 'GEMINI NEON' : 'CLAUDE');
    contextLines.push(`### Turn ${i + 1} — ${speaker}`);
    contextLines.push(sanitizeSnippetSecrets(turn.text || ''));
    contextLines.push('');
  }
  fs.writeFileSync(path.join(resolvedWorkspace, 'CONTEXT.md'), contextLines.join('\n'), 'utf-8');

  // 2. Populate .agent-state/HANDOFF.md (replace scaffold boilerplate or append active handoff note)
  const handoffMdPath = path.join(resolvedWorkspace, '.agent-state', 'HANDOFF.md');
  fs.mkdirSync(path.dirname(handoffMdPath), { recursive: true });
  const existingHandoffMd = fs.existsSync(handoffMdPath) ? fs.readFileSync(handoffMdPath, 'utf-8') : '';
  const isScaffoldDefaultHandoff = !existingHandoffMd.trim() ||
    existingHandoffMd.includes('Establish clean, standardized repository governance and essential file structure.');

  if (isNewProject || isScaffoldDefaultHandoff) {
    const goalLine = String(firstUserTurn || summary || `Build ${projectName}`).replace(/\s+/g, ' ').trim().slice(0, 260);
    const updatedHandoffMd = [
      '# HANDOFF.md — Active Session State & Next Actions',
      '',
      `**Last Updated:** ${today}`,
      `**Current Phase:** Inbound Handoff Ready (\`${handoffId}\`)`,
      `**Source:** ${sourceLabel} (${isEphemeralSource ? 'ephemeral capture' : 'saved chat URL'})`,
      '',
      '## Goal',
      goalLine,
      '',
      '## State',
      `- Received ${cleanTranscript.length} message(s) from ${sourceLabel}.`,
      '- Full context saved in `CONTEXT.md` and `.agent-state/handoffs/' + `${handoffId}.md\`.`,
      `- Latest summary: ${summary}`,
      '',
      '## Next Actions',
      '1. [ ] Review transferred context in `CONTEXT.md` (Verify: read file)',
      `2. [ ] Optional Q&A & Starter File enrichment: run \`Process Brain handoff ${handoffId} in ${resolvedWorkspace}\` (Verify: Starter Files updated)`,
      '',
      '## Source Link',
      `- ${chatUrl || 'N/A'}`,
      ''
    ].join('\n');
    fs.writeFileSync(handoffMdPath, updatedHandoffMd, 'utf-8');
  } else if (!existingHandoffMd.includes(handoffId)) {
    const addendum = [
      '',
      `## Inbound Handoff (${handoffId} — ${today})`,
      `- **Source:** ${sourceLabel} (${chatUrl || 'ephemeral'})`,
      `- **Transcript:** \`CONTEXT.md\` / \`${relHandoffFile}\``,
      `- **Summary:** ${summary}`,
      `- **Trigger:** \`Process Brain handoff ${handoffId} in ${resolvedWorkspace}\``,
      ''
    ].join('\n');
    fs.writeFileSync(handoffMdPath, `${existingHandoffMd.trimEnd()}\n${addendum}`, 'utf-8');
  }

  // 3. Populate GOALS.md on Brand New Projects if still carrying default scaffold text
  const goalsPath = path.join(resolvedWorkspace, 'GOALS.md');
  if (isNewProject && fs.existsSync(goalsPath)) {
    const curGoals = fs.readFileSync(goalsPath, 'utf-8');
    if (curGoals.includes('Define primary project mission and user outcomes.')) {
      const cleanMission = String(firstUserTurn || summary || `Deliver ${projectName}`).replace(/\s+/g, ' ').trim().slice(0, 300);
      const goalsBody = [
        `# GOALS.md — ${projectName || path.basename(resolvedWorkspace)}`,
        '',
        '## 1. High-Level Objectives',
        `- **Origin:** Imported from ${sourceLabel} (\`${handoffId}\`)`,
        `- **Core Request:** ${cleanMission}`,
        `- **Current Direction:** ${summary}`,
        '',
        '## 2. Reference & Context',
        '- Read `CONTEXT.md` for the full transferred conversation.',
        `- Read \`${relHandoffFile}\` for the raw archival capture.`,
        ''
      ].join('\n');
      fs.writeFileSync(goalsPath, goalsBody, 'utf-8');
    }
  }
}

/**
 * Persists a browser-captured conversation into SQLite + isolated target workspace handoff file.
 * Auto-creates & scaffolds Brand New Projects so Starter Files are ready immediately.
 */
export function createInboundHandoff(params = {}) {
  const {
    provider = 'claude',
    chatUrl = '',
    transcript = [],
    isNewProject = false,
    projectName = '',
    targetWorkspace: explicitWorkspace = '',
    projectsRoot = DEFAULT_PROJECTS_ROOT,
    title = ''
  } = params;

  if (!Array.isArray(transcript) || transcript.length === 0) {
    throw new Error('transcript must be a non-empty array of conversation turns');
  }

  const normProvider = String(provider).toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const cleanTranscript = transcript
    .map(t => ({ role: t?.role === 'user' ? 'user' : 'assistant', text: String(t?.text || '').trim() }))
    .filter(t => t.text.length > 0);
  if (cleanTranscript.length === 0) {
    throw new Error('transcript contains no non-empty turns');
  }

  const resolvedSlug = slugifyProjectName(projectName || (explicitWorkspace ? path.basename(explicitWorkspace) : 'project'));
  const resolvedWorkspace = path.resolve(explicitWorkspace || path.join(projectsRoot, resolvedSlug));

  if (!isNewProject && !fs.existsSync(resolvedWorkspace)) {
    throw new Error(`Target workspace does not exist for ongoing project: ${resolvedWorkspace}`);
  }

  // Brand new project: create directory cleanly & scaffold Starter Files before writing handoff artifact
  if (isNewProject) {
    fs.mkdirSync(resolvedWorkspace, { recursive: true });
    scaffoldRepository({ targetDir: resolvedWorkspace });
  }

  const resumable = isResumableChatUrl(normProvider, chatUrl);
  const isEphemeralSource = !resumable;
  const handoffId = generateId('handoff');
  const firstUserTurn = cleanTranscript.find(t => t.role === 'user')?.text || cleanTranscript[0].text;
  const derivedTitle = String(title || firstUserTurn).replace(/\s+/g, ' ').trim().slice(0, 80);
  const lastAssistantTurn = [...cleanTranscript].reverse().find(t => t.role === 'assistant')?.text || '';
  const summary = (lastAssistantTurn || firstUserTurn).replace(/\s+/g, ' ').trim().slice(0, 400);

  const handoffsDir = path.join(resolvedWorkspace, '.agent-state', 'handoffs');
  fs.mkdirSync(handoffsDir, { recursive: true });
  const handoffFilePath = path.join(handoffsDir, `${handoffId}.md`);
  const mdBody = buildTranscriptMarkdown(handoffId, {
    provider: normProvider,
    chatUrl,
    isNewProject: Boolean(isNewProject),
    isEphemeralSource,
    projectName: projectName || path.basename(resolvedWorkspace),
    targetWorkspace: resolvedWorkspace,
    summary,
    transcript: cleanTranscript
  });
  fs.writeFileSync(handoffFilePath, mdBody, 'utf-8');
  const handoffSha256 = computeHandoffSha256(mdBody);
  syncWorkspaceVisibleHandoffDocs({
    handoffId,
    provider: normProvider,
    chatUrl,
    isNewProject: Boolean(isNewProject),
    isEphemeralSource,
    projectName: projectName || path.basename(resolvedWorkspace),
    targetWorkspace: resolvedWorkspace,
    summary,
    transcript: cleanTranscript
  });

  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  let projectId = null;

  transaction(() => {
    const identity = ensureProjectIdentity(resolvedWorkspace, {
      projectName: projectName || path.basename(resolvedWorkspace),
      db
    });
    projectId = identity.projectId;

    db.prepare(`
      INSERT INTO inbound_handoffs (
        id, project_id, project_name, target_workspace, is_new_project,
        provider, chat_url, is_ephemeral_source, title, transcript_json,
        summary, status, qa_status, handoff_file_path, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY_FOR_ANTIGRAVITY', 'PENDING_USER_CONFIRMATION', ?, ?, ?)
    `).run(
      handoffId,
      projectId,
      projectName || path.basename(resolvedWorkspace),
      resolvedWorkspace,
      isNewProject ? 1 : 0,
      normProvider,
      chatUrl || null,
      isEphemeralSource ? 1 : 0,
      derivedTitle,
      JSON.stringify(cleanTranscript),
      summary,
      handoffFilePath,
      now,
      now
    );
  });

  const threadId = `${normProvider}:handoff:${handoffId}`;
  if (resumable) {
    try {
      bindProjectChatHead({
        projectId,
        provider: normProvider,
        role: 'author',
        workspaceRoot: resolvedWorkspace,
        chatUrl,
        threadId,
        taskId: handoffId,
        handoffSha256,
        rotationReason: 'reverse_handoff'
      });
    } catch {}
  }

  try {
    stageProposedDecisionsFromTranscript({
      projectId,
      handoffId,
      threadId: resumable ? threadId : null,
      transcript: cleanTranscript
    });
  } catch {}

  return {
    ok: true,
    handoffId,
    projectId,
    projectName: projectName || path.basename(resolvedWorkspace),
    targetWorkspace: resolvedWorkspace,
    isNewProject: Boolean(isNewProject),
    provider: normProvider,
    chatUrl: chatUrl || null,
    isEphemeralSource,
    handoffFilePath,
    handoffSha256,
    triggerPrompt: `Process Brain handoff ${handoffId} in ${resolvedWorkspace}`
  };
}

export function getInboundHandoff(handoffId) {
  const db = getDatabase();
  const row = db.prepare('SELECT * FROM inbound_handoffs WHERE id = ?').get(handoffId);
  if (!row) return null;
  let transcript = [];
  try { transcript = JSON.parse(row.transcript_json || '[]'); } catch {}
  return { ...row, transcript };
}

export function listInboundHandoffs({ workspaceRoot = null, status = null, limit = 20 } = {}) {
  const db = getDatabase();
  const rows = status
    ? db.prepare('SELECT * FROM inbound_handoffs WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, limit)
    : db.prepare('SELECT * FROM inbound_handoffs ORDER BY created_at DESC LIMIT ?').all(limit);

  if (!workspaceRoot) return rows;
  const targetNorm = normalizeWorkspacePath(workspaceRoot);
  return rows.filter(r => normalizeWorkspacePath(r.target_workspace) === targetNorm);
}

/**
 * Hard anti-wrong-folder guardrail: blocks execution if active Antigravity IDE folder differs from targetWorkspace.
 */
export function assertWorkspaceMatch(handoff, activeWorkspaceRoot) {
  if (!handoff) {
    const err = new Error('Handoff not found');
    err.code = 'HANDOFF_NOT_FOUND';
    throw err;
  }
  if (!activeWorkspaceRoot) {
    const err = new Error('workspaceRoot is required to claim or execute a handoff safely');
    err.code = 'WORKSPACE_ROOT_REQUIRED';
    throw err;
  }

  const expectedNorm = normalizeWorkspacePath(handoff.target_workspace);
  const actualNorm = normalizeWorkspacePath(activeWorkspaceRoot);
  if (expectedNorm !== actualNorm) {
    const err = new Error(
      `WRONG_WORKSPACE_MISMATCH: Handoff ${handoff.id} belongs to "${handoff.target_workspace}", ` +
      `but current workspace is "${path.resolve(activeWorkspaceRoot)}". Switch Antigravity to the target folder before executing.`
    );
    err.code = 'WRONG_WORKSPACE_MISMATCH';
    err.expectedWorkspace = handoff.target_workspace;
    err.actualWorkspace = path.resolve(activeWorkspaceRoot);
    throw err;
  }
  return true;
}

/**
 * Reads live state of an existing workspace safely for Mode B cross-examination.
 */
export function buildLiveRepoSnapshot(workspaceRoot) {
  const sections = [];
  const tree = formatRepoTree(workspaceRoot, { maxEntries: 120 });
  if (tree) sections.push(`## Workspace File Tree\n${tree}`);

  for (const rel of ['AGENTS.md', 'GOALS.md', 'ARCHITECTURE.md', '.agent-state/HANDOFF.md', 'package.json']) {
    const read = readRepoFile(workspaceRoot, rel, { maxBytes: 4096, lineNumbers: false });
    if (read.ok && read.content) {
      sections.push(`## Existing ${rel}\n${read.content}`);
    }
  }
  return sections.join('\n\n');
}

/**
 * Builds the Pre-Q&A Confirmation Plan shown to the user before touching the browser peer chat.
 */
export function buildHandoffQaPlan(handoffOrId, workspaceRoot) {
  const handoff = typeof handoffOrId === 'string' ? getInboundHandoff(handoffOrId) : handoffOrId;
  assertWorkspaceMatch(handoff, workspaceRoot);

  const isNew = Boolean(handoff.is_new_project);
  if (isNew) {
    return {
      handoffId: handoff.id,
      mode: 'NEW_PROJECT',
      provider: handoff.provider,
      threadStrategy: handoff.is_ephemeral_source ? 'AUTO_SEED_PERSISTENT_CHAT' : 'RESUME_EXISTING_CHAT',
      chatUrl: handoff.chat_url || null,
      targetWorkspace: handoff.target_workspace,
      plannedQuestions: [
        'Clarify any unstated functional, technical stack, constraint, and edge-case requirements from our discussion.',
        'Generate complete, tailored content for the project Starter Files (AGENTS.md, GOALS.md, ARCHITECTURE.md, BOUNDARIES.md, specs/system-spec.md, specs/design.md, specs/tasks.md, docs/UNKNOWNS.md).'
      ]
    };
  }

  return {
    handoffId: handoff.id,
    mode: 'ONGOING_PROJECT',
    provider: handoff.provider,
    threadStrategy: handoff.is_ephemeral_source ? 'AUTO_SEED_PERSISTENT_CHAT' : 'RESUME_EXISTING_CHAT',
    chatUrl: handoff.chat_url || null,
    targetWorkspace: handoff.target_workspace,
    plannedQuestions: [
      'Why did you choose this approach and suggest these specific changes?',
      'Given the existing implementation/architecture in this repository, why is this strictly better than what already exists?',
      'Why should we change the current implementation, and what regression risks exist?',
      'Given the current progress and folder state, how should we migrate and integrate this cleanly without breaking existing code?'
    ]
  };
}

/**
 * Compiles Mode A (Starter Pack + clarification) or Mode B (6-point interrogation with live repo state)
 * into a model-tailored prompt for Claude or Gemini Neon.
 */
export function compileHandoffQaPrompt(handoff, { workspaceRoot, extraQuestions = [] } = {}) {
  assertWorkspaceMatch(handoff, workspaceRoot);
  const isNew = Boolean(handoff.is_new_project);
  const transcriptArr = Array.isArray(handoff.transcript)
    ? handoff.transcript
    : (() => { try { return JSON.parse(handoff.transcript_json || '[]'); } catch { return []; } })();

  const seedSection = handoff.is_ephemeral_source
    ? `Prior Conversation Seed (captured from ${handoff.provider} ephemeral chat):\n` +
      transcriptArr.map((t, idx) => `[Turn ${idx + 1} - ${t.role.toUpperCase()}]: ${t.text}`).join('\n\n')
    : `Continuing existing thread "${handoff.title}". Latest summary: ${handoff.summary || ''}`;

  const extraText = Array.isArray(extraQuestions) && extraQuestions.length > 0
    ? `\nAdditional user questions:\n${extraQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')}`
    : '';

  if (isNew) {
    return compilePeerPrompt({
      id: `handoff_qa_${handoff.id}`,
      provider: handoff.provider,
      mode: 'propose',
      goal: `Clarify all remaining product/technical requirements for brand-new project "${handoff.project_name}" and produce complete content to populate its Starter Files.${extraText}`,
      context: seedSection,
      deliverable: [
        '1) List any remaining ambiguity or user-choice questions needed for 100% clarity (or confirm requirements are 100% clear).',
        '2) Provide concrete, copy-ready sections for Starter Files: AGENTS.md, GOALS.md, ARCHITECTURE.md, BOUNDARIES.md, specs/system-spec.md, specs/design.md, specs/tasks.md, docs/UNKNOWNS.md.'
      ].join('\n'),
      allowVerbatim: true
    });
  }

  const liveRepoContext = buildLiveRepoSnapshot(workspaceRoot);
  return compilePeerPrompt({
    id: `handoff_qa_${handoff.id}`,
    provider: handoff.provider,
    mode: 'propose',
    goal: [
      `Critically cross-examine the handoff proposal against the current state of "${handoff.project_name}" and design a regression-safe integration plan:${extraText}`,
      '- Why did you choose this approach and suggest this design?',
      '- Comparing against our existing code/architecture below, why is this strictly better than what currently exists?',
      '- Why should we change it, and what breakages or migration risks must be guarded against?',
      '- Given the current folder progress and file structure, how should we implement and integrate this step-by-step?'
    ].join('\n'),
    context: `${seedSection}\n\n${liveRepoContext}`,
    deliverable: 'Answer each question directly referencing real files in the repo, justify trade-offs honestly (reject if inferior), and outline the concrete integration steps.',
    allowVerbatim: true
  });
}

/**
 * Safely writes hydrated Starter Files into targetWorkspace after workspace guard check.
 */
export function hydrateStarterFiles({ handoffId, workspaceRoot, starterFilesMap = {} }) {
  const handoff = getInboundHandoff(handoffId);
  assertWorkspaceMatch(handoff, workspaceRoot);

  const written = [];
  for (const [relPath, content] of Object.entries(starterFilesMap)) {
    const safe = resolveSafeRepoPath(workspaceRoot, relPath);
    if (!safe) {
      throw new Error(`Invalid starter file path or path traversal blocked: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(safe.absPath), { recursive: true });
    fs.writeFileSync(safe.absPath, String(content || ''), 'utf-8');
    written.push(safe.relPath);
  }

  const db = getDatabase();
  db.prepare(`UPDATE inbound_handoffs SET status = 'QA_COMPLETE', updated_at = unixepoch() WHERE id = ?`).run(handoffId);
  return { ok: true, handoffId, targetWorkspace: handoff.target_workspace, written };
}

export default {
  discoverProjects,
  createInboundHandoff,
  getInboundHandoff,
  listInboundHandoffs,
  assertWorkspaceMatch,
  buildLiveRepoSnapshot,
  buildHandoffQaPlan,
  compileHandoffQaPrompt,
  hydrateStarterFiles
};
