'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { notionTextChunks, NOTION_MAX_REQUEST_BYTES } = require('../bridge-integrations');

// Execute the actual legacy builder and sync functions without starting the
// application or loading its native peripherals or network dependencies.
const source = fs.readFileSync(require.resolve('../index.js'), 'utf8');
const start = source.indexOf('const canSyncToNotion');
const end = source.indexOf('const { createNotionEntry, sendUnovaEvent }', start);
assert.ok(start >= 0 && end > start);
const build = new Function('notionConfig', 'notion', 'NOTION_WRITE_FAILURE',
  'notionTextChunks', 'NOTION_MAX_REQUEST_BYTES', 'Buffer',
  source.slice(start, end) + '\nreturn syncEntryToNotion;');
for (const type of ['memory', 'journal']) {
  test('legacy ' + type + ' SDK payload limits and preservation', async () => {
    const calls = [];
    const sync = build({ titleProperty: 'Name', memoryTopicProperty: 'Topic',
      memoryValueProperty: 'Value', journalContentProperty: 'Content',
      userIdProperty: 'UserId', createdAtProperty: 'CreatedAt',
      memoryDatabaseId: 'memory', journalDatabaseId: 'journal' },
    { pages: { create: async body => { calls.push(body); return { id: 'fake' }; } } },
    'remote outcome unknown', notionTextChunks, NOTION_MAX_REQUEST_BYTES, Buffer);
    const title = 'x'.repeat(1999) + '😀';
    const content = 'y'.repeat(1999) + '😀';
    const payload = { userId: 'u', topic: title, title, value: content,
      content, createdAt: '2026-12-05' };
    assert.equal((await sync(type, payload)).synced, true);
    const p = calls[0].properties;
    for (const [array, expected] of [[p.Name.title, title], [(p.Value || p.Content).rich_text, content]]) {
      assert.equal(array.map(x => x.text.content).join(''), expected);
      assert.ok(array.every(x => x.text.content.length <= 2000 &&
        !/[\uD800-\uDBFF]$/.test(x.text.content) && !/^[\uDC00-\uDFFF]/.test(x.text.content)));
    }
    for (const [value, error] of [['x'.repeat(200001),
      'Notion text cannot be represented within rich-text limits; no delivery attempted'],
      ['漢'.repeat(180000), 'Notion request exceeds payload byte limit; no delivery attempted']]) {
      assert.deepEqual(await sync(type, { ...payload, value, content: value }),
        { synced: false, error });
    }
    assert.equal(calls.length, 1);
  });
}


test('legacy Notion SDK rejects active mapping collisions and preserves special own keys', async () => {
  const config = { titleProperty: 'Name', memoryTopicProperty: 'Topic',
    memoryValueProperty: 'Value', journalContentProperty: 'Content',
    userIdProperty: 'UserId', createdAtProperty: 'CreatedAt',
    memoryDatabaseId: 'memory', journalDatabaseId: 'journal' };
  const payload = { userId: 'u', topic: 'topic', title: 'title', value: 'value',
    content: 'content', createdAt: '2026-12-06T11:00:00Z' };
  const rejected = { synced: false,
    error: 'Notion property mapping invalid or overlapping; no delivery attempted' };
  const cases = [
    ['memory', ['titleProperty', 'memoryTopicProperty', 'memoryValueProperty', 'userIdProperty', 'createdAtProperty']],
    ['journal', ['titleProperty', 'journalContentProperty', 'userIdProperty', 'createdAtProperty']]
  ];
  async function attempt(type, overrides) {
    const calls = [];
    const sync = build({ ...config, ...overrides },
      { pages: { create: async body => {
        calls.push(JSON.parse(JSON.stringify(body)));
        return { id: 'fake' };
      } } }, 'remote outcome unknown', notionTextChunks, NOTION_MAX_REQUEST_BYTES, Buffer);
    return { result: await sync(type, payload), calls };
  }
  for (const [type, roles] of cases) {
    for (let i = 0; i < roles.length; i++) {
      for (let j = i + 1; j < roles.length; j++) {
        if (roles[i] === 'titleProperty' && roles[j] === 'memoryTopicProperty') continue;
        const r = await attempt(type, { [roles[j]]: config[roles[i]] });
        assert.deepEqual(r.result, rejected);
        assert.equal(r.calls.length, 0);
      }
    }
    const blank = await attempt(type, { titleProperty: '  ' });
    assert.deepEqual(blank.result, rejected);
    assert.equal(blank.calls.length, 0);
    const normal = await attempt(type, {});
    assert.equal(normal.result.synced, true);
    assert.equal(normal.calls.length, 1);
    const expected = normal.calls[0].properties;
    for (const role of roles) {
      const r = await attempt(type, { [role]: '__proto__' });
      assert.equal(r.result.synced, true);
      assert.equal(r.calls.length, 1);
      const p = r.calls[0].properties;
      assert.equal(Object.keys(p).length, roles.length);
      assert.ok(Object.hasOwn(p, '__proto__'));
      assert.deepEqual(p['__proto__'], expected[config[role]]);
      for (const other of roles.filter(x => x !== role)) {
        assert.deepEqual(p[config[other]], expected[config[other]]);
      }
    }
  }
  const shared = await attempt('memory', { memoryTopicProperty: 'Name' });
  assert.equal(shared.result.synced, true);
  assert.equal(shared.calls.length, 1);
  assert.equal(Object.keys(shared.calls[0].properties).length, 4);
  assert.equal(shared.calls[0].properties.Name.title[0].text.content, payload.topic);
  assert.equal(Object.hasOwn(shared.calls[0].properties, 'Topic'), false);
});

test('legacy Notion SDK refuses ambiguous acknowledgements for memory and journal', async () => {
  const config = { titleProperty: 'Name', memoryTopicProperty: 'Topic',
    memoryValueProperty: 'Value', journalContentProperty: 'Content',
    userIdProperty: 'UserId', createdAtProperty: 'CreatedAt',
    memoryDatabaseId: 'memory', journalDatabaseId: 'journal' };
  const payload = { userId: 'u', topic: 'topic', title: 'title', value: 'value',
    content: 'content', createdAt: '2026-12-06T11:00:00Z' };
  for (const type of ['memory', 'journal']) {
    for (const response of [null, undefined, {}, { id: null }, { id: '' },
      { id: ' ' }, { id: ' padded ' }, { id: 42 }, { id: {} }, { id: 'valid-page' }]) {
      let calls = 0;
      const sync = build(config, { pages: { create: async () => {
        calls++; return response;
      } } }, 'remote outcome unknown', notionTextChunks, NOTION_MAX_REQUEST_BYTES, Buffer);
      const expected = response?.id === 'valid-page'
        ? { synced: true, pageId: 'valid-page' }
        : { synced: false, error: 'remote outcome unknown' };
      assert.deepEqual(await sync(type, payload), expected);
      assert.equal(calls, 1);
    }
  }
});
