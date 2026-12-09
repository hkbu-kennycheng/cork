'use strict';

const assert = require('assert');
const { types } = require('util');

// Helper: encode unsigned LEB128
function uleb(v) {
  const out = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb(v) {
  const out = [];
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      more = false;
    } else {
      b |= 0x80;
    }
    out.push(b);
  }
  return out;
}

function str(s) {
  const bytes = Array.from(Buffer.from(s, 'utf8'));
  return [...uleb(bytes.length), ...bytes];
}

function section(id, body) {
  return [id, ...uleb(body.length), ...body];
}

function wasmModule(sections) {
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);
}

// 1. Validation & CompileError
assert.strictEqual(WebAssembly.validate(new Uint8Array([0, 1, 2, 3])), false);
assert.throws(() => new WebAssembly.Module(new Uint8Array([0, 1, 2, 3])), WebAssembly.CompileError);

// 2. Recursive Fibonacci (i32), i64 BigInt add, f64 hypot, control flow (loop/if/br)
{
  // Type 0: (i32) -> (i32)
  // Type 1: (i64, i64) -> (i64)
  // Type 2: (f64, f64) -> (f64)
  const typeSec = section(1, [
    3,
    0x60, 1, 0x7f, 1, 0x7f,
    0x60, 2, 0x7e, 0x7e, 1, 0x7e,
    0x60, 2, 0x7c, 0x7c, 1, 0x7c,
  ]);
  const funcSec = section(3, [3, 0, 1, 2]);
  const expSec = section(7, [
    3,
    ...str('fib'), 0x00, 0,
    ...str('add64'), 0x00, 1,
    ...str('hypot'), 0x00, 2,
  ]);
  // fib(n): if (n <= 1) return n; return fib(n-1) + fib(n-2)
  const fibBody = [
    0, // 0 locals
    0x20, 0,       // local.get 0
    0x41, 1,       // i32.const 1
    0x4c,          // i32.le_s
    0x04, 0x40,    // if (void)
      0x20, 0,     // local.get 0
      0x0f,        // return
    0x0b,          // end
    0x20, 0, 0x41, 1, 0x6b, 0x10, 0,  // fib(n - 1)
    0x20, 0, 0x41, 2, 0x6b, 0x10, 0,  // fib(n - 2)
    0x6a,          // i32.add
    0x0b,          // end
  ];
  const add64Body = [0, 0x20, 0, 0x20, 1, 0x7c, 0x0b];
  const hypotBody = [
    0,
    0x20, 0, 0x20, 0, 0xa2,  // a*a
    0x20, 1, 0x20, 1, 0xa2,  // b*b
    0xa0,                    // f64.add
    0x9f,                    // f64.sqrt
    0x0b,
  ];
  const customSec = section(0, [...str('cork-meta'), 0xde, 0xad, 0xbe, 0xef]);
  const codeSec = section(10, [
    3,
    ...uleb(fibBody.length), ...fibBody,
    ...uleb(add64Body.length), ...add64Body,
    ...uleb(hypotBody.length), ...hypotBody,
  ]);

  const bytes = wasmModule([typeSec, funcSec, expSec, codeSec, customSec]);
  assert.strictEqual(WebAssembly.validate(bytes), true);
  const mod = new WebAssembly.Module(bytes);
  assert.strictEqual(types.isWebAssemblyModule(mod), true);
  assert.strictEqual(WebAssembly.Module.exports(mod).length, 3);
  const cs = WebAssembly.Module.customSections(mod, 'cork-meta');
  assert.strictEqual(cs.length, 1);
  assert.deepStrictEqual(Array.from(new Uint8Array(cs[0])), [0xde, 0xad, 0xbe, 0xef]);

  const inst = new WebAssembly.Instance(mod);
  assert.strictEqual(types.isWebAssemblyInstance(inst), true);
  assert.strictEqual(inst.exports.fib(10), 55);
  assert.strictEqual(inst.exports.add64(0x100000000n, 42n), 0x10000002an);
  assert.strictEqual(inst.exports.hypot(3, 4), 5);
}

