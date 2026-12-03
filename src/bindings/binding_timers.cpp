// Cork — internalBinding('timers'). See lib/timers.js for the JS contract:
//
//   setTimeout(fn, ms, args) -> id, clearTimeout(id),
//   setInterval(fn, ms, args) -> id, clearInterval(id),
//   setImmediate(fn, args) -> id, clearImmediate(id),
//   refTimer(id), unrefTimer(id), refreshTimer(id),
//   activeCount(), queueMicrotask(fn)
//
// Architecture: the binding keeps the JS callback + repeat flag per id and a
// libuv timer handle.  The libuv uv_timer_t callback (UvTimerCb) only flags the
// timer as "due"; DrainTimers() (called from the engine's loop tick hook with
// the JSC lock held) is the sole entry point that fires the JS callbacks on the
// embedder's stack.  No JSC execution happens inside a uv callback.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"

#include "loop/event_loop.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/VM.h>

#include <algorithm>
#include <cstdint>
#include <memory>
#include <unordered_map>
#include <vector>

#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

namespace cork {
namespace bindings {

// ---------------------------------------------------------------------------
// Timer state (file-scope so DrainTimers can reach it from outside the
// anonymous namespace).
// ---------------------------------------------------------------------------

struct Timer {
  uv_timer_t handle;
  std::vector<JSC::Strong<JSC::Unknown>> callback_and_args;  // [cb, ...args]
  int64_t id = 0;
#if !defined(CORK_ENABLE_RUST)
  bool repeat = false;
  bool active = true;
  bool due = false;  // set by the uv callback; cleared by DrainTimers
  bool refreshed_in_cb = false;
  uint64_t deadline_ms = 0;  // uv_now() ms when the timer was started + delay
  uint64_t created_turn = 0;  // loop drain epoch when armed/refreshed
#endif
};

#if !defined(CORK_ENABLE_RUST)
thread_local std::unordered_map<int64_t, Timer*> g_timers;
thread_local int64_t g_next_id = 1;
thread_local uint64_t g_drain_turn = 1;

// setImmediate id -> EventLoop immediate id (set by js_setImmediate so
// clearImmediate can cancel the pending EventLoop entry by its id).
thread_local std::unordered_map<int64_t, uint64_t> g_immediate_loop_ids;
#endif

// ---------------------------------------------------------------------------
// DrainTimers: fires due timer callbacks on the embedder stack.  The caller
// (CorkVM's loop tick hook) must hold the JSC lock.  One-shot timers are closed
// and erased from g_timers BEFORE the JS callback runs, so a re-entrant
// clearTimeout/setTimeout from inside the callback is safe.
//
// A timer is "due" when its uv timer callback (UvTimerCb) has fired, which
// libuv only does once the real-time deadline has elapsed. Node enforces a
// 1ms floor on setTimeout delays (lib/internal/timers.js), so a 0ms timer
// scheduled from top-level JS is never due during the first loop iteration —
// the check phase (setImmediate) drains first, matching Node's observed
// `imm, timer` ordering for top-level registrations.
//
// Re-entrancy guard: a timer callback may re-enter the loop (e.g. via a
// nested CorkVM::Run), which would re-invoke this function while the outer
// drain is mid-iteration. The static flag makes nested drains no-ops; the
// outer drain continues with a fresh snapshot.
// ---------------------------------------------------------------------------
#if defined(CORK_ENABLE_RUST)

void UvTimerCb(uv_timer_t* handle) {
  auto* t = static_cast<Timer*>(handle->data);
  if (!t) return;
  if (cork_rust_timers_mark_due(t->id)) {
    uv_timer_stop(handle);
  }
}

void DrainTimers(JSC::JSGlobalObject* global, uint64_t iter_start_ms) {
  CorkRustTimerDrainPlan plan{};
  const uint64_t now = event_loop() ? uv_now(event_loop()) : 0;
  cork_rust_timers_begin_drain(iter_start_ms, now, &plan);
  if (!plan.entered) return;

  struct Guard {
    CorkRustTimerDrainPlan* p;
    bool advance;
    ~Guard() {
      cork_rust_timers_drain_plan_free(p);
      cork_rust_timers_end_drain(advance ? 1 : 0);
    }
  } guard{&plan, iter_start_ms != UINT64_MAX};

  for (size_t i = 0; i < plan.num_rearms; ++i) {
    auto* t = static_cast<Timer*>(plan.rearms[i].handle_ptr);
    if (t) {
      uv_timer_start(&t->handle, UvTimerCb, plan.rearms[i].remaining_ms, 0);
    }
  }

  JSC::VM& vm = global->vm();
  for (size_t i = 0; i < plan.num_ready; ++i) {
    const int64_t tid = plan.ready_ids[i];
    auto* t = static_cast<Timer*>(cork_rust_timers_prepare_fire(tid));
    if (!t) continue;

    JSC::MarkedArgumentBuffer argv;
    for (size_t j = 1; j < t->callback_and_args.size(); ++j)
      argv.append(t->callback_and_args[j].get());
    JSC::JSValue callback = t->callback_and_args[0].get();

    JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
    JSC::CallData call_data = JSC::getCallData(callback);
    if (call_data.type != JSC::CallData::Type::None) {
      JSC::ArgList args(argv);
      JSC::call(global, callback, call_data, JSC::jsUndefined(), args);
    }
    if (scope.exception()) (void)scope.tryClearException();

    if (auto* to_close = static_cast<Timer*>(cork_rust_timers_finish_fire(tid))) {
      uv_close(reinterpret_cast<uv_handle_t*>(&to_close->handle),
               [](uv_handle_t* h) { delete static_cast<Timer*>(h->data); });
    }
  }
}

#else

thread_local bool g_draining_timers = false;

// uv timer callback: flags the timer "due" for DrainTimers. Defined above
// DrainTimers because DrainTimers re-arms gate-skipped one-shot timers.
void UvTimerCb(uv_timer_t* handle) {
  auto* t = static_cast<Timer*>(handle->data);
  if (!t || !t->active) return;
  t->due = true;
  if (!t->repeat) {
    // One-shot: stop the uv timer; DrainTimers will close+delete the handle.
    uv_timer_stop(handle);
  }
}

void DrainTimers(JSC::JSGlobalObject* global, uint64_t iter_start_ms) {
  if (g_draining_timers) return;
  g_draining_timers = true;
  struct Guard {
    bool advance;
    ~Guard() {
      g_draining_timers = false;
      if (advance) ++g_drain_turn;
    }
  } guard{iter_start_ms != UINT64_MAX};

  // Snapshot due timer IDs so that clearTimeout / clearInterval inside a
  // callback (which erases from g_timers) does not invalidate our iterator.
  // A timer only fires when its deadline is at or before the loop-iteration
  // start time: a timer scheduled from top-level JS (deadline = now + 1ms)
  // must NOT fire in the iteration that registered it — that is what keeps
  // the check phase (setImmediate) of that iteration ahead of the timers
  // phase of the next, matching Node's `setImmediate`-before-`setTimeout(fn,0)
  // ordering. (uv_run's poll blocks until the 1ms deadline elapses, so the
  // uv callback's due flag alone would fire it in the registering iteration.)
  std::vector<Timer*> due;
  due.reserve(g_timers.size());
  for (const auto& [id, t] : g_timers) {
    (void)id;
    if (!t->active || !t->due) continue;
    const bool past_create_turn =
        (iter_start_ms == UINT64_MAX || t->repeat || t->created_turn < g_drain_turn);
    if (past_create_turn && t->deadline_ms <= iter_start_ms) {
      due.push_back(t);
    } else if (!t->repeat) {
      // The uv timer fired during this iteration's io_poll (deadline elapsed),
      // but the Node ordering gate (deadline <= iteration start) defers the JS
      // callback to the next iteration. The one-shot uv handle stopped itself
      // in UvTimerCb, so io_poll will not wake for it again: re-arm it to fire
      // at the deadline, guaranteeing the next iteration's timers phase sees it
      // due (iter_start >= deadline). Without this, a timer scheduled from a
      // callback (e.g. socket data -> setTimeout) is lost when a ref'd I/O
      // handle keeps uv_run() blocked in io_poll.
      const uint64_t now = uv_now(t->handle.loop);
      const uint64_t remaining = t->deadline_ms > now ? t->deadline_ms - now : 0;
      t->due = false;
      uv_timer_start(&t->handle, UvTimerCb, remaining, 0);
    }
  }

  // Node fires same-iteration timers in creation order. The unordered_map
  // iteration order above is arbitrary, so sort by (deadline, id): id is a
  // monotonically increasing creation sequence number.
  std::sort(due.begin(), due.end(), [](const Timer* a, const Timer* b) {
    if (a->deadline_ms != b->deadline_ms) return a->deadline_ms < b->deadline_ms;
    return a->id < b->id;
  });

  JSC::VM& vm = global->vm();
  for (Timer* t : due) {
    auto it = g_timers.find(t->id);
    if (it == g_timers.end()) continue;
    if (!t->active) continue;

    // Build the JS argument list from the Strong<> vector: [cb, ...args].
    JSC::MarkedArgumentBuffer argv;
    for (size_t i = 1; i < t->callback_and_args.size(); ++i)
      argv.append(t->callback_and_args[i].get());
    JSC::JSValue callback = t->callback_and_args[0].get();

    const int64_t tid = t->id;
    t->due = false;
    t->refreshed_in_cb = false;

    JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
    JSC::CallData call_data = JSC::getCallData(callback);
    if (call_data.type != JSC::CallData::Type::None) {
      JSC::ArgList args(argv);
      JSC::call(global, callback, call_data, JSC::jsUndefined(), args);
    }
    if (scope.exception()) (void)scope.tryClearException();

    auto it2 = g_timers.find(tid);
    if (it2 != g_timers.end()) {
      Timer* cur = it2->second;
      if (!cur->repeat && !cur->refreshed_in_cb && cur->active) {
        cur->active = false;
        uv_close(reinterpret_cast<uv_handle_t*>(&cur->handle),
                 [](uv_handle_t* h) { delete static_cast<Timer*>(h->data); });
        g_timers.erase(it2);
      }
    }
  }
}
#endif

namespace {

using JSC::EncodedJSValue;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::jsUndefined;
using JSC::VM;

int64_t AddTimer(JSGlobalObject* global, JSC::CallFrame* frame, bool repeat, Timer** out_timer = nullptr) {
#if defined(CORK_ENABLE_RUST)
  int64_t id = cork_rust_timers_alloc_id();
#else
  int64_t id = g_next_id++;
#endif
  Timer* t = new Timer;
  t->id = id;
#if !defined(CORK_ENABLE_RUST)
  t->repeat = repeat;
  t->created_turn = g_drain_turn;
#endif
  uv_timer_init(event_loop(), &t->handle);
  t->handle.data = t;
  // Store [callback, ...args] (arg(0)=fn, arg(2)=args array).
  t->callback_and_args.emplace_back(global->vm(), frame->argument(0));
  JSValue args = frame->argument(2);
  if (args.isObject()) {
    JSObject* arr = JSC::asObject(args);
    uint32_t n = arr->getArrayLength();
    for (uint32_t i = 0; i < n; ++i) {
      JSValue v = arr->getDirectIndex(global, i);
      t->callback_and_args.emplace_back(global->vm(), v ? v : jsUndefined());
    }
  }
#if defined(CORK_ENABLE_RUST)
  cork_rust_timers_register(id, t, repeat ? 1 : 0);
#else
  g_timers.emplace(id, t);
#endif
  if (out_timer) *out_timer = t;
  return id;
}

void StopTimer(int64_t id) {
#if defined(CORK_ENABLE_RUST)
  uint8_t was_active = 0;
  auto* t = static_cast<Timer*>(cork_rust_timers_stop(id, &was_active));
  if (t && was_active) {
    uv_close(reinterpret_cast<uv_handle_t*>(&t->handle), [](uv_handle_t* h) {
      delete static_cast<Timer*>(h->data);
    });
  }
#else
  auto it = g_timers.find(id);
  if (it == g_timers.end()) return;
  Timer* t = it->second;
  if (t->active) {
    t->active = false;
    uv_close(reinterpret_cast<uv_handle_t*>(&t->handle), [](uv_handle_t* h) {
      delete static_cast<Timer*>(h->data);
    });
  }
  g_timers.erase(it);
#endif
}

EncodedJSValue js_setTimeout(JSGlobalObject* global, JSC::CallFrame* frame) {
  Timer* t = nullptr;
  int64_t id = AddTimer(global, frame, /*repeat=*/false, &t);
  double ms = frame->argument(1).toNumber(global);
  if (ms < 1) ms = 1;
  uv_update_time(t->handle.loop);
  const uint64_t deadline = uv_now(t->handle.loop) + static_cast<uint64_t>(ms);
#if defined(CORK_ENABLE_RUST)
  cork_rust_timers_set_deadline(id, deadline);
#else
  t->deadline_ms = deadline;
#endif
  uv_timer_start(&t->handle, UvTimerCb, static_cast<uint64_t>(ms), 0);
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(id)));
}

EncodedJSValue js_clearTimeout(JSGlobalObject* global, JSC::CallFrame* frame) {
  double id_q = frame->argument(0).toNumber(global);
  StopTimer(static_cast<int64_t>(id_q));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_setInterval(JSGlobalObject* global, JSC::CallFrame* frame) {
  Timer* t = nullptr;
  int64_t id = AddTimer(global, frame, /*repeat=*/true, &t);
  double ms = frame->argument(1).toNumber(global);
  if (ms <= 0) ms = 1;
  uv_update_time(t->handle.loop);
  uv_timer_start(&t->handle, UvTimerCb, static_cast<uint64_t>(ms),
                 static_cast<uint64_t>(ms));
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(id)));
}

EncodedJSValue js_clearInterval(JSGlobalObject* global, JSC::CallFrame* frame) {
  return js_clearTimeout(global, frame);
}

// setImmediate: enqueued on the EventLoop's immediate queue (the check phase),
// NOT modelled as a 0ms uv timer. This is what makes a 0ms setTimeout fire
// deterministically AFTER setImmediate: Node clamps setTimeout delays < 1ms
// to 1ms (lib/internal/timers.js normalizeToInteger), so a top-level
// setTimeout(fn, 0) is not due during the first loop iteration's timers phase,
// while the check phase of that same iteration drains the immediate queue.
// Verified against Node v24: `setImmediate` + `setTimeout(fn, 0)` from top
// level print "imm" then "timer".
EncodedJSValue js_setImmediate(JSGlobalObject* global, JSC::CallFrame* frame) {
#if defined(CORK_ENABLE_RUST)
  const int64_t id = cork_rust_timers_alloc_id();
#else
  const int64_t id = g_next_id++;
#endif
  JSC::VM& vm = global->vm();

  // Heap-allocated capture (shared_ptr): the EventLoop callback type is
  // std::function<void()>, which requires a copy-constructible callable —
  // JSC::Strong<> is move-only, so it cannot be captured by value.
  struct ImmediateArgs {
    JSC::Strong<JSC::JSGlobalObject> global;
    std::vector<JSC::Strong<JSC::Unknown>> captured;  // [cb, ...args]
  };
  auto args = std::make_shared<ImmediateArgs>();
  // JS calls binding.setImmediate(fn, args) — the args array is argument(1)
  // (the callback is argument(0)).
  args->captured.emplace_back(vm, frame->argument(0));
  JSValue args_array = frame->argument(1);
  if (args_array.isObject()) {
    JSObject* arr = JSC::asObject(args_array);
    const uint32_t n = arr->getArrayLength();
    for (uint32_t i = 0; i < n; ++i) {
      JSValue v = arr->getDirectIndex(global, i);
      args->captured.emplace_back(vm, v ? v : jsUndefined());
    }
  }
  args->global = JSC::Strong<JSC::JSGlobalObject>(vm, global);

  EventLoop* loop = static_cast<EventLoop*>(uv_loop_get_data(event_loop()));
  if (loop) {
    const uint64_t loop_id = loop->SetImmediate([args]() {
      // The check phase runs without the JSC lock; acquire it here.
      JSC::JSGlobalObject* global_obj = args->global.get();
      JSC::VM& vm2 = global_obj->vm();
      JSC::JSLockHolder lock(vm2);
      JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm2);
      JSC::JSValue cb = args->captured[0].get();
      JSC::CallData call_data = JSC::getCallData(cb);
      if (call_data.type != JSC::CallData::Type::None) {
        JSC::MarkedArgumentBuffer argv;
        for (size_t i = 1; i < args->captured.size(); ++i)
          argv.append(args->captured[i].get());
        JSC::ArgList args_list(argv);
        JSC::call(global_obj, cb, call_data, JSC::jsUndefined(), args_list);
      }
      if (scope.exception()) scope.tryClearException();
      // Destroy the Strong<>'s under the lock: JSC::Strong's destructor
      // asserts the VM lock is held, and the lambda's captures are destroyed
      // when the EventLoop erases this entry (check phase, no lock).
      args->captured.clear();
      args->global.clear();
    });
    // Map binding id -> EventLoop immediate id so clearImmediate can cancel.
#if defined(CORK_ENABLE_RUST)
    cork_rust_timers_register_immediate(id, loop_id);
#else
    g_immediate_loop_ids[id] = loop_id;
#endif
  }
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(id)));
}

#if defined(CORK_ENABLE_RUST)

EncodedJSValue js_clearImmediate(JSGlobalObject* global, JSC::CallFrame* frame) {
  int64_t id = static_cast<int64_t>(frame->argument(0).toNumber(global));
  uint64_t loop_id = 0;
  if (cork_rust_timers_take_immediate(id, &loop_id)) {
    EventLoop* loop = static_cast<EventLoop*>(uv_loop_get_data(event_loop()));
    if (loop) loop->ClearImmediate(loop_id);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_refTimer(JSGlobalObject* global, JSC::CallFrame* frame) {
  int64_t id = static_cast<int64_t>(frame->argument(0).toNumber(global));
  if (auto* t = static_cast<Timer*>(cork_rust_timers_lookup(id))) {
    uv_ref(reinterpret_cast<uv_handle_t*>(&t->handle));
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unrefTimer(JSGlobalObject* global, JSC::CallFrame* frame) {
  int64_t id = static_cast<int64_t>(frame->argument(0).toNumber(global));
  if (auto* t = static_cast<Timer*>(cork_rust_timers_lookup(id))) {
    uv_unref(reinterpret_cast<uv_handle_t*>(&t->handle));
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_refreshTimer(JSGlobalObject* global, JSC::CallFrame* frame) {
  int64_t id = static_cast<int64_t>(frame->argument(0).toNumber(global));
  if (auto* existing = static_cast<Timer*>(cork_rust_timers_lookup(id))) {
    double ms = frame->argumentCount() > 1 && frame->argument(1).isNumber()
                    ? frame->argument(1).toNumber(global)
                    : 1.0;
    if (ms < 1) ms = 1;
    uv_update_time(existing->handle.loop);
    uint64_t timeout_ms = 0, repeat_ms = 0;
    if (auto* t = static_cast<Timer*>(cork_rust_timers_refresh(
            id, uv_now(existing->handle.loop), static_cast<uint64_t>(ms),
            &timeout_ms, &repeat_ms))) {
      uv_timer_start(&t->handle, UvTimerCb, timeout_ms, repeat_ms);
    }
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_activeCount(JSGlobalObject* global, JSC::CallFrame* /*frame*/) {
  return JSValue::encode(
      NewNumber(global->vm(), static_cast<double>(cork_rust_timers_active_count())));
}

#else

EncodedJSValue js_clearImmediate(JSGlobalObject* global, JSC::CallFrame* frame) {
  double id_q = frame->argument(0).toNumber(global);
  int64_t id = static_cast<int64_t>(id_q);
  auto it = g_immediate_loop_ids.find(id);
  if (it != g_immediate_loop_ids.end()) {
    EventLoop* loop = static_cast<EventLoop*>(uv_loop_get_data(event_loop()));
    if (loop) loop->ClearImmediate(it->second);
    g_immediate_loop_ids.erase(it);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_refTimer(JSGlobalObject* global, JSC::CallFrame* frame) {
  double id_q = frame->argument(0).toNumber(global);
  auto it = g_timers.find(static_cast<int64_t>(id_q));
  if (it != g_timers.end())
    uv_ref(reinterpret_cast<uv_handle_t*>(&it->second->handle));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unrefTimer(JSGlobalObject* global, JSC::CallFrame* frame) {
  double id_q = frame->argument(0).toNumber(global);
  auto it = g_timers.find(static_cast<int64_t>(id_q));
  if (it != g_timers.end())
    uv_unref(reinterpret_cast<uv_handle_t*>(&it->second->handle));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_refreshTimer(JSGlobalObject* global, JSC::CallFrame* frame) {
  double id_q = frame->argument(0).toNumber(global);
  auto it = g_timers.find(static_cast<int64_t>(id_q));
  if (it != g_timers.end()) {
    Timer* t = it->second;
    double ms = frame->argumentCount() > 1 && frame->argument(1).isNumber()
                    ? frame->argument(1).toNumber(global)
                    : 1.0;
    if (ms < 1) ms = 1;
    uv_update_time(t->handle.loop);
    t->due = false;
    t->active = true;
    t->refreshed_in_cb = true;
    t->created_turn = g_drain_turn;
    t->deadline_ms = uv_now(t->handle.loop) + static_cast<uint64_t>(ms);
    uv_timer_start(&t->handle, UvTimerCb, static_cast<uint64_t>(ms),
                   t->repeat ? static_cast<uint64_t>(ms) : 0);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_activeCount(JSGlobalObject* global, JSC::CallFrame* frame) {
  size_t n = 0;
  for (const auto& [id, t] : g_timers) {
    (void)id;
    if (t->active) ++n;
  }
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(n)));
}
#endif

EncodedJSValue js_queueMicrotask(JSGlobalObject* global,
                                   JSC::CallFrame* frame) {
  // lib/timers.js wraps the callback (try/catch -> _fatalException); invoking
  // it directly runs it as a microtask (JSC drains microtasks at the end of
  // the current execution).
  JSValue callback = frame->argument(0);
  JSC::CallData call_data = JSC::getCallData(callback);
  if (call_data.type == JSC::CallData::Type::None) {
    return JSValue::encode(jsUndefined());
  }
  JSC::MarkedArgumentBuffer argv;
  JSC::ArgList args_list(argv);
  auto scope = DECLARE_THROW_SCOPE(global->vm());
  JSC::call(global, callback, call_data, jsUndefined(), args_list);
  if (scope.exception()) scope.tryClearException();
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_deferImmediateCheckpoint(JSGlobalObject* global,
                                           JSC::CallFrame*) {
  (void)global;
  if (EventLoop* loop =
          static_cast<EventLoop*>(uv_loop_get_data(event_loop()))) {
    loop->DeferCheckpointOnce();
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue ProvideTimers(JSC::JSGlobalObject* global,
                              const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding =
      JSC::constructEmptyObject(global, global->objectPrototype());

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0,
                                   WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };

  add("setTimeout", js_setTimeout);
  add("clearTimeout", js_clearTimeout);
  add("setInterval", js_setInterval);
  add("clearInterval", js_clearInterval);
  add("setImmediate", js_setImmediate);
  add("clearImmediate", js_clearImmediate);
  add("refTimer", js_refTimer);
  add("unrefTimer", js_unrefTimer);
  add("refreshTimer", js_refreshTimer);
  add("deferImmediateCheckpoint", js_deferImmediateCheckpoint);
  add("activeCount", js_activeCount);
  add("queueMicrotask", js_queueMicrotask);

  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kTimersRegistrar("timers", ProvideTimers);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
