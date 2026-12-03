'use strict';
// Verifies 64-bit off_t (> 2 GiB and > 4 GiB) sparse file I/O on x32 & x86_64.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const file = path.join(os.tmpdir(), `cork-sparse-${process.pid}-${Date.now()}.bin`);
const OFF_3G = 3 * 1024 * 1024 * 1024;       // > 2 GiB (signed 32-bit overflow)
const OFF_5G = 5 * 1024 * 1024 * 1024 + 17;  // > 4 GiB (unsigned 32-bit overflow)
const payloadA = Buffer.from('CORK_X32_OFF64_3G');
const payloadB = Buffer.from('CORK_X32_OFF64_5G');

try {
  const fd = fs.openSync(file, 'w+');
  try {
    assert.strictEqual(fs.writeSync(fd, payloadA, 0, payloadA.length, OFF_3G), payloadA.length);
    assert.strictEqual(fs.writeSync(fd, payloadB, 0, payloadB.length, OFF_5G), payloadB.length);

    const st = fs.fstatSync(fd);
    assert.strictEqual(st.size, OFF_5G + payloadB.length);

    const stBig = fs.fstatSync(fd, { bigint: true });
    assert.strictEqual(stBig.size, BigInt(OFF_5G) + BigInt(payloadB.length));

    const outA = Buffer.alloc(payloadA.length);
    const outB = Buffer.alloc(payloadB.length);
    assert.strictEqual(fs.readSync(fd, outA, 0, outA.length, OFF_3G), payloadA.length);
    assert.strictEqual(fs.readSync(fd, outB, 0, outB.length, OFF_5G), payloadB.length);
    assert.deepStrictEqual(outA, payloadA);
    assert.deepStrictEqual(outB, payloadB);
  } finally {
    fs.closeSync(fd);
  }
  console.log('PASS test_stress_large_sparse_file (>4GiB off_t verified)');
} finally {
  try { fs.unlinkSync(file); } catch {}
}
