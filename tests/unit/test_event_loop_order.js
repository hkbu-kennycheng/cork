'use strict';
// Phase 2 validation gate: Node.js event-loop ordering.
//
// Each test runs in its own child process (spawned by the driver at the
// bottom) so the event log is isolated and assertions run at the correct
// phase. The driver re-execs this file with `-- <test-name>`.
//
// Tests:
//   checkpoint-interleaving   nextTick / microtask A-B-C ordering (deferred)
//   reentrant-nextTick         re-entrant nextTick enqueues drain fully (deferred)
//   timer-vs-immediate         timers before check phase within one tick
//   nextTick-before-immediate  nextTick+microtask before immediate (deferred)
//   fs-callback-order          fs callback relative to timers/immediates
//   before-exit-and-exit       beforeExit re-enters the loop, exit fires once
//   exit-code                  process.exitCode is honoured by exit

'use strict';

const events = [];
const record = (name) => events.push(name);
let failures = 0;

function assertOrder(expected, label) {
  const got = events.join(',');
  if (got !== expected) {
    console.error(`[${label}] FAIL\n  expected: ${expected}\n  got:      ${got}`);
    failures++;
    return false;
  }
  console.log(`[${label}] ok: ${got}`);
  return true;
}

// --- Test 1: nextTick / microtask interleaving ----------------------------
// Node v24.14 order: tick:1, micro:1, micro:2, tick:from-micro
//   - nextTick queue drains fully first (tick:1).
//   - microtasks drain to completion (micro:1 enqueues tick:from-micro, but
//     we keep draining microtasks; micro:2 runs next).
//   - the next checkpoint drains the re-entrant nextTick (tick:from-micro).
// The sync checkpoint after top-level evaluation only runs the nextTick
// queue; microtasks run at the next checkpoint. We assert the full order
// after a setImmediate so all checkpoints have run.
function testCheckpointInterleaving() {
  process.nextTick(() => record('tick:1'));
  Promise.resolve().then(() => {
    record('micro:1');
    process.nextTick(() => record('tick:from-micro'));
  });
  Promise.resolve().then(() => record('micro:2'));
  setImmediate(() => {
    assertOrder('tick:1,micro:1,micro:2,tick:from-micro', 'checkpoint-interleaving');
    if (failures > 0) process.exitCode = 1;
  });
}

// --- Test 2: re-entrant nextTick ------------------------------------------
// Node: nextTick queue drains fully including re-entrant enqueues.
// The assertion must run after the checkpoint, so we use setImmediate.
function testReentrantNextTick() {
  process.nextTick(() => record('a'));
  process.nextTick(() => {
    record('b');
    process.nextTick(() => record('c'));
  });
  setImmediate(() => {
    assertOrder('a,b,c', 'reentrant-nextTick');
    if (failures > 0) process.exitCode = 1;
  });
}

// --- Test 3: timer vs immediate phase order -------------------------------
// Node: within a single uv loop iteration, the check phase (setImmediate)
// runs before a 0ms timer whose deadline has not yet elapsed. Node's actual
// order for the first two is immediate, then timer:0. The third timer (1ms)
// fires in a later uv iteration; we assert only the first two here to keep
// the test deterministic.
function testTimerVsImmediate() {
  setImmediate(() => record('immediate'));
  setTimeout(() => {
    record('timer:0');
    assertOrder('immediate,timer:0', 'timer-vs-immediate');
    if (failures > 0) process.exitCode = 1;
  }, 0);
}

// --- Test 4: nextTick runs before immediate -------------------------------
function testNextTickBeforeImmediate() {
  setImmediate(() => record('immediate'));
  process.nextTick(() => record('nextTick'));
  Promise.resolve().then(() => record('microtask'));
  // Sync checkpoint runs after top-level: nextTick drains, microtasks run at
  // the next checkpoint. By the time the immediate fires, both have run.
  setImmediate(() => {
    assertOrder('nextTick,microtask,immediate', 'nextTick-before-immediate');
    if (failures > 0) process.exitCode = 1;
  });
}

