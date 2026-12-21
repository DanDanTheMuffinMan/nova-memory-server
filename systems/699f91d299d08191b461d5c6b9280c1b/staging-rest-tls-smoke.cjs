'use strict';

// Adapted from exact candidate test/staging-https-smoke.cjs (blob 41a78f9119d144d3a662ba4a4457a2463a201efb).
// Exercises the isolated REST companion over real TLS to the actual pinned backend.
// A temporary CA is trusted only by the gate subprocess; no global TLS bypass.
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const { waitForLoopbackPort } = require('./fixtures/loopback-readiness.cjs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const run = promisify(execFile);

const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = server => new Promise(resolve => {
  if (!server || !server.listening) return resolve();
  server.close(resolve);
  server.closeAllConnections?.();
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-tls-'));
  let proxy, backend;
  try {
    // Portable OpenSSL config works with both OpenSSL and LibreSSL.
    const config = path.join(tmp, 'tls.cnf');
    const cert = path.join(tmp, 'ca.pem');
    const privateKey = path.join(tmp, 'key.pem');
    await fs.writeFile(config, [
      '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext',
      '[dn]', 'CN=UNOVA disposable localhost TLS', '[ext]',
      'subjectAltName=IP:127.0.0.1', 'basicConstraints=critical,CA:TRUE',
      'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
      'extendedKeyUsage=serverAuth'
    ].join('\n') + '\n');
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-days', '1', '-config', config, '-keyout', privateKey, '-out', cert],
      { timeout: 15000 });
    // Do not inherit production or integration variables, proxy settings or TLS overrides.
    const env = Object.fromEntries(['PATH','HOME','TMPDIR','TEMP','SystemRoot']
      .filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
    const key = randomBytes(32).toString('hex');
    const build = '981e4cd0af30a928b41aac40149a1acef4368d52';
    const companion = process.env.UNOVA_REST_COMPANION;
    if (!companion || !path.isAbsolute(companion)) throw Error('Explicit absolute companion path required');
    let injectSlot = -1, restCount = 0;
    let restIds = [];
    let backendPort;
    const trace = [];
    let trapHits = 0;
    let redirectValid = false;
    const pollingPath = '/socket.io/?EIO=4&transport=polling';
    proxy = https.createServer({ key: await fs.readFile(privateKey), cert: await fs.readFile(cert) }, (req, res) => {
      const auth = req.headers.authorization;
      const kind = !auth ? 'anonymous' : auth === 'Bearer ' + key ? 'valid' : 'wrong';
      if (req.url === '/redirect-trap') {
        trapHits++;
        res.writeHead(204).end();
        return;
      }
      const parsed = new URL(req.url, 'https://127.0.0.1');
      const rest = ['/memory','/journal'].includes(parsed.pathname) &&
        [...parsed.searchParams.keys()].join(',') === 'userId' &&
        /^unova-isolation-probe-[a-f0-9]{48}$/.test(parsed.searchParams.get('userId'));
      // Only exact synthetic read-only routes may reach the disposable backend.
      if (req.method !== 'GET' || (!rest && !['/openapi.json', '/notion/status', pollingPath].includes(req.url))) {
        res.writeHead(403).end();
        return;
      }
      trace.push([rest ? parsed.pathname : req.url, kind]);
      if (rest) {
        restIds.push(parsed.searchParams.get('userId'));
        if (restCount++ === injectSlot) {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"synthetic":"UNEXPECTED_ADMISSION_MARKER"}');
          return;
        }
      }
      if (redirectValid && req.url === '/notion/status' && kind === 'valid') {
        res.writeHead(307, { Location: '/redirect-trap' }).end();
        return;
      }
      const upstream = http.request({ hostname: '127.0.0.1', port: backendPort,
        path: req.url, method: 'GET', headers: {
          Accept: 'application/json', ...(auth ? { Authorization: auth } : {})
        } }, reply => {
        res.writeHead(reply.statusCode, { 'Content-Type': reply.headers['content-type'] || 'application/json',
          ...(reply.headers['x-nova-staging-build'] ? { 'X-Nova-Staging-Build': reply.headers['x-nova-staging-build'] } : {}) });
        reply.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      upstream.setTimeout(5000, () => upstream.destroy());
      upstream.end();
    });
    const websocketPath = '/socket.io/?EIO=4&transport=websocket';
    proxy.on('upgrade', (req, socket) => {
      socket.on('error', () => socket.destroy());
      if (req.url !== websocketPath) { socket.destroy(); return; }
      const auth = req.headers.authorization;
      trace.push([req.url, !auth ? 'anonymous' : auth === 'Bearer ' + key ? 'valid' : 'wrong']);
      const upstream = http.request({ hostname: '127.0.0.1', port: backendPort,
        path: req.url, method: 'GET', headers: req.headers }, reply => {
        const chunks = [];
        reply.on('data', chunk => chunks.push(chunk));
        reply.on('error', () => socket.destroy());
        reply.on('end', () => {
          const body = Buffer.concat(chunks);
          socket.end(Buffer.concat([Buffer.from('HTTP/1.1 ' + reply.statusCode + ' ' +
            http.STATUS_CODES[reply.statusCode] + '\r\nConnection: close\r\nContent-Length: ' +
            body.length + '\r\n\r\n'), body]));
        });
      });
      upstream.on('upgrade', (_reply, peer) => {
        peer.destroy();
        socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      });
      upstream.on('error', () => socket.destroy());
      upstream.setTimeout(5000, () => upstream.destroy());
      upstream.end();
    });
    const port = await listen(proxy);
    const origin = 'https://127.0.0.1:' + port;
    backend = spawn(process.execPath, ['index.js'], {
      env: { ...env, PORT: '0', NOVA_MEMORY_HOST: '127.0.0.1',
        NOVA_MEMORY_PUBLIC_ORIGIN: origin, NOVA_MEMORY_API_KEY: key, NOVA_STAGING_BUILD_SHA: build, NOVA_STAGING_AUTH_ONLY: '1' },
      stdio: ['ignore', 'pipe', 'ignore']
    });
    backendPort = await waitForLoopbackPort(backend);
    const gateEnv = { ...env, NOVA_STAGING_ORIGIN: origin, NOVA_MEMORY_API_KEY: key, NOVA_STAGING_EXPECTED_SHA: build, NOVA_STAGING_AUTH_ONLY: '1' };
    const cli = (trusted, expectedBuild = build) => run(process.execPath, [companion, process.cwd()], {
      env: { ...gateEnv, NOVA_STAGING_EXPECTED_SHA: expectedBuild, ...(trusted ? { NODE_EXTRA_CA_CERTS: cert } : {}) }, timeout: 45000
    });
    // Fail-closed on an untrusted certificate, before any HTTP request or bearer is sent.
    await assert.rejects(cli(false), e => e.code === 1 && /Schema: transport failed/.test(e.stderr || '') && !String(e.stderr).includes(key));
    assert.equal(trace.length, 0);
    console.log('PASS: untrusted TLS rejected before any HTTP request');
    await assert.rejects(cli(true, '0'.repeat(40)), e => e.code === 1 && /Exact reviewed authentication-only candidate required/.test(e.stderr || ''));
    assert.deepEqual(trace, []);
    trace.length = 0;
    console.log('PASS: wrong expected candidate rejected before any HTTP request');
    const result = await cli(true);
    assert.ok(!result.stdout.includes(key) && !result.stderr.includes(key), 'Gate disclosed disposable key');
    assert.deepEqual(JSON.parse(result.stdout), { schema: 'pass', buildIdentity: 'matched', anonymous: 'denied', wrongKey: 'denied',
      stagingKey: 'admitted', notionConfigured: false, memoryDatabaseConfigured: false, journalDatabaseConfigured: false, pollingTransport: 'denied', websocketTransport: 'denied', memoryRest: 'denied', journalRest: 'denied', probes: 4, receipt: 'STRICT_STAGING_REST_AND_TRANSPORT_PASS_ONLY' });
    const expected = [['/openapi.json','anonymous'], ['/notion/status','anonymous'],
      ['/notion/status','wrong'], ['/notion/status','valid'], [pollingPath,'anonymous'], [pollingPath,'valid'], [websocketPath,'anonymous'], [websocketPath,'valid'], ['/memory','anonymous'], ['/memory','valid'], ['/journal','anonymous'], ['/journal','valid']];
    assert.deepEqual(trace, expected);
    console.log('PASS: real trusted HTTPS, actual Nova admission and exact read-only request sequence; integrations unconfigured');
    console.log('PASS: external strict staging gate verifies actual HTTPS polling denial with and without staging key');
    assert.equal(restIds.length, 4);
    assert.equal(new Set(restIds).size, 1);
    const firstId = restIds[0];
    console.log('PASS: full companion receipt over real HTTPS; actual backend denied all four synthetic REST probes');
    for (let slot = 0; slot < 4; slot++) {
      trace.length = 0; restCount = 0; restIds = []; injectSlot = slot;
      await assert.rejects(cli(true), e => e.code === 1 &&
        /unexpected HTTP status/.test(e.stderr || '') &&
        !String(e.stdout).includes('STRICT_STAGING_REST_AND_TRANSPORT_PASS_ONLY') &&
        !String(e.stderr).includes(key) && !String(e.stdout).includes(key) &&
        !String(e.stderr).includes('UNEXPECTED_ADMISSION_MARKER') &&
        !String(e.stdout).includes('UNEXPECTED_ADMISSION_MARKER'));
      assert.deepEqual(trace, expected.slice(0, 9 + slot));
      assert.equal(new Set(restIds).size, 1);
      assert.notEqual(restIds[0], firstId);
      console.log('PASS: real HTTPS synthetic admission rejected at REST probe ' + (slot + 1));
    }
    injectSlot = -1; restCount = 0; restIds = [];
    trace.length = 0;
    redirectValid = true;
    await assert.rejects(cli(true), e => e.code === 1 && /Staging-key admission: expected HTTP 200, got 307/.test(e.stderr || '') && !String(e.stderr).includes(key));
    assert.deepEqual(trace, expected.slice(0, 4));
    assert.equal(trapHits, 0);
    console.log('PASS: actual HTTPS 307 refused, no redirected credential delivery');
  } finally {
    if (backend && backend.exitCode === null) {
      backend.kill('SIGTERM');
      await Promise.race([new Promise(resolve => backend.once('exit', resolve)), pause(2000)]);
      if (backend.exitCode === null && backend.signalCode === null) backend.kill('SIGKILL');
    }
    await close(proxy);
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

main().catch(error => { console.error('Disposable REST TLS acceptance failed:', error.message); process.exitCode = 1; });
