// Timer wheel backing setTimeout / setInterval.
//
// A single uv_timer_t drives every JS-visible timer. Each timer is a node in a
// min-heap keyed by its (deadline, insertion_order) pair so that ties break in
// FIFO order, matching Node.js. When the uv_timer_t fires we pop every timer
// whose deadline <= now, fire its callback, and — for intervals — reschedule it
// before running the callback so re-entrant enqueue order is preserved.
//
// This file is JSC-free; the engine layer wraps the C++ callbacks in JS
// closures.

#pragma once

#include <uv.h>

#include <cstdint>
#include <functional>
#include <queue>
#include <unordered_map>
#include <vector>

#include "loop/cork_loop_fwd.hpp"

#if defined(CORK_ENABLE_RUST)
extern "C" {
struct CorkRustTimerWheel;
}
#endif

namespace cork {

struct TimerEntry {
  TimerId id;
  uint64_t deadline_ms;  // monotonic uv_now()
  uint64_t interval_ms;  // 0 for one-shot timers
  bool interval;
  Callback callback;
  uint64_t order;  // tie-breaker for identical deadlines
};

// Min-heap comparison: earlier deadline first, then lower order.
struct TimerLater {
  bool operator()(const TimerEntry& a, const TimerEntry& b) const {
    if (a.deadline_ms != b.deadline_ms) return a.deadline_ms > b.deadline_ms;
    return a.order > b.order;
  }
};

class TimerWheel {
 public:
  // Construct with the owning loop. The loop must already be initialised
  // (uv_loop_init) because uv_timer_init registers the handle with it.
  explicit TimerWheel(uv_loop_t* loop);
  ~TimerWheel();

  TimerWheel(const TimerWheel&) = delete;
  TimerWheel& operator=(const TimerWheel&) = delete;

  // Initialise the uv_timer_t handle. Must be called after uv_loop_init.
  // Separate from the ctor so the EventLoop can initialise its loop first.
  void Init();

  // Cancel pending timers and close the underlying uv_timer_t handle.
  // Idempotent; called by EventLoop::~EventLoop before uv_loop_close().
  void Close();

  // setTimeout(cb, delay) -> TimerId. delay is clamped to [0, 2^31-1] to match
  // Node's setTimeout clamping (anything larger becomes 1).
  TimerId SetTimeout(Callback cb, uint64_t delay_ms);

  // setInterval(cb, delay) -> TimerId.
  TimerId SetInterval(Callback cb, uint64_t delay_ms);

  // clearTimeout / clearInterval. Idempotent; returns true if a timer was
  // actually removed.
  bool Clear(TimerId id);

  // Cancel every timer. Used during shutdown.
  void ClearAll();

  // Number of armed timers (one-shot + intervals).
  size_t Size() const;

  // Exposed for tests.
  uint64_t NextDeadlineMs() const;

 private:
  static void OnUvTimer(uv_timer_t* handle);
  void FireDueTimers();

  uv_loop_t* loop_;
  uv_timer_t uv_timer_;
  bool initialised_ = false;
#if defined(CORK_ENABLE_RUST)
  CorkRustTimerWheel* rust_wheel_ = nullptr;
#else
  TimerId next_id_ = 1;
  uint64_t next_order_ = 0;
  std::unordered_map<TimerId, TimerEntry> timers_;
  std::priority_queue<TimerEntry, std::vector<TimerEntry>, TimerLater> heap_;
#endif
  bool started_ = false;
};

}  // namespace cork