// 3. Shared Memory, live ArrayBuffer, grow(), bulk memory, host imports, Globals, Tables
{
  const mem = new WebAssembly.Memory({ initial: 1, maximum: 4 });
  assert.strictEqual(types.isWebAssemblyMemory(mem), true);
  assert.strictEqual(mem.buffer.byteLength, 65536);

  const glob = new WebAssembly.Global({ value: 'i32', mutable: true }, 100);
  assert.strictEqual(types.isWebAssemblyGlobal(glob), true);
  assert.strictEqual(glob.value, 100);

  const tbl = new WebAssembly.Table({ initial: 2, maximum: 4, element: 'anyfunc' });
  assert.strictEqual(types.isWebAssemblyTable(tbl), true);
  assert.strictEqual(tbl.length, 2);

  let hostCalls = 0;
  // Type 0: (i32) -> (i32)
  // Type 1: () -> (i32)
  const typeSec = section(1, [
    2,
    0x60, 1, 0x7f, 1, 0x7f,
    0x60, 0, 1, 0x7f,
  ]);
  const impSec = section(2, [
    3,
    ...str('env'), ...str('hostDouble'), 0x00, 0,
    ...str('env'), ...str('mem'), 0x02, 0x01, 1, 4,
    ...str('env'), ...str('counter'), 0x03, 0x7f, 1,
  ]);
  const funcSec = section(3, [1, 1]);
  const expSec = section(7, [1, ...str('run'), 0x00, 1]);
  // run(): mem[0] = hostDouble(counter); counter += 1; return mem[0];
  const runBody = [
    0,
    0x41, 0,           // addr 0
    0x23, 0,           // global.get 0 (counter)
    0x10, 0,           // call hostDouble
    0x36, 2, 0,        // i32.store align=2 offset=0
    0x23, 0, 0x41, 1, 0x6a, 0x24, 0,  // counter += 1
    0x41, 0, 0x28, 2, 0,              // i32.load 0
    0x0b,
  ];
  const codeSec = section(10, [1, ...uleb(runBody.length), ...runBody]);
  const bytes = wasmModule([typeSec, impSec, funcSec, expSec, codeSec]);

  const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: {
      hostDouble(x) { hostCalls++; return x * 2; },
      mem,
      counter: glob,
    },
  });

  assert.strictEqual(inst.exports.run(), 200);
  assert.strictEqual(hostCalls, 1);
  assert.strictEqual(glob.value, 101);
  // Zero-copy live view: JS sees Wasm store immediately!
  assert.strictEqual(new Int32Array(mem.buffer)[0], 200);

  // Memory grow preserves existing bytes
  assert.strictEqual(mem.grow(1), 1);
  assert.strictEqual(mem.buffer.byteLength, 131072);
  assert.strictEqual(new Int32Array(mem.buffer)[0], 200);
}

// 4. Async instantiate + streaming Response API + Traps
(async () => {
  // Division by zero trap
  const typeSec = section(1, [1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]);
  const funcSec = section(3, [1, 0]);
  const expSec = section(7, [1, ...str('div'), 0x00, 0]);
  const body = [0, 0x20, 0, 0x20, 1, 0x6d, 0x0b];
  const codeSec = section(10, [1, ...uleb(body.length), ...body]);
  const bytes = wasmModule([typeSec, funcSec, expSec, codeSec]);

  const resp = new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/wasm' } });
  const { module, instance } = await WebAssembly.instantiateStreaming(resp);
  assert.ok(module instanceof WebAssembly.Module);
  assert.strictEqual(instance.exports.div(42, 6), 7);
  assert.throws(() => instance.exports.div(42, 0), WebAssembly.RuntimeError);
  // 5. wasm-x32 JIT: re-entrant JS -> Wasm -> JS -> Wasm + host memory.grow + OOB trap recovery
  {
    const mem = new WebAssembly.Memory({ initial: 1, maximum: 4 });
    let instRef = null;
    // type 0: (i32) -> (i32)
    const tSec = section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]);
    const iSec = section(2, [
      2,
      ...str('env'), ...str('reenter'), 0x00, 0,
      ...str('env'), ...str('mem'), 0x02, 0x01, 1, 4,
    ]);
    // func 1: outer(n) -> calls reenter(n), then loads i32 from byte offset 65536 (page 1 grown by host)
    // func 2: inner(x) -> returns x * 3 + 1
    // func 3: loadAt(addr) -> i32.load(addr)
    const fSec = section(3, [3, 0, 0, 0]);
    const eSec = section(7, [
      3,
      ...str('outer'), 0x00, 1,
      ...str('inner'), 0x00, 2,
      ...str('loadAt'), 0x00, 3,
    ]);
    const outerBody = [
      0,
      0x20, 0,           // local.get 0
      0x10, 0,           // call reenter (grows mem to 2 pages, writes 777 at 65536, calls inner)
      0x41, ...uleb(65536),
      0x28, 2, 0,        // i32.load offset=0 (must see grown page 1 via refreshed r14/r15!)
      0x6a,              // i32.add
      0x0b,
    ];
    const innerBody = [
      0,
      0x20, 0,
      0x41, 3,
      0x6c,              // i32.mul
      0x41, 1,
      0x6a,              // i32.add
      0x0b,
    ];
    const loadAtBody = [
      0,
      0x20, 0,
      0x28, 2, 0,        // i32.load
      0x0b,
    ];
    const cSec = section(10, [
      3,
      ...uleb(outerBody.length), ...outerBody,
      ...uleb(innerBody.length), ...innerBody,
      ...uleb(loadAtBody.length), ...loadAtBody,
    ]);
    const mBytes = wasmModule([tSec, iSec, fSec, eSec, cSec]);
    instRef = new WebAssembly.Instance(new WebAssembly.Module(mBytes), {
      env: {
        mem,
        reenter(n) {
          assert.strictEqual(mem.grow(1), 1);
          new Int32Array(mem.buffer)[65536 / 4] = 777;
          return instRef.exports.inner(n);
        },
      },
    });
    // inner(10) = 31; page1[0] = 777; outer(10) = 808
    assert.strictEqual(instRef.exports.outer(10), 808);
    // Out-of-bounds memory trap via Mode A guard page + signal recovery
    assert.throws(() => instRef.exports.loadAt(131072), WebAssembly.RuntimeError);
    // Subsequent valid call must still succeed cleanly after signal-based trap recovery
    assert.strictEqual(instRef.exports.loadAt(65536), 777);
  }

  console.log('ALL WASM UNIT TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
