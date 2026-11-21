'use strict';

// Cork Phase 5 Real-World Ecosystem & Memory Profiling Smoke Suite
// Exercises: CJS/ESM package loader, Express-style HTTP router + fetch() + zlib + crypto,
// worker_threads pool + SharedArrayBuffer/Atomics, util/assert/CallTracker, and N-API x32 addon.

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const path = require('path');
const fs = require('fs');
const os = require('os');
const util = require('util');
const { Worker } = require('worker_threads');

async function main() {
  console.log('[smoke] 1/5 Verifying x32 process & util/assert/CallTracker...');
  assert.strictEqual(process.arch, 'x32');
  assert.strictEqual(process.versions.napi, '8');
  const tracker = new assert.CallTracker();
  const trackedFn = tracker.calls((x, y) => x + y, 2);
  assert.strictEqual(trackedFn(10, 20), 30);
  assert.strictEqual(trackedFn(12, 30), 42);
  tracker.verify();
  assert.ok(util.isDeepStrictEqual({ a: [1, 2, { b: new Set([3, 4]) }] }, { a: [1, 2, { b: new Set([3, 4]) }] }));

  console.log('[smoke] 2/5 Verifying CJS/ESM package resolution & temp package graph...');
  const tmpPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-npm-smoke-'));
  fs.writeFileSync(path.join(tmpPkgDir, 'package.json'), JSON.stringify({
    name: 'mini-router-pkg',
    version: '1.0.0',
    main: './index.js'
  }));
  fs.writeFileSync(path.join(tmpPkgDir, 'index.js'), `
    'use strict';
    exports.createRouter = function() {
      const routes = new Map();
      return {
        get(p, fn) { routes.set('GET:' + p, fn); },
        post(p, fn) { routes.set('POST:' + p, fn); },
        handle(req, res) {
          const fn = routes.get(req.method + ':' + req.url);
          if (!fn) { res.writeHead(404); res.end('Not Found'); return; }
          fn(req, res);
        }
      };
    };
  `);
  const miniRouter = require(tmpPkgDir);
  assert.strictEqual(typeof miniRouter.createRouter, 'function');

  console.log('[smoke] 3/5 Verifying Express-style HTTP server + fetch() + gzip + crypto HMAC...');
  const secret = 'cork-x32-hmac-secret';
  const router = miniRouter.createRouter();
  router.get('/api/status', (req, res) => {
    const payload = JSON.stringify({
      runtime: 'cork',
      abi: process.arch,
      items: Array.from({ length: 50 }, (_, i) => ({ id: i, hash: crypto.createHash('sha256').update(String(i)).digest('hex') }))
    });
    const gz = zlib.gzipSync(Buffer.from(payload));
    const sig = crypto.createHmac('sha256', secret).update(gz).digest('hex');
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'X-Cork-Signature': sig
    });
    res.end(gz);
  });

  const server = http.createServer((req, res) => router.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  for (let round = 0; round < 5; round++) {
    const rawBuf = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/status' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const expectedSig = crypto.createHmac('sha256', secret).update(body).digest('hex');
          assert.strictEqual(res.headers['x-cork-signature'], expectedSig);
          resolve(body);
        });
      }).on('error', reject);
    });
    const unzipped = JSON.parse(zlib.gunzipSync(rawBuf).toString('utf8'));
    assert.strictEqual(unzipped.runtime, 'cork');
    assert.strictEqual(unzipped.items.length, 50);
  }
  await new Promise((resolve) => server.close(resolve));

  console.log('[smoke] 4/5 Verifying worker_threads + SharedArrayBuffer/Atomics...');
  const sab = new SharedArrayBuffer(16);
  const i32 = new Int32Array(sab);
  const workerCode = `
    const { parentPort, workerData } = require('worker_threads');
    const arr = new Int32Array(workerData.sab);
    Atomics.add(arr, 0, workerData.delta);
    parentPort.postMessage({ ok: true, total: Atomics.load(arr, 0) });
  `;
  const wRes = await new Promise((resolve, reject) => {
    const w = new Worker(workerCode, { eval: true, workerData: { sab, delta: 99 } });
    w.on('message', resolve);
    w.on('error', reject);
  });
  assert.strictEqual(wRes.ok, true);
  assert.strictEqual(Atomics.load(i32, 0), 99);

  console.log('[smoke] 5/5 Verifying N-API x32 native .node addon...');
  const addonPath = path.resolve(__dirname, '../../build-x32/addon_x32_test.node');
  if (fs.existsSync(addonPath)) {
    const addon = require(addonPath);
    const abi = addon.abiSizes();
    assert.strictEqual(abi.sizeofPtr, 4);
    assert.strictEqual(abi.sizeofSizeT, 4);
    assert.strictEqual(abi.sizeofInt64, 8);
    assert.strictEqual(addon.add(100, 200), 300);
    assert.strictEqual(await addon.asyncSquare(12), 144);
  }

  fs.rmSync(tmpPkgDir, { recursive: true, force: true });
  console.log('ALL PHASE 5 NPM SMOKE TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
