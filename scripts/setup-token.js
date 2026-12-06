#!/usr/bin/env node
// Token Setup Helper - Generate secure token for Remote MCP authentication
import { generateToken, hashToken } from '../src/mcp/auth.js';

console.log('🔐 AI Brain Remote MCP Token Setup\n');
console.log('Generating secure authentication token...\n');

const token = generateToken();
const hash = hashToken(token);

console.log('✅ Token generated successfully!\n');
console.log('═══════════════════════════════════════════════════════════════');
console.log('COPY AND SAVE THIS TOKEN SECURELY - IT WILL NOT BE SHOWN AGAIN');
console.log('═══════════════════════════════════════════════════════════════\n');
console.log(`Token (for Claude Web Free Connector):`);
console.log(`${token}\n`);
console.log('═══════════════════════════════════════════════════════════════\n');

console.log('Setup Instructions:\n');
console.log('1. Set environment variable for the server:');
console.log(`   $env:MCP_TOKEN_HASH="${hash}"\n`);
console.log('2. Start the remote MCP server:');
console.log('   npm run start:remote\n');
console.log('3. Configure Claude Web Free Connector:');
console.log('   - URL: https://your-tunnel-url.com (after Cloudflare Tunnel setup)');
console.log(`   - Authorization: Bearer ${token}`);
console.log('   - Or URL: https://your-tunnel-url.com?token=' + token + '\n');

console.log('⚠️  SECURITY WARNINGS:');
console.log('   - Never commit the token or hash to version control');
console.log('   - Store the token in a password manager');
console.log('   - Only expose via HTTPS tunnel (never plain HTTP)');
console.log('   - Regenerate token if compromised\n');
