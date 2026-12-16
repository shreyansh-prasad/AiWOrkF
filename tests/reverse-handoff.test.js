import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import {
  discoverProjects,
  createInboundHandoff,
  getInboundHandoff,
  listInboundHandoffs,
  assertWorkspaceMatch,
  buildHandoffQaPlan,
  compileHandoffQaPrompt,
  hydrateStarterFiles
} from '../src/core/reverse-handoff.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-reverse-handoff-'));
const TEST_DB = path.join(tmpRoot, 'test_reverse_handoff.db');
const mockProjectsRoot = path.join(tmpRoot, 'Projects');

test('Slice 1: Reverse Handoff Core, Anti-Wrong-Folder Guard & Q&A Builders', async (t) => {
  fs.mkdirSync(mockProjectsRoot, { recursive: true });
  const existingAlpha = path.join(mockProjectsRoot, 'alpha-app');
  fs.mkdirSync(path.join(existingAlpha, '.agent-state'), { recursive: true });
  fs.writeFileSync(path.join(existingAlpha, 'package.json'), JSON.stringify({ name: 'alpha-app', version: '1.0.0' }));
  fs.writeFileSync(path.join(existingAlpha, 'ARCHITECTURE.md'), '# Alpha App\nUses REST + PostgreSQL.');
  fs.writeFileSync(path.join(existingAlpha, '.agent-state', 'HANDOFF.md'), '# HANDOFF\nAuth module completed.');

  initDatabase(TEST_DB);

  t.after(() => {
    closeDatabase();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  await t.test('1. discoverProjects discovers existing workspace folders cleanly', () => {
    const projects = discoverProjects({ projectsRoot: mockProjectsRoot });
    const alpha = projects.find(p => p.name === 'alpha-app');
    assert.ok(alpha, 'Must discover alpha-app from projectsRoot');
    assert.strictEqual(path.resolve(alpha.repositoryPath), path.resolve(existingAlpha));
    assert.strictEqual(alpha.hasPackageJson, true);
  });

  await t.test('2. createInboundHandoff (New Project) auto-creates folder, scaffolds Starter Files & saves lossless transcript', () => {
    const transcript = [
      { role: 'user', text: 'Let us design a real-time stock alert CLI tool in Node.js.' },
      { role: 'assistant', text: 'Great idea. Use WebSocket streams + SQLite alert rules with SMS/desktop webhooks.' }
    ];
    const res = createInboundHandoff({
      provider: 'claude',
      chatUrl: 'https://claude.ai/chat/11111111-2222-3333-4444-555555555555',
      isNewProject: true,
      projectName: 'stock-alerts',
      projectsRoot: mockProjectsRoot,
      transcript
    });

    assert.ok(res.handoffId.startsWith('handoff_'));
    assert.strictEqual(res.isNewProject, true);
    assert.strictEqual(res.isEphemeralSource, false);
    assert.strictEqual(path.resolve(res.targetWorkspace), path.resolve(path.join(mockProjectsRoot, 'stock-alerts')));
    assert.ok(fs.existsSync(path.join(res.targetWorkspace, 'AGENTS.md')), 'Must auto-scaffold AGENTS.md');
    assert.ok(fs.existsSync(path.join(res.targetWorkspace, 'GOALS.md')), 'Must auto-scaffold GOALS.md');
    assert.ok(fs.existsSync(res.handoffFilePath), 'Must write isolated handoff markdown file');
    const fileContent = fs.readFileSync(res.handoffFilePath, 'utf-8');
    assert.ok(fileContent.includes('real-time stock alert CLI tool'), 'Verbatim transcript preserved on disk');
    assert.ok(res.triggerPrompt.includes(res.handoffId));

    const visibleContext = fs.readFileSync(path.join(res.targetWorkspace, 'CONTEXT.md'), 'utf-8');
    assert.ok(visibleContext.includes('real-time stock alert CLI tool'), 'Must write visible root CONTEXT.md immediately');
    assert.ok(visibleContext.includes(res.handoffId), 'CONTEXT.md must reference handoff ID');
    const handoffMd = fs.readFileSync(path.join(res.targetWorkspace, '.agent-state', 'HANDOFF.md'), 'utf-8');
    assert.ok(!handoffMd.includes('Establish clean, standardized repository governance'), 'Must replace boilerplate HANDOFF.md immediately');
    assert.ok(handoffMd.includes(res.handoffId), 'HANDOFF.md must cite active inbound handoff ID');
    const goalsMd = fs.readFileSync(path.join(res.targetWorkspace, 'GOALS.md'), 'utf-8');
    assert.ok(goalsMd.includes('real-time stock alert CLI tool'), 'New project GOALS.md must reflect captured intent right away');
  });

  await t.test('3. createInboundHandoff detects ephemeral Incognito/Temporary source URLs vs saved chats', () => {
    const tempHandoff = createInboundHandoff({
      provider: 'gemini',
      chatUrl: 'https://gemini.google.com/app',
      isNewProject: false,
      projectName: 'alpha-app',
      targetWorkspace: existingAlpha,
      transcript: [
        { role: 'user', text: 'Replace REST with GraphQL in alpha-app.' },
        { role: 'assistant', text: 'I suggest Apollo Server v4 and federated schemas.' }
      ]
    });
    assert.strictEqual(tempHandoff.isEphemeralSource, true);
    const list = listInboundHandoffs({ workspaceRoot: existingAlpha });
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].id, tempHandoff.handoffId);

    const existingHandoffDoc = fs.readFileSync(path.join(existingAlpha, '.agent-state', 'HANDOFF.md'), 'utf-8');
    assert.ok(existingHandoffDoc.includes('Auth module completed.'), 'Must preserve custom ongoing HANDOFF.md history');
    assert.ok(existingHandoffDoc.includes(tempHandoff.handoffId), 'Must append ongoing inbound handoff reference');
    assert.ok(fs.readFileSync(path.join(existingAlpha, 'CONTEXT.md'), 'utf-8').includes('Replace REST with GraphQL'));
  });

  await t.test('4. assertWorkspaceMatch blocks execution if IDE opened wrong folder', () => {
    const handoff = listInboundHandoffs({ workspaceRoot: existingAlpha })[0];
    // Should pass for equivalent path casing/separators
    assert.doesNotThrow(() => {
      assertWorkspaceMatch(handoff, existingAlpha.toUpperCase());
    });

    // Must throw typed WRONG_WORKSPACE_MISMATCH for another directory
    assert.throws(() => {
      assertWorkspaceMatch(handoff, path.join(mockProjectsRoot, 'wrong-folder'));
    }, (err) => err.code === 'WRONG_WORKSPACE_MISMATCH');
  });

  await t.test('5. Mode A & Mode B buildHandoffQaPlan + compileHandoffQaPrompt include Starter Pack / 6-point challenge & auto-seed', () => {
    const newHandoff = listInboundHandoffs().find(h => h.project_name === 'stock-alerts');
    const planA = buildHandoffQaPlan(newHandoff.id, newHandoff.target_workspace);
    assert.strictEqual(planA.mode, 'NEW_PROJECT');
    assert.ok(planA.plannedQuestions.length >= 2);

    const promptA = compileHandoffQaPrompt(getInboundHandoff(newHandoff.id), {
      workspaceRoot: newHandoff.target_workspace
    });
    assert.ok(promptA.includes('AGENTS.md') && promptA.includes('ARCHITECTURE.md'), 'Mode A asks for Starter Pack hydration');
    assert.ok(promptA.includes('<consultation'), 'Claude prompt formatted in pure XML');

    const ongoingHandoff = listInboundHandoffs({ workspaceRoot: existingAlpha })[0];
    const planB = buildHandoffQaPlan(ongoingHandoff.id, existingAlpha);
    assert.strictEqual(planB.mode, 'ONGOING_PROJECT');
    assert.ok(planB.plannedQuestions.some(q => /why.*better|existing/i.test(q)));

    const promptB = compileHandoffQaPrompt(getInboundHandoff(ongoingHandoff.id), {
      workspaceRoot: existingAlpha
    });
    assert.ok(promptB.includes('Uses REST + PostgreSQL'), 'Mode B injects live existing folder state');
    assert.ok(promptB.includes('Replace REST with GraphQL'), 'Auto-seeds verbatim transcript when source was ephemeral');
    assert.ok(promptB.includes('# Task'), 'Gemini prompt formatted in pure Markdown');
  });

  await t.test('6. hydrateStarterFiles updates Starter Files safely and blocks path traversal', () => {
    const newHandoff = listInboundHandoffs().find(h => h.project_name === 'stock-alerts');
    const res = hydrateStarterFiles({
      handoffId: newHandoff.id,
      workspaceRoot: newHandoff.target_workspace,
      starterFilesMap: {
        'GOALS.md': '# GOALS\nBuild Stock Alert CLI.',
        'specs/system-spec.md': '# System Spec\nWebSocket + SQLite rules.'
      }
    });
    assert.strictEqual(res.written.length, 2);
    assert.strictEqual(fs.readFileSync(path.join(newHandoff.target_workspace, 'GOALS.md'), 'utf-8'), '# GOALS\nBuild Stock Alert CLI.');

    assert.throws(() => {
      hydrateStarterFiles({
        handoffId: newHandoff.id,
        workspaceRoot: newHandoff.target_workspace,
        starterFilesMap: { '../escape.txt': 'bad' }
      });
    }, /traversal|invalid|boundary/i);
  });
});
