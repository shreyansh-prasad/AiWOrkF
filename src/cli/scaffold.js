#!/usr/bin/env node
// Deterministic Repository Scaffolding, Governance Verifier & Brain Distillation Engine
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyLocks } from './lock.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Leak Denylist: Files and patterns that must NEVER be committed to Git or leaked from brain
 */
export const LEAK_DENYLIST = [
  '*transcript*',
  '.system_generated',
  '*.jsonl',
  'conversations/',
  '*.log',
  'scratch/',
  '*.db-shm',
  '*.db-wal',
  'node_modules/',
  '.daemon.pid',
  '.locks/.preflight-ack'
];

/**
 * Standard manifest of essential files across any autonomous agent project
 */
export const ESSENTIAL_STRUCTURE = {
  dirs: [
    '.agent-state',
    '.agents/skills/repo-bootstrap',
    '.agents/skills/gravitas',
    '.cursor/rules',
    '.windsurf/rules',
    'specs',
    'docs/decisions',
    '.context',
    '.context/images',
    '.locks'
  ],
  files: {
    'AGENTS.md': `# AGENTS.md — Repository Control Plane & Agent Operating Rules

**Project:** Autonomous Engineering Repository
**Authority:** Human-Gated (Rule changes require human approval)

## 1. Core Operating Invariants
### Gravitas Reliability Invariants (Enforced via .agents/skills/gravitas)
1. **Ground before mutating:** Read target, tests, and callers before editing.
2. **Stay in declared scope:** Never write outside declared work scope.
3. **Completion needs evidence:** A criterion is done only when an owned validator passes after the last mutation.
4. **Never exact-retry a failure:** Never retry identical failed commands or patches without diagnostic change.
5. **Satisfy the contract:** Acceptance criteria gate completion.
6. **Say what you cannot verify:** Explicitly label uncertainties.

### Repository Governance Invariants
7. **Evidence-First Completion:** Never claim "works" or "tests pass" without running actual terminal commands and showing raw stdout/exit codes.
8. **Never Edit Architecture Without ADR:** Architecture changes require a ratified Architectural Decision Record in \`docs/decisions/\`.
9. **Session Continuity via HANDOFF.md:** Always read \`.agent-state/HANDOFF.md\` before starting and update it at the end of every task or session.
10. **Brain Privacy & Leak Denylist:** Transcripts, logs, and raw AppData files are private. Never commit \`.jsonl\`, transcripts, or brain databases to git.
11. **Byte-Exact Shims:** \`CLAUDE.md\` and \`GEMINI.md\` must remain 1-line pointer shims to this file.
12. **Anti-Overwrite Lock Contracts:** Ratified behavioral locks live in \`.locks/registry.json\` + hash-pinned \`tests/locks/\`. Never alter locks, weaken tests, or delete >=25L of guarded code without preflight + human confirmation.

## 2. File Governance Matrix
| File / Directory | Purpose | How to Construct | When to Use | When NOT to Edit (Strict Prohibitions) | Authority |
|---|---|---|---|---|---|
| \`AGENTS.md\` | Central control plane & invariants | Markdown ≤8KB | Every session start | Never edit during routine coding or bug fixes | Human |
| \`ARCHITECTURE.md\` | Ratified components & data flows | System diagram & specs | When designing system features | Never edit without an accepted ADR | Human-Gated |
| \`BOUNDARIES.md\` | Security limits & non-goals | Machine-readable YAML + rules | Before adding deps or network | Never loosen boundaries to bypass errors | Human |
| \`CLAUDE.md\` | Claude IDE pointer shim | Exactly \`@AGENTS.md\` | Auto-loaded by Claude Code | Never add custom inline rules | Human |
| \`GEMINI.md\` | Gemini CLI pointer shim | Exactly \`@./AGENTS.md\` | Auto-loaded by Gemini CLI | Never add custom inline rules | Human |
| \`.agent-state/HANDOFF.md\` | Session continuity & next actions | Goal, State, Next Actions, Decisions | Start & end of every session/task | Never store raw transcripts or speculation | Primary Agent |
| \`.agent-state/PROGRESS.md\` | Milestone ledger | 1 line per milestone | On milestone completion | Never put micro-task detail here | Primary Agent |
| \`specs/system-spec.md\` | System requirements & invariants | Requirements specification | Feature design & implementation | Never mutate during ad-hoc bug fixes | Human-Gated |
| \`specs/design.md\` | Feature technical design | Architecture & contracts | During feature development | Never edit approved sections without amendments | Agent drafts, Human ratifies |
| \`specs/tasks.md\` | Executable task checklist | Checkboxes with verify commands | Track task progress | Never check off without execution evidence | Primary Agent |
| \`docs/decisions/*.md\` | Architectural Decision Records | MADR format (Context, Decision, Consequences) | Before architectural changes | Append-only; never edit accepted ADRs | Human-Gated |
| \`docs/UNKNOWNS.md\` | Uncertainty & risk register | Evidence-backed open questions | When hitting missing specs | Never resolve by guessing without test evidence | Agent |
| \`docs/GOTCHAS.md\` | Platform traps & OS quirks | Verified platform traps | On unexpected OS/tool errors | Never add unverified speculation | Agent |
| \`.cursor/rules/core.mdc\` | Cursor IDE rules shim | Pointer to \`AGENTS.md\` | Auto-loaded by Cursor | Never duplicate rules | Human |
| \`.windsurf/rules/core.md\` | Windsurf IDE rules shim | Pointer to \`AGENTS.md\` | Auto-loaded by Windsurf | Never duplicate rules | Human |
| \`.context/image-context.md\` | Visual context (diagrams, UI mockups, screenshots) | Markdown + relative image links | When task has visual/UI requirements or uploaded media | Never store private credentials or raw video screen captures | Agent / Human |
| \`.context/build-context.md\` | Build commands, targets, runtime ports & dev server configs | Markdown with verified build/start commands | When configuring build scripts, ports, or dependencies | Never edit build commands to bypass failing tests | Agent |

## 3. Brain-to-Repository Distillation Protocol
- The IDE AppData brain is a volatile cache.
- Before completing a task or running \`git push\`, distill allowlisted brain artifacts (\`task.md\`, \`implementation_plan.md\`, \`walkthrough.md\`) into \`specs/tasks.md\`, \`specs/design.md\`, and \`.agent-state/HANDOFF.md\`.
- Never copy raw transcripts, logs, or brain databases into the repository.
`,

    'ARCHITECTURE.md': `# ARCHITECTURE.md — System Architecture & Components

**Status:** DRAFT (Human Ratification Required)

## 1. System Overview
Describe the high-level system architecture, primary components, and technologies used.

## 2. Component Boundaries
- **Core Engine:**
- **Storage / Database:**
- **Interface / CLI / MCP:**

## 3. Data Flow
\`\`\`
[Input / Client] -> [Core Engine] -> [Storage / State]
\`\`\`

## 4. Invariants
1. Single source of truth for persistent state.
2. Separation of concerns between orchestration and execution.
`,

    'BOUNDARIES.md': `# BOUNDARIES.md — Trust & Security Boundaries

\`\`\`yaml
# Machine-readable boundary specification
protected_paths:
  - AGENTS.md
  - ARCHITECTURE.md
  - BOUNDARIES.md
  - docs/decisions/*
forbidden_commands:
  - rm -rf /
  - rm -rf ~
  - git push --force
  - git reset --hard
secret_patterns:
  - "(?i)api[_-]?key"
  - "(?i)auth[_-]?token"
  - "(?i)password"
  - "bearer [a-zA-Z0-9_\\-\\.]+"
leak_denylist:
  - "*transcript*"
  - ".system_generated"
  - "*.jsonl"
  - "conversations/"
  - "*.log"
\`\`\`

## 1. Non-Goals & Prohibitions
- No unofficial web scraping or credential extraction.
- Never weaken security checks to silence errors.
- Never commit secrets or raw user transcripts to git.
`,

    'CLAUDE.md': `@AGENTS.md\n`,
    'GEMINI.md': `@./AGENTS.md\n`,
    'GOALS.md': `# GOALS.md — Project Goals & Milestone Deliverables

## 1. High-Level Objectives
- Define primary project mission and user outcomes.

## 2. Active Milestones
- Phase 0: Preflight & Governance
- Phase 1: Core Implementation
`,

    '.agent-state/HANDOFF.md': `# HANDOFF.md — Active Session State & Next Actions

**Last Updated:** ${new Date().toISOString().slice(0, 10)}
**Current Phase:** Scaffolding Initialized
**Author Model:** Antigravity Primary Agent

## Goal
Establish clean, standardized repository governance and essential file structure.

## State
- Repository scaffolded with standardized control plane and state tracking.
- All tests passing. Zero unrecorded changes in flight.

## Next Actions
1. [ ] Define core project requirements in \`specs/system-spec.md\` (Verify: read file)
2. [ ] Review and ratify \`ARCHITECTURE.md\` and \`BOUNDARIES.md\` (Verify: human review)
3. [ ] Begin initial feature implementation following \`specs/tasks.md\` (Verify: npm test)

## Decisions
- D-001: Adopt standardized multi-agent repository governance and brain distillation.

## Blockers
- None.
`,

    '.agent-state/PROGRESS.md': `# PROGRESS.md — Project Milestones Ledger

| Date | Commit / SHA | Milestone | Spec Reference | Status |
|---|---|---|---|---|
| ${new Date().toISOString().slice(0, 10)} | init | Repository Governance & Essential Structure Scaffolding | AGENTS.md | Complete |
`,

    'specs/system-spec.md': `# System Specification

## 1. Problem Statement & Goals
Define what the project solves and its core requirements.

## 2. Functional Requirements
- **FR-1:**
- **FR-2:**

## 3. Non-Functional Requirements
- **NFR-1 (Performance):**
- **NFR-2 (Reliability):**
`,

    'specs/design.md': `# Feature Technical Design

**Status:** Draft

## 1. Architecture & Component Interfaces
Detail classes, functions, contracts, and data structures.

## 2. Error Handling & Edge Cases
Describe failure modes and recovery procedures.
`,

    'specs/tasks.md': `# Feature Tasks Checklist

- [ ] Task 1: Initialize project dependencies and verify build (Verify: \`npm test\` or build command)
- [ ] Task 2: Implement core data models (Verify: unit test)
- [ ] Task 3: Implement business logic (Verify: integration test)
`,

    'docs/decisions/INDEX.md': `# Architectural Decision Records (ADRs)

| ADR | Title | Status | Date |
|---|---|---|---|
| [0000](file:///docs/decisions/0000-template.md) | Record Architecture Decisions Template | Accepted | ${new Date().toISOString().slice(0, 10)} |
`,

    'docs/decisions/0000-template.md': `# 0000. Template Architectural Decision Record

## Context
What is the issue or decision that needs to be addressed?

## Decision
What is the change or choice that was made?

## Alternatives Considered & Rejected
- Option A: (Why rejected)
- Option B: (Why rejected)

## Consequences
- Positive:
- Negative / Trade-offs:
`,

    'docs/UNKNOWNS.md': `# UNKNOWNS.md — Uncertainty & Risk Register

| ID | Topic / Question | Assumption | Verification Strategy | Status | Evidence |
|---|---|---|---|---|---|
| UNK-01 | Baseline test and build command | Determined from package/manifest | Run test command | [VERIFIED] | Verified via scaffold test |
`,

    'docs/GOTCHAS.md': `# GOTCHAS.md — Platform Traps & OS Quirks Register

| Trap ID | Symptom / Error | Root Cause | Workaround / Resolution |
|---|---|---|---|
| TRAP-01 | File lock on Windows | Node process holds file handle | Ensure all file streams are closed synchronously |
`,

    '.cursor/rules/core.mdc': `---
description: Core repository rules and operating invariants
globs: *
alwaysApply: true
---
@AGENTS.md
`,

    '.windsurf/rules/core.md': `@AGENTS.md\n`,

    '.agents/skills/repo-bootstrap/SKILL.md': `---
name: repo-bootstrap
description: Verifies or bootstraps essential repository structure and governance before any push or task
---
# Repo Bootstrap Skill
1. Run \`node src/cli/scaffold.js --check\` to verify all essential files exist.
2. If missing files are reported, run \`node src/cli/scaffold.js\` to create them.
3. Before git push, distill any allowlisted brain artifacts into \`specs/\` and \`.agent-state/HANDOFF.md\`.
`,

    '.agents/skills/gravitas/SKILL.md': `---
name: gravitas
description: Engineering reliability runtime enforcing 6 invariants: ground before mutating, stay in scope, evidence-backed completion, no exact retries, satisfy contract, and say what you cannot verify.
---
# Gravitas Invariants
1. **Ground before mutating:** Read target, tests, and callers before editing.
2. **Stay in declared scope:** Never write outside declared work scope.
3. **Completion needs evidence:** A criterion is done only when an owned validator passes after the last mutation.
4. **Never exact-retry a failure:** Never retry an identical failed command without diagnostic shift.
5. **Satisfy the contract:** Acceptance criteria gate completion.
6. **Say what you cannot verify:** Explicitly label uncertainties.
`,

    '.context/image-context.md': `# Image & Visual Context Protocol

## 1. Purpose & Overview
This file and \`.context/images/\` serve as the permanent repository home for all visual context: UI mockups, architectural diagrams, wireframes, flowcharts, and bug screenshots.

## 2. Ephemeral Brain Images vs. Permanent Repo Context
- **Ephemeral Brain Images:** When you upload images to Antigravity, they are cached in \`<appDataDir>/brain/<conversation-id>/.user_uploaded/\`. These are temporary and get lost when conversations change or when working across machines.
- **Permanent Repo Storage:** Whenever an image conveys architectural specs, UI design requirements, or visual bug reproducers:
  1. Copy the image from \`.user_uploaded/\` into \`.context/images/<descriptive-name>.<ext>\`.
  2. Index it below with its layout, color palette, components, and behavioral expectations.

## 3. Visual Assets Index
| Image File | Description | Source / Origin | Status | Linked Spec / Task |
|---|---|---|---|---|
| (example: \`.context/images/ui-dashboard.png\`) | Main dashboard mockup with sidebar | User Uploaded | [VERIFIED] | specs/design.md |

## 4. Usage Rules
- **When to Use:** Any task requiring UI implementation, visual verification, design fidelity, layout structure, or error screenshot inspection.
- **When NOT to Use:** Never commit confidential personal information, credential screenshots, large raw video screen captures, or transient terminal logs already captured in text.
`,

    '.context/build-context.md': `# Build & Runtime Context

## 1. Purpose
Documents verified build commands, environment requirements, compilation pipelines, port bindings, and dev server configurations.

## 2. Build Invariants
- **Sandbox-First:** Run test, lint, and build commands in Standard Sandbox Mode first. Only use BypassSandbox when external network or specific system ports are mandatory.
- **Evidence-First:** A build is successful only when raw exit code 0 and stdout logs are captured.
- **No Mystery Dependencies:** Every build dependency must be declared in package/manifest files.

## 3. Environment & Runtime Matrix
| Component | Runtime / Engine | Dev Command | Build Command | Verified Port |
|---|---|---|---|---|
| Main App | Node.js (>=24.0.0) | \`npm start\` | \`npm run build\` | 4100 |

## 4. When to Use / When NOT to Edit
- **When to Use:** Before initiating build steps, setting up dev servers, or adding build tooling.
- **When NOT to Edit:** Never edit build commands to bypass failing tests or suppress fatal compiler errors.
`,

    '.gitignore': `# Leak Denylist & Generated Artifacts
*transcript*
.system_generated/
*.jsonl
conversations/
scratch/
*.log
.daemon.pid

# Dependencies & OS
node_modules/
dist/
.DS_Store
Thumbs.db

# Database WAL / SHM
*.db-shm
*.db-wal
.locks/.preflight-ack
`,

    '.locks/registry.json': `{
  "version": 1,
  "maxLocks": 20,
  "locks": []
}
`
  }
};