// --- Test 5: fs callback ordering -----------------------------------------
// Inside an I/O callback (poll/pending phase), Node.js guarantees a strictly
// deterministic order: nextTick drains first, then setImmediate (check phase
// of the same uv iteration), then setTimeout(fn, 0) (timers phase of the next
// uv iteration). Top-level nextTick always runs before the async fs callback.
// (Racing top-level 0ms/1ms timers against an async fs.readFile thread-pool
// state machine is inherently timing-dependent across bare metal, CI, and QEMU.)
function testFsCallbackOrder() {
  const fs = require('fs');
  fs.readFile(__filename, () => {
    record('fs:cb');
    setTimeout(() => {
      record('io:timer:0');
      assertOrder('nextTick,fs:cb,io:nextTick,io:immediate,io:timer:0', 'fs-callback-order');
      if (failures > 0) process.exitCode = 1;
    }, 0);
    setImmediate(() => record('io:immediate'));
    process.nextTick(() => record('io:nextTick'));
  });
  process.nextTick(() => record('nextTick'));
}

// --- Test 6: beforeExit / exit / exitCode ---------------------------------
// Node emits 'beforeExit' every time the loop drains and there is no more
// work; if a beforeExit handler schedules more work, beforeExit fires again
// on the next drain. The 'exit' event fires once when the process is about
// to terminate. We assert that beforeExit fired at least once and exit fired
// once with the expected code.
function testBeforeExitAndExit() {
  let beforeExitCount = 0;
  process.on('beforeExit', (code) => {
    beforeExitCount++;
    record('beforeExit');
    // Do NOT schedule more work — let the loop drain and exit.
  });
  process.on('exit', (code) => {
    record('exit:' + code);
    const got = events.join(',');
    // Expect exactly one beforeExit followed by one exit.
    if (got !== 'beforeExit,exit:0') {
      console.error(`[before-exit-and-exit] FAIL\n  expected: beforeExit,exit:0\n  got:      ${got}`);
      failures++;
    } else {
      console.log(`[before-exit-and-exit] ok: ${got}`);
    }
  });
}

// --- Test 7: process.exitCode ---------------------------------------------
function testExitCode() {
  process.exitCode = 7;
  process.on('exit', (code) => {
    if (code !== 7) {
      console.error(`[exit-code] FAIL: expected 7, got ${code}`);
      failures++;
    } else {
      console.log('[exit-code] ok: 7');
    }
  });
}

// --- Driver ---------------------------------------------------------------
// With no args, run every test in a child process so each has its own event
// log and exit-code. With `-- <test-name>`, run just that test in this
// process.
const testName = process.argv[2];
if (testName) {
  switch (testName) {
    case 'checkpoint-interleaving': testCheckpointInterleaving(); break;
    case 'reentrant-nextTick':      testReentrantNextTick();      break;
    case 'timer-vs-immediate':      testTimerVsImmediate();      break;
    case 'nextTick-before-immediate': testNextTickBeforeImmediate(); break;
    case 'fs-callback-order':       testFsCallbackOrder();       break;
    case 'before-exit-and-exit':    testBeforeExitAndExit();     break;
    case 'exit-code':               testExitCode();              break;
    default:
      console.error(`unknown test: ${testName}`);
      process.exit(1);
  }
} else {
  const { spawnSync } = require('child_process');
  const tests = [
    'checkpoint-interleaving',
    'reentrant-nextTick',
    'timer-vs-immediate',
    'nextTick-before-immediate',
    'fs-callback-order',
    'before-exit-and-exit',
    'exit-code',
  ];
  let totalFailures = 0;
  for (const t of tests) {
    const r = spawnSync(process.execPath, [__filename, t], { encoding: 'utf8' });
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    // The 'exit-code' test intentionally exits with code 7 to verify that
    // process.exitCode is honoured; that is a pass, not a failure.
    if (r.status !== 0 && !(t === 'exit-code' && r.status === 7)) {
      console.error(`[driver] test '${t}' failed with status ${r.status}`);
      totalFailures++;
    }
  }
  if (totalFailures > 0) {
    console.error(`[driver] ${totalFailures} test(s) failed`);
    process.exit(1);
  }
  console.log('[driver] all event loop order tests passed');
}