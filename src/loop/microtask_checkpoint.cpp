#include "loop/microtask_checkpoint.hpp"

namespace cork {

bool MicrotaskCheckpoint::Drain(MicrotaskDrainHook drain_hook) {
  bool ran_any = false;
  for (;;) {
    // Step A: drain nextTick completely, including re-entrant enqueues.
    while (!next_tick_.empty()) {
      Callback cb = std::move(next_tick_.front());
      next_tick_.pop_front();
      if (cb) cb();
      ran_any = true;
    }
    // Step B: drain microtasks. Two sources:
    //   1. the JSC-backed drain_hook (production path, drains vm's queue),
    //   2. the host-only FIFO used by tests that have no JSC.
    // Both are drained to completion before we check Step C.
    if (drain_hook) {
      // Keep calling until the JSC queue is empty. The hook returns the number
      // of callbacks it ran in this pass; 0 means empty.
      while (drain_hook(nullptr) > 0) {
        ran_any = true;
      }
    }
    while (!microtasks_.empty()) {
      Callback cb = std::move(microtasks_.front());
      microtasks_.pop_front();
      if (cb) cb();
      ran_any = true;
    }
    // Step C: loop back to A if either source enqueued more nextTicks.
    // We re-check the hook lazily on the next iteration; if it had more
    // microtasks that enqueued nextTicks, the next Step B will catch them.
    if (next_tick_.empty() && microtasks_.empty()) {
      // One more hook pass to be sure: a microtask may have enqueued a
      // nextTick that the next Step A would drain, but if both queues are
      // empty and the hook reports 0, we are done.
      if (drain_hook && drain_hook(nullptr) == 0) break;
      if (!drain_hook) break;
      continue;
    }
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