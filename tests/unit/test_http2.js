'use strict';

const assert = require('node:assert');
const http2 = require('node:http2');
const fs = require('node:fs');
const path = require('node:path');

async function testSettingsPackUnpack() {
  const def = http2.getDefaultSettings();
  assert.strictEqual(def.maxFrameSize, 16384);
  const packed = http2.getPackedSettings({
    headerTableSize: 8192,
    enablePush: false,
    initialWindowSize: 131072,
    maxFrameSize: 32768,
    maxConcurrentStreams: 128,
    enableConnectProtocol: true,
  });
  assert.strictEqual(packed.length, 36);
  const unpacked = http2.getUnpackedSettings(packed);
  assert.strictEqual(unpacked.headerTableSize, 8192);
  assert.strictEqual(unpacked.enablePush, false);
  assert.strictEqual(unpacked.initialWindowSize, 131072);
  assert.strictEqual(unpacked.maxFrameSize, 32768);
  assert.strictEqual(unpacked.maxConcurrentStreams, 128);
  assert.strictEqual(unpacked.enableConnectProtocol, true);

  assert.throws(() => http2.getUnpackedSettings(Buffer.from([1, 2, 3])), {
    code: 'ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH',
  });
}

async function testH2cCoreAndMultiplex() {
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    const reqPath = headers[':path'];
    if (reqPath === '/echo') {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        const body = Buffer.concat(chunks);
        stream.respond({
          ':status': 200,
          'content-type': 'application/octet-stream',
          'x-method': headers[':method'],
        });
        stream.end(body);
      });
    } else if (reqPath === '/trailers') {
      stream.respond({ ':status': 200 }, { waitForTrailers: true });
      stream.on('wantTrailers', () => {
        stream.sendTrailers({ 'x-trailer': 'done-ok' });
      });
      stream.end('with-trailers');
    } else {
      stream.respond({ ':status': 200, 'x-custom': 'hello' });
      stream.end(`path:${reqPath}`);
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const client = http2.connect(`http://127.0.0.1:${port}`, { maxOutstandingPings: 2 });

  // 1. Ping test + maxOutstandingPings enforcement
  await new Promise((resolve, reject) => {
    const p1 = Buffer.from('abcdefgh');
    let okCount = 0;
    let cancelHit = false;
    const done = () => {
      if (okCount === 2 && cancelHit) resolve();
    };
    assert.strictEqual(client.ping(p1, (err, duration, ret) => {
      if (err) return reject(err);
      assert.strictEqual(typeof duration, 'number');
      assert.deepStrictEqual(ret, p1);
      okCount++;
      done();
    }), true);

    const p2 = new Uint16Array([1, 2, 3, 4]);
    assert.strictEqual(client.ping(p2, (err, duration, ret) => {
      if (err) return reject(err);
      assert.strictEqual(ret.length, 8);
      okCount++;
      done();
    }), true);

    const r3 = client.ping((err) => {
      assert.strictEqual(err.code, 'ERR_HTTP2_PING_CANCEL');
      cancelHit = true;
      done();
    });
    assert.strictEqual(r3, false);
  });

  // 2. Multiplexed GET + large POST (> 16 KiB frame split) + trailers
  const largePayload = Buffer.alloc(40000, 0x42);

  const [resGet, resPost, resTrailers] = await Promise.all([
    new Promise((resolve, reject) => {
      const req = client.request({ ':path': '/hello', ':method': 'GET' });
      let status = 0;
      let custom = '';
      const chunks = [];
      req.on('response', (h) => {
        status = h[':status'];
        custom = h['x-custom'];
      });
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve({ status, custom, body: Buffer.concat(chunks).toString() }));
      req.on('error', reject);
    }),
    new Promise((resolve, reject) => {
      const req = client.request({ ':path': '/echo', ':method': 'POST' });
      let status = 0;
      let method = '';
      const chunks = [];
      req.on('response', (h) => {
        status = h[':status'];
        method = h['x-method'];
      });
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve({ status, method, body: Buffer.concat(chunks) }));
      req.on('error', reject);
      req.end(largePayload);
    }),
    new Promise((resolve, reject) => {
      const req = client.request({ ':path': '/trailers', ':method': 'GET' });
      let trailerVal = '';
      const chunks = [];
      req.on('trailers', (t) => { trailerVal = t['x-trailer']; });
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve({ trailerVal, body: Buffer.concat(chunks).toString() }));
      req.on('error', reject);
    }),
  ]);

  assert.strictEqual(resGet.status, 200);
  assert.strictEqual(resGet.custom, 'hello');
  assert.strictEqual(resGet.body, 'path:/hello');

  assert.strictEqual(resPost.status, 200);
  assert.strictEqual(resPost.method, 'POST');
  assert.strictEqual(resPost.body.length, largePayload.length);
  assert.ok(resPost.body.equals(largePayload));

  assert.strictEqual(resTrailers.body, 'with-trailers');
  assert.strictEqual(resTrailers.trailerVal, 'done-ok');

  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}

async function testCompatApi() {
  const server = http2.createServer((req, res) => {
    assert.strictEqual(req.httpVersion, '2.0');
    res.setHeader('x-compat', 'yes');
    res.writeHead(201, { 'content-type': 'text/plain' });
    res.end(`compat:${req.method}:${req.url}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const client = http2.connect(`http://127.0.0.1:${port}`);

  const result = await new Promise((resolve, reject) => {
    const req = client.request({ ':path': '/compat-test', ':method': 'GET' });
    let hdrs = null;
    const chunks = [];
    req.on('response', (h) => { hdrs = h; });
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve({ hdrs, body: Buffer.concat(chunks).toString() }));
    req.on('error', reject);
  });

  assert.strictEqual(result.hdrs[':status'], 201);
  assert.strictEqual(result.hdrs['x-compat'], 'yes');
  assert.strictEqual(result.body, 'compat:GET:/compat-test');

  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}

async function testSecureH2() {
  const keyPath = path.join(__dirname, '../vendor/node/test/fixtures/keys/agent2-key.pem');
  const certPath = path.join(__dirname, '../vendor/node/test/fixtures/keys/agent2-cert.pem');
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    return;
  }
  const server = http2.createSecureServer({
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  });
  server.on('stream', (stream, headers) => {
    stream.respond({ ':status': 200, 'x-proto': stream.session.alpnProtocol });
    stream.end(`tls:${headers[':path']}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const client = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });

  const result = await new Promise((resolve, reject) => {
    const req = client.request({ ':path': '/secure' });
    let hdrs = null;
    const chunks = [];
    req.on('response', (h) => { hdrs = h; });
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve({ hdrs, body: Buffer.concat(chunks).toString() }));
    req.on('error', reject);
  });

  assert.strictEqual(result.hdrs[':status'], 200);
  assert.strictEqual(result.hdrs['x-proto'], 'h2');
  assert.strictEqual(result.body, 'tls:/secure');

  await new Promise((resolve) => client.close(resolve));
  await new Promise((resolve) => server.close(resolve));
}

(async () => {
  await testSettingsPackUnpack();
  await testH2cCoreAndMultiplex();
  await testCompatApi();
  await testSecureH2();
  console.log('ALL HTTP/2 TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
