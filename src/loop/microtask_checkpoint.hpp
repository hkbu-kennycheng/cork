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

namespace cork {

class MicrotaskCheckpoint {
 public:
  // Enqueue a process.nextTick callback. Callbacks run in FIFO order.
  void EnqueueNextTick(Callback cb) { next_tick_.push_back(std::move(cb)); }

  // Enqueue a promise microtask. In production this is replaced by
  // vm.drainMicrotasks() draining JSC's internal queue; for the host-only
  // tests we keep an explicit FIFO so ordering is observable.
  void EnqueueMicrotask(Callback cb) { microtasks_.push_back(std::move(cb)); }

  // Drain both queues in Node's interleaved order. The microtask drain hook
  // is supplied by the engine layer (it forwards to vm.drainMicrotasks()).
  // For host-only tests the hook can be left null and EnqueueMicrotask used.
  //
  // Returns true if at least one callback ran.
  bool Drain(MicrotaskDrainHook drain_hook = nullptr);

  size_t NextTickSize() const { return next_tick_.size(); }
  size_t MicrotaskSize() const { return microtasks_.size(); }

  // Drain only the nextTick queue (Steps A + C), then microtasks once (Step B).
  // Used by the host-only unit tests that want to assert the A/B/C ordering
  // without a real JSC drain hook.
  void DrainHostOnly();

 private:
  std::deque<Callback> next_tick_;
  std::deque<Callback> microtasks_;
};

}  // namespace cork