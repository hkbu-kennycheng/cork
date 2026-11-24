#include "loop/timers.hpp"

#include <algorithm>
#include <cstdio>

namespace cork {
namespace {

// Node's setTimeout clamps delays > 2^31-1 down to 1ms. Reproduce that here
// so JS code sees identical semantics.
constexpr uint64_t kMaxTimeout = 0x7fffffff;  // 2^31 - 1
constexpr uint64_t kMaxInterval = kMaxTimeout;

uint64_t ClampDelay(uint64_t delay) {
  return delay > kMaxTimeout ? 1 : delay;
}

}  // namespace

TimerWheel::TimerWheel(uv_loop_t* loop) : loop_(loop) {
  // uv_timer_init is deferred to Init(); the loop may not be initialised yet
  // at TimerWheel construction time.
}

void TimerWheel::Init() {
  if (initialised_) return;
  uv_timer_init(loop_, &uv_timer_);
  uv_timer_.data = this;
  initialised_ = true;
}

TimerWheel::~TimerWheel() {
  Close();
}

void TimerWheel::Close() {
  ClearAll();
  if (initialised_ && !uv_is_closing(reinterpret_cast<uv_handle_t*>(&uv_timer_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&uv_timer_), nullptr);
    // Run a uv_run(UV_RUN_NOWAIT) so the close callback fires before we leave.
    if (loop_) uv_run(loop_, UV_RUN_NOWAIT);
  }
  initialised_ = false;
  loop_ = nullptr;
}

TimerId TimerWheel::SetTimeout(Callback cb, uint64_t delay_ms) {
  const uint64_t delay = ClampDelay(delay_ms);
  const uint64_t deadline = uv_now(loop_) + delay;
  const TimerId id = next_id_++;
  TimerEntry e{id, deadline, 0, /*interval=*/false, std::move(cb), next_order_++};
  timers_.emplace(id, e);
  heap_.push(e);
  if (!started_) {
    // First timer: arm the shared uv_timer_t to the nearest deadline.
    uv_timer_start(&uv_timer_, OnUvTimer, delay, 0);
    started_ = true;
  }
  return id;
}

TimerId TimerWheel::SetInterval(Callback cb, uint64_t delay_ms) {
  const uint64_t delay = ClampDelay(delay_ms);
  const uint64_t deadline = uv_now(loop_) + delay;
  const TimerId id = next_id_++;
  TimerEntry e{id, deadline, delay, /*interval=*/true, std::move(cb), next_order_++};
  timers_.emplace(id, e);
  heap_.push(e);
  if (!started_) {
    uv_timer_start(&uv_timer_, OnUvTimer, delay, 0);
    started_ = true;
  }
  return id;
}

bool TimerWheel::Clear(TimerId id) {
  auto it = timers_.find(id);
  if (it == timers_.end()) return false;
  // Mark as cancelled without erasing: the heap may still reference it.
  // We use a tombstone entry by zeroing the callback and interval.
  timers_.erase(it);  // erase from lookup map; heap entries become stale.
  // The stale heap entry will be skipped by FireDueTimers because it won't
  // be present in timers_.
  return true;
}

void TimerWheel::ClearAll() {
  timers_.clear();
  // Drain the heap by rebuilding it empty.
  while (!heap_.empty()) heap_.pop();
  if (started_) {
    uv_timer_stop(&uv_timer_);
    started_ = false;
  }
}

uint64_t TimerWheel::NextDeadlineMs() const {
  return heap_.empty() ? 0 : heap_.top().deadline_ms;
}

void TimerWheel::OnUvTimer(uv_timer_t* handle) {
  auto* self = static_cast<TimerWheel*>(handle->data);
  self->FireDueTimers();
}

void TimerWheel::FireDueTimers() {
  const uint64_t now = uv_now(loop_);
  // Pop every timer whose deadline <= now. Pop first so re-entrant Clear()
  // calls (from within a callback) see the timer as already fired.
  while (!heap_.empty() && heap_.top().deadline_ms <= now) {
    TimerEntry top = heap_.top();
    heap_.pop();

    auto it = timers_.find(top.id);
    if (it == timers_.end()) continue;  // cancelled tombstone
    TimerEntry entry = std::move(it->second);
    timers_.erase(it);

    if (entry.interval && entry.interval_ms > 0) {
      // Reschedule before invoking the callback so the callback can Clear()
      // itself and have the reschedule still honoured for future intervals.
      // (If the callback calls Clear(id), the new entry is removed.)
      entry.deadline_ms = now + entry.interval_ms;
      timers_[entry.id] = entry;
      heap_.push(entry);
    }
    if (entry.callback) entry.callback();
  }

  if (heap_.empty()) {
    started_ = false;
    uv_timer_stop(&uv_timer_);
    return;
  }
  // Re-arm for the new nearest deadline.
  uv_timer_stop(&uv_timer_);
  const uint64_t next = heap_.top().deadline_ms;
  const uint64_t delay = next > now ? next - now : 0;
  uv_timer_start(&uv_timer_, OnUvTimer, delay, 0);
}

}  // namespace cork