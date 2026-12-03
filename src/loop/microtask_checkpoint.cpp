#include "loop/microtask_checkpoint.hpp"

#if defined(CORK_ENABLE_RUST)
#include <memory>
#include "cork_rust.h"
#endif

namespace cork {

#if defined(CORK_ENABLE_RUST)

namespace {

void InvokeAndDeleteCb(void* p) {
  std::unique_ptr<Callback> cb(static_cast<Callback*>(p));
  if (*cb) (*cb)();
}

void DeleteCb(void* p) {
  delete static_cast<Callback*>(p);
}

struct TickAdapter {
  MicrotaskCheckpoint::TickCallback fn;
  void* ctx;
};

uint8_t TickTrampoline(void* p) {
  auto* a = static_cast<TickAdapter*>(p);
  return a->fn(a->ctx) ? 1 : 0;
}

struct DrainAdapter {
  MicrotaskDrainHook fn;
  void* ctx;
};

void DrainTrampoline(void* p) {
  auto* a = static_cast<DrainAdapter*>(p);
  (void)a->fn(a->ctx);
}

}  // namespace

MicrotaskCheckpoint::MicrotaskCheckpoint()
    : rust_queue_(cork_rust_microtask_new()) {}

MicrotaskCheckpoint::~MicrotaskCheckpoint() {
  if (rust_queue_) {
    cork_rust_microtask_free(rust_queue_, DeleteCb);
    rust_queue_ = nullptr;
  }
}

void MicrotaskCheckpoint::EnqueueNextTick(Callback cb) {
  cork_rust_microtask_enqueue_next_tick(rust_queue_,
                                        new Callback(std::move(cb)));
}

void MicrotaskCheckpoint::EnqueueMicrotask(Callback cb) {
  cork_rust_microtask_enqueue_microtask(rust_queue_,
                                        new Callback(std::move(cb)));
}

size_t MicrotaskCheckpoint::NextTickSize() const {
  return cork_rust_microtask_next_tick_size(rust_queue_);
}

size_t MicrotaskCheckpoint::MicrotaskSize() const {
  return cork_rust_microtask_microtask_size(rust_queue_);
}

bool MicrotaskCheckpoint::Drain(MicrotaskDrainHook drain_hook, void* ctx) {
  TickAdapter tick_adapter{tick_callback_, tick_ctx_};
  CorkRustTickCheckFn tfn = tick_callback_ ? TickTrampoline : nullptr;
  void* tctx = tick_callback_ ? static_cast<void*>(&tick_adapter) : nullptr;
  DrainAdapter drain_adapter{drain_hook, ctx};
  CorkRustDrainHookFn dfn = drain_hook ? DrainTrampoline : nullptr;
  void* dctx = drain_hook ? static_cast<void*>(&drain_adapter) : nullptr;
  return cork_rust_microtask_drain(rust_queue_, tfn, tctx, dfn, dctx,
                                   InvokeAndDeleteCb) != 0;
}

void MicrotaskCheckpoint::DrainHostOnly() {
  cork_rust_microtask_drain_host_only(rust_queue_, InvokeAndDeleteCb);
}

#else

MicrotaskCheckpoint::MicrotaskCheckpoint() = default;
MicrotaskCheckpoint::~MicrotaskCheckpoint() = default;

void MicrotaskCheckpoint::EnqueueNextTick(Callback cb) {
  next_tick_.push_back(std::move(cb));
}

void MicrotaskCheckpoint::EnqueueMicrotask(Callback cb) {
  microtasks_.push_back(std::move(cb));
}

size_t MicrotaskCheckpoint::NextTickSize() const {
  return next_tick_.size();
}

size_t MicrotaskCheckpoint::MicrotaskSize() const {
  return microtasks_.size();
}

bool MicrotaskCheckpoint::Drain(MicrotaskDrainHook drain_hook, void* ctx) {
  bool ran_any = false;
  auto drain_ticks = [&]() {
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
    if (drain_hook) {
      drain_hook(ctx);
      ran_any = true;
      drain_ticks();
      return;
    }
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
    if (drain_hook) break;
    if (next_tick_.empty() && microtasks_.empty()) break;
  }
  return ran_any;
}

void MicrotaskCheckpoint::DrainHostOnly() {
  for (;;) {
    while (!next_tick_.empty()) {
      Callback cb = std::move(next_tick_.front());
      next_tick_.pop_front();
      if (cb) cb();
    }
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
    if (next_tick_.empty()) break;
  }
}

#endif

}  // namespace cork
