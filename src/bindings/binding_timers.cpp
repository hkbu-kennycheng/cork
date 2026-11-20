// Cork — internalBinding('timers'). See lib/timers.js for the JS contract:
//
//   setTimeout(fn, ms, args) -> id, clearTimeout(id),
//   setInterval(fn, ms, args) -> id, clearInterval(id),
//   setImmediate(fn, args) -> id, clearImmediate(id),
//   refTimer(id), unrefTimer(id), refreshTimer(id),
//   activeCount(), queueMicrotask(fn)
//
// Architecture: the binding keeps the JS callback + repeat flag per id and a
// libuv timer handle. The engine bootstrap registers a firer (SetTimerFirer)
// that runs the JS callback with the live ExecState when uv fires the timer;
// DrainTimers() is the loop-side entry point. This keeps all JSC execution on
// the embedder's stack (no ExecState is invented inside uv callbacks).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/VM.h>

#include <cstdint>
#include <unordered_map>
#include <vector>

namespace cork {
namespace bindings {
namespace {

using JSC::CallFrameTrampoline;
using JSC::ConstructMode;
using JSC::EncodedJSValue;
using JSC::ExecState;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::VM;

struct Timer {
  uv_timer_t handle;
  std::vector<JSC::Strong<JSC::JSValue>> callback_and_args;  // [cb, ...args]
  bool repeat = false;
  bool active = true;
  int64_t id = 0;
  bool due = false;  // set by the uv callback; drained by DrainTimers
};

std::unordered_map<int64_t, Timer*> g_timers;
int64_t g_next_id = 1;

// Engine bridge: called from DrainTimers with a live ExecState to run the
// callback. Registered by the bootstrap; nil before that (loop inert).
using TimerFirer = void (*)(int64_t id, ExecState* exec);
TimerFirer g_firer = nullptr;

void UvTimerCb(uv_timer_t* handle) {
  auto* t = reinterpret_cast<Timer*>(handle->data);
  if (!t || !t->active) return;
  t->due = true;
  if (!t->repeat) {
    // One-shot: disarm the handle; the map entry (and handle memory) is
    // released by DrainTimers/StopTimer.
    uv_timer_stop(handle);
  }
}

int64_t AddTimer(ExecState* exec, bool repeat) {
  int64_t id = g_next_id++;
  Timer* t = new Timer;
  t->id = id;
  t->repeat = repeat;
  uv_timer_init(event_loop(), &t->handle);
  t->handle.data = t;
  // Store [callback, ...args] (arg(0)=fn, arg(2)=args array).
  t->callback_and_args.emplace_back(exec->vm(), exec->argument(0));
  JSValue args = exec->argument(2);
  if (args.isObject()) {
    JSObject* arr = jsCast<JSObject*>(args);
    uint32_t n = arr->getArrayLength();
    for (uint32_t i = 0; i < n; ++i) {
      t->callback_and_args.emplace_back(exec->vm(), arr->getIndexProperty(exec, i));
    }
  }
  g_timers.emplace(id, t);
  return id;
}

void StopTimer(int64_t id) {
  auto it = g_timers.find(id);
  if (it == g_timers.end()) return;
  Timer* t = it->second;
  if (t->active) {
    t->active = false;
    uv_close(reinterpret_cast<uv_handle_t*>(&t->handle), [](uv_handle_t* h) {
      auto* self = reinterpret_cast<Timer*>(h->data);
      delete self;
    });
  }
  g_timers.erase(it);
}

EncodedJSValue js_setTimeout(ExecState* exec) {
  int64_t id = AddTimer(exec, /*repeat=*/false);
  Timer* t = g_timers[id];
  double ms = exec->argument(1).toNumber(exec);
  if (ms < 0) ms = 0;
  uv_timer_start(&t->handle, UvTimerCb, static_cast<uint64_t>(ms), 0);
  return JSValue::encode(NewNumber(exec->vm(), static_cast<double>(id)));
}

EncodedJSValue js_clearTimeout(ExecState* exec) {
  double id_q = exec->argument(0).toNumber(exec);
  StopTimer(static_cast<int64_t>(id_q));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_setInterval(ExecState* exec) {
  int64_t id = AddTimer(exec, /*repeat=*/true);
  Timer* t = g_timers[id];
  double ms = exec->argument(1).toNumber(exec);
  if (ms <= 0) ms = 1;
  uv_timer_start(&t->handle, UvTimerCb, static_cast<uint64_t>(ms),
                 static_cast<uint64_t>(ms));
  return JSValue::encode(NewNumber(exec->vm(), static_cast<double>(id)));
}

EncodedJSValue js_clearInterval(ExecState* exec) { return js_clearTimeout(exec); }

EncodedJSValue js_setImmediate(ExecState* exec) {
  int64_t id = AddTimer(exec, /*repeat=*/false);
  Timer* t = g_timers[id];
  uv_timer_start(&t->handle, UvTimerCb, 0, 0);
  return JSValue::encode(NewNumber(exec->vm(), static_cast<double>(id)));
}

EncodedJSValue js_clearImmediate(ExecState* exec) { return js_clearTimeout(exec); }

EncodedJSValue js_refTimer(ExecState* exec) {
  double id_q = exec->argument(0).toNumber(exec);
  auto it = g_timers.find(static_cast<int64_t>(id_q));
  if (it != g_timers.end())
    uv_ref(reinterpret_cast<uv_handle_t*>(&it->second->handle));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unrefTimer(ExecState* exec) {
  double id_q = exec->argument(0).toNumber(exec);
  auto it = g_timers.find(static_cast<int64_t>(id_q));
  if (it != g_timers.end())
    uv_unref(reinterpret_cast<uv_handle_t*>(&it->second->handle));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_refreshTimer(ExecState* exec) {
  double id_q = exec->argument(0).toNumber(exec);
  auto it = g_timers.find(static_cast<int64_t>(id_q));
  if (it != g_timers.end()) uv_timer_again(&it->second->handle);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_activeCount(ExecState* exec) {
  size_t n = 0;
  for (const auto& [id, t] : g_timers) {
    (void)id;
    if (t->active) ++n;
  }
  return JSValue::encode(NewNumber(exec->vm(), static_cast<double>(n)));
}

EncodedJSValue js_queueMicrotask(ExecState* exec) {
  // lib/timers.js wraps the callback (try/catch -> _fatalException); invoking
  // it directly runs it as a microtask (JSC drains microtasks at the end of
  // the current execution).
  JSValue callback = exec->argument(0);
  CallData call_data;
  if (getCallData(callback, call_data) == CallType::None) {
    return JSValue::encode(jsUndefined());
  }
  MarkedArgumentBuffer argv;
  auto scope = DECLARE_THROW_SCOPE(exec->vm());
  CallFrameTrampoline frame(exec);
  call(exec, callback, call_data, &argv);
  clearException(&scope);
  return JSValue::encode(jsUndefined());
}

JSValueRef ProvideTimers(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  CallFrameTrampoline frame(global);
  ExecState* exec = &frame;
  VM& vm = global->vm();
  JSObject* binding =
      jsCast<JSObject*>(JSC::constructWithoutArguments(exec, global->objectStructure(),
                                                       ConstructMode::NonCustom));

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(exec, binding, prop,
                JSFunction::create(vm, global, 0, prop, fn));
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
  add("activeCount", js_activeCount);
  add("queueMicrotask", js_queueMicrotask);

  return JSValue::encode(binding);
}

const BindingRegistrar kTimersRegistrar("timers", ProvideTimers);

}  // namespace
}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC