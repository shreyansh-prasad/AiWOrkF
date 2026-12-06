import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';

test('AntigravityMCPServer ignores JSON-RPC notifications without replying and responds to ping', async () => {
  const srv = new AntigravityMCPServer();
  const sent = [];
  srv.sendResponse = (id, result, error = null) => {
    sent.push({ id, result, error });
  };

  await srv.handleMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(sent.length, 0, 'Must NOT reply to JSON-RPC notifications without id');

  await srv.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 7);
  assert.equal(sent[0].error, null);
  assert.deepEqual(sent[0].result, {});
});

test('antigravity-server.js stdio handshake handles initialize + notifications/initialized + tools/list cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mcp-stdio-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const child = spawn(process.execPath, [path.resolve('src/mcp/antigravity-server.js')], {
    env: { ...process.env, AI_BRAIN_DB_PATH: dbPath },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  const responses = [];
  const nonJsonLines = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf-8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      if (line.trim().startsWith('{')) responses.push(JSON.parse(line));
      else nonJsonLines.push(line);
    }
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
  setTimeout(() => child.stdin.end(), 150);

  await new Promise((resolve) => child.on('close', resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  assert.deepEqual(nonJsonLines, [], `stdout must remain pure JSON-RPC, got non-JSON lines: ${JSON.stringify(nonJsonLines)}`);
  assert.equal(responses.length, 3, `Expected 3 responses (no response for notification), got ${JSON.stringify(responses)}`);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.protocolVersion, '2025-03-26');
  assert.equal(responses[1].id, 2);
  assert.deepEqual(responses[1].result, {});
  assert.equal(responses[2].id, 3);
  assert.ok(responses[2].result.tools.some((t) => t.name === 'brain.consult_dual'));
});

test('daemon.js status probes /health over HTTP when .daemon.pid is absent or stale', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', uptime: 42, pid: 999999 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-daemon-pid-'));
  const child = spawn(process.execPath, [path.resolve('src/cli/daemon.js'), 'status'], {
    env: {
      ...process.env,
      AI_BRAIN_PORT: String(port),
      AI_BRAIN_PID_FILE: path.join(tmpDir, '.daemon.pid')
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf-8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf-8'); });

  const exitCode = await new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve) => srv.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  assert.equal(exitCode, 0, `stderr: ${stderr}`);
  assert.match(stdout, /Status:\s*✅\s*Running/i, `Expected Running status via HTTP fallback, got:\n${stdout}`);
  assert.match(stdout, new RegExp(String(port)));
});
