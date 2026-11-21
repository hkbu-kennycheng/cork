'use strict';
const assert = require('assert');
const http = require('http');
const {
  Worker,
  MessageChannel,
  isMainThread,
  threadId,
  parentPort,
  getEnvironmentData,
  setEnvironmentData,
  receiveMessageOnPort,
} = require('worker_threads');

async function main() {
  assert.strictEqual(typeof EventTarget, 'function');
  assert.strictEqual(typeof AbortController, 'function');
  assert.strictEqual(typeof TextEncoder, 'function');
  assert.strictEqual(typeof TextDecoder, 'function');
  assert.strictEqual(typeof ReadableStream, 'function');
  assert.strictEqual(typeof fetch, 'function');
  assert.strictEqual(typeof structuredClone, 'function');
  assert.ok(performance && typeof performance.now() === 'number');

  // EventTarget & AbortController
  const ac = new AbortController();
  let aborted = false;
  ac.signal.addEventListener('abort', () => { aborted = true; });
  ac.abort('stop');
  assert.strictEqual(aborted, true);
  assert.strictEqual(ac.signal.aborted, true);
  assert.strictEqual(ac.signal.reason, 'stop');

  // TextEncoder / TextDecoder
  const enc = new TextEncoder().encode('hello cork');
  assert.strictEqual(new TextDecoder().decode(enc), 'hello cork');

  // structuredClone with cycle
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const cloned = structuredClone(cyclic);
  assert.strictEqual(cloned.a, 1);
  assert.strictEqual(cloned.self, cloned);

  // WHATWG ReadableStream
  const rs = new ReadableStream({
    start(c) {
      c.enqueue('chunk1');
      c.enqueue('chunk2');
      c.close();
    },
  });
  const reader = rs.getReader();
  assert.strictEqual((await reader.read()).value, 'chunk1');
  assert.strictEqual((await reader.read()).value, 'chunk2');
  assert.strictEqual((await reader.read()).done, true);

  // fetch data: URL
  const dataRes = await fetch('data:text/plain;base64,' + Buffer.from('hi-data').toString('base64'));
  assert.strictEqual(await dataRes.text(), 'hi-data');

  // fetch http://127.0.0.1
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const httpRes = await fetch(`http://127.0.0.1:${port}/ping`);
  assert.strictEqual(httpRes.status, 200);
  const body = await httpRes.json();
  assert.deepStrictEqual(body, { ok: true, url: '/ping' });
  srv.close();

  // MessageChannel & receiveMessageOnPort
  assert.strictEqual(isMainThread, true);
  assert.strictEqual(threadId, 0);
  assert.strictEqual(parentPort, null);
  const mc = new MessageChannel();
  mc.port1.postMessage({ hello: 'port' });
  const syncMsg = receiveMessageOnPort(mc.port2);
  assert.deepStrictEqual(syncMsg, { message: { hello: 'port' } });
  mc.port1.close();
  mc.port2.close();

  // EnvironmentData + Worker eval + postMessage + SharedArrayBuffer
  setEnvironmentData('corkKey', { env: 42 });
  assert.deepStrictEqual(getEnvironmentData('corkKey'), { env: 42 });

  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.store(view, 0, 10);

  const w = new Worker(`
    const { parentPort, workerData, isMainThread, threadId, getEnvironmentData } = require('worker_threads');
    if (isMainThread) throw new Error('expected worker thread');
    if (threadId <= 0) throw new Error('expected positive threadId');
    const v = new Int32Array(workerData.sab);
    Atomics.add(v, 0, 5);
    parentPort.on('message', (msg) => {
      parentPort.postMessage({
        echo: msg,
        base: workerData.base,
        env: getEnvironmentData('corkKey'),
        tid: threadId,
      });
    });
  `, { eval: true, workerData: { sab, base: 'wd' } });

  const reply = await new Promise((resolve, reject) => {
    w.on('error', reject);
    w.on('message', resolve);
    w.postMessage({ n: 7 });
  });
  assert.deepStrictEqual(reply.echo, { n: 7 });
  assert.strictEqual(reply.base, 'wd');
  assert.deepStrictEqual(reply.env, { env: 42 });
  assert.ok(reply.tid > 0);
  assert.strictEqual(Atomics.load(view, 0), 15);
  const exitCode = await w.terminate();
  assert.strictEqual(typeof exitCode, 'number');

  console.log('ALL TIER 4 TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
