'use strict';
const assert = require('assert');
const { execFileSync } = require('child_process');

const vars = process.config.variables;
assert.ok(vars.cork_jsc_jit === 0 || vars.cork_jsc_jit === 1,
  `expected cork_jsc_jit 0 or 1, got ${vars.cork_jsc_jit}`);
assert.ok(
  ['cloop', 'jitless', 'jit-baseline', 'jit-dfg', 'jit-ftl'].includes(vars.cork_jsc_mode),
  `unexpected cork_jsc_mode: ${vars.cork_jsc_mode}`
);

if (vars.cork_jsc_jit === 1) {
  assert.ok(vars.cork_jsc_mode.startsWith('jit-'));
} else {
  assert.ok(vars.cork_jsc_mode === 'cloop' || vars.cork_jsc_mode === 'jitless');
}

// Verify --jitless forces cork_jsc_jit === 0 without crashing on either build
const out = execFileSync(
  process.execPath,
  ['--jitless', '-e', 'console.log(JSON.stringify({jit: process.config.variables.cork_jsc_jit, mode: process.config.variables.cork_jsc_mode}))'],
  { encoding: 'utf8' }
).trim();
const child = JSON.parse(out);
assert.strictEqual(child.jit, 0);
assert.ok(child.mode === 'cloop' || child.mode === 'jitless');

// Hot loop sanity check (exercises JIT tiers on x86_64 JIT builds)
function fib(n) {
  let a = 0, b = 1;
  for (let i = 0; i < n; i++) {
    const t = a + b;
    a = b;
    b = t;
  }
  return a;
}
let total = 0;
for (let i = 0; i < 20000; i++) total += fib(30);
assert.strictEqual(total, 20000 * 832040);

console.log(`PASS test_jit_mode (mode=${vars.cork_jsc_mode}, jit=${vars.cork_jsc_jit})`);
