'use strict';
const assert = require('assert');
const path = require('path');

const addonDir = process.env.CORK_CPP_ADDON_DIR || path.resolve(__dirname, '../../build-jsc');
const codec = require(path.join(addonDir, 'addon_cpp_codec.node'));
const kv = require(path.join(addonDir, 'addon_cpp_kv.node'));

async function main() {
  // 1. Test Crc32Stream C++ class wrap
  const stream = new codec.Crc32Stream();
  stream.update(Buffer.from('hello ')).update(Buffer.from('world'));
  assert.strictEqual(stream.digest(), 0x0d4a1185);

  // 2. Test async RLE compression + CRC32
  const input = Buffer.from('aaaaabbbbccdddddde');
  const res = await codec.compressRleAsync(input);
  assert.ok(Buffer.isBuffer(res.compressed));
  assert.deepStrictEqual([...res.compressed], [
    5, 97, 4, 98, 2, 99, 6, 100, 1, 101,
  ]);
  const s2 = new codec.Crc32Stream();
  assert.strictEqual(res.crc32, s2.update(input).digest());

  // 3. Test context-aware C++ KV store addon with BigInt mutation counter
  assert.strictEqual(kv.size(), 0);
  assert.strictEqual(kv.put('arch', process.arch), 1n);
  assert.strictEqual(kv.put('runtime', 'cork'), 2n);
  assert.strictEqual(kv.get('arch'), process.arch);
  assert.strictEqual(kv.get('runtime'), 'cork');
  assert.strictEqual(kv.get('missing'), undefined);
  assert.strictEqual(kv.size(), 2);

  console.log('C++20 N-API ADDONS (CODEC + KV) PASSED on', process.arch);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
