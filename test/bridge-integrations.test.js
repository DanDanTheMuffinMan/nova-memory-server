'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBridgeIntegrations } = require('../bridge-integrations');

const record = {
  title: 'Field observation',
  content: 'Documented without sending to any service',
  tags: ['operations'],
  userId: 'sample-user',
  entryType: 'memory'
};

test('unconfigured integrations skip delivery without throwing or calling transport', async () => {
  const { createNotionEntry, sendUnovaEvent } = createBridgeIntegrations({
    env: {},
    post: async () => { throw new Error('transport must not run'); }
  });
  assert.deepEqual(await createNotionEntry(record), { enabled: false });
  assert.deepEqual(await sendUnovaEvent({ payload: record }), { enabled: false });
});

test('Notion bridge uses a defined URL and default API version', async () => {
  const calls = [];
  const { createNotionEntry } = createBridgeIntegrations({
    env: {
      NOTION_TOKEN: 'fake-test-token',
      NOTION_DATABASE_ID: 'test-database',
      NOTION_TAGS_PROPERTY: 'Tags',
      NOTION_USER_PROPERTY: 'User',
      NOTION_ENTRY_TYPE_PROPERTY: 'EntryType'
    },
    post: async (...args) => {
      calls.push(args);
      return { data: { id: 'test-page', url: 'https://notion.so/test-page' } };
    }
  });
  const result = await createNotionEntry(record);
  assert.deepEqual(result, {
    enabled: true, success: true, pageId: 'test-page', url: 'https://notion.so/test-page'
  });
  assert.equal(calls.length, 1);
  const [url, body, config] = calls[0];
  assert.equal(url, 'https://api.notion.com/v1/pages');
  assert.equal(config.headers['Notion-Version'], '2022-06-28');
  assert.equal(config.headers.Authorization, 'Bearer fake-test-token');
  assert.equal(config.maxRedirects, 0, 'Notion delivery must never follow redirects');
  assert.equal(body.parent.database_id, 'test-database');
  assert.equal(body.properties.Name.title[0].text.content, record.title);
  assert.equal(body.properties.Tags.multi_select[0].name, 'operations');
  assert.equal(body.properties.User.rich_text[0].text.content, 'sample-user');
  assert.equal(body.properties.EntryType.select.name, 'memory');
});

test('Notion bridge allows matching database assertion and explicit API version', async () => {
  const calls = [];
  const { createNotionEntry } = createBridgeIntegrations({
    env: { NOTION_TOKEN: 'server-token', NOTION_DATABASE_ID: 'configured-db' },
    post: async (...args) => { calls.push(args); return { data: { id: 'custom-page' } }; }
  });
  const result = await createNotionEntry({
    ...record, overrides: { databaseId: 'configured-db', version: '2022-02-22' }
  });
  assert.equal(result.success, true);
  assert.equal(calls[0][1].parent.database_id, 'configured-db');
  assert.equal(calls[0][2].headers.Authorization, 'Bearer server-token');
  assert.equal(calls[0][2].headers['Notion-Version'], '2022-02-22');
});

test('Notion request cannot borrow server identity for another database or inject a token', async () => {
  let calls = 0;
  const bridge = createBridgeIntegrations({
    env: { NOTION_TOKEN: 'server-token', NOTION_MEMORY_DATABASE_ID: 'memory-db',
      NOTION_JOURNAL_DATABASE_ID: 'journal-db', NOTION_DATABASE_ID: 'shared-db' },
    post: async () => { calls++; return { data: { id: 'page' } }; }
  });
  for (const overrides of [{ databaseId: 'unrelated-db' }, { databaseId: 'journal-db' },
    { databaseId: 'shared-db' }, { token: 'caller-token' }, { token: null },
    { token: 'server-token' }, { databaseId: null }, [], 'invalid']) {
    const result = await bridge.createNotionEntry({ ...record, overrides });
    assert.equal(result.success, false);
  }
  assert.equal(calls, 0);
  const unconfigured = createBridgeIntegrations({
    env: {}, post: async () => { calls++; return { data: { id: 'page' } }; }
  });
  assert.equal((await unconfigured.createNotionEntry({
    ...record, overrides: { token: 'caller-token', databaseId: 'caller-db' }
  })).success, false);
  assert.equal(calls, 0);
});

test('Notion delivery failure is reported, not rethrown as bridge write failure', async () => {
  const { createNotionEntry } = createBridgeIntegrations({
    env: { NOTION_TOKEN: 'fake', NOTION_DATABASE_ID: 'db' },
    post: async () => { throw new Error('simulated remote outage'); }
  });
  const result = await createNotionEntry(record);
  assert.equal(result.enabled, true);
  assert.equal(result.success, false);
  assert.equal(result.error, 'Bridge delivery failed; remote outcome unknown');
});

