#include "loop/microtask_checkpoint.hpp"

namespace cork {

bool MicrotaskCheckpoint::Drain(MicrotaskDrainHook drain_hook, void* ctx) {
  bool ran_any = false;
  // The JS-side nextTick queue (lib/process.js) is drained through the
  // registered tick callback. The engine installs it via SetTickCallbackFn;
  // the loop layer reaches it through this function pointer, set once by the
  // engine bootstrap (CorkVM::Initialise). Host-only tests leave it null and
  // use EnqueueNextTick instead.
  auto drain_ticks = [&]() {
    // Pump the JS-side nextTick queue (lib/process.js processTicks). Each
    // pass drains the queue fully (re-entrant enqueues included) and reports
    // the number of callbacks it ran via process._tickInfo.count, which
    // bindings::DrainTicks surfaces as its boolean return; the pump repeats
    // while a pass reports progress, so nextTicks enqueued from inside a
    // nextTick callback run within this same drain.
    if (tick_callback_) {
      for (int it = 0; it < 10000; ++it) {
        bool progressed = tick_callback_(tick_ctx_);
        if (!progressed) break;
        ran_any = true;
      }
    }
    while (!next_tick_.empty()) {
      Callback cb = std::move(next_tick_.front());
      next_tick_.pop_front();
      if (cb) cb();
      ran_any = true;
    }
  };
  auto drain_micros = [&]() {
    // One "drain the microtask source" pass. With a hook (production), the
    // hook drains the whole JSC promise queue in one call (JSC itself loops
    // until the queue is empty, including microtasks enqueued during the
    // drain). After the pass we always run the nextTick queue: Node drains
    // microtasks to completion, THEN processes the nextTicks those
    // microtasks enqueued (tick:1, micro:1, micro:2, tick:from-micro).
    if (drain_hook) {
      drain_hook(ctx);
      ran_any = true;
      drain_ticks();
      return;
    }
    // Host-only FIFO: run microtasks one at a time; after each one, run the
    // nextTick queue it enqueued (Node's ordering rule).
    for (;;) {
      if (microtasks_.empty()) break;
      Callback cb = std::move(microtasks_.front());
      microtasks_.pop_front();
      if (cb) cb();
      ran_any = true;
      drain_ticks();
    }
  };
  for (;;) {
    drain_ticks();
    drain_micros();
    // Production path: the hook drains the whole JSC queue in one call and
    // the tick pump drained the JS queue; the host FIFO is empty by
    // construction. One quiescent round ends the drain.
    if (drain_hook) break;
    if (next_tick_.empty() && microtasks_.empty()) break;
  }
  return ran_any;
}

void MicrotaskCheckpoint::DrainHostOnly() {
  for (;;) {
    // Step A: drain nextTick completely (including re-entrant enqueues).
    while (!next_tick_.empty()) {
      Callback cb = std::move(next_tick_.front());
      next_tick_.pop_front();
      if (cb) cb();
    }
    // Step B: drain microtasks one at a time. A microtask that enqueues a
    // nextTick must run BEFORE the next microtask (Node's "tick after each
    // microtask" rule), so we drain the local microtask FIFO by always
    // re-checking the nextTick queue first.
    while (!microtasks_.empty() || !next_tick_.empty()) {
      while (!next_tick_.empty()) {
        Callback cb = std::move(next_tick_.front());
        next_tick_.pop_front();
        if (cb) cb();
      }
      if (microtasks_.empty()) break;
      Callback cb = std::move(microtasks_.front());
      microtasks_.pop_front();
      if (cb) cb();
    }
    // Step C: loop back to A if either source enqueued more nextTicks.
    if (next_tick_.empty()) break;
  }
}

}  // namespace cork