'use strict';

// Cork Phase 6 (M6.4) — Reproducible Runtime Benchmark Suite
// Measures startup latency, HTTP req/s, Buffer+gzip MiB/s, JSON ops/s,
// SHA-256 MiB/s, WebAssembly calls/s, and memory usage (VmRSS / heap).

const { spawnSync } = require('child_process');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

async function benchStartup(iters = 5) {
  const times = [];
  for (let i = 0; i < iters; i++) {
    const t0 = nowMs();
    const r = spawnSync(process.execPath, ['-e', '1+1']);
    if (r.status !== 0) throw new Error('Startup failed');
    times.push(nowMs() - t0);
  }
  times.sort((a, b) => a - b);
  return Number(times[Math.floor(times.length / 2)].toFixed(2));
}

function benchJson(iters = 5000) {
  const sample = {
    runtime: 'cork',
    arch: process.arch,
    mode: process.config?.variables?.cork_jsc_mode || 'cloop',
    values: Array.from({ length: 32 }, (_, i) => ({ id: i, tag: `item-${i}`, ok: (i & 1) === 0 })),
  };
  const t0 = nowMs();
  let len = 0;
  for (let i = 0; i < iters; i++) {
    const s = JSON.stringify(sample);
    const o = JSON.parse(s);
    len += o.values.length;
  }
  const elapsedSec = (nowMs() - t0) / 1000;
  return { opsPerSec: Math.round(iters / elapsedSec), sink: len };
}

function benchCryptoSha256(totalMiB = 32) {
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  const t0 = nowMs();
  let hex = '';
  for (let i = 0; i < totalMiB; i++) {
    hex = crypto.createHash('sha256').update(chunk).digest('hex');
  }
  const elapsedSec = (nowMs() - t0) / 1000;
  return { mibPerSec: Number((totalMiB / elapsedSec).toFixed(1)), digest: hex.slice(0, 8) };
}

function benchBufferZlib(totalMiB = 8) {
  const chunk = Buffer.alloc(256 * 1024);
  for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 31) & 0xff;
  const iters = totalMiB * 4;
  const t0 = nowMs();
  let bytes = 0;
  for (let i = 0; i < iters; i++) {
    const gz = zlib.gzipSync(chunk);
    const raw = zlib.gunzipSync(gz);
    bytes += raw.length;
  }
  const elapsedSec = (nowMs() - t0) / 1000;
  return { mibPerSec: Number((totalMiB / elapsedSec).toFixed(1)), bytes };
}

async function benchWasm(iters = 100000) {
  const wasmBytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
  ]);
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const add = instance.exports.add;
  const t0 = nowMs();
  let acc = 0;
  for (let i = 0; i < iters; i++) {
    acc = add(acc, 1);
  }
  const elapsedSec = (nowMs() - t0) / 1000;
  return { callsPerSec: Math.round(iters / elapsedSec), acc };
}

async function benchHttp(requests = 200) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const t0 = nowMs();
  const batch = 8;
  for (let i = 0; i < requests; i += batch) {
    const count = Math.min(batch, requests - i);
    await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/ping', agent }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    })));
  }
  const elapsedSec = (nowMs() - t0) / 1000;
  agent.destroy();
  await new Promise((r) => server.close(r));
  return { reqPerSec: Math.round(requests / elapsedSec) };
}

async function main() {
  const startupMs = await benchStartup();
  const json = benchJson();
  const sha256 = benchCryptoSha256();
  const zlibRes = benchBufferZlib();
  const wasm = await benchWasm();
  const httpRes = await benchHttp();
  const mem = process.memoryUsage();

  const report = {
    arch: process.arch,
    platform: process.platform,
    version: process.version,
    jscMode: process.config?.variables?.cork_jsc_mode || 'cloop',
    jscJit: Boolean(process.config?.variables?.cork_jsc_jit),
    startupMedianMs: startupMs,
    httpReqPerSec: httpRes.reqPerSec,
    jsonOpsPerSec: json.opsPerSec,
    sha256MiBPerSec: sha256.mibPerSec,
    zlibGzipMiBPerSec: zlibRes.mibPerSec,
    wasmCallsPerSec: wasm.callsPerSec,
    rssMiB: Number((mem.rss / (1024 * 1024)).toFixed(2)),
    heapUsedMiB: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
  };

  console.log('[bench] Cork Runtime Benchmark Summary:');
  console.log(JSON.stringify(report, null, 2));

  const outIdx = process.argv.indexOf('--json');
  if (outIdx !== -1 && process.argv[outIdx + 1]) {
    const outPath = path.resolve(process.argv[outIdx + 1]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