test('UNOVA bridge posts configured event with bearer header', async () => {
  const calls = [];
  const { sendUnovaEvent } = createBridgeIntegrations({
    env: {
      UNOVA_WEBHOOK_URL: 'https://example.invalid/hook',
      UNOVA_API_KEY: 'fake-event-token',
      UNOVA_EVENT_NAME: 'nova.test'
    },
    post: async (...args) => { calls.push(args); return { status: 202 }; }
  });
  assert.deepEqual(await sendUnovaEvent({ payload: record }), {
    enabled: true, success: true, status: 202
  });
  assert.equal(calls[0][0], 'https://example.invalid/hook');
  assert.equal(calls[0][1].event, 'nova.test');
  assert.equal(calls[0][1].payload.userId, 'sample-user');
  assert.equal(calls[0][2].headers.Authorization, 'Bearer fake-event-token');
  assert.equal(calls[0][2].maxRedirects, 0, 'webhook delivery must never follow redirects');
});

test('UNOVA bridge omits authorization without a configured key', async () => {
  let headers;
  const { sendUnovaEvent } = createBridgeIntegrations({
    env: { UNOVA_WEBHOOK_URL: 'https://example.invalid/hook' },
    post: async (url, body, options) => { headers = options.headers; return { status: 200 }; }
  });
  assert.equal((await sendUnovaEvent({ payload: record })).success, true);
  assert.equal(Object.hasOwn(headers, 'Authorization'), false);
});

test('UNOVA remote failure returns a structured unsuccessful integration result', async () => {
  const { sendUnovaEvent } = createBridgeIntegrations({
    env: { UNOVA_WEBHOOK_URL: 'https://example.invalid/hook' },
    post: async () => { throw new Error('simulated webhook outage'); }
  });
  const result = await sendUnovaEvent({ payload: record });
  assert.equal(result.enabled, true);
  assert.equal(result.success, false);
  assert.equal(result.error, 'Bridge delivery failed; remote outcome unknown');
});

test('untrusted request URL cannot redirect server bearer token', async () => {
  const calls = [];
  const { sendUnovaEvent } = createBridgeIntegrations({
    env: { UNOVA_WEBHOOK_URL: 'https://trusted.invalid/hook', UNOVA_API_KEY: 'server-only-test-key' },
    post: async (...args) => { calls.push(args); return { status: 202 }; }
  });
  const result = await sendUnovaEvent({ payload: record, overrides: { webhookUrl: 'https://other.invalid/capture' } });
  assert.equal(result.success, false);
  assert.equal(calls.length, 0);
});

test('localhost request URL cannot invoke an internal network service', async () => {
  let calls = 0;
  const { sendUnovaEvent } = createBridgeIntegrations({
    env: { UNOVA_API_KEY: 'server-only-test-key' },
    post: async () => { calls++; return { status: 200 }; }
  });
  const result = await sendUnovaEvent({ payload: record, overrides: { webhookUrl: 'http://127.0.0.1:8765/private' } });
  assert.equal(result.success, false);
  assert.equal(calls, 0);
});

test('untrusted request API key cannot override server identity', async () => {
  let calls = 0;
  const { sendUnovaEvent } = createBridgeIntegrations({
    env: { UNOVA_WEBHOOK_URL: 'https://trusted.invalid/hook', UNOVA_API_KEY: 'server-key' },
    post: async () => { calls++; return { status: 202 }; }
  });
  const result = await sendUnovaEvent({ payload: record, overrides: { apiKey: 'request-key' } });
  assert.equal(result.success, false);
  assert.equal(calls, 0);
});

test('exact configured URL is allowed without changing server bearer token', async () => {
  const calls = [];
  const { sendUnovaEvent } = createBridgeIntegrations({
    env: { UNOVA_WEBHOOK_URL: 'https://trusted.invalid/hook', UNOVA_API_KEY: 'server-key' },
    post: async (...args) => { calls.push(args); return { status: 202 }; }
  });
  const result = await sendUnovaEvent({
    payload: record, overrides: { webhookUrl: 'https://trusted.invalid/hook', eventName: 'nova.test' }
  });
  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://trusted.invalid/hook');
  assert.equal(calls[0][1].event, 'nova.test');
  assert.equal(calls[0][2].headers.Authorization, 'Bearer server-key');
});

