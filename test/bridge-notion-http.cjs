'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const test = require('node:test');

test('authenticated journal bridge uses its Notion database and replays one delivery',
  { timeout: 30000 }, async t => {
    const temp = await mkdtemp(path.join(tmpdir(), 'nova-notion-http-'));
    const receipt = path.join(temp, 'requests.jsonl');
    const key = randomBytes(32).toString('hex');
    const server = spawn(process.execPath, [
      '--require', require.resolve('./fixtures/offline-notion-adapter.cjs'),
      require.resolve('../index.js')
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        PORT: '0',
        NOVA_MEMORY_HOST: '127.0.0.1',
        NOVA_MEMORY_API_KEY: key,
        NOTION_TOKEN: 'offline-notion-token',
        NOTION_MEMORY_DATABASE_ID: 'offline-memory',
        NOTION_JOURNAL_DATABASE_ID: 'offline-journal',
        TEST_NOTION_RECEIPT: receipt
      }
    });
    let stderr = '';
    server.stderr.setEncoding('utf8');
    server.stderr.on('data', chunk => { stderr += chunk; });
    const exited = once(server, 'exit');
    t.after(async () => {
      try {
        if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
        await exited;
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    });

    let base;
    const lines = createInterface({ input: server.stdout });
    for await (const line of lines) {
      const address = /^Nova Memory Server listening on 127\.0\.0\.1 port (\d+)$/.exec(line);
      if (address) {
        base = 'http://127.0.0.1:' + address[1];
        break;
      }
    }
    assert.ok(base, 'server must announce its loopback port');

    const entry = { userId: 'offline-user', entryType: 'journal', title: 'Bridge note', content: 'Offline delivery' };
    const send = headers => fetch(base + '/bridge/entry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'offline-retry', ...headers },
      body: JSON.stringify(entry),
      signal: AbortSignal.timeout(5000)
    });
    const denied = await send({});
    assert.equal(denied.status, 401);
    await denied.text();

    const auth = { Authorization: 'Bearer ' + key };
    // Malformed/oversized JSON must be refused at admission, not by the parser.
    for (const body of ['{', JSON.stringify({ value: 'x'.repeat(105000) })]) {
      for (const headers of [{}, { Authorization: 'Bearer wrong' }]) {
        const refused = await fetch(base + '/bridge/entry', {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
          body, signal: AbortSignal.timeout(5000)
        });
        assert.equal(refused.status, 401);
        assert.deepEqual(await refused.json(), { error: 'Unauthorized' });
      }
    }
    // The same malformed body remains invalid for a correctly authenticated caller.
    const malformed = await fetch(base + '/bridge/entry', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
      body: '{', signal: AbortSignal.timeout(5000)
    });
    assert.equal(malformed.status, 400);
    await malformed.text();
    // A public metadata GET must not parse an irrelevant JSON body.
    const { request } = require('node:http');
    const metadata = await new Promise((resolve, reject) => {
      const req = request(base + '/openapi.json', {
        method: 'GET', headers: { 'Content-Type': 'application/json', 'Content-Length': '1' }
      }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); });
      req.setTimeout(5000, () => req.destroy(new Error('metadata timeout')));
      req.once('error', reject);
      req.end('{');
    });
    assert.equal(metadata, 200);
    console.log('PASS: REST admission precedes JSON parsing; public metadata ignores request bodies');
    const first = await send(auth);
    assert.equal(first.status, 200);
    const result = await first.json();
    assert.equal(result.success, true);
    assert.deepEqual(result.notion, { enabled: true, success: true, pageId: 'offline-page' });
    assert.deepEqual(result.unova, { enabled: false });
    const again = await send(auth);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), result);

    const journal = await fetch(base + '/journal?userId=offline-user', {
      headers: auth, signal: AbortSignal.timeout(5000)
    });
    assert.equal(journal.status, 200);
    assert.deepEqual(await journal.json(), [result.stored.entry]);
    const records = (await readFile(receipt, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.length, 1, 'exactly one serialized Notion request and no outbound sockets');
    const [call] = records;
    assert.equal(call.method, 'post');
    assert.equal(call.url, 'https://api.notion.com/v1/pages');
    assert.equal(call.hasFixtureCredential, true);
    assert.equal(call.version, '2022-06-28');
    assert.equal(call.body.parent.database_id, 'offline-journal');
    assert.equal(call.body.properties.Name.title[0].text.content, entry.title);
    assert.equal(call.body.children[0].paragraph.rich_text[0].text.content, entry.content);

    // These authenticated requests must never reach the Notion transport.
    // Local storage is intentionally independent of optional delivery.
    for (const [i, notion] of [{ databaseId: 'offline-memory' },
      { databaseId: 'unrelated-db' }, { token: 'caller-token' }].entries()) {
      const deniedDelivery = await fetch(base + '/bridge/entry', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': 'denied-' + i },
        body: JSON.stringify({ ...entry, userId: 'override-test-user', notion }),
        signal: AbortSignal.timeout(5000)
      });
      assert.equal(deniedDelivery.status, 200);
      const body = await deniedDelivery.json();
      assert.equal(body.success, true);
      assert.equal(body.notion.success, false);
    }
    assert.equal((await readFile(receipt, 'utf8')).trim().split('\n').length, 1,
      'rejected overrides must not produce any additional serialized requests');

    const legacyPost = async (route, body) => {
      const response = await fetch(base + route, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5000)
      });
      const raw = await response.text();
      assert.doesNotMatch(raw, /offline-notion-token|synthetic-reflected-private-body/);
      return { status: response.status, body: JSON.parse(raw) };
    };
    const failure = 'Notion delivery failed; remote outcome unknown';
    const memory = { userId: 'legacy-test', topic: 'legacy-failure', value: 'synthetic memory' };
    const note = { userId: 'legacy-test', title: 'legacy-failure', content: 'synthetic journal' };
    assert.deepEqual(await legacyPost('/notion/memory', memory), { status: 500, body: { error: failure } });
    assert.deepEqual(await legacyPost('/notion/journal', note), { status: 500, body: { error: failure } });
    for (const [route, payload] of [['/memory', memory], ['/journal', note]]) {
      assert.deepEqual(await legacyPost(route, { ...payload, syncToNotion: true }),
        { status: 200, body: { success: true, notion: { synced: false, error: failure } } });
      const local = await fetch(base + route + '?userId=legacy-test', { headers: auth, signal: AbortSignal.timeout(5000) });
      assert.equal(local.status, 200);
      assert.equal((await local.json()).length, 1, 'local write survives failed remote delivery');
    }
    assert.deepEqual(await legacyPost('/notion/memory', { ...memory, topic: 'legacy-success' }),
      { status: 200, body: { success: true, pageId: 'legacy-offline-page' } });
    assert.deepEqual(await legacyPost('/notion/journal', { ...note, title: 'legacy-success' }),
      { status: 200, body: { success: true, pageId: 'legacy-offline-page' } });
    const all = (await readFile(receipt, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(all.length, 7);
    assert.deepEqual(all.slice(1).map(call => [call.legacy, call.databaseId, call.hasFixtureCredential]),
      ['offline-memory', 'offline-journal', 'offline-memory', 'offline-journal', 'offline-memory', 'offline-journal']
        .map(databaseId => [true, databaseId, true]));
    // Validate all four legacy routes with synthetic long data and no network.
    const longTitle = 'legacy-success' + 'x'.repeat(1985) + '😀' + 'tail';
    const longBody = 'x'.repeat(1999) + '😀' + 'tail';
    const longMemory = { userId: 'long-test', topic: longTitle, value: longBody };
    const longJournal = { userId: 'long-test', title: longTitle, content: longBody };
    for (const [route, payload] of [['/notion/memory', longMemory], ['/notion/journal', longJournal],
      ['/memory', longMemory], ['/journal', longJournal]]) {
      const direct = route.startsWith('/notion/');
      const result = await legacyPost(route, { ...payload, syncToNotion: true });
      assert.equal(result.status, 200);
      assert.equal(direct ? result.body.pageId : result.body.notion.pageId, 'legacy-offline-page');
    }
    const longCalls = (await readFile(receipt, 'utf8')).trim().split('\n').map(JSON.parse).slice(7);
    assert.equal(longCalls.length, 4);
    for (const call of longCalls) {
      const props = call.body.properties;
      const fields = [props.Name.title, (props.Value || props.Content).rich_text];
      for (const [i, arr] of fields.entries()) {
        assert.equal(arr.map(x => x.text.content).join(''), i ? longBody : longTitle);
        assert.ok(arr.every(x => x.text.content.length <= 2000 &&
          !/[\uD800-\uDBFF]$/.test(x.text.content) && !/^[\uDC00-\uDFFF]/.test(x.text.content)));
      }
    }
    // The public HTTP parser retains its pre-existing 100 KiB limit.
    // Oversized JSON is refused before route dispatch; the SDK-specific
    // limits are exercised independently in legacy-notion-payload.test.js.
    for (const [route, payload, field] of [['/notion/memory', longMemory, 'value'],
      ['/notion/journal', longJournal, 'content'], ['/memory', longMemory, 'value'],
      ['/journal', longJournal, 'content']]) {
      const response = await fetch(base + route, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, [field]: 'x'.repeat(200001), syncToNotion: true }),
        signal: AbortSignal.timeout(5000)
      });
      assert.equal(response.status, 413);
      await response.text();
    }
    assert.equal((await readFile(receipt, 'utf8')).trim().split('\n').length, 11,
      'oversized legacy requests must not invoke the SDK');
    server.kill('SIGTERM');
    await exited;
    assert.doesNotMatch(stderr, /offline-notion-token|synthetic-reflected-private-body/);
    console.log('PASS: all four legacy Notion failure responses and SDK diagnostics withheld reflected private content; local writes and success paths preserved');
  });
