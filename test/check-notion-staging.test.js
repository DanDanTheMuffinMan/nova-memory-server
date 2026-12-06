'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { selfTest, readOnlyTransportSelfTest } = require('../check-notion-staging');

test('Notion staging gate refuses unsafe targets and checks exact synthetic readback without retries', async () => {
  assert.deepEqual(await selfTest(), {
    stage: 'OFFLINE_HARNESS_SELF_TEST_PASS', cases: 9, liveNotion: false
  });
});


test('Native read-only Notion transport has no npm dependency and refuses unsafe responses', async () => {
  assert.deepEqual(await readOnlyTransportSelfTest(), {
    stage: 'NATIVE_READ_ONLY_TRANSPORT_SELF_TEST_PASS', cases: 7, liveNotion: false
  });
});
