#include "loop/event_loop.hpp"

#include <algorithm>
#include <cstdint>
#include <cstdio>

#include <memory>
#include "cork_rust.h"

namespace cork {

namespace {

void InvokeAndDeleteImmediateCb(void* p) {
  std::unique_ptr<Callback> cb(static_cast<Callback*>(p));
  if (*cb) (*cb)();
}

void DeleteImmediateCb(void* p) {
  delete static_cast<Callback*>(p);
}

void RunCheckpointTrampoline(void* p) {
  static_cast<EventLoop*>(p)->RunCheckpoint();
}

}  // namespace

EventLoop::EventLoop() : timers_(&loop_) {
  rust_immediates_ = cork_rust_immediate_new();
  uv_loop_init(&loop_);
  uv_loop_set_data(&loop_, this);
  // Now that the loop is initialised, bring up the timer wheel's uv_timer_t.
  timers_.Init();
  uv_check_init(&loop_, &check_handle_);
  check_handle_.data = this;
  uv_idle_init(&loop_, &idle_handle_);
  idle_handle_.data = this;
  uv_timer_init(&loop_, &kick_timer_);
  kick_timer_.data = this;
  uv_async_init(&loop_, &tick_kick_, OnTickKick);
  tick_kick_.data = this;
  // Keep the kick handle unref'd: it only wakes uv__io_poll, it must not
  // keep the loop alive on its own (or every run would spin forever).
  uv_unref(reinterpret_cast<uv_handle_t*>(&tick_kick_));
  // The idle handle only exists to keep the loop alive for one extra turn so
  // a setImmediate scheduled from an I/O callback still runs in the same
  // uv_run() invocation. It is unref'd so it doesn't keep the loop alive on
  // its own.
  uv_unref(reinterpret_cast<uv_handle_t*>(&idle_handle_));
}

EventLoop::~EventLoop() {
  // Close TimerWheel before closing the loop: member destructors run after
  // ~EventLoop() finishes, so relying on ~TimerWheel() alone leaves uv_timer_
  // open and makes uv_loop_close(&loop_) fail with UV_EBUSY (leaking
  // loop->watchers and signal watchers under ASan/LSan).
  timers_.Close();
  if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(&check_handle_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&check_handle_), nullptr);
  }
  if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(&idle_handle_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&idle_handle_), nullptr);
  }
  if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(&kick_timer_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&kick_timer_), nullptr);
  }
  if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(&tick_kick_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&tick_kick_), nullptr);
  }
  // Drain close callbacks so uv_loop_close succeeds.
  uv_run(&loop_, UV_RUN_NOWAIT);
  if (uv_loop_close(&loop_) == UV_EBUSY) {
    uv_walk(&loop_, [](uv_handle_t* h, void*) {
      if (!uv_is_closing(h)) uv_close(h, nullptr);
    }, nullptr);
    for (int i = 0; i < 4; ++i) {
      uv_run(&loop_, UV_RUN_NOWAIT);
      if (uv_loop_close(&loop_) != UV_EBUSY) break;
    }
  }
  if (rust_immediates_) {
    cork_rust_immediate_free(rust_immediates_, DeleteImmediateCb);
    rust_immediates_ = nullptr;
  }
}

void EventLoop::OnTickKick(uv_async_t* /*handle*/) {
  // The kick handle exists only to wake libuv out of uv__io_poll when JS
  // schedules a nextTick; the actual draining happens in the loop's
  // per-iteration RunCheckpoint().
}

uint64_t EventLoop::SetImmediate(Callback cb) {
  const uint64_t id = cork_rust_immediate_enqueue(
      rust_immediates_, new Callback(std::move(cb)));
  if (!check_armed_) {
    uv_check_start(&check_handle_, OnCheck);
    uv_timer_start(&kick_timer_, OnKickTimer, 0, 0);
    check_armed_ = true;
  }
  return id;
}

void EventLoop::ClearImmediate(uint64_t id) {
  cork_rust_immediate_clear(rust_immediates_, id, DeleteImmediateCb);
  if (RefedImmediateCount() == 0 && check_armed_) {
    uv_check_stop(&check_handle_);
    uv_timer_stop(&kick_timer_);
    check_armed_ = false;
  }
}

