// EventLoop: owns the uv_loop_t and wires the timer wheel + setImmediate +
// the Node.js turn model (nextTick + microtask checkpoint) together.
//
// Per-tick ordering matches Node.js exactly:
//
//   timers phase       — uv timers (setTimeout/setInterval) fire; after each
//                        callback we run the nextTick + microtask checkpoint.
//   pending phase      — uv poll callbacks (fs, sockets) fire; checkpoint after
//                        each callback.
//   check phase        — setImmediate callbacks (uv_check_t + uv_idle_t) fire;
//                        checkpoint after each callback.
//   close phase        — 'exit' / beforeExit shutdown bookkeeping.
//
// The host-only unit tests drive this class directly with a stub JSC engine
// (microtask drain hook = nullptr) and a synchronous "tick" entrypoint.

#pragma once

#include <uv.h>

#include <cstdint>
#include <functional>
#include <vector>

#include "loop/cork_loop_fwd.hpp"
#include "loop/microtask_checkpoint.hpp"
#include "loop/timers.hpp"

#if defined(CORK_ENABLE_RUST)
extern "C" {
struct CorkRustImmediateQueue;
}
#endif

namespace cork {

// Callback invoked once per loop turn, just before uv_run returns. Used by
// tests and by the engine to know when to print / flush.
using TickHook = std::function<void()>;

// Callbacks for process lifecycle events.
struct EventLoopCallbacks {
  // Fired after each uv_run() turn, before the Node checkpoint. The engine
  // installs one that acquires the JSC lock and calls bindings::DrainTimers
  // to fire due timer JS callbacks on the embedder stack. The uint64_t
  // parameter is the iteration start time in uv_now() milliseconds (used by
  // DrainTimers to skip timers that became due during this iteration, so
  // that setImmediate fires before a 0ms setTimeout from top-level JS).
  std::function<void(uint64_t)> tick;
  // Fired after each uv_run turn's immediate (check-phase) drain. Models
  // Node's pending phase position for threadpool-completion callbacks (fs):
  // a completion that arrives during iteration N fires AFTER iteration N's
  // immediates and BEFORE iteration N+1's timers — matching Node's observed
  // `immediate, fs:cb, timer:0` order. The engine installs one that acquires
  // the JSC lock and calls bindings::DrainFs.
  std::function<void()> pending;
  // Fired when the loop would otherwise exit with no pending handles.
  // Returning false from this callback keeps the loop alive (Node's
  // beforeExit semantics). Returning true (or not setting it) lets the loop
  // exit. We model it as a plain bool-returning callback for now.
  std::function<bool()> before_exit;
  // Fired exactly once when the loop is about to exit.
  std::function<void()> exit;
};

class EventLoop {
 public:
  EventLoop();
  ~EventLoop();

  EventLoop(const EventLoop&) = delete;
  EventLoop& operator=(const EventLoop&) = delete;

  uv_loop_t* uv() { return &loop_; }
  TimerWheel& timers() { return timers_; }
  MicrotaskCheckpoint& checkpoint() { return checkpoint_; }

  // setImmediate(cb). Backed by a dedicated uv_check_t + uv_idle_t pair, which
  // libuv runs in the "check" phase of each loop iteration after poll.
  // Returns an opaque id for clearImmediate.
  uint64_t SetImmediate(Callback cb);
  void ClearImmediate(uint64_t id);
  void DeferCheckpointOnce();

  // Run the loop. Returns the process exit code (set via SetExitCode).
  int Run();

  // process.exit(code): record the exit code and force the Run() loop to stop
  // after the current iteration. uv_stop alone is not enough: Run() wraps
  // uv_run(UV_RUN_ONCE) in its own loop, and an open (ref'd) handle — e.g. a
  // listening net.Server — keeps uv_loop_alive() true, so the next iteration
  // re-enters uv__io_poll and blocks forever. exit_requested_ makes Run()
  // break out of its own loop.
  void RequestExit(int code) {
    exit_requested_ = true;
    SetExitCode(code);
    uv_stop(&loop_);
  }
  bool exit_requested() const { return exit_requested_; }

  // process.exitCode. When set, Run() returns it instead of 0. Setting it
  // after Run() has started but before it returns takes effect on next exit.
  void SetExitCode(int code) { exit_code_ = code; }
  int exit_code() const { return exit_code_; }

  EventLoopCallbacks& callbacks() { return callbacks_; }

  // Install the JSC-backed microtask drain hook. Pass nullptr for host-only
  // tests that use EnqueueMicrotask instead.
  void SetMicrotaskDrainHook(MicrotaskDrainHook hook, void* ctx = nullptr) {
    drain_hook_ = hook;
    drain_ctx_ = ctx;
  }

  // Run a single Node "tick": drain nextTick + microtasks. Called after each
  // libuv callback and after each top-level evaluation.
  void RunCheckpoint();

  // Number of setImmediate callbacks still queued (not yet run).
  size_t ImmediateCount() const;

  // The loop's nextTick kick (uv_async_t): lib/process.js requestTick
  // signals it via bindings::SetTickKick to wake uv__io_poll.
  uv_async_t& tick_kick() { return tick_kick_; }

 private:
  static void OnCheck(uv_check_t* handle);
  static void OnIdle(uv_idle_t* handle);
  static void OnKickTimer(uv_timer_t* handle);
  static void OnTickKick(uv_async_t* handle);

  uv_loop_t loop_;
  TimerWheel timers_;
  MicrotaskCheckpoint checkpoint_;
  EventLoopCallbacks callbacks_;
  int exit_code_ = 0;
  bool exit_emitted_ = false;
  bool exit_requested_ = false;
  bool before_exit_requested_exit_ = false;
  bool running_ = false;  // re-entrancy guard for Run()

  // uv_async_t used to kick the loop out of uv__io_poll when JS schedules a
  // nextTick (lib/process.js requestTick). Its callback is a no-op: the wake
  // itself is the point — the loop then runs its checkpoint.
  uv_async_t tick_kick_ = {};

  // setImmediate queue. A single uv_check_t drives all of them: each immediate
  // is enqueued with a unique id; the check callback drains the queue.
  // The kick timer is a 0ms one-shot started alongside the check handle so
  // libuv's uv__io_poll does not block forever when only a check is pending.
  uv_check_t check_handle_;
  uv_idle_t idle_handle_;
  bool idle_active_ = false;
  uv_timer_t kick_timer_;
  bool check_armed_ = false;

  void DrainImmediateTurn();

#if defined(CORK_ENABLE_RUST)
  CorkRustImmediateQueue* rust_immediates_ = nullptr;
#else
  struct ImmediateEntry {
    uint64_t id;
    Callback cb;
  };
  std::vector<ImmediateEntry> immediates_;
  std::vector<ImmediateEntry> current_turn_;
  uint64_t next_immediate_id_ = 1;
  bool defer_checkpoint_once_ = false;
#endif

  MicrotaskDrainHook drain_hook_ = nullptr;
  void* drain_ctx_ = nullptr;

  // Set by the run loop when beforeExit returns false (keep looping).
  bool loop_should_continue_ = true;
};

}  // namespace cork