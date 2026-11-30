// spec/gateway/index.md, "Retry intervals remain bounded and handout application stops further polling"

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { hubHandoutPendingFile, retryIntervalMs } = require('../hub-handout-retry.cjs');

test('retryIntervalMs defaults invalid values to 30s and caps 32-bit overflow', () => {
  const silentLog = { warn() {}, error() {}, log() {} };
  assert.equal(retryIntervalMs(undefined, silentLog), 30_000);
  assert.equal(retryIntervalMs('0', silentLog), 30_000);
  assert.equal(retryIntervalMs('abc', silentLog), 30_000);
  assert.equal(retryIntervalMs('45', silentLog), 45_000);
  assert.equal(retryIntervalMs('9999999999', silentLog), 2_147_482_000);
  assert.equal(hubHandoutPendingFile('/data/config'), '/data/config/.hub-handout-pending');
});