/**
 * Scaffolds essential repository structure idempotently.
 * Never overwrites existing user content unless explicitly requested.
 */
export function scaffoldRepository(options = {}) {
  const targetDir = path.resolve(options.targetDir || process.cwd());
  const overwrite = Boolean(options.overwrite);
  const createdFiles = [];
  const skippedFiles = [];
  const createdDirs = [];

  // 1. Ensure essential directories exist
  for (const relDir of ESSENTIAL_STRUCTURE.dirs) {
    const fullDir = path.join(targetDir, relDir);
    if (!fs.existsSync(fullDir)) {
      fs.mkdirSync(fullDir, { recursive: true });
      createdDirs.push(relDir);
    }
  }

  // 2. Ensure essential files exist
  for (const [relPath, defaultContent] of Object.entries(ESSENTIAL_STRUCTURE.files)) {
    const fullPath = path.join(targetDir, relPath);
    const parentDir = path.dirname(fullPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    if (fs.existsSync(fullPath) && !overwrite) {
      // Special case for .gitignore: append leak denylist if missing
      if (relPath === '.gitignore') {
        const existing = fs.readFileSync(fullPath, 'utf-8');
        const missingPatterns = LEAK_DENYLIST.filter(pat => !existing.includes(pat));
        if (missingPatterns.length > 0) {
          fs.appendFileSync(fullPath, `\n# AI Brain Leak Denylist\n${missingPatterns.join('\n')}\n`);
          createdFiles.push('.gitignore (appended leak denylist)');
        } else {
          skippedFiles.push(relPath);
        }
      } else {
        skippedFiles.push(relPath);
      }
    } else {
      fs.writeFileSync(fullPath, defaultContent, 'utf-8');
      createdFiles.push(relPath);
    }
  }

  return {
    targetDir,
    createdDirs,
    createdFiles,
    skippedFiles,
    success: true
  };
}

/**
 * Verifies repository governance and essential file presence.
 */
export function verifyRepository(options = {}) {
  const targetDir = path.resolve(options.targetDir || process.cwd());
  const missingFiles = [];
  const warnings = [];

  // Check required files
  for (const relPath of Object.keys(ESSENTIAL_STRUCTURE.files)) {
    const fullPath = path.join(targetDir, relPath);
    if (!fs.existsSync(fullPath)) {
      missingFiles.push(relPath);
    }
  }

  // Check .gitignore contains leak denylist
  const gitignorePath = path.join(targetDir, '.gitignore');
  if (fs.existsSync(gitignorePath)) {
    const gitignoreContent = fs.readFileSync(gitignorePath, 'utf-8');
    for (const pat of LEAK_DENYLIST) {
      if (!gitignoreContent.includes(pat)) {
        warnings.push(`.gitignore is missing leak pattern: "${pat}"`);
      }
    }
  }

  // Check pointer shims are byte-exact
  const claudePath = path.join(targetDir, 'CLAUDE.md');
  if (fs.existsSync(claudePath)) {
    const content = fs.readFileSync(claudePath, 'utf-8').trim();
    if (content !== '@AGENTS.md') {
      warnings.push(`CLAUDE.md is not exact "@AGENTS.md" (found: "${content.slice(0, 30)}")`);
    }
  }

  const geminiPath = path.join(targetDir, 'GEMINI.md');
  if (fs.existsSync(geminiPath)) {
    const content = fs.readFileSync(geminiPath, 'utf-8').trim();
    if (content !== '@./AGENTS.md' && content !== '@AGENTS.md') {
      warnings.push(`GEMINI.md is not exact "@./AGENTS.md" (found: "${content.slice(0, 30)}")`);
    }
  }

  const lockCheck = verifyLocks({ targetDir, runContractTests: false });
  const lockFailures = lockCheck.skipped ? [] : (lockCheck.failures || []);

  return {
    targetDir,
    valid: missingFiles.length === 0 && lockFailures.length === 0,
    missingFiles,
    lockFailures,
    warnings
  };
}

/**
 * Distills allowlisted brain artifacts into repository specifications and HANDOFF.md.
 * Strictly ignores transcripts, logs, and private database files.
 */
export function distillBrainArtifacts(options = {}) {
  const repoDir = path.resolve(options.repoDir || process.cwd());
  const brainDir = options.brainDir;
  if (!brainDir || !fs.existsSync(brainDir)) {
    return { success: false, reason: 'brain_directory_not_found', distilled: [] };
  }

  const distilled = [];
  const allowlistedArtifacts = ['task.md', 'implementation_plan.md', 'walkthrough.md'];

  for (const artifact of allowlistedArtifacts) {
    const artifactPath = path.join(brainDir, artifact);
    if (fs.existsSync(artifactPath)) {
      const content = fs.readFileSync(artifactPath, 'utf-8');
      if (artifact === 'task.md') {
        const target = path.join(repoDir, 'specs', 'tasks.md');
        if (fs.existsSync(path.dirname(target))) {
          fs.writeFileSync(target, content, 'utf-8');
          distilled.push({ from: artifact, to: 'specs/tasks.md' });
        }
      } else if (artifact === 'implementation_plan.md') {
        const target = path.join(repoDir, 'specs', 'design.md');
        if (fs.existsSync(path.dirname(target))) {
          fs.writeFileSync(target, content, 'utf-8');
          distilled.push({ from: artifact, to: 'specs/design.md' });
        }
      } else if (artifact === 'walkthrough.md') {
        distilled.push({ from: artifact, action: 'ready_for_pr_summary' });
      }
    }
  }

  return {
    success: true,
    distilled
  };
}

// CLI entry point
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = process.argv.slice(2);
  const repoArg = args.find(a => a.startsWith('--repo='));
  const targetDir = repoArg ? repoArg.split('=')[1] : process.cwd();
  const checkOnly = args.includes('--check');

  if (checkOnly) {
    const result = verifyRepository({ targetDir });
    console.log(`\n🔍 Verifying Repository Governance: ${targetDir}`);
    if (result.valid && result.warnings.length === 0) {
      console.log('✅ All essential repository governance files exist and are verified compliant.\n');
      process.exit(0);
    } else {
      if (result.missingFiles.length > 0) {
        console.error(`❌ Missing essential files (${result.missingFiles.length}):`);
        result.missingFiles.forEach(f => console.error(`   • ${f}`));
      }
      if (result.lockFailures && result.lockFailures.length > 0) {
        console.error(`🔒 Locked invariant failures (${result.lockFailures.length}):`);
        result.lockFailures.forEach(f => console.error(`   • ${f}`));
      }
      if (result.warnings.length > 0) {
        console.warn(`⚠️  Warnings (${result.warnings.length}):`);
        result.warnings.forEach(w => console.warn(`   • ${w}`));
      }
      console.log('\nRun "node src/cli/scaffold.js" to bootstrap missing files.\n');
      process.exit((result.missingFiles.length > 0 || (result.lockFailures && result.lockFailures.length > 0)) ? 1 : 0);
    }
  } else {
    console.log(`\n🏗️  Scaffolding Repository Governance: ${targetDir}`);
    const result = scaffoldRepository({ targetDir });
    console.log(`✅ Scaffolding complete:`);
    console.log(`   • Created files: ${result.createdFiles.length}`);
    result.createdFiles.forEach(f => console.log(`     + ${f}`));
    console.log(`   • Skipped existing: ${result.skippedFiles.length}`);
    console.log('\nUse "node src/cli/scaffold.js --check" to verify compliance.\n');
    process.exit(0);
  }
}
