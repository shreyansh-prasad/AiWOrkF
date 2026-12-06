#!/usr/bin/env node
/**
 * Fully Automated Tunnel Manager for AI Brain MCP Server
 * Auto-starts the daemon if not running, launches ngrok with IPv4 target,
 * verifies all endpoints, and provides exact instructions for Claude Web.
 * 
 * Usage: npm run tunnel
 */
import { spawn } from 'node:child_process';
import { writeFileSync, unlinkSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const URL_FILE = join(ROOT, 'tunnel-url.txt');
const DOMAIN_FILE = join(ROOT, '.ngrok-domain');
const LOCAL_HOST = '127.0.0.1';
const LOCAL_PORT = 4100;

function getStaticDomain() {
  if (process.env.NGROK_DOMAIN) return process.env.NGROK_DOMAIN.trim();
  if (existsSync(DOMAIN_FILE)) {
    const d = readFileSync(DOMAIN_FILE, 'utf-8').trim();
    if (d) return d;
  }
  return null;
}

try { unlinkSync(URL_FILE); } catch {}

console.log('🧠 AI Brain MCP Tunnel Manager\n');

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// 1. Ensure Local Daemon is Running
async function ensureDaemon() {
  console.log(`🔍 Checking local MCP server at http://${LOCAL_HOST}:${LOCAL_PORT}...`);
  try {
    const res = await fetch(`http://${LOCAL_HOST}:${LOCAL_PORT}/`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      console.log('   ✅ Local MCP server is running\n');
      return;
    }
  } catch {}

  console.log('   ⚠️  Local MCP server not responding. Starting AI Brain Daemon...');
  const startProc = spawn(process.execPath, [join(__dirname, 'daemon.js'), 'start'], {
    cwd: ROOT,
    stdio: 'inherit'
  });

  await new Promise(r => startProc.on('exit', r));
  await sleep(2500);

  try {
    const res = await fetch(`http://${LOCAL_HOST}:${LOCAL_PORT}/`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      console.log('   ✅ Local MCP server is now active\n');
      return;
    }
  } catch (err) {
    console.error(`   ❌ Failed to reach local server: ${err.message}`);
    process.exit(1);
  }
}

// 2. Start ngrok and monitor
async function startTunnel() {
  await ensureDaemon();

  const staticDomain = getStaticDomain();
  const ngrokArgs = ['http', `${LOCAL_HOST}:${LOCAL_PORT}`, '--log=stdout'];
  if (staticDomain) {
    ngrokArgs.push(`--domain=${staticDomain}`);
    console.log(`🌐 Launching ngrok tunnel with permanent static domain: https://${staticDomain}`);
  } else {
    console.log(`🌐 Launching ngrok tunnel to http://${LOCAL_HOST}:${LOCAL_PORT}...`);
  }

  // Target 127.0.0.1:4100 explicitly so ngrok avoids IPv6 [::1] mismatch
  const ngrokProc = spawn('ngrok', ngrokArgs, {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let tunnelUrl = null;
  let outputBuf = '';

  function checkOutput(data) {
    const text = data.toString();
    outputBuf += text;
    const match = outputBuf.match(/url=(https:\/\/[a-z0-9\-]+\.ngrok-free\.(?:app|dev))/i);
    if (match && !tunnelUrl) {
      tunnelUrl = match[1];
      onTunnelReady(tunnelUrl, ngrokProc);
    }
  }

  ngrokProc.stdout.on('data', checkOutput);
  ngrokProc.stderr.on('data', checkOutput);

  // Poll local ngrok web API
  const apiPoll = setInterval(async () => {
    if (tunnelUrl) {
      clearInterval(apiPoll);
      return;
    }
    try {
      const res = await fetch('http://127.0.0.1:4040/api/tunnels');
      if (res.ok) {
        const data = await res.json();
        if (data.tunnels && data.tunnels.length > 0) {
          const httpsTunnel = data.tunnels.find(t => t.public_url.startsWith('https://')) || data.tunnels[0];
          if (httpsTunnel && httpsTunnel.public_url) {
            tunnelUrl = httpsTunnel.public_url;
            clearInterval(apiPoll);
            onTunnelReady(tunnelUrl, ngrokProc);
          }
        }
      }
    } catch {}
  }, 1000);

  ngrokProc.on('exit', (code) => {
    console.error(`\n⚠️  ngrok process exited with code ${code}.`);
    process.exit(code || 1);
  });

  process.on('SIGINT', () => {
    console.log('\n🛑 Stopping tunnel...');
    try { ngrokProc.kill(); } catch {}
    process.exit(0);
  });

  setTimeout(() => {
    if (!tunnelUrl) {
      console.error('\n❌ Timeout waiting for ngrok tunnel.');
      try { ngrokProc.kill(); } catch {}
      process.exit(1);
    }
  }, 30000);
}

async function probe(url, opts = {}) {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: {
        'User-Agent': 'Claude-MCP/1.0',
        ...(opts.headers || {})
      },
      ...opts
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: err.message };
  }
}

async function onTunnelReady(url, ngrokProc) {
  writeFileSync(URL_FILE, url);

  console.log('\n✅ Tunnel successfully established!\n');
  console.log('╔══════════════════════════════════════════════════════════════════════╗');
  console.log(`║  PUBLIC MCP URL: ${url}`);
  console.log('╚══════════════════════════════════════════════════════════════════════╝\n');

  console.log('🔍 Running automated endpoint verification...\n');

  const checks = [
    { label: 'Health Check (GET /)',                path: '/' },
    { label: 'OAuth Protected Resource Metadata',   path: '/.well-known/oauth-protected-resource' },
    { label: 'OAuth Authorization Server Metadata', path: '/.well-known/oauth-authorization-server' }
  ];

  for (const { label, path } of checks) {
    const result = await probe(url + path);
    const icon = result.ok ? '✅' : '❌';
    console.log(`${icon} ${label}: HTTP ${result.status}`);
    console.log(`   ${result.body.slice(0, 110)}\n`);
  }

  // Test MCP initialize RPC
  const rpcPayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'claude-test', version: '1.0' }
    }
  });

  const rpcResult = await probe(url + '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: rpcPayload
  });

  const rpcIcon = rpcResult.ok ? '✅' : '❌';
  console.log(`${rpcIcon} MCP Initialize Protocol: HTTP ${rpcResult.status}`);
  console.log(`   ${rpcResult.body.slice(0, 150)}\n`);

  console.log('══════════════════════════════════════════════════════════════════════');
  console.log('  CLAUDE WEB SETUP INSTRUCTIONS:');
  console.log('  1. Open Claude.ai → Settings → Connectors → Add custom connector');
  console.log(`  2. Name: AI Brain`);
  console.log(`  3. MCP server URL: ${url}`);
  console.log('  4. Click Continue');
  console.log('  5. Authentication: Select "No sign-in"');
  console.log('  6. Request headers: Leave completely empty');
  console.log('  7. Click Add');
  console.log('══════════════════════════════════════════════════════════════════════\n');
  console.log('  Tunnel is active. Press Ctrl+C to terminate.\n');
}

startTunnel();
