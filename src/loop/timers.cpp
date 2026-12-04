#include "loop/timers.hpp"

#include <algorithm>
#include <cstdio>

#include <memory>
#include "cork_rust.h"

namespace cork {


namespace {

void InvokeAndDeleteCb(void* p) {
  std::unique_ptr<Callback> cb(static_cast<Callback*>(p));
  if (*cb) (*cb)();
}

void DeleteCb(void* p) {
  delete static_cast<Callback*>(p);
}

void* CloneCb(void* p) {
  return new Callback(*static_cast<Callback*>(p));
}

}  // namespace

TimerWheel::TimerWheel(uv_loop_t* loop)
    : loop_(loop), rust_wheel_(cork_rust_timer_wheel_new()) {}

void TimerWheel::Init() {
  if (initialised_) return;
  uv_timer_init(loop_, &uv_timer_);
  uv_timer_.data = this;
  initialised_ = true;
}

TimerWheel::~TimerWheel() {
  Close();
  if (rust_wheel_) {
    cork_rust_timer_wheel_free(rust_wheel_, DeleteCb);
    rust_wheel_ = nullptr;
  }
}

void TimerWheel::Close() {
  ClearAll();
  if (initialised_ && !uv_is_closing(reinterpret_cast<uv_handle_t*>(&uv_timer_))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&uv_timer_), nullptr);
    if (loop_) uv_run(loop_, UV_RUN_NOWAIT);
  }
  initialised_ = false;
  loop_ = nullptr;
}

TimerId TimerWheel::SetTimeout(Callback cb, uint64_t delay_ms) {
  uint64_t delay = 0;
  const TimerId id = cork_rust_timer_wheel_schedule(
      rust_wheel_, uv_now(loop_), delay_ms, /*interval=*/0,
      new Callback(std::move(cb)), &delay);
  if (!started_) {
    uv_timer_start(&uv_timer_, OnUvTimer, delay, 0);
    started_ = true;
  }
  return id;
}

TimerId TimerWheel::SetInterval(Callback cb, uint64_t delay_ms) {
  uint64_t delay = 0;
  const TimerId id = cork_rust_timer_wheel_schedule(
      rust_wheel_, uv_now(loop_), delay_ms, /*interval=*/1,
      new Callback(std::move(cb)), &delay);
  if (!started_) {
    uv_timer_start(&uv_timer_, OnUvTimer, delay, 0);
    started_ = true;
  }
  return id;
}

bool TimerWheel::Clear(TimerId id) {
  return cork_rust_timer_wheel_clear(rust_wheel_, id, DeleteCb) != 0;
}

void TimerWheel::ClearAll() {
  if (rust_wheel_) {
    cork_rust_timer_wheel_clear_all(rust_wheel_, DeleteCb);
  }
  if (started_) {
    uv_timer_stop(&uv_timer_);
    started_ = false;
  }
}

size_t TimerWheel::Size() const {
  return cork_rust_timer_wheel_size(rust_wheel_);
}

uint64_t TimerWheel::NextDeadlineMs() const {
  return cork_rust_timer_wheel_next_deadline_ms(rust_wheel_);
}

void TimerWheel::OnUvTimer(uv_timer_t* handle) {
  auto* self = static_cast<TimerWheel*>(handle->data);
  self->FireDueTimers();
}

void TimerWheel::FireDueTimers() {
  const uint64_t now = uv_now(loop_);
  uint64_t next_delay = 0;
  const uint8_t has_next = cork_rust_timer_wheel_fire_due(
      rust_wheel_, now, InvokeAndDeleteCb, CloneCb, &next_delay);
  if (!has_next) {
    started_ = false;
    uv_timer_stop(&uv_timer_);
    return;
  }
  uv_timer_stop(&uv_timer_);
  uv_timer_start(&uv_timer_, OnUvTimer, next_delay, 0);
}


}  // namespace cork
