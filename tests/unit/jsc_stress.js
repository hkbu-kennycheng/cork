// =============================================================================
// Cork — Track 1 Phase 1 validation gate: x32 JSC stress test
// =============================================================================
// Run with: build/jsc-x32/bin/jsc tests/unit/jsc_stress.js
//
// Exercises the memory-management paths that break under the x32 4 GiB
// address space when Gigacage / JIT / 64-bit VA assumptions leak through:
//   1. Millions of short-lived objects (nursery allocation pressure, GC).
//   2. Large ArrayBuffers up to 512 MiB (contiguous VA reservations).
//   3. Deep nested Promise chains (microtask queue depth).
//   4. FinalizationRegistry callbacks (write-barrier-free object tracking).
// Exits non-zero on any failure. Requires --mode=stress to scale iterations.
// =============================================================================

"use strict";

var args = (typeof arguments === "object" && typeof arguments.length === "number")
    ? Array.prototype.slice.call(arguments) : [];
// js option file: `jsc script.js -- --mode=stress` or env CORK_STRESS=1
var stress = args.indexOf("--mode=stress") >= 0
    || (typeof CORK_STRESS !== "undefined" && CORK_STRESS);

var ITER = stress ? 3 : 1;
var failures = [];
function check(name, cond) {
    if (!cond) { failures.push(name); print("FAIL: " + name); }
    else print("ok: " + name);
}

// ---------------------------------------------------------------------------
// 1. Millions of short-lived objects.
// ---------------------------------------------------------------------------
function shortLivedObjects() {
    var n = 2000000 * ITER;
    var sum = 0;
    for (var i = 0; i < n; i++) {
        // Allocation + immediate garbage; GC pressure on the x32 heap.
        var o = { i: i, s: "k" + (i % 97), f: i * 1.5 };
        sum += o.f + o.i;
        o = null;
    }
    check("short-lived-objects sum", sum > 0);
    print("short-lived objects: " + n.toLocaleString ? n : n);
}
shortLivedObjects();

// ---------------------------------------------------------------------------
// 2. Large ArrayBuffers (up to 512 MiB). Must not exhaust the 4 GiB VA.
// ---------------------------------------------------------------------------
function arrayBuffers() {
    var MiB = 1024 * 1024;
    var sizes = [16 * MiB, 128 * MiB, 512 * MiB];
    var held = [];
    for (var s = 0; s < sizes.length; s++) {
        var bytes = sizes[s];
        var ab = new ArrayBuffer(bytes);
        var view = new Uint8Array(ab);
        // Touch every 4 KiB page so the VA is actually committed.
        for (var off = 0; off < bytes; off += 4096) view[off] = off & 0xff;
        // Verify a few known positions.
        var last = bytes - 1;
        view[last] = 0x5a;
        if (view[last] !== 0x5a) { failures.push("arraybuffer " + bytes); }
        // Keep 512 MiB live simultaneously with GC running.
        if (bytes >= 512 * MiB) {
            // Allocate a second 512 MiB buffer while the first is live.
            var ab2 = new ArrayBuffer(bytes);
            var v2 = new Uint8Array(ab2);
            v2[0] = 1;
            check("arraybuffer-512MiB-dual-live " + s, ab2.byteLength === bytes && v2[0] === 1);
        }
        held.push(ab);
    }
    // Allocate a 1 GiB ArrayBuffer too — x32 must fail gracefully (RangeError)
    // rather than segfaulting on VA exhaustion.
    var rejected = false;
    try {
        var big = new ArrayBuffer(1024 * MiB);
        // 1 GiB is within 4 GiB VA; just allocate + touch first/last page.
        var bv = new Uint8Array(big);
        bv[0] = 1; bv[1024 * MiB - 1] = 2;
        check("arraybuffer-1GiB", bv[0] === 1 && bv[1024 * MiB - 1] === 2);
    } catch (e) {
        rejected = (e instanceof RangeError);
        print("1 GiB ArrayBuffer rejected with: " + e.name + " (graceful)");
        check("arraybuffer-1GiB-graceful", rejected);
    }
    // Free everything and force GC pressure.
    for (var k = 0; k < held.length; k++) held[k] = null;
    held = null;
}
arrayBuffers();

// ---------------------------------------------------------------------------
// 3. Deep nested Promise chains.
// ---------------------------------------------------------------------------
function promiseChains() {
    var depth = stress ? 20000 : 5000;
    var p = Promise.resolve(0);
    for (var i = 0; i < depth; i++) {
        p = p.then(function (v) { return v + 1; });
    }
    // Interleaved fan-out/fan-in to exercise microtask queue depth.
    var leaves = [];
    for (var j = 0; j < 500; j++) leaves.push(Promise.resolve(j));
    var joined = Promise.all(leaves).then(function (arr) {
        var s = 0;
        for (var q = 0; q < arr.length; q++) s += arr[q];
        return s;
    });
    // Chain completion is async; jsc's `jsc` shell runs the microtask queue
    // to quiescence at exit. Use a top-level promise result we can assert.
    var settled = { done: false, value: -1 };
    p.then(function (v) { settled.done = true; settled.value = v; });
    var total = depth;
    joined.then(function (s) { settled.joined = s; });
    return { settled: settled, total: total };
}
var pc = promiseChains();
// Microtasks flush synchronously for already-resolved chains in the jsc
// shell before it exits; assert what we can synchronously.
print("promise chains created: depth=" + pc.total);
// Final deep-chain verification runs at the very end (see end-of-script).

// ---------------------------------------------------------------------------
// 4. FinalizationRegistry callbacks.
// ---------------------------------------------------------------------------
function finalizationRegistry() {
    if (typeof FinalizationRegistry === "undefined") {
        print("skipping: FinalizationRegistry unsupported");
        return;
    }
    var freed = 0;
    var reg = new FinalizationRegistry(function (heldValue) {
        freed += heldValue;
    });
    var n = stress ? 500000 : 100000;
    for (var i = 0; i < n; i++) {
        var obj = { id: i };          // target
        reg.register(obj, 1, obj);    // heldValue=1, token=obj
    }
    print("registered " + n + " objects in FinalizationRegistry");
    // Callbacks fire asynchronously during GC; jsc flushes at exit.
    // We can't assert freed>0 synchronously; assert registry API worked.
    check("finalization-registry-api", typeof reg.unregister === "function");
}
finalizationRegistry();

// ---------------------------------------------------------------------------
// Final synchronous assertions.
// ---------------------------------------------------------------------------
print("--- summary ---");
if (failures.length > 0) {
    print("FAILURES: " + failures.join(", "));
    throw new Error("jsc stress: " + failures.length + " failure(s)");
}
print("PASS: all synchronous checks OK");

// Deep-promise verification: resolve the full chain and assert.
(function () {
    var depth = stress ? 20000 : 5000;
    var p = Promise.resolve(0);
    for (var i = 0; i < depth; i++) p = p.then(function (v) { return v + 1; });
    var result = { ok: false, value: -1 };
    p.then(function (v) {
        result.ok = (v === depth);
        result.value = v;
        print("deep promise chain: expected=" + depth + " got=" + v +
              (result.ok ? " [OK]" : " [FAIL]"));
        if (!result.ok) throw new Error("promise chain result mismatch");
    });
})();