void EventLoop::SetImmediateRef(uint64_t id, bool refed) {
  cork_rust_immediate_set_ref(rust_immediates_, id, refed ? 1 : 0);
  const size_t refed_cnt = RefedImmediateCount();
  if (refed_cnt == 0 && check_armed_) {
    uv_check_stop(&check_handle_);
    uv_timer_stop(&kick_timer_);
    check_armed_ = false;
  } else if (refed_cnt > 0 && !check_armed_) {
    uv_check_start(&check_handle_, OnCheck);
    uv_timer_start(&kick_timer_, OnKickTimer, 0, 0);
    check_armed_ = true;
  }
}

void EventLoop::DeferCheckpointOnce() {
  cork_rust_immediate_defer_checkpoint_once(rust_immediates_);
}

size_t EventLoop::ImmediateCount() const {
  return cork_rust_immediate_size(rust_immediates_);
}

size_t EventLoop::RefedImmediateCount() const {
  return cork_rust_immediate_refed_count(rust_immediates_);
}

void EventLoop::RunCheckpoint() {
  checkpoint_.Drain(drain_hook_, drain_ctx_);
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
  uv_timer_stop(handle);
  // A JS callback enqueued during this turn (e.g. via a libuv-backed handle
  // the loop itself owns, like process.stdout writes) may have armed new
  // immediates after OnCheck already ran; re-arm the check handle so the
  // next loop iteration drains them instead of letting the loop die.
  if (self->RefedImmediateCount() > 0 && !self->check_armed_) {
    uv_check_start(&self->check_handle_, OnCheck);
    uv_timer_start(&self->kick_timer_, OnKickTimer, 0, 0);
    self->check_armed_ = true;
  }
}

void EventLoop::DrainImmediateTurn() {
  cork_rust_immediate_drain_turn(rust_immediates_, InvokeAndDeleteImmediateCb,
                                 RunCheckpointTrampoline, this);
}

void EventLoop::OnCheck(uv_check_t* handle) {
  auto* self = static_cast<EventLoop*>(handle->data);
  // The check handle normally does not run: Run() disarms it before each
  // uv_run and drains the immediates itself. This path is the fallback for
  // an immediate enqueued from inside a uv callback while the check handle
  // was armed (e.g. by SetImmediate called from a poll callback): the
  // check phase runs it in the same uv_run iteration, which matches Node
  // (a setImmediate enqueued from an I/O callback runs in the check phase
  // of the SAME iteration). Timers are drained from Run()'s tick hook
  // before this fallback's caller continues; we only handle immediates.
  uv_check_stop(handle);
  self->check_armed_ = false;
  self->DrainImmediateTurn();
}

