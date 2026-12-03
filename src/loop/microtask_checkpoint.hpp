// Microtask checkpoint & process.nextTick queue.
//
// Node.js drains two queues in a strict interleaved order after every
// top-level evaluation and every libuv callback. We model this exactly:
//
//   Step A: drain the nextTick queue COMPLETELY (including re-entrant
//           enqueues from callbacks).
//   Step B: drain the JSC Promise microtask queue (vm.drainMicrotasks()).
//   Step C: if microtasks enqueued new nextTick callbacks, loop to Step A.
//
// The loop is unbounded; it terminates only when both queues are empty. This
// mirrors lib/internal/process/next_tick.js + process._tickCallback.

#pragma once

#include <cstdint>
#include <deque>
#include <vector>

#include "loop/cork_loop_fwd.hpp"

#if defined(CORK_ENABLE_RUST)
extern "C" {
struct CorkRustMicrotaskQueue;
}
#endif

namespace cork {

class MicrotaskCheckpoint {
 public:
  MicrotaskCheckpoint();
  ~MicrotaskCheckpoint();

  MicrotaskCheckpoint(const MicrotaskCheckpoint&) = delete;
  MicrotaskCheckpoint& operator=(const MicrotaskCheckpoint&) = delete;

  // Enqueue a process.nextTick callback. Callbacks run in FIFO order.
  void EnqueueNextTick(Callback cb);

  // Enqueue a promise microtask. In production this is replaced by
  // vm.drainMicrotasks() draining JSC's internal queue; for the host-only
  // tests we keep an explicit FIFO so ordering is observable.
  void EnqueueMicrotask(Callback cb);

  // Drain both queues in Node's interleaved order. The microtask drain hook
  // is supplied by the engine layer (it forwards to vm.drainMicrotasks()).
  // For host-only tests the hook can be left null and EnqueueMicrotask used.
  // `ctx` is the engine context passed to the hook on every invocation.
  //
  // Returns true if at least one callback ran.
  bool Drain(MicrotaskDrainHook drain_hook = nullptr, void* ctx = nullptr);

  size_t NextTickSize() const;
  size_t MicrotaskSize() const;

  // Drain only the nextTick queue (Steps A + C), then microtasks once (Step B).
  // Used by the host-only unit tests that want to assert the A/B/C ordering
  // without a real JSC drain hook.
  void DrainHostOnly();

  // Installs the JS-side nextTick drain (lib/process.js processTicks via
  // bindings::DrainTicks). Drain() invokes it at the top of every Step A so
  // nextTicks enqueued from JS run before promise microtasks, matching
  // Node's turn model; it returns whether the pass drained any callbacks
  // (process._tickInfo.count > 0), which drives the pump loop. Null in
  // host-only tests. `ctx` is opaque engine state (the CorkVM pointer).
  using TickCallback = bool (*)(void* ctx);
  void SetTickCallback(TickCallback cb, void* ctx = nullptr) {
    tick_callback_ = cb;
    tick_ctx_ = ctx;
  }

 private:
#if defined(CORK_ENABLE_RUST)
  CorkRustMicrotaskQueue* rust_queue_ = nullptr;
#else
  std::deque<Callback> next_tick_;
  std::deque<Callback> microtasks_;
#endif
  TickCallback tick_callback_ = nullptr;
  void* tick_ctx_ = nullptr;
};

}  // namespace cork