test('Notion bridge routes entries to configured per-type databases and rejects different destinations', async () => {
  const destinations = [];
  const { createNotionEntry } = createBridgeIntegrations({
    env: {
      NOTION_TOKEN: 'test-token',
      NOTION_MEMORY_DATABASE_ID: 'memory-db',
      NOTION_JOURNAL_DATABASE_ID: 'journal-db',
      NOTION_DATABASE_ID: 'shared-db'
    },
    post: async (url, body) => {
      destinations.push(body.parent.database_id);
      return { data: { id: 'page' } };
    }
  });
  for (const entryType of ['memory', 'journal']) {
    assert.equal((await createNotionEntry({ ...record, entryType })).success, true);
  }
  assert.equal((await createNotionEntry({ ...record, overrides: { databaseId: 'custom-db' } })).success, false);
  assert.deepEqual(destinations, ['memory-db', 'journal-db']);

  const journalOnly = createBridgeIntegrations({
    env: { NOTION_TOKEN: 'test-token', NOTION_JOURNAL_DATABASE_ID: 'journal-db' },
    post: async (url, body) => ({ data: { id: body.parent.database_id } })
  });
  const journal = await journalOnly.createNotionEntry({ ...record, entryType: 'journal' });
  assert.equal(journal.pageId, 'journal-db');
  assert.deepEqual(await journalOnly.createNotionEntry(record), { enabled: false });
});

test('stalled deliveries settle with an unknown remote outcome and abort both transports',
  { timeout: 2000 }, async () => {
    const signals = [];
    const bridge = createBridgeIntegrations({
      env: {
        NOTION_TOKEN: 'test-token',
        NOTION_DATABASE_ID: 'test-db',
        UNOVA_WEBHOOK_URL: 'https://example.invalid/hook'
      },
      deliveryTimeoutMs: 10,
      post: (url, body, { signal }) => {
        signals.push(signal);
        return new Promise(() => {});
      }
    });

    const results = await Promise.all([
      bridge.createNotionEntry(record),
      bridge.sendUnovaEvent({ payload: record })
    ]);
    for (const result of results) {
      assert.deepEqual(result, {
        enabled: true, success: false, error: 'Bridge delivery timed out; remote outcome unknown'
      });
    }
    assert.equal(signals.length, 2);
    assert.ok(signals.every(signal => signal.aborted));
  });

test('both bridge transports redact upstream bodies and transport exceptions', async () => {
  const env = { NOTION_TOKEN: 'private-notion-fixture', NOTION_DATABASE_ID: 'private-db',
    UNOVA_WEBHOOK_URL: 'https://private.invalid/hook', UNOVA_API_KEY: 'private-webhook-fixture' };
  for (const status of [307, 401, 429, 500]) {
    const bridge = createBridgeIntegrations({ env, post: async (url, body, options) => {
      throw Object.assign(new Error('private transport detail'), {
        response: { status, data: { reflected: options.headers.Authorization, privateBody: body } }
      });
    } });
    for (const result of await Promise.all([bridge.createNotionEntry(record),
      bridge.sendUnovaEvent({ payload: record })])) {
      assert.deepEqual(result, { enabled: true, success: false, status,
        error: 'Bridge delivery rejected by upstream; remote outcome unknown' });
    }
  }
  for (const error of [new Error('private token and URL: ' + env.UNOVA_API_KEY + env.UNOVA_WEBHOOK_URL),
    { response: { status: '500', data: 'private' } }, null]) {
    const bridge = createBridgeIntegrations({ env, post: async () => { throw error; } });
    for (const result of await Promise.all([bridge.createNotionEntry(record),
      bridge.sendUnovaEvent({ payload: record })])) {
      assert.deepEqual(result, { enabled: true, success: false,
        error: 'Bridge delivery failed; remote outcome unknown' });
    }
  }
});


test('Notion rich-text chunks preserve long entries, titles and user IDs in a single request', async () => {
  const cases = [
    { title: 'short', content: 'plain', userId: 'sample-user' },
    { title: 'title', content: 'x'.repeat(2000), userId: 'sample-user' },
    { title: 'title', content: 'x'.repeat(2001), userId: 'sample-user' },
    { title: 'title', content: 'x'.repeat(1999) + '😀' + 'y', userId: 'sample-user' },
    { title: 'x'.repeat(2001), content: 'body', userId: 'sample-user' },
    { title: 'title', content: 'abc\n'.repeat(20000), userId: 'x'.repeat(2001) }
  ];
  for (const fields of cases) {
    const calls = [];
    const { createNotionEntry } = createBridgeIntegrations({
      env: { NOTION_TOKEN: 'synthetic', NOTION_DATABASE_ID: 'synthetic', NOTION_USER_PROPERTY: 'User' },
      post: async (url, body) => {
        calls.push(body);
        const arrays = [body.properties.Name.title, body.children[0].paragraph.rich_text, body.properties.User.rich_text];
        const valid = arrays.every(a => a.length <= 100 && a.every(r =>
          typeof r.text.content === 'string' && r.text.content.length <= 2000 &&
          !/[\uD800-\uDBFF]$/.test(r.text.content) && !/^[\uDC00-\uDFFF]/.test(r.text.content)));
        if (!valid) throw { response: { status: 400 } };
        return { data: { id: 'synthetic-page' } };
      }
    });
    assert.equal((await createNotionEntry({ ...record, ...fields })).success, true);
    assert.equal(calls.length, 1);
    const body = calls[0];
    assert.equal(body.properties.Name.title.map(r => r.text.content).join(''), fields.title);
    assert.equal(body.children[0].paragraph.rich_text.map(r => r.text.content).join(''), fields.content);
    assert.equal(body.properties.User.rich_text.map(r => r.text.content).join(''), fields.userId);
  }
});

test('Notion unrepresentable rich text returns bounded failure without calling transport', async () => {
  let calls = 0;
  const { createNotionEntry } = createBridgeIntegrations({
    env: { NOTION_TOKEN: 'synthetic', NOTION_DATABASE_ID: 'synthetic' },
    post: async () => { calls++; return { data: { id: 'unexpected' } }; }
  });
  for (const content of ['x'.repeat(200001), { private: 'not a string' }]) {
    assert.deepEqual(await createNotionEntry({ ...record, content }), {
      enabled: true, success: false,
      error: 'Notion text cannot be represented within rich-text limits; no delivery attempted'
    });
  }
  assert.equal(calls, 0);
});

test('Notion byte budget includes UTF-8, JSON escapes and all properties before transport', async () => {
  const cases = [
    { content: 'x'.repeat(180000), allowed: true },
    { content: '😀'.repeat(90000), allowed: true },
    { content: '漢'.repeat(180000), allowed: false },
    { content: '\u0001'.repeat(90000), allowed: false },
    { content: '漢'.repeat(80000), title: '漢'.repeat(50000),
      userId: '漢'.repeat(50000), allowed: false }
  ];
  for (const { allowed, ...fields } of cases) {
    let calls = 0;
    const bridge = createBridgeIntegrations({
      env: { NOTION_TOKEN: 'synthetic', NOTION_DATABASE_ID: 'synthetic', NOTION_USER_PROPERTY: 'User' },
      post: async (url, body) => {
        calls++;
        assert.ok(Buffer.byteLength(JSON.stringify(body), 'utf8') <= 500000);
        assert.equal(body.children[0].paragraph.rich_text.map(r => r.text.content).join(''), fields.content);
        return { data: { id: 'synthetic-page' } };
      }
    });
    const result = await bridge.createNotionEntry({ ...record, ...fields });
    assert.equal(result.success, allowed);
    assert.equal(calls, allowed ? 1 : 0);
    if (!allowed) assert.deepEqual(result, {
      enabled: true, success: false,
      error: 'Notion request exceeds payload byte limit; no delivery attempted'
    });
  }
});

test('Notion multi-select rejects invalid tags before sending any page request', async () => {
  const cases = [
    { tags: undefined, allowed: true },
    { tags: null, allowed: true },
    { tags: [], allowed: true },
    { tags: ['operations', 'équipe'], allowed: true },
    { tags: Array.from({ length: 100 }, (_, i) => 'tag-' + i), allowed: true },
    { tags: Array.from({ length: 101 }, (_, i) => 'tag-' + i), allowed: false },
    { tags: ['one,two'], allowed: false },
    { tags: ['  '], allowed: false },
    { tags: [42], allowed: false },
    { tags: [null], allowed: false },
    { tags: 'operations', allowed: false }
  ];
  for (const { tags, allowed } of cases) {
    let calls = 0;
    const bridge = createBridgeIntegrations({
      env: { NOTION_TOKEN: 'synthetic', NOTION_DATABASE_ID: 'synthetic', NOTION_TAGS_PROPERTY: 'Tags' },
      post: async (url, body) => {
        calls++;
        const options = body.properties.Tags?.multi_select;
        assert.deepEqual(options, tags?.length ? tags.map(name => ({ name })) : undefined);
        return { data: { id: 'synthetic-page' } };
      }
    });
    const result = await bridge.createNotionEntry({ ...record, tags });
    assert.equal(result.success, allowed);
    assert.equal(calls, allowed ? 1 : 0);
    if (!allowed) assert.deepEqual(result, {
      enabled: true, success: false,
      error: 'Notion tags cannot be represented within multi-select limits; no delivery attempted'
    });
  }
  // Preserve the existing behavior when the integration has no tags property.
  let calls = 0;
  const bridge = createBridgeIntegrations({
    env: { NOTION_TOKEN: 'synthetic', NOTION_DATABASE_ID: 'synthetic' },
    post: async (url, body) => {
      calls++;
      assert.equal(Object.hasOwn(body.properties, 'Tags'), false);
      return { data: { id: 'synthetic-page' } };
    }
  });
  assert.equal((await bridge.createNotionEntry({ ...record, tags: ['one,two'] })).success, true);
  assert.equal(calls, 1);
});


test('Notion requires a nonempty page identifier before acknowledging delivery', async () => {
  const cases = [
    null, {}, { data: null }, { data: {} }, { data: { id: '' } },
    { data: { id: '  ' } }, { data: { id: ' page ' } },
    { data: { id: 42 } }, { data: { id: { private: 'upstream detail' } } }
  ];
  for (const response of cases) {
    let calls = 0;
    const bridge = createBridgeIntegrations({
      env: { NOTION_TOKEN: 'synthetic', NOTION_DATABASE_ID: 'synthetic' },
      post: async () => { calls++; return response; }
    });
    assert.deepEqual(await bridge.createNotionEntry(record), {
      enabled: true, success: false,
      error: 'Notion page acknowledgement invalid; remote outcome unknown'
    });
    assert.equal(calls, 1, 'ambiguous delivery must not be retried');
  }
  let calls = 0;
  const bridge = createBridgeIntegrations({
    env: { NOTION_TOKEN: 'synthetic', NOTION_DATABASE_ID: 'synthetic' },
    post: async () => {
      calls++;
      return { data: { id: '22222222-2222-4222-8222-222222222222', url: 'https://notion.so/synthetic' } };
    }
  });
  assert.deepEqual(await bridge.createNotionEntry(record), {
    enabled: true, success: true, pageId: '22222222-2222-4222-8222-222222222222',
    url: 'https://notion.so/synthetic'
  });
  assert.equal(calls, 1);
});


test('Notion property mappings cannot silently overwrite or omit active metadata', async () => {
  const env = { NOTION_TOKEN: 'fixture', NOTION_DATABASE_ID: 'fixture-db',
    NOTION_TAGS_PROPERTY: 'Tags', NOTION_USER_PROPERTY: 'User',
    NOTION_ENTRY_TYPE_PROPERTY: 'EntryType' };
  const calls = [];
  const bridge = createBridgeIntegrations({ env, post: async (url, body) => {
    calls.push(JSON.parse(JSON.stringify(body)));
    return { data: { id: 'fixture-page' } };
  } });
  const names = { titleProperty: 'Name', tagsProperty: 'Tags',
    userProperty: 'User', entryTypeProperty: 'EntryType' };
  const roles = Object.keys(names);
  const rejected = { enabled: true, success: false,
    error: 'Notion property mapping invalid or overlapping; no delivery attempted' };
  for (let i = 0; i < roles.length; i++) {
    for (let j = i + 1; j < roles.length; j++) {
      assert.deepEqual(await bridge.createNotionEntry({ ...record,
        overrides: { [roles[j]]: names[roles[i]] } }), rejected);
    }
  }
  for (const tagsProperty of [42, ['Other'], {}, '  ']) {
    assert.deepEqual(await bridge.createNotionEntry({ ...record,
      overrides: { tagsProperty } }), rejected);
  }
  assert.equal(calls.length, 0);
  assert.equal((await bridge.createNotionEntry(record)).success, true);
  const expected = calls[0].properties;
  for (const role of roles) {
    const result = await bridge.createNotionEntry({ ...record,
      overrides: { [role]: '__proto__' } });
    assert.equal(result.success, true);
    const p = calls.at(-1).properties;
    assert.equal(Object.keys(p).length, 4);
    assert.ok(Object.hasOwn(p, '__proto__'));
    assert.deepEqual(p['__proto__'], expected[names[role]]);
    for (const other of roles.filter(x => x !== role)) {
      assert.deepEqual(p[names[other]], expected[names[other]]);
    }
  }
  assert.equal((await bridge.createNotionEntry({ ...record, tags: [],
    overrides: { tagsProperty: 'Name' } })).success, true);
  assert.deepEqual(calls.at(-1).properties.Name, expected.Name);
  assert.equal(Object.keys(calls.at(-1).properties).length, 3);
  assert.equal(calls.length, 6);
});
