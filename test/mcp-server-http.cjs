'use strict';

// End-to-end: real memory server (with NOVA_DATA_FILE) + mcp-server.js over stdio and HTTP.
// Needs installed dependencies, so it is a .cjs run after `npm ci` (see `npm run test:mcp`).
// Every write goes to a throwaway server and data file, never to a real continuity store.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const root = path.join(__dirname, '..');
const KEY = crypto.randomBytes(24).toString('hex');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-mcp-'));
const dataFile = path.join(dir, 'memory.json');

async function waitFor(url, headers = {}) {
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(url, { headers })).status < 500) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout waiting for ${url}`);
}

function startMemory(port, file = dataFile) {
  const child = spawn(process.execPath, ['index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), NOVA_MEMORY_HOST: '127.0.0.1', NOVA_MEMORY_API_KEY: KEY, NOVA_DATA_FILE: file, DISPLAY: '', NOTION_TOKEN: '' },
    stdio: 'ignore',
  });
  return child;
}

async function exercise(client, stamp) {
  const { tools } = await client.listTools();
  assert.deepStrictEqual(tools.map((t) => t.name).sort(),
    ['nova_continuity_brief', 'nova_journal_read', 'nova_journal_write', 'nova_recall', 'nova_remember']);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name}: ${r.content[0].text}`);
    return r.content[0].text;
  };
  await call('nova_remember', { topic: `t-${stamp}`, value: 'prefers concise replies' });
  assert.match(await call('nova_recall', { query: `t-${stamp}` }), /prefers concise replies/);
  assert.match(await call('nova_recall', { query: 'no-such-thing-xyz' }), /no memories/);
  const saved = await call('nova_journal_write', { title: `j-${stamp}`, content: 'session recap', syncToNotion: true });
  assert.match(saved, /Notion copy was not created/);
  assert.doesNotMatch(saved, /held in memory only/);
  assert.match(await call('nova_journal_read', { query: `j-${stamp}` }), /session recap/);
  const brief = await call('nova_continuity_brief', {});
  assert.match(brief, new RegExp(`t-${stamp}`));
  assert.match(brief, new RegExp(`j-${stamp}`));
}

test('MCP tools reach the authenticated memory server and memory survives restart', async (t) => {
  const port = 3900 + Math.floor(Math.random() * 50);
  const memoryUrl = `http://127.0.0.1:${port}`;
  let memory = startMemory(port);
  t.after(() => memory.kill());
  await waitFor(`${memoryUrl}/`);
  const env = { ...process.env, NOVA_MEMORY_URL: memoryUrl, NOVA_MEMORY_API_KEY: KEY };

  // stdio
  const stdio = new Client({ name: 'test', version: '1' });
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp-server.js')], env, stderr: 'ignore' }));
  await exercise(stdio, 'stdio');
  await stdio.close();

  // wrong memory key surfaces as a tool error, not a crash
  const bad = new Client({ name: 'test', version: '1' });
  await bad.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp-server.js')], env: { ...env, NOVA_MEMORY_API_KEY: 'x'.repeat(64) }, stderr: 'ignore' }));
  const denied = await bad.callTool({ name: 'nova_recall', arguments: {} });
  assert.ok(denied.isError);
  assert.match(denied.content[0].text, /401/);
  await bad.close();

  // HTTP with bearer token
  const token = crypto.randomBytes(16).toString('hex');
  const mcpPort = port + 60;
  const http = spawn(process.execPath, ['mcp-server.js', '--http'], { cwd: root, env: { ...env, NOVA_MCP_TOKEN: token, NOVA_MCP_PORT: String(mcpPort) }, stdio: 'ignore' });
  t.after(() => http.kill());
  await waitFor(`http://127.0.0.1:${mcpPort}/health`);
  const unauth = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer nope' } });
  assert.strictEqual(unauth.status, 401);
  const remote = new Client({ name: 'test', version: '1' });
  await remote.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  await exercise(remote, 'http');
  await remote.close();

  // persistence across restart
  memory.kill();
  await new Promise((r) => memory.once('exit', r));
  assert.strictEqual(fs.statSync(dataFile).mode & 0o777, 0o600);
  memory = startMemory(port);
  await waitFor(`${memoryUrl}/`);
  const res = await fetch(`${memoryUrl}/memory?userId=unova`, { headers: { Authorization: `Bearer ${KEY}` } });
  const entries = await res.json();
  assert.ok(entries.some((e) => e.topic === 't-stdio'));
  assert.ok(entries.some((e) => e.topic === 't-http'));
});

test('HTTP mode refuses to start without a token', async () => {
  const child = spawn(process.execPath, ['mcp-server.js', '--http'], { cwd: root, env: { ...process.env, NOVA_MCP_TOKEN: '' }, stdio: 'ignore' });
  const code = await new Promise((r) => child.once('exit', r));
  assert.strictEqual(code, 1);
});

test('a failed disk write is reported to the assistant, not hidden', async (t) => {
  const port = 4000 + Math.floor(Math.random() * 50);
  const blocker = path.join(dir, 'not-a-directory');
  fs.writeFileSync(blocker, '');
  const memory = startMemory(port, path.join(blocker, 'memory.json'));
  t.after(() => memory.kill());
  await waitFor(`http://127.0.0.1:${port}/`);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'mcp-server.js')],
    env: { ...process.env, NOVA_MEMORY_URL: `http://127.0.0.1:${port}`, NOVA_MEMORY_API_KEY: KEY }, stderr: 'ignore' }));
  const r = await client.callTool({ name: 'nova_remember', arguments: { topic: 'x', value: 'y' } });
  assert.match(r.content[0].text, /held in memory only/);
  await client.close();
});
