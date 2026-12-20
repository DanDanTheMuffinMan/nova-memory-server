// End-to-end check of mcp-server.js against a live memory server.
// Usage: NOVA_MEMORY_URL=http://localhost:3000 node test-mcp.js [--http URL TOKEN]
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const assert = require('assert');

(async () => {
  const httpIdx = process.argv.indexOf('--http');
  const transport = httpIdx > -1
    ? new StreamableHTTPClientTransport(new URL(process.argv[httpIdx + 1]), {
        requestInit: { headers: { Authorization: `Bearer ${process.argv[httpIdx + 2]}` } },
      })
    : new StdioClientTransport({ command: process.execPath, args: [`${__dirname}/mcp-server.js`], env: process.env });
  const client = new Client({ name: 'nova-mcp-test', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepStrictEqual(names, ['nova_continuity_brief', 'nova_journal_read', 'nova_journal_write', 'nova_recall', 'nova_remember']);

  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name} failed: ${r.content[0].text}`);
    return r.content[0].text;
  };
  const stamp = Date.now();
  await call('nova_remember', { topic: `test-${stamp}`, value: 'Daniel prefers concise replies' });
  assert.match(await call('nova_recall', { query: `test-${stamp}` }), /concise replies/);
  assert.match(await call('nova_recall', { query: 'no-such-thing-xyz' }), /no memories/);
  await call('nova_journal_write', { title: `recap-${stamp}`, content: 'Migrated off custom GPT' });
  assert.match(await call('nova_journal_read', { query: `recap-${stamp}` }), /Migrated off custom GPT/);
  const brief = await call('nova_continuity_brief', {});
  assert.match(brief, new RegExp(`test-${stamp}`));
  assert.match(brief, new RegExp(`recap-${stamp}`));
  console.log(`ok: ${names.length} tools, remember/recall/journal/brief all pass`);
  await client.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
