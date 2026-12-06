'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { selfTest } = require('../check-notion-staging');

test('Notion staging gate refuses unsafe targets and checks exact synthetic readback without retries', async () => {
  assert.deepEqual(await selfTest(), {
    stage: 'OFFLINE_HARNESS_SELF_TEST_PASS', cases: 9, liveNotion: false
  });
});
