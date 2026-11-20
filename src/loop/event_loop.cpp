#include "loop/event_loop.hpp"

#include <algorithm>
#include <cstdio>

namespace cork {

EventLoop::EventLoop() : timers_(&loop_) {
  uv_loop_init(&loop_);
  // Now that the loop is initialised, bring up the timer wheel's uv_timer_t.
  timers_.Init();
  uv_check_init(&loop_, &check_handle_);
  check_handle_.data = this;
  uv_idle_init(&loop_, &idle_handle_);
  idle_handle_.data = this;
  uv_timer_init(&loop_, &kick_timer_);
  kick_timer_.data = this;
  // The idle handle only exists to keep the loop alive for one extra turn so
  // a setImmediate scheduled from an I/O callback still runs in the same
  // uv_run() invocation. It is unref'd so it doesn't keep the loop alive on
  // its own.
  uv_unref(reinterpret_cast<uv_handle_t*>(&idle_handle_));
}

EventLoop::~EventLoop() {
  // Close all uv handles we own. The TimerWheel destructor closes its timer.
  // The check handle may or may not be active.
  if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(&check_handle_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&check_handle_), nullptr);
  }
  if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(&idle_handle_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&idle_handle_), nullptr);
  }
  if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(&kick_timer_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&kick_timer_), nullptr);
  }
  // Drain close callbacks so uv_loop_close succeeds.
  uv_run(&loop_, UV_RUN_NOWAIT);
  uv_loop_close(&loop_);
}

uint64_t EventLoop::SetImmediate(Callback cb) {
  const uint64_t id = next_immediate_id_++;
  immediates_.push_back(ImmediateEntry{id, std::move(cb)});
  // Arm the check handle so OnCheck drains the immediate queue during the
  // next check phase. The check handle is ref'd (keeps the loop alive) until
  // OnCheck runs; we also need an active handle so libuv's uv__io_poll doesn't
  // block forever waiting for I/O when only a check is pending. libuv's check
  // phase is only entered if there is at least one active handle that fires
  // (timer/idle/poll); we start a 0ms "kick" timer to guarantee the check
  // phase runs on the next iteration.
  if (!check_armed_) {
    uv_check_start(&check_handle_, OnCheck);
    uv_timer_start(&kick_timer_, OnKickTimer, 0, 0);
    check_armed_ = true;
  }
  return id;
}

void EventLoop::ClearImmediate(uint64_t id) {
  immediates_.erase(
      std::remove_if(immediates_.begin(), immediates_.end(),
                     [id](const ImmediateEntry& e) { return e.id == id; }),
      immediates_.end());
}

void EventLoop::RunCheckpoint() {
  checkpoint_.Drain(drain_hook_);
}

void EventLoop::OnIdle(uv_idle_t* /*handle*/) {
  // The idle handle only exists to keep the loop alive for one extra turn so
  // that a setImmediate scheduled from within an I/O callback still runs in
  // the same uv_run() invocation. It does no work itself.
}

void EventLoop::OnKickTimer(uv_timer_t* handle) {
  auto* self = static_cast<EventLoop*>(handle->data);
  // The kick timer exists only to wake libuv out of uv__io_poll so the check
  // phase runs. It fires once; if there are still immediates pending, OnCheck
  // has already drained them by the time we get here.
  (void)self;
  uv_timer_stop(handle);
}

void EventLoop::OnCheck(uv_check_t* handle) {
  auto* self = static_cast<EventLoop*>(handle->data);
  // Run one checkpoint before immediates so that any nextTick enqueued by the
  // just-finished poll callback runs first.
  self->RunCheckpoint();

  // Drain the immediate queue. Immediates that re-enqueue immediates are run
  // in the same check phase, matching Node.
  size_t guard = 0;
  while (!self->immediates_.empty() && guard++ < 1000000) {
    ImmediateEntry entry = std::move(self->immediates_.front());
    self->immediates_.erase(self->immediates_.begin());
    if (entry.cb) entry.cb();
    // After each immediate, drain nextTick + microtasks (Node semantics).
    self->RunCheckpoint();
  }
  // No more immediates: disarm the check handle so it stops keeping the loop
  // alive.
  uv_check_stop(handle);
  self->check_armed_ = false;
}

int EventLoop::Run() {
  // Main loop. Each iteration:
  //   1. Run one uv loop turn (UV_RUN_ONCE). This fires timers, pending I/O,
  //      idle, and check callbacks. The check handle drains setImmediate
  //      callbacks and disarms itself when the queue is empty.
  //   2. Drain the Node turn queues (nextTick + microtasks) after the turn.
  //   3. If the loop is no longer alive, fire beforeExit (which may schedule
  //      more work) and then exit.
  for (;;) {
    uv_run(&loop_, UV_RUN_ONCE);

    // After each loop iteration, drain the Node turn queues. This covers
    // nextTick / microtasks enqueued by timers and poll callbacks.
    RunCheckpoint();

    // If uv_run(UV_RUN_ONCE) returned because the loop was already dead at
    // entry (no handles), uv_run returns immediately without invoking the
    // check handle. We still want to run any queued immediates, so pump
    // UV_RUN_NOWAIT once if there are pending immediates.
    if (!immediates_.empty()) {
      uv_run(&loop_, UV_RUN_NOWAIT);
      RunCheckpoint();
    }

    const bool alive = uv_loop_alive(&loop_) || !immediates_.empty();
    if (!alive) {
      // beforeExit: give JS one last chance to schedule work.
      if (!exit_emitted_ && callbacks_.before_exit) {
        const bool keep_going = callbacks_.before_exit();
        RunCheckpoint();
        if (keep_going && uv_loop_alive(&loop_)) {
          continue;  // new work was scheduled; keep looping
        }
      }
      if (!exit_emitted_) {
        exit_emitted_ = true;
        if (callbacks_.exit) callbacks_.exit();
        RunCheckpoint();
      }
      break;
    }
  }
  return exit_code_;
}

}  // namespace cork