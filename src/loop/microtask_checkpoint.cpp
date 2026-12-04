#include "loop/microtask_checkpoint.hpp"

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


}  // namespace cork