int EventLoop::Run() {
  // Re-entrancy guard: a JS callback (e.g. an exit handler) may re-enter the
  // loop via a nested CorkVM::Run; the nested run must be a no-op so the
  // outer loop keeps sole ownership of uv_run.
  if (running_) return exit_code_;
  running_ = true;
  struct Guard {
    bool& flag;
    ~Guard() { flag = false; }
  } guard{running_};

  // Node runs the first nextTick/microtask checkpoint right after the main
  // module's evaluation completes — before the event loop's first iteration
  // enters its phases. Drain once up front so a top-level process.nextTick
  // and Promise microtasks run before any setImmediate/timer.
  RunCheckpoint();

  // If no ref'd libuv handles and no ref'd immediates exist after top-level
  // evaluation (e.g. only `setImmediate(fn).unref()` was scheduled), skip
  // entering the loop and run beforeExit/exit directly (Node semantics).
  if (exit_requested_) {
    exit_emitted_ = true;
    if (callbacks_.exit) callbacks_.exit();
    return exit_code_;
  }
  if (!uv_loop_alive(&loop_) && RefedImmediateCount() == 0) {
    if (!exit_emitted_ && callbacks_.before_exit) {
      const bool keep_going = callbacks_.before_exit();
      RunCheckpoint();
      if (!keep_going || (!uv_loop_alive(&loop_) && RefedImmediateCount() == 0)) {
        if (!exit_emitted_) {
          exit_emitted_ = true;
          if (callbacks_.exit) callbacks_.exit();
        }
        return exit_code_;
      }
    } else {
      if (!exit_emitted_) {
        exit_emitted_ = true;
        if (callbacks_.exit) callbacks_.exit();
      }
      return exit_code_;
    }
  }

  // Main loop. Each iteration:
  //   1. Run one uv loop turn (UV_RUN_ONCE). This fires timers, pending I/O,
  //      idle, and check callbacks. The check handle drains setImmediate
  //      callbacks and disarms itself when the queue is empty.
  //   2. Drain the Node turn queues (nextTick + microtasks) after the turn.
  //   3. If the loop is no longer alive, fire beforeExit (which may schedule
  //      more work) and then exit.
  for (;;) {
    // Node's phase order within one loop iteration is
    // timers -> pending -> poll -> check.
    //
    // Implementation note: uv_run(UV_RUN_ONCE) runs a full iteration
    // including the check phase, so a setImmediate registered before Run
    // would run inside uv_run BEFORE the tick hook drains the timers that
    // became due in the same iteration — inverting Node's timers-first
    // order. We disarm the check handle before each uv_run and drain the
    // immediates ourselves after the timers, reproducing the Node order.
    //
    // Additionally, uv_run(UV_RUN_ONCE) exits after ONE callback when
    // pending callbacks exist. A 0ms timer scheduled from top-level JS is
    // not a libuv timer at all (it lives in the binding's timer wheel); its
    // deadline is checked against the monotonic clock in DrainTimers, and
    // until it is due the loop has nothing to do but wait — which it can
    // only do inside uv_run. uv__io_poll must therefore run before
    // DrainTimers: without this, DrainTimers would see every timer as
    // not-yet-due (spinning at 100% CPU until the deadline passes), or,
    // worse, the loop would see itself as dead (no active handles) and
    // exit before the first deadline. We therefore keep the loop alive
    // with an idle handle (uv_idle_init) so libuv's io_poll has an
    // active handle to wait on; the idle callback itself does nothing —
    // it exists solely to prevent uv_loop_alive() from going false while
    // a pending timer's deadline has not yet elapsed.
    //
    // Note: uv_idle callbacks fire every iteration (idle phase), so the
    // loop spins hot; but libuv still blocks in io_poll between
    // iterations if no other handle is ready — the idle handle only
    // ensures uv_run returns control to Run() so DrainTimers can check
    // the wheel. The idle handle is NOT started here; it is started
    // only when the timer wheel reports pending (Init arm).
    // Pending phase (Node): fire completions whose uv request finished
    // during a previous iteration's poll — fs threadpool completions, child
    // processes. Placed at the top of each iteration so a completion that
    // arrived in iteration N's poll fires AFTER iteration N's immediates
    // (drained at the end of the previous iteration body) and BEFORE
    // iteration N+1's timers (the tick hook below runs DrainTimers) —
    // reproducing Node's `immediate -> fs:cb -> timer:0` order.
    if (callbacks_.pending) {
      callbacks_.pending();
      RunCheckpoint();
    }
    if (check_armed_) {
      uv_check_stop(&check_handle_);
      check_armed_ = false;
    }
    // Capture the loop iteration start time. DrainTimers uses this to decide
    // which wheel timers are "due": a timer whose deadline is after this
    // timestamp was registered or became due DURING this iteration (e.g. a
    // 0ms setTimeout from top-level JS), so it must wait for the NEXT
    // iteration's timers phase — after this iteration's check phase (which
    // drains setImmediate). This is what makes setImmediate deterministically
    // fire before a 0ms setTimeout registered from top-level JS, matching
    // Node's phase order (check phase of iteration N before timers phase of
    // iteration N+1).
    const uint64_t iter_start_ns = uv_now(&loop_);
    uv_run(&loop_, UV_RUN_ONCE);

    // Fire the engine's tick hook: acquires the JSC lock and calls
    // bindings::DrainTimers so that due timer JS callbacks (setTimeout,
    // setInterval) run on the embedder's stack — now BEFORE any immediates,
    // matching Node's timers-then-check order.
    //
    // uv_run(UV_RUN_ONCE) only blocks in io_poll when no handle is ready
    // NOW. With only an armed-but-not-ready check/kick timer and a pending
    // wheel timer (not a libuv timer), uv_run would return immediately
    // (its "would block" exit) — so the loop below would spin. To avoid
    // that we keep an idle handle ACTIVE while the timer wheel has
    // pending timers: libuv's io_poll then has an active handle (the idle
    // handle counts as "work to do") and blocks until the next uv timer
    // expires (the kick timer or a real uv timer), so uv_run returns at
    // the right cadence. OnTickKick/DrainTimers then fire the wheel.
    if (timers_.Size() > 0 && !idle_active_) {
      uv_idle_start(&idle_handle_, OnIdle);
      idle_active_ = true;
    } else if (timers_.Size() == 0 && idle_active_) {
      uv_idle_stop(&idle_handle_);
      idle_active_ = false;
    }
    if (callbacks_.tick) callbacks_.tick(iter_start_ns);

    // Check phase (Node): drain the immediate queue in FIFO order.
    // Immediates that re-enqueue immediates run in the same phase.
    // NOTE: uv_run's own check phase (OnCheck) also drains this queue;
    // with the check handle disarmed before uv_run, OnCheck does not run,
    // so this loop is the only drainer.
    if (check_armed_) {
      uv_check_stop(&check_handle_);
      check_armed_ = false;
    }
    DrainImmediateTurn();
    RunCheckpoint();

    // Liveness is re-checked after every checkpoint: a nextTick/microtask
    // scheduled from an I/O or timer callback (e.g. via uv_async) must
    // re-arm the loop for another iteration, or its callback never runs.
    // An immediate re-enqueued from inside another immediate also needs a
    // re-arm so the NEXT uv_run's check phase... does not exist (disarmed)
    // — the while loop above already drained it. The remaining case: a
    // checkpoint enqueued a new immediate; re-arm so the next iteration's
    // while-loop picks it up (or OnCheck runs it if uv_run gets there
    // first — both paths drain).
    if (RefedImmediateCount() > 0 && !check_armed_) {
      uv_check_start(&check_handle_, OnCheck);
      uv_timer_start(&kick_timer_, OnKickTimer, 0, 0);
      check_armed_ = true;
    }

    // process.exit() breaks out of Run()'s own loop; uv_stop alone would be
    // overridden by the alive-check below when ref'd handles remain open.
    if (exit_requested_) {
      exit_emitted_ = true;
      if (callbacks_.exit) callbacks_.exit();
      break;
    }

    const bool alive = uv_loop_alive(&loop_) || RefedImmediateCount() > 0;
    if (!alive) {
      // The timer wheel holds JS-level timers whose deadlines are checked in
      // DrainTimers against the iteration-start timestamp. A timer whose
      // deadline elapses DURING this final iteration (e.g. a timer scheduled
      // from a timer/immediate callback, or the only timer left after a
      // clearTimeout) gets its due flag set by the uv callback, but the
      // deadline gate (deadline_ms <= iter_start_ms) skips it — and once its
      // uv handle stops, uv_loop_alive() goes false, so the loop would exit
      // and the timer callback would never run. Force a drain with an
      // effectively-infinite iteration timestamp: the due flag alone proves
      // the real-time deadline elapsed (io_poll blocked until then).
      if (callbacks_.tick) {
        callbacks_.tick(UINT64_MAX);
        RunCheckpoint();
      }
      // Fire completions queued by the final iteration's poll (fs threadpool
      // requests) in a final pending phase — Node runs the pending phase of
      // the last iteration BEFORE beforeExit/exit. Without this, a fs
      // callback enqueued during the last uv_run only drains after the JS
      // 'exit' event fires, so common.mustCall's exit-time check reports
      // "Expected exactly 1, actual 0".
      if (callbacks_.pending) {
        callbacks_.pending();
        RunCheckpoint();
      }
      if (uv_loop_alive(&loop_) || RefedImmediateCount() > 0) continue;
    }
    if (!uv_loop_alive(&loop_) && RefedImmediateCount() == 0) {
      // beforeExit: give JS one last chance to schedule work.
      if (!exit_emitted_ && callbacks_.before_exit) {
        const bool keep_going = callbacks_.before_exit();
        RunCheckpoint();
        if (keep_going && (uv_loop_alive(&loop_) || RefedImmediateCount() > 0)) {
          continue;  // new work was scheduled; keep looping
        }
      }
      if (!exit_emitted_) {
        exit_emitted_ = true;
        if (callbacks_.exit) callbacks_.exit();
      }
      break;
    }
  }
  return exit_code_;
}

}  // namespace cork