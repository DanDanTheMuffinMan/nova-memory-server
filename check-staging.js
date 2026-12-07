'use strict';

// Read-only gate for an explicitly designated NONPRODUCTION HTTPS origin.
// Never send credentials until public schema, destination and negative admission pass.
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { getOpenApiSpec } = require('./openapi');

function stagingOrigin(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('Set NOVA_STAGING_ORIGIN to an explicit HTTPS origin'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash ||
      parsed.hostname === 'nova-memory-server.onrender.com') {
    throw new Error('A separate nonproduction HTTPS origin without credentials, path, query or fragment is required');
  }
  return parsed.origin;
}

// Real TLS upgrade probe: never follows redirects or exchanges WebSocket frames.
function probeUpgrade(url, token) {
  return new Promise((resolve, reject) => {
    let timer;
    const req = https.request(url, { method: 'GET', agent: false, rejectUnauthorized: true,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 4096) { res.destroy(); req.destroy(); reject(new Error('oversize denial')); }
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('aborted denial')));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('upgrade', (_res, socket) => { socket.destroy(); resolve({ status: 101, body: '' }); });
    req.once('error', reject);
    timer = setTimeout(() => { req.destroy(); reject(new Error('upgrade deadline')); }, 10000);
    req.once('close', () => clearTimeout(timer));
    req.end();
  });
}

async function checkStaging({ origin, key, expectedSha, authOnly = false, request = fetch, upgradeProbe = probeUpgrade } = {}) {
  const base = stagingOrigin(origin);
  if (typeof expectedSha !== 'string' || !/^[a-f0-9]{40}$/.test(expectedSha)) {
    throw new Error('Set NOVA_STAGING_EXPECTED_SHA to the full reviewed commit SHA');
  }
  if (typeof key !== 'string' || key.length < 32 || !/^[A-Za-z0-9._~+/-]+=*$/.test(key)) {
    throw new Error('Configure a valid staging-only bearer key of at least 32 ASCII characters');
  }
  async function get(path, stage, token) {
    try {
      return await request(base + path, {
        method: 'GET',
        headers: { Accept: 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        redirect: 'manual',
        signal: AbortSignal.timeout(10000)
      });
    } catch {
      // Do not expose remote bodies, URLs, headers, or transport error details.
      throw new Error(stage + ': transport failed');
    }
  }
  async function json(response, stage) {
    try { return await response.json(); } catch { throw new Error(stage + ': invalid JSON'); }
  }
  const schemaResponse = await get('/openapi.json', 'Schema');
  if (schemaResponse.status !== 200) throw new Error('Schema: expected HTTP 200, got ' + schemaResponse.status);
  if (schemaResponse.headers?.get('X-Nova-Staging-Build') !== expectedSha) {
    throw new Error('Schema: missing staging opt-in or unexpected build identity');
  }
  const schema = await json(schemaResponse, 'Schema');
  const scheme = schema?.components?.securitySchemes?.bearerAuth;
  if (schema?.info?.title !== 'Nova Memory Server' || schema?.servers?.length !== 1 ||
      schema.servers[0]?.url !== base || scheme?.type !== 'http' || scheme?.scheme !== 'bearer' ||
      !schema.security?.some(item => Object.hasOwn(item, 'bearerAuth')) ||
      !schema.paths?.['/notion/status']?.get ||
      schema.paths['/notion/status'].get.security !== undefined) {
    throw new Error('Schema: expected matching Nova HTTPS origin and inherited bearer authentication');
  }
  if (authOnly && (Object.keys(schema.paths).length !== 1 ||
      Object.keys(schema.paths['/notion/status']).length !== 1)) {
    throw new Error('Schema: authentication-only staging must advertise only GET /notion/status');
  }
  // The restricted Action contract must match the reviewed local schema, not just its
  // top-level URL and path count. Operation-level server overrides and optional
  // security alternatives can change how a client routes or authenticates requests.
  if (authOnly && !isDeepStrictEqual(schema, getOpenApiSpec(base, true))) {
    throw new Error('Schema: authentication-only contract differs from the reviewed local schema');
  }
  const anonymous = await get('/notion/status', 'Anonymous admission');
  if (anonymous.status !== 401) throw new Error('Anonymous admission: expected HTTP 401, got ' + anonymous.status);
  const invalidKey = randomBytes(32).toString('hex');
  if (invalidKey === key) throw new Error('Invalid-key generation collision; retry');
  const wrong = await get('/notion/status', 'Wrong-key admission', invalidKey);
  if (wrong.status !== 401) throw new Error('Wrong-key admission: expected HTTP 401, got ' + wrong.status);
  const valid = await get('/notion/status', 'Staging-key admission', key);
  if (valid.status !== 200) throw new Error('Staging-key admission: expected HTTP 200, got ' + valid.status);
  const status = await json(valid, 'Notion status');
  if (typeof status?.configured !== 'boolean' || typeof status?.databases?.memory !== 'boolean' ||
      typeof status?.databases?.journal !== 'boolean') {
    throw new Error('Notion status: unexpected response shape');
  }
  if (authOnly && (status.configured || status.databases.memory || status.databases.journal)) {
    throw new Error('Notion status: authentication-only staging must have no integration configuration');
  }
  // Verify the deployed Engine.IO boundary itself. A restricted OpenAPI schema
  // and successful REST authentication do not establish transport isolation.
  if (authOnly) {
    const pollingPath = '/socket.io/?EIO=4&transport=polling';
    for (const [stage, token] of [['Anonymous polling', undefined], ['Staging-key polling', key]]) {
      const denial = await get(pollingPath, stage, token);
      if (denial.status !== 403) throw new Error(stage + ': expected HTTP 403, got ' + denial.status);
      if (!isDeepStrictEqual(await json(denial, stage), { code: 4, message: 'Authentication-only staging' })) {
        throw new Error(stage + ': expected authentication-only Engine.IO denial');
      }
    }
  }
  if (authOnly) {
    for (const [stage, token] of [['Anonymous WebSocket', undefined], ['Staging-key WebSocket', key]]) {
      let denial;
      try { denial = await upgradeProbe(base + '/socket.io/?EIO=4&transport=websocket', token); }
      catch { throw new Error(stage + ': transport failed'); }
      if (![400, 403].includes(denial?.status) || denial.body !== 'Authentication-only staging') {
        throw new Error(stage + ': expected authentication-only WebSocket upgrade denial');
      }
    }
  }
  // Report booleans only. Never output the key, schema, response body or private records.
  return { schema: 'pass', buildIdentity: 'matched', anonymous: 'denied', wrongKey: 'denied', stagingKey: 'admitted',
    notionConfigured: status.configured, memoryDatabaseConfigured: status.databases.memory,
    journalDatabaseConfigured: status.databases.journal, ...(authOnly ? { pollingTransport: 'denied', websocketTransport: 'denied' } : {}) };
}

if (require.main === module) {
  checkStaging({ origin: process.env.NOVA_STAGING_ORIGIN, key: process.env.NOVA_MEMORY_API_KEY,
    expectedSha: process.env.NOVA_STAGING_EXPECTED_SHA, authOnly: process.env.NOVA_STAGING_AUTH_ONLY === '1' })
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error('STAGING GATE FAILED: ' + error.message); process.exitCode = 1; });
}
module.exports = { checkStaging };
