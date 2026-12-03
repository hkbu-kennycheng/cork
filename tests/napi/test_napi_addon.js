'use strict';
const assert = require('assert');
const path = require('path');

async function main() {
  assert.strictEqual(process.versions.napi, '8');

  const addonDir = process.env.CORK_NAPI_ADDON_DIR || path.resolve(__dirname, '../../build-x32');
  const addonPath = path.join(addonDir, 'addon_x32_test.node');
  const addon = require(addonPath);

  // 1. x32 ABI sizes inside compiled .node addon
  const sizes = addon.abiSizes();
  assert.deepStrictEqual(sizes, {
    sizeofPtr: 4,
    sizeofSizeT: 4,
    sizeofInt64: 8,
  });

  // 2. Numeric & string operations
  assert.strictEqual(addon.add(19, 23), 42);
  assert.strictEqual(addon.makeGreeting('Cork'), 'Hello, Cork from x32 N-API!');

  // 3. Buffer creation and backing store read/write
  const input = Buffer.from([0x10, 0x20, 0x30, 0x40]);
  const xored = addon.xorBuffer(input, 0xFF);
  assert.ok(Buffer.isBuffer(xored));
  assert.deepStrictEqual(Array.from(xored), [0xEF, 0xDF, 0xCF, 0xBF]);

  // 4. Error throwing & code property
  assert.throws(
    () => addon.throwCustomError(),
    (err) => err instanceof TypeError && err.code === 'ERR_X32_ADDON' && /intentional x32 addon/.test(err.message)
  );

  // 5. Wrapped class with napi_define_class + napi_wrap + napi_unwrap
  const c = new addon.Counter(10);
  assert.strictEqual(c.inc(5), 15);
  assert.strictEqual(c.inc(7), 22);

  // 6. Promise + napi_create_async_work on libuv threadpool
  const sq = await addon.asyncSquare(12);
  assert.strictEqual(sq, 144);

  // 7. Direct process.dlopen into fresh module object
  const manualMod = { exports: {} };
  process.dlopen(manualMod, addonPath);
  assert.strictEqual(manualMod.exports.add(100, 200), 300);

  console.log('ALL PHASE 6 N-API X32 TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
