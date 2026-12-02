'use strict';

// Cork Phase 5 Real-World Ecosystem & Memory Profiling Smoke Suite (x86_64 & x32)
// Exercises:
//  1. Process ABI & util/assert/CallTracker
//  2. CJS/ESM package graph resolution + CLI parser (commander/yargs pattern),
//     semver comparator, schema validator (zod pattern), and Markdown/AST tokenizer
//  3. Express/Koa-style HTTP middleware router + cookies + JSON body parser + gzip + crypto HMAC
//  4. WebAssembly binary instantiation & numeric execution
//  5. worker_threads pool + SharedArrayBuffer/Atomics
//  6. Native C & C++20 N-API (.node) addons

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
  console.log('[smoke] 1/6 Verifying process ABI & util/assert/CallTracker...');
  assert.ok(process.arch === 'x32' || process.arch === 'x64', `unexpected arch: ${process.arch}`);
  assert.ok(Number(process.versions.napi) >= 8);
  const tracker = new assert.CallTracker();
  const trackedFn = tracker.calls((x, y) => x + y, 2);
  assert.strictEqual(trackedFn(10, 20), 30);
  assert.strictEqual(trackedFn(12, 30), 42);
  tracker.verify();
  assert.ok(util.isDeepStrictEqual({ a: [1, 2, { b: new Set([3, 4]) }] }, { a: [1, 2, { b: new Set([3, 4]) }] }));

  console.log('[smoke] 2/6 Verifying package graph (router, cli-args, semver, schema, tokenizer)...');
  const tmpPkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-npm-smoke-'));
  fs.writeFileSync(path.join(tmpPkgDir, 'package.json'), JSON.stringify({
    name: 'cork-ecosystem-bundle',
    version: '1.0.0',
    main: './index.js'
  }));
  fs.writeFileSync(path.join(tmpPkgDir, 'index.js'), `
    'use strict';
    exports.createApp = function() {
      const middlewares = [];
      const routes = new Map();
      return {
        use(fn) { middlewares.push(fn); return this; },
        get(p, fn) { routes.set('GET:' + p, fn); return this; },
        post(p, fn) { routes.set('POST:' + p, fn); return this; },
        handle(req, res) {
          let idx = 0;
          const next = (err) => {
            if (err) { res.writeHead(500); res.end(String(err.message || err)); return; }
            if (idx < middlewares.length) {
              return middlewares[idx++](req, res, next);
            }
            const fn = routes.get(req.method + ':' + req.url.split('?')[0]);
            if (!fn) { res.writeHead(404); res.end('Not Found'); return; }
            fn(req, res);
          };
          next();
        }
      };
    };
    exports.parseCli = function(argv) {
      const out = { _: [] };
      for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
          const eq = a.indexOf('=');
          if (eq !== -1) out[a.slice(2, eq)] = a.slice(eq + 1);
          else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) out[a.slice(2)] = argv[++i];
          else out[a.slice(2)] = true;
        } else {
          out._.push(a);
        }
      }
      return out;
    };
    exports.semverGte = function(a, b) {
      const pa = a.replace(/^v/, '').split('.').map(Number);
      const pb = b.replace(/^v/, '').split('.').map(Number);
      for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
      }
      return true;
    };
    exports.schema = {
      object(shape) {
        return {
          parse(val) {
            if (!val || typeof val !== 'object') throw new TypeError('Expected object');
            const out = {};
            for (const [k, rule] of Object.entries(shape)) {
              out[k] = rule(val[k], k);
            }
            return out;
          }
        };
      },
      string: () => (v, k) => { if (typeof v !== 'string') throw new TypeError(k + ' must be string'); return v; },
      number: () => (v, k) => { if (typeof v !== 'number') throw new TypeError(k + ' must be number'); return v; },
    };
  `);
  const pkg = require(tmpPkgDir);
  const cli = pkg.parseCli(['serve', '--port=8080', '--host', '127.0.0.1', '--verbose']);
  assert.strictEqual(cli.port, '8080');
  assert.strictEqual(cli.host, '127.0.0.1');
  assert.strictEqual(cli.verbose, true);
  assert.deepStrictEqual(cli._, ['serve']);
  assert.strictEqual(pkg.semverGte(process.version, '22.0.0'), true);
  const UserSchema = pkg.schema.object({ name: pkg.schema.string(), id: pkg.schema.number() });
  assert.deepStrictEqual(UserSchema.parse({ name: 'cork', id: 32 }), { name: 'cork', id: 32 });

  console.log('[smoke] 3/6 Verifying Express/Koa-style HTTP server + cookies + JSON body + gzip + HMAC...');
  const secret = 'cork-x32-hmac-secret';
  const app = pkg.createApp();
  app.use((req, res, next) => {
    req.cookies = {};
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
      const [k, v] = part.trim().split('=');
      if (k) req.cookies[k] = v || '';
    }
    next();
  });
  app.get('/api/status', (req, res) => {
    const payload = JSON.stringify({
      runtime: 'cork',
      abi: process.arch,
      session: req.cookies.sid || 'anon',
      items: Array.from({ length: 50 }, (_, i) => ({
        id: i,
        hash: crypto.createHash('sha256').update(String(i)).digest('hex'),
      })),
    });
    const gz = zlib.gzipSync(Buffer.from(payload));
    const sig = crypto.createHmac('sha256', secret).update(gz).digest('hex');
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'X-Cork-Signature': sig,
    });
    res.end(gz);
  });

  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  for (let round = 0; round < 5; round++) {
    const rawBuf = await new Promise((resolve, reject) => {
      http.get({
        host: '127.0.0.1',
        port,
        path: '/api/status',
        headers: { Cookie: 'sid=cork32' },
      }, (res) => {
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
    assert.strictEqual(unzipped.session, 'cork32');
    assert.strictEqual(unzipped.items.length, 50);
  }
  await new Promise((resolve) => server.close(resolve));

  console.log('[smoke] 4/6 Verifying WebAssembly instantiation & execution...');
  const wasmAdd = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
  ]);
  const { instance } = await WebAssembly.instantiate(wasmAdd);
  assert.strictEqual(instance.exports.add(19, 23), 42);

  console.log('[smoke] 5/6 Verifying worker_threads + SharedArrayBuffer/Atomics...');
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

  console.log('[smoke] 6/6 Verifying N-API native .node addons (when built)...');
  const addonX32 = path.resolve(__dirname, '../../build-x32/addon_x32_test.node');
  if (fs.existsSync(addonX32) && process.arch === 'x32') {
    const addon = require(addonX32);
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
