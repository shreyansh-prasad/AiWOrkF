import test from 'node:test';
import assert from 'node:assert';
import { isToolAllowed, getRemoteToolsList, executeRemoteTool } from '../src/mcp/rbac-filter.js';

test('Slice 3: Read-Only Remote MCP Codebase Tools', async (t) => {
  await t.test('1. RBAC allows brain.repo_* read-only tools while still blocking internal write/task tools', () => {
    assert.strictEqual(isToolAllowed('brain.repo_tree'), true);
    assert.strictEqual(isToolAllowed('brain.repo_read_file'), true);
    assert.strictEqual(isToolAllowed('brain.repo_search'), true);
    assert.strictEqual(isToolAllowed('brain.repo_outline'), true);

    assert.strictEqual(isToolAllowed('brain.claim_task'), false);
    assert.strictEqual(isToolAllowed('brain.submit_execution_report'), false);
    assert.strictEqual(isToolAllowed('brain.list_tasks'), false);

    const names = getRemoteToolsList().map(tool => tool.name);
    assert.ok(names.includes('brain.repo_tree'));
    assert.ok(names.includes('brain.repo_read_file'));
    assert.ok(names.includes('brain.repo_search'));
    assert.ok(names.includes('brain.repo_outline'));
  });

  await t.test('2. brain.repo_tree lists project files and excludes node_modules / secrets', async () => {
    const res = await executeRemoteTool('brain.repo_tree', { dir: 'src/core', limit: 50 });
    const text = res.content[0].text;
    assert.ok(text.includes('src/core/repo-explorer.js'));
    assert.ok(!text.includes('node_modules'));
    assert.ok(!text.includes('.env\n'));
  });

  await t.test('3. brain.repo_read_file reads numbered line ranges and blocks traversal / secret files', async () => {
    const slice = await executeRemoteTool('brain.repo_read_file', {
      path: 'src/core/repo-explorer.js',
      startLine: 1,
      endLine: 20
    });
    const text = slice.content[0].text;
    assert.ok(text.includes('1: import fs from'));
    assert.ok(text.includes('Lines 1-20'));

    const trav = await executeRemoteTool('brain.repo_read_file', { path: '../outside.txt' });
    assert.ok(trav.content[0].text.toLowerCase().includes('restricted') || trav.content[0].text.toLowerCase().includes('not found'));

    const envAttempt = await executeRemoteTool('brain.repo_read_file', { path: '.env' });
    assert.ok(envAttempt.content[0].text.toLowerCase().includes('restricted') || envAttempt.content[0].text.toLowerCase().includes('not found'));
  });

  await t.test('4. brain.repo_outline & brain.repo_search return structured symbols and matches', async () => {
    const outline = await executeRemoteTool('brain.repo_outline', { path: 'src/core/repo-explorer.js' });
    assert.ok(outline.content[0].text.includes('readRepoFile'));
    assert.ok(outline.content[0].text.includes('searchRepoText'));

    const search = await executeRemoteTool('brain.repo_search', {
      query: 'packFullRepoForBudget',
      glob: 'src/core/*.js',
      limit: 10
    });
    assert.ok(search.content[0].text.includes('src/core/repo-explorer.js:'));
  });
});
