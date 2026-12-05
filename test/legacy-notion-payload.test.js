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
