#include "engine/cork_global_object.hpp"
// Cork — N-API v8 shim over the JavaScriptCore C++ API (x32 ABI).
//
// Implements all N-API v8 symbols declared in js_native_api.h and node_api.h
// and provides Dlopen() for loading .node x32 ELF shared libraries.

#if CORK_ENABLE_JSC

#include "napi/napi_jsc.hpp"
#include "bindings/binding_common.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

#include <JavaScriptCore/ArrayBuffer.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/ConstructData.h>
#include <JavaScriptCore/DateInstance.h>
#include <JavaScriptCore/Error.h>
#include <JavaScriptCore/ErrorInstance.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/Identifier.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSArrayBuffer.h>
#include <JavaScriptCore/JSArrayBufferView.h>
#include <JavaScriptCore/JSBigInt.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSDataView.h>
#include <JavaScriptCore/JSFunction.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/PropertyNameArray.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>
#include <JavaScriptCore/Symbol.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/VM.h>
#include <JavaScriptCore/Weak.h>
#include <JavaScriptCore/WeakHandleOwner.h>
#include <JavaScriptCore/WeakInlines.h>

#include <dlfcn.h>
#include <uv.h>

#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

struct napi_value__ {
  JSC::JSValue value;
  JSC::Strong<JSC::Unknown> strong;
};

struct napi_handle_scope__ {
  std::deque<napi_value__> values;
  bool escapable = false;
  bool escaped = false;
};

struct napi_escapable_handle_scope__ {
  napi_handle_scope__ base;
};

struct napi_ref__ {
  napi_env env = nullptr;
  uint32_t refcount = 0;
  bool is_cell = false;
  bool can_be_weak = true;
  bool always_strong = false;
  JSC::JSValue raw_value;
  JSC::Strong<JSC::Unknown> strong;
  JSC::Weak<JSC::JSCell> weak;
  napi_finalize finalize_cb = nullptr;
  void* finalize_data = nullptr;
  void* finalize_hint = nullptr;
};

struct napi_callback_info__ {
  JSC::JSGlobalObject* global = nullptr;
  JSC::CallFrame* frame = nullptr;
  JSC::JSValue this_val;
  JSC::JSValue new_target;
  void* data = nullptr;
};

struct napi_deferred__ {
  JSC::Strong<JSC::JSPromise> promise;
};

struct napi_async_work__ {
  napi_env env = nullptr;
  uv_work_t req{};
  napi_async_execute_callback execute = nullptr;
  napi_async_complete_callback complete = nullptr;
  void* data = nullptr;
  bool cancelled = false;
};

struct napi_threadsafe_function__ {
  napi_env env = nullptr;
  JSC::Strong<JSC::Unknown> js_func;
  void* context = nullptr;
  napi_threadsafe_function_call_js call_js_cb = nullptr;
  napi_threadsafe_function_finalizer_callback finalizer_cb = nullptr;
  void* thread_finalize_data = nullptr;
#if defined(CORK_ENABLE_RUST)
  CorkRustTsfnQueue* rust_queue = nullptr;
  uv_async_t* async_handle = nullptr;
  ~napi_threadsafe_function__() { cork_rust_napi_tsfn_free(rust_queue); }
#else
  size_t max_queue_size = 0;
  std::atomic<size_t> thread_count{0};
  std::atomic<bool> closing{false};
  std::mutex mu;
  std::deque<void*> queue;
  uv_async_t* async_handle = nullptr;
#endif
};

struct WrapEntry {
  bool is_wrapped = false;
  void* native_object = nullptr;
  napi_finalize finalize_cb = nullptr;
  void* finalize_hint = nullptr;
  napi_ref ref = nullptr;
  bool has_tag = false;
  napi_type_tag tag{};
};

struct FinalizerItem {
  napi_env env = nullptr;
  const JSC::JSCell* cell = nullptr;
  napi_ref owner_ref = nullptr;
  void* data = nullptr;
  napi_finalize cb = nullptr;
  void (*cb_no_env)(void*, void*) = nullptr;
  void* hint = nullptr;
  bool is_wrap = false;
  bool defer_to_tick = false;
  bool fired = false;
  JSC::Weak<JSC::JSCell> weak;
};

struct CallbackEntry {
  napi_callback cb = nullptr;
  void* data = nullptr;
  int32_t api_version = 10;
  int32_t addon_id = 0;
};

struct AddonInstanceData {
  void* data = nullptr;
  napi_finalize finalize_cb = nullptr;
  void* finalize_hint = nullptr;
};

struct napi_async_context__ {
  napi_env env = nullptr;
  int32_t async_id = 0;
  JSC::Weak<JSC::JSCell> weak_resource;
};

struct napi_callback_scope__ {
  napi_env env = nullptr;
  napi_async_context async_ctx = nullptr;
};

struct CleanupHook {
  void (*fun)(void* arg) = nullptr;
  void* arg = nullptr;
};

struct napi_async_cleanup_hook_handle__ {
  napi_env env = nullptr;
  napi_async_cleanup_hook hook = nullptr;
  void* arg = nullptr;
  bool removed = false;
};

struct napi_env__ {
  JSC::JSGlobalObject* global = nullptr;
  uv_loop_s* loop = nullptr;
  std::deque<std::unique_ptr<napi_handle_scope__>> scopes;
  JSC::Strong<JSC::Unknown> pending_exception;
  bool has_pending_exception = false;
  napi_extended_error_info last_error{nullptr, nullptr, 0, napi_ok};
  std::unordered_map<const JSC::JSCell*, WrapEntry> wraps;
  std::unordered_map<const JSC::JSCell*, void*> externals;
  std::unordered_map<int32_t, CallbackEntry> callbacks;
  int32_t next_cb_id = 1;
#if defined(CORK_ENABLE_RUST)
  CorkRustCleanupHooks* cleanup_hooks = cork_rust_napi_cleanup_new();
#else
  std::vector<CleanupHook> cleanup_hooks;
#endif
  std::vector<napi_async_cleanup_hook_handle> async_cleanup_hooks;
  void* instance_data = nullptr;
  napi_finalize instance_data_finalize_cb = nullptr;
  void* instance_data_finalize_hint = nullptr;
  int32_t current_addon_id = 0;
  int32_t next_addon_id = 1;
  std::unordered_map<int32_t, AddonInstanceData> addon_instance_data;
  int32_t js_call_depth = 0;
  bool in_gc_finalizer = false;
  bool gc_drain_timer_active = false;
  std::string current_module_filename;
  int64_t external_memory = 0;
  int32_t module_api_version = 10;
  std::deque<FinalizerItem> finalizers;
  std::vector<FinalizerItem*> pending_finalizers;
  std::vector<FinalizerItem*> deferred_tick_finalizers;

  explicit napi_env__(JSC::JSGlobalObject* g, uv_loop_s* l) : global(g), loop(l) {
    scopes.push_back(std::make_unique<napi_handle_scope__>());
  }
#if defined(CORK_ENABLE_RUST)
  ~napi_env__() { cork_rust_napi_cleanup_free(cleanup_hooks); }
#endif
};

namespace {

thread_local napi_module* g_pending_module = nullptr;
thread_local napi_env g_current_env = nullptr;

class NapiFinalizerWeakOwner final : public JSC::WeakHandleOwner {
 public:
  void finalize(JSC::Handle<JSC::Unknown>, void* context) override {
    auto* item = static_cast<FinalizerItem*>(context);
    if (item && !item->fired && item->env) {
      napi_env env = item->env;
      if (item->cell) {
        env->externals.erase(item->cell);
        if (item->is_wrap) env->wraps.erase(item->cell);
      }
      env->pending_finalizers.push_back(item);
      if (!env->gc_drain_timer_active) {
        uv_loop_s* loop = env->loop ? env->loop : cork::bindings::event_loop();
        if (loop) {
          env->gc_drain_timer_active = true;
          auto* t = new uv_timer_t{};
          t->data = env;
          uv_timer_init(loop, t);
          uv_timer_start(
              t,
              [](uv_timer_t* h) {
                auto* e = static_cast<napi_env>(h->data);
                e->gc_drain_timer_active = false;
                cork::napi_impl::DrainPendingFinalizers(e->global);
                uv_timer_stop(h);
                uv_close(reinterpret_cast<uv_handle_t*>(h), [](uv_handle_t* ch) {
                  delete reinterpret_cast<uv_timer_t*>(ch);
                });
              },
              0, 0);
        }
      }
    }
  }
};

NapiFinalizerWeakOwner g_finalizer_weak_owner;

FinalizerItem* AddCellFinalizer(
    napi_env env, const JSC::JSCell* cell, void* data, napi_finalize cb,
    void* hint, bool is_wrap, bool defer_to_tick = false,
    void (*cb_no_env)(void*, void*) = nullptr, napi_ref owner_ref = nullptr) {
  if (!env || !cell) return nullptr;
  auto& item = env->finalizers.emplace_back();
  item.env = env;
  item.cell = cell;
  item.owner_ref = owner_ref;
  item.data = data;
  item.cb = cb;
  item.cb_no_env = cb_no_env;
  item.hint = hint;
  item.is_wrap = is_wrap;
  item.defer_to_tick = defer_to_tick;
  item.fired = false;
  item.weak = JSC::Weak<JSC::JSCell>(
      const_cast<JSC::JSCell*>(cell), &g_finalizer_weak_owner, &item);
  return &item;
}

void CancelWrapFinalizer(napi_env env, const JSC::JSCell* cell) {
  if (!env || !cell) return;
  for (auto& item : env->finalizers) {
    if (item.cell == cell && item.is_wrap && !item.fired) {
      item.fired = true;
      item.cb = nullptr;
      item.cb_no_env = nullptr;
      item.weak.clear();
    }
  }
}

void CancelRefFinalizer(napi_env env, napi_ref ref) {
  if (!env || !ref) return;
  for (auto& item : env->finalizers) {
    if (item.owner_ref == ref && !item.fired) {
      item.fired = true;
      item.cb = nullptr;
      item.cb_no_env = nullptr;
      item.owner_ref = nullptr;
      item.weak.clear();
    }
  }
}

bool HasExecArgvFlag(napi_env env, const char* flag) {
  if (!env || !env->global) return false;
  JSC::VM& vm = env->global->vm();
  auto scope = DECLARE_CATCH_SCOPE(vm);
  JSC::JSValue pv =
      env->global->get(env->global, JSC::Identifier::fromString(vm, "process"_s));
  if (scope.exception() || !pv.isObject()) {
    (void)scope.tryClearException();
    return false;
  }
  JSC::JSValue ea = pv.getObject()->get(
      env->global, JSC::Identifier::fromString(vm, "execArgv"_s));
  if (scope.exception() || !ea.isObject()) {
    (void)scope.tryClearException();
    return false;
  }
  JSC::JSObject* arr = ea.getObject();
  uint32_t len = arr->get(env->global, JSC::Identifier::fromString(vm, "length"_s))
                     .toUInt32(env->global);
  for (uint32_t i = 0; i < len; ++i) {
    JSC::JSValue v = arr->getIndex(env->global, i);
    if (v.isString() && cork::bindings::ToUtf8(env->global, v) == flag) {
      return true;
    }
  }
  return false;
}

void DispatchUncaughtNapiException(napi_env env) {
  if (!env || !env->has_pending_exception || !env->global) return;
  JSC::JSValue ex = env->pending_exception.get();
  env->pending_exception.clear();
  env->has_pending_exception = false;
  auto* cgo = static_cast<cork::CorkGlobalObject*>(env->global);
  if (!cgo->handleFatalException(ex)) {
    cork::bindings::RequestLoopExit(1);
  }
}

void RunSingleFinalizer(napi_env env, FinalizerItem* item) {
  if (!item) return;
  if (item->cb_no_env) {
    item->cb_no_env(item->data, item->hint);
  } else if (item->cb) {
    env->scopes.push_back(std::make_unique<napi_handle_scope__>());
    bool prev_in_gc = env->in_gc_finalizer;
    env->in_gc_finalizer = !item->defer_to_tick;
    item->cb(env, item->data, item->hint);
    env->in_gc_finalizer = prev_in_gc;
    if (env->scopes.size() > 1) env->scopes.pop_back();
    if (env->has_pending_exception &&
        HasExecArgvFlag(env, "--force-node-api-uncaught-exceptions-policy")) {
      DispatchUncaughtNapiException(env);
    }
  }
}

const char* StatusMessage(napi_status status) {
  switch (status) {
    case napi_ok: return nullptr;
    case napi_invalid_arg: return "Invalid argument";
    case napi_object_expected: return "An object was expected";
    case napi_string_expected: return "A string was expected";
    case napi_name_expected: return "A string or symbol was expected";
    case napi_function_expected: return "A function was expected";
    case napi_number_expected: return "A number was expected";
    case napi_boolean_expected: return "A boolean was expected";
    case napi_array_expected: return "An array was expected";
    case napi_generic_failure: return "Generic failure";
    case napi_pending_exception: return "An exception is pending";
    case napi_cancelled: return "The async work item was cancelled";
    case napi_escape_called_twice: return "napi_escape_handle already called on scope";
    case napi_handle_scope_mismatch: return "Invalid handle scope usage";
    case napi_callback_scope_mismatch: return "Invalid callback scope usage";
    case napi_queue_full: return "Threadsafe function queue is full";
    case napi_closing: return "Threadsafe function is closing";
    case napi_bigint_expected: return "A bigint was expected";
    case napi_date_expected: return "A date was expected";
    case napi_arraybuffer_expected: return "An arraybuffer was expected";
    case napi_detachable_arraybuffer_expected: return "A detachable arraybuffer was expected";
    case napi_would_deadlock: return "Would deadlock";
    case napi_no_external_buffers_allowed: return "External buffers are not allowed";
    case napi_cannot_run_js: return "Cannot run JavaScript";
  }
  return "Unknown N-API error";
}

napi_status SetStatus(napi_env env, napi_status status) {
  if (env) {
    env->last_error.error_code = status;
    env->last_error.error_message = StatusMessage(status);
  }
  return status;
}

napi_value ToHandle(napi_env env, JSC::JSValue val) {
  if (!val) val = JSC::jsUndefined();
  if (env->scopes.empty()) {
    env->scopes.push_back(std::make_unique<napi_handle_scope__>());
  }
  auto& box = env->scopes.back()->values.emplace_back();
  box.value = val;
  if (val.isCell()) {
    box.strong.set(env->global->vm(), val);
  }
  return &box;
}

JSC::JSValue ToJS(napi_value v) {
  return v ? v->value : JSC::jsUndefined();
}

void CaptureJscException(napi_env env, JSC::ThrowScope& scope) {
  if (JSC::Exception* ex = scope.exception()) {
    JSC::JSValue val = ex->value();
    (void)scope.tryClearException();
    env->pending_exception.set(env->global->vm(), val);
    env->has_pending_exception = true;
  }
}

JSC::EncodedJSValue NapiFunctionInvoke(JSC::JSGlobalObject* global,
                                       JSC::CallFrame* frame,
                                       bool is_construct) {
  napi_env env = g_current_env;
  if (!env) return JSC::JSValue::encode(JSC::jsUndefined());
  JSC::VM& vm = global->vm();
  auto throw_scope = DECLARE_THROW_SCOPE(vm);

  JSC::JSObject* callee = frame->jsCallee();
  JSC::JSValue id_val =
      callee->getDirect(vm, JSC::Identifier::fromString(vm, "__cork_napi_cb_id"_s));
  if (!id_val || !id_val.isNumber()) {
    return JSC::JSValue::encode(JSC::jsUndefined());
  }
  int32_t cb_id = id_val.toInt32(global);
  auto it = env->callbacks.find(cb_id);
  if (it == env->callbacks.end() || !it->second.cb) {
    return JSC::JSValue::encode(JSC::jsUndefined());
  }

  napi_callback cb = it->second.cb;
  void* data = it->second.data;
  int32_t prev_api_ver = env->module_api_version;
  int32_t prev_addon_id = env->current_addon_id;
  env->module_api_version = it->second.api_version;
  env->current_addon_id = it->second.addon_id;
  struct CallDepthGuard {
    napi_env e;
    int32_t pv;
    int32_t pa;
    ~CallDepthGuard() {
      e->js_call_depth--;
      e->module_api_version = pv;
      e->current_addon_id = pa;
    }
  } depth_guard{env, prev_api_ver, prev_addon_id};
  env->js_call_depth++;

  JSC::JSObject* constructed_instance = nullptr;
  JSC::JSValue this_val = frame->thisValue();
  JSC::JSValue new_target = JSC::jsUndefined();
  if (is_construct) {
    new_target = frame->newTarget();
    if (!new_target || new_target.isUndefined()) new_target = callee;
    JSC::JSValue proto = JSC::jsUndefined();
    if (new_target.isObject()) {
      proto = new_target.getObject()->get(
          global, JSC::Identifier::fromString(vm, "prototype"_s));
      if (throw_scope.exception()) (void)throw_scope.tryClearException();
    }
    if (!proto.isObject()) {
      proto = callee->get(global, JSC::Identifier::fromString(vm, "prototype"_s));
      if (throw_scope.exception()) (void)throw_scope.tryClearException();
    }
    constructed_instance = JSC::constructEmptyObject(
        global, proto.isObject() ? proto.getObject() : global->objectPrototype());
    this_val = constructed_instance;
  }

  napi_callback_info__ info;
  info.global = global;
  info.frame = frame;
  info.this_val = this_val;
  info.new_target = new_target;
  info.data = data;

  SetStatus(env, napi_ok);
  env->scopes.push_back(std::make_unique<napi_handle_scope__>());
  napi_value ret = cb(env, &info);

  if (env->has_pending_exception) {
    if (env->scopes.size() > 1) env->scopes.pop_back();
    JSC::JSValue ex = env->pending_exception.get();
    env->pending_exception.clear();
    env->has_pending_exception = false;
    JSC::throwException(global, throw_scope, ex);
    return JSC::JSValue::encode(JSC::jsUndefined());
  }

  JSC::JSValue js_ret = ToJS(ret);
  if (env->scopes.size() > 1) env->scopes.pop_back();
  if (constructed_instance && !js_ret.isObject()) {
    js_ret = constructed_instance;
  }
  for (size_t ai = 0; ai < frame->argumentCount(); ++ai) {
    frame->registers()[JSC::CallFrame::argumentOffset(static_cast<int>(ai))] =
        JSC::JSValue();
  }
  return JSC::JSValue::encode(js_ret);
}

JSC::EncodedJSValue NapiFunctionCallTrampoline(JSC::JSGlobalObject* global,
                                               JSC::CallFrame* frame) {
  return NapiFunctionInvoke(global, frame, false);
}

JSC::EncodedJSValue NapiFunctionConstructTrampoline(JSC::JSGlobalObject* global,
                                                    JSC::CallFrame* frame) {
  return NapiFunctionInvoke(global, frame, true);
}

JSC::EncodedJSValue NapiClassConstructorTrampoline(JSC::JSGlobalObject* global,
                                                   JSC::CallFrame* frame) {
  napi_env env = g_current_env;
  if (!env) return JSC::JSValue::encode(JSC::jsUndefined());
  JSC::VM& vm = global->vm();
  auto throw_scope = DECLARE_THROW_SCOPE(vm);

  JSC::JSObject* callee = frame->jsCallee();
  JSC::JSValue id_val =
      callee->getDirect(vm, JSC::Identifier::fromString(vm, "__cork_napi_cb_id"_s));
  if (!id_val || !id_val.isNumber()) {
    return JSC::JSValue::encode(JSC::jsUndefined());
  }
  int32_t cb_id = id_val.toInt32(global);
  auto it = env->callbacks.find(cb_id);
  if (it == env->callbacks.end() || !it->second.cb) {
    return JSC::JSValue::encode(JSC::jsUndefined());
  }
  int32_t prev_api_ver = env->module_api_version;
  int32_t prev_addon_id = env->current_addon_id;
  env->module_api_version = it->second.api_version;
  env->current_addon_id = it->second.addon_id;
  struct CallDepthGuard {
    napi_env e;
    int32_t pv;
    int32_t pa;
    ~CallDepthGuard() {
      e->js_call_depth--;
      e->module_api_version = pv;
      e->current_addon_id = pa;
    }
  } depth_guard{env, prev_api_ver, prev_addon_id};
  env->js_call_depth++;

  JSC::JSValue new_target = frame->newTarget();
  if (!new_target || new_target.isUndefined()) new_target = callee;
  JSC::JSValue proto = JSC::jsUndefined();
  if (new_target.isObject()) {
    proto = new_target.getObject()->get(
        global, JSC::Identifier::fromString(vm, "prototype"_s));
    if (throw_scope.exception()) (void)throw_scope.tryClearException();
  }
  if (!proto.isObject()) {
    proto = callee->get(global, JSC::Identifier::fromString(vm, "prototype"_s));
    if (throw_scope.exception()) (void)throw_scope.tryClearException();
  }
  JSC::JSObject* instance = JSC::constructEmptyObject(
      global, proto.isObject() ? proto.getObject() : global->objectPrototype());

  napi_callback_info__ info;
  info.global = global;
  info.frame = frame;
  info.this_val = instance;
  info.new_target = new_target;
  info.data = it->second.data;

  SetStatus(env, napi_ok);
  env->scopes.push_back(std::make_unique<napi_handle_scope__>());
  napi_value ret = it->second.cb(env, &info);

  if (env->has_pending_exception) {
    if (env->scopes.size() > 1) env->scopes.pop_back();
    JSC::JSValue ex = env->pending_exception.get();
    env->pending_exception.clear();
    env->has_pending_exception = false;
    JSC::throwException(global, throw_scope, ex);
    return JSC::JSValue::encode(JSC::jsUndefined());
  }

  JSC::JSValue js_ret = ret ? ToJS(ret) : JSC::JSValue(instance);
  if (env->scopes.size() > 1) env->scopes.pop_back();
  if (!js_ret.isObject()) js_ret = instance;
  for (size_t ai = 0; ai < frame->argumentCount(); ++ai) {
    frame->registers()[JSC::CallFrame::argumentOffset(static_cast<int>(ai))] =
        JSC::JSValue();
  }
  return JSC::JSValue::encode(js_ret);
}

JSC::JSFunction* CreateNapiJSFunction(napi_env env, const char* name,
                                      napi_callback cb, void* data,
                                      bool is_constructor = false) {
  JSC::VM& vm = env->global->vm();
  int32_t id = env->next_cb_id++;
  env->callbacks[id] = {cb, data, env->module_api_version, env->current_addon_id};
  WTF::String wname = WTF::String::fromUTF8(name ? name : "");
  JSC::JSFunction* fn = JSC::JSFunction::create(
      vm, env->global, 0, wname,
      is_constructor ? NapiClassConstructorTrampoline : NapiFunctionCallTrampoline,
      JSC::ImplementationVisibility::Public, JSC::NoIntrinsic,
      is_constructor ? NapiClassConstructorTrampoline : NapiFunctionConstructTrampoline);
  fn->putDirect(vm, JSC::Identifier::fromString(vm, "__cork_napi_cb_id"_s),
                JSC::jsNumber(id));
  if (!is_constructor) {
    JSC::JSObject* proto =
        JSC::constructEmptyObject(env->global, env->global->objectPrototype());
    proto->putDirect(vm, JSC::Identifier::fromString(vm, "constructor"_s), fn,
                     static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
    fn->putDirect(vm, JSC::Identifier::fromString(vm, "prototype"_s), proto,
                  static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
  }
  return fn;
}

}  // namespace

namespace cork {
namespace napi_impl {

napi_env GetDefaultEnv(JSC::JSGlobalObject* global, uv_loop_s* loop) {
  if (!g_current_env && global) {
    g_current_env = new napi_env__(global, loop);
  } else if (g_current_env) {
    if (global) g_current_env->global = global;
    if (loop) g_current_env->loop = loop;
  }
  return g_current_env;
}

bool IsAddonPath(const std::string& path) {
  return path.size() >= 5 && path.compare(path.size() - 5, 5, ".node") == 0;
}

bool Dlopen(JSC::JSGlobalObject* global, uv_loop_s* loop,
            const std::string& filename, JSC::JSValue module_object,
            std::string* error) {
  if (!module_object.isObject()) {
    if (error) *error = "module argument must be an object";
    return false;
  }
  napi_env env = GetDefaultEnv(global, loop);
  {
    std::string url = "file://";
    for (unsigned char c : filename) {
      if (c == '%' || c == '#' || c == '?' || c <= 0x20 || c >= 0x7f) {
        char hex[4];
        std::snprintf(hex, sizeof(hex), "%%%02X", c);
        url += hex;
      } else {
        url.push_back(static_cast<char>(c));
      }
    }
    env->current_module_filename = std::move(url);
  }
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);

  g_pending_module = nullptr;
  void* handle = dlopen(filename.c_str(), RTLD_LAZY | RTLD_LOCAL);
  if (!handle) {
    const char* dl_err = dlerror();
    if (error) *error = dl_err ? dl_err : ("dlopen failed for " + filename);
    return false;
  }

  using RegFn = napi_value (*)(napi_env, napi_value);
  RegFn reg_fn = nullptr;
  env->current_addon_id = env->next_addon_id++;
  env->module_api_version = 10;
  if (g_pending_module && g_pending_module->nm_register_func) {
    if (g_pending_module->nm_version > 0) {
      env->module_api_version = g_pending_module->nm_version;
    }
    reg_fn = g_pending_module->nm_register_func;
    g_pending_module = nullptr;
  } else {
    using GetVerFn = int32_t (*)(void);
    if (void* vsym = dlsym(handle, "node_api_module_get_api_version_v1")) {
      int32_t v = reinterpret_cast<GetVerFn>(vsym)();
      if (v > 0) env->module_api_version = v;
    }
    void* sym = dlsym(handle, "napi_register_module_v1");
    if (sym) reg_fn = reinterpret_cast<RegFn>(sym);
  }

  if (!reg_fn) {
    if (error) *error = "Module has no declared entry point.";
    return false;
  }

  JSC::JSObject* mod_obj = module_object.getObject();
  JSC::JSValue exports_val =
      mod_obj->get(global, JSC::Identifier::fromString(vm, "exports"_s));
  if (scope.exception()) {
    CaptureJscException(env, scope);
  }
  if (!exports_val || !exports_val.isObject()) {
    exports_val = JSC::constructEmptyObject(global, global->objectPrototype());
  }

  env->scopes.push_back(std::make_unique<napi_handle_scope__>());
  napi_value exports_handle = ToHandle(env, exports_val);
  napi_value out_handle = reg_fn(env, exports_handle);
  JSC::JSValue final_exports = out_handle ? ToJS(out_handle) : exports_val;
  if (env->scopes.size() > 1) env->scopes.pop_back();

  if (env->has_pending_exception) {
    JSC::JSValue ex = env->pending_exception.get();
    env->pending_exception.clear();
    env->has_pending_exception = false;
    JSC::throwException(global, scope, ex);
    if (error) *error = "Exception thrown during N-API module initialization";
    return false;
  }

  JSC::PutPropertySlot slot(mod_obj);
  mod_obj->methodTable()->put(mod_obj, global,
                              JSC::Identifier::fromString(vm, "exports"_s),
                              final_exports, slot);
  return true;
}

bool DrainPendingFinalizers(JSC::JSGlobalObject* global) {
  napi_env env = g_current_env;
  if (!env) return false;
  if (global) env->global = global;
  while (!env->pending_finalizers.empty()) {
    auto batch = std::move(env->pending_finalizers);
    env->pending_finalizers.clear();
    for (FinalizerItem* item : batch) {
      if (!item || item->fired) continue;
      item->fired = true;
      item->weak.clear();
      if (item->is_wrap && item->cell) {
        auto wit = env->wraps.find(item->cell);
        if (wit != env->wraps.end()) {
          wit->second.is_wrapped = false;
          wit->second.native_object = nullptr;
          wit->second.finalize_cb = nullptr;
        }
      }
      if (item->defer_to_tick) {
        env->deferred_tick_finalizers.push_back(item);
        uv_loop_s* loop = env->loop ? env->loop : cork::bindings::event_loop();
        if (loop) {
          auto* t = new uv_timer_t{};
          t->data = env;
          uv_timer_init(loop, t);
          uv_timer_start(
              t,
              [](uv_timer_t* h) {
                auto* e = static_cast<napi_env>(h->data);
                auto items = std::move(e->deferred_tick_finalizers);
                e->deferred_tick_finalizers.clear();
                for (FinalizerItem* fi : items) {
                  RunSingleFinalizer(e, fi);
                }
                uv_timer_stop(h);
                uv_close(reinterpret_cast<uv_handle_t*>(h), [](uv_handle_t* ch) {
                  delete reinterpret_cast<uv_timer_t*>(ch);
                });
              },
              0, 0);
        } else {
          RunSingleFinalizer(env, item);
        }
        continue;
      }
      RunSingleFinalizer(env, item);
      if (env->has_pending_exception && env->global) {
        JSC::VM& vm = env->global->vm();
        auto scope = DECLARE_THROW_SCOPE(vm);
        JSC::JSValue ex = env->pending_exception.get();
        env->pending_exception.clear();
        env->has_pending_exception = false;
        JSC::throwException(env->global, scope, ex);
        return true;
      }
    }
  }
  return false;
}

void RunPreExitFinalizers(JSC::JSGlobalObject* global) {
  napi_env env = g_current_env;
  if (!env) return;
  if (global) env->global = global;
  if (env->scopes.size() == 1) {
    env->scopes[0]->values.clear();
  }
  if (env->global) {
    JSC::VM& vm = env->global->vm();
    JSC::sanitizeStackForVM(vm);
    vm.finalizeSynchronousJSExecution();
    vm.heap.collectNow(JSC::Synchronousness::Sync,
                       JSC::GCRequest(JSC::CollectionScope::Full));
  }
  DrainPendingFinalizers(env->global);
  if (!env->deferred_tick_finalizers.empty()) {
    auto items = std::move(env->deferred_tick_finalizers);
    env->deferred_tick_finalizers.clear();
    for (FinalizerItem* fi : items) {
      RunSingleFinalizer(env, fi);
    }
  }
  // Fire any remaining non-wrap (napi_add_finalizer / external) finalizers
  // before process.emit('exit') so common.mustCall() callbacks run in time.
  for (size_t i = 0; i < env->finalizers.size(); ++i) {
    if (!env->finalizers[i].fired && !env->finalizers[i].is_wrap) {
      env->finalizers[i].fired = true;
      env->finalizers[i].weak.clear();
      RunSingleFinalizer(env, &env->finalizers[i]);
    }
  }
}

void CleanupDefaultEnv() {
  napi_env env = g_current_env;
  if (!env) return;

  // 1. Run async cleanup hooks in LIFO order and pump the event loop if they queued handles.
  while (!env->async_cleanup_hooks.empty()) {
    napi_async_cleanup_hook_handle h = env->async_cleanup_hooks.back();
    env->async_cleanup_hooks.pop_back();
    if (h && !h->removed && h->hook) {
      h->hook(h, h->arg);
    }
  }
  if (uv_loop_s* loop = env->loop ? env->loop : cork::bindings::event_loop()) {
    uv_run(loop, UV_RUN_DEFAULT);
  }

  // 2. Run env cleanup hooks in LIFO order (before object wrap finalizers).
#if defined(CORK_ENABLE_RUST)
  void* raw_fun = nullptr;
  void* raw_arg = nullptr;
  while (cork_rust_napi_cleanup_pop_lifo(env->cleanup_hooks, &raw_fun, &raw_arg) != 0) {
    auto fn = reinterpret_cast<void (*)(void*)>(raw_fun);
    if (fn) fn(raw_arg);
  }
#else
  while (!env->cleanup_hooks.empty()) {
    CleanupHook ch = env->cleanup_hooks.back();
    env->cleanup_hooks.pop_back();
    if (ch.fun) ch.fun(ch.arg);
  }
#endif

  // 3. Run any remaining finalizers (including still-reachable wrapped objects).
  if (!env->deferred_tick_finalizers.empty()) {
    auto items = std::move(env->deferred_tick_finalizers);
    env->deferred_tick_finalizers.clear();
    for (FinalizerItem* fi : items) {
      RunSingleFinalizer(env, fi);
    }
  }
  for (size_t i = 0; i < env->finalizers.size(); ++i) {
    if (!env->finalizers[i].fired) {
      env->finalizers[i].fired = true;
      env->finalizers[i].weak.clear();
      RunSingleFinalizer(env, &env->finalizers[i]);
    }
  }
  env->wraps.clear();

  // 4. Run per-addon instance_data finalizers last.
  auto inst_map = std::move(env->addon_instance_data);
  env->addon_instance_data.clear();
  for (auto& kv : inst_map) {
    if (kv.second.finalize_cb) {
      kv.second.finalize_cb(env, kv.second.data, kv.second.finalize_hint);
    }
  }
}

}  // namespace napi_impl
}  // namespace cork

extern "C" {

NAPI_EXTERN napi_status NAPI_CDECL napi_module_register(napi_module* mod) {
  g_pending_module = mod;
  return napi_ok;
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_uv_event_loop(napi_env env,
                                                          uv_loop_t** loop) {
  if (!env || !loop) return SetStatus(env, napi_invalid_arg);
  *loop = env->loop ? env->loop : cork::bindings::event_loop();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL
napi_get_node_version(napi_env env, const napi_node_version** version) {
  if (!env || !version) return SetStatus(env, napi_invalid_arg);
  static const napi_node_version kVer = {22, 11, 0, "node"};
  *version = &kVer;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN uint32_t NAPI_CDECL napi_version(void) { return 10; }

NAPI_EXTERN napi_status NAPI_CDECL napi_get_version(napi_env env,
                                                    uint32_t* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = 10;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL
napi_get_last_error_info(napi_env env, const napi_extended_error_info** result) {
  if (!env || !result) return napi_invalid_arg;
  *result = &env->last_error;
  return napi_ok;
}

// --- Value creation ----------------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_get_undefined(napi_env env,
                                                      napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsUndefined());
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_null(napi_env env,
                                                 napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsNull());
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_global(napi_env env,
                                                   napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, env->global);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_boolean(napi_env env,
                                                    bool value,
                                                    napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsBoolean(value));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_boolean(napi_env env,
                                                       bool value,
                                                       napi_value* result) {
  return napi_get_boolean(env, value, result);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_int32(napi_env env,
                                                     int32_t value,
                                                     napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsNumber(value));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_uint32(napi_env env,
                                                      uint32_t value,
                                                      napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsNumber(value));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_int64(napi_env env,
                                                     int64_t value,
                                                     napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsNumber(static_cast<double>(value)));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_double(napi_env env,
                                                      double value,
                                                      napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsNumber(value));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_bigint_int64(napi_env env,
                                                            int64_t value,
                                                            napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, JSC::JSBigInt::createFrom(env->global, value));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_bigint_uint64(napi_env env,
                                                             uint64_t value,
                                                             napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, JSC::JSBigInt::createFrom(env->global, value));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_bigint_words(
    napi_env env, int sign_bit, size_t word_count, const uint64_t* words,
    napi_value* result) {
  if (!env || !result || !words) return SetStatus(env, napi_invalid_arg);
  if (word_count > static_cast<size_t>(INT32_MAX))
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  if (word_count > (1u << 20)) {
    JSC::JSObject* err =
        JSC::createRangeError(env->global, "Maximum BigInt size exceeded"_s);
    env->pending_exception.set(vm, err);
    env->has_pending_exception = true;
    return SetStatus(env, napi_pending_exception);
  }
  size_t trimmed = word_count;
  while (trimmed > 0 && words[trimmed - 1] == 0) --trimmed;
  if (trimmed == 0) {
    *result = ToHandle(env, JSC::JSBigInt::createFrom(env->global, 0));
    return SetStatus(env, napi_ok);
  }
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSBigInt* bi = nullptr;
  if constexpr (sizeof(JSC::JSBigInt::Digit) == 8) {
    bi = JSC::JSBigInt::createWithLength(env->global, static_cast<unsigned>(trimmed));
    if (scope.exception() || !bi) {
      CaptureJscException(env, scope);
      return SetStatus(env, napi_pending_exception);
    }
    for (size_t i = 0; i < trimmed; ++i) {
      bi->setDigit(static_cast<unsigned>(i),
                   static_cast<JSC::JSBigInt::Digit>(words[i]));
    }
  } else {
    unsigned num_digits = static_cast<unsigned>(trimmed * 2);
    if ((words[trimmed - 1] >> 32) == 0) --num_digits;
    bi = JSC::JSBigInt::createWithLength(env->global, num_digits);
    if (scope.exception() || !bi) {
      CaptureJscException(env, scope);
      return SetStatus(env, napi_pending_exception);
    }
    for (size_t i = 0; i < trimmed; ++i) {
      unsigned d0 = static_cast<unsigned>(i * 2);
      bi->setDigit(d0, static_cast<JSC::JSBigInt::Digit>(words[i] & 0xffffffffULL));
      if (d0 + 1 < num_digits) {
        bi->setDigit(d0 + 1, static_cast<JSC::JSBigInt::Digit>(words[i] >> 32));
      }
    }
  }
  bi->setSign(sign_bit != 0);
  *result = ToHandle(env, bi);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_string_utf8(
    napi_env env, const char* str, size_t length, napi_value* result) {
  if (!env || !result || (!str && length != 0))
    return SetStatus(env, napi_invalid_arg);
  if (length != NAPI_AUTO_LENGTH && length > static_cast<size_t>(INT32_MAX))
    return SetStatus(env, napi_invalid_arg);
  size_t len = (length == NAPI_AUTO_LENGTH) ? (str ? std::strlen(str) : 0) : length;
  JSC::JSLockHolder lock(env->global->vm());
  WTF::String s = WTF::String::fromUTF8(std::span<const char>(str ? str : "", len));
  *result = ToHandle(env, JSC::jsString(env->global->vm(), s));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_string_latin1(
    napi_env env, const char* str, size_t length, napi_value* result) {
  if (!env || !result || (!str && length != 0))
    return SetStatus(env, napi_invalid_arg);
  if (length != NAPI_AUTO_LENGTH && length > static_cast<size_t>(INT32_MAX))
    return SetStatus(env, napi_invalid_arg);
  size_t len = (length == NAPI_AUTO_LENGTH) ? (str ? std::strlen(str) : 0) : length;
  JSC::JSLockHolder lock(env->global->vm());
  WTF::String s(std::span<const Latin1Character>(
      reinterpret_cast<const Latin1Character*>(str ? str : ""), len));
  *result = ToHandle(env, JSC::jsString(env->global->vm(), s));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_string_utf16(
    napi_env env, const char16_t* str, size_t length, napi_value* result) {
  if (!env || !result || (!str && length != 0))
    return SetStatus(env, napi_invalid_arg);
  if (length != NAPI_AUTO_LENGTH && length > static_cast<size_t>(INT32_MAX))
    return SetStatus(env, napi_invalid_arg);
  size_t len = 0;
  if (length == NAPI_AUTO_LENGTH) {
    if (str) {
      while (str[len] != 0) ++len;
    }
  } else {
    len = length;
  }
  JSC::JSLockHolder lock(env->global->vm());
  WTF::String s(std::span<const char16_t>(reinterpret_cast<const char16_t*>(str), len));
  *result = ToHandle(env, JSC::jsString(env->global->vm(), s));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_symbol(napi_env env,
                                                      napi_value description,
                                                      napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue desc = ToJS(description);
  if (desc.isUndefinedOrNull()) {
    *result = ToHandle(env, JSC::Symbol::create(vm));
  } else {
    std::string s = cork::bindings::ToUtf8(env->global, desc);
    *result = ToHandle(env, JSC::Symbol::createWithDescription(vm, WTF::String::fromUTF8(s.c_str())));
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_object(napi_env env,
                                                      napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  if (env->in_gc_finalizer) {
    napi_fatal_error(
        "napi_create_object", NAPI_AUTO_LENGTH,
        "Finalizer is calling a function that may affect GC state.\n"
        "The finalizers are run directly from GC and must not affect GC state.\n"
        "Use `node_api_post_finalizer` from inside of the finalizer to work around this issue.\n"
        "It schedules the call to do the work in a new turn of the event loop.",
        NAPI_AUTO_LENGTH);
  }
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, JSC::constructEmptyObject(env->global, env->global->objectPrototype()));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_object_with_length(
    napi_env env, size_t /*length*/, napi_value* result) {
  return napi_create_object(env, result);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_array(napi_env env,
                                                     napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, JSC::constructEmptyArray(env->global, nullptr, 0));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_array_with_length(
    napi_env env, size_t length, napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, JSC::constructEmptyArray(env->global, nullptr, static_cast<unsigned>(length)));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_date(napi_env env,
                                                    double time,
                                                    napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  *result = ToHandle(env, JSC::DateInstance::create(vm, env->global->dateStructure(), time));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_external(
    napi_env env, void* data, napi_finalize finalize_cb, void* finalize_hint,
    napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSObject* obj = JSC::constructEmptyObject(env->global->vm(), env->global->nullPrototypeObjectStructure());
  env->externals[obj] = data;
  AddCellFinalizer(env, obj, data, finalize_cb, finalize_hint, false);
  *result = ToHandle(env, obj);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_arraybuffer(
    napi_env env, size_t byte_length, void** data, napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  RefPtr<JSC::ArrayBuffer> ab = JSC::ArrayBuffer::tryCreate(byte_length, 1);
  if (!ab) return SetStatus(env, napi_generic_failure);
  std::memset(ab->data(), 0, byte_length);
  if (data) *data = ab->data();
  JSC::JSArrayBuffer* js_ab = JSC::JSArrayBuffer::create(
      vm, env->global->arrayBufferStructure(JSC::ArrayBufferSharingMode::Default),
      WTF::move(ab));
  *result = ToHandle(env, js_ab);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_external_arraybuffer(
    napi_env env, void* external_data, size_t byte_length,
    napi_finalize finalize_cb, void* finalize_hint, napi_value* result) {
  void* dst = nullptr;
  napi_status st = napi_create_arraybuffer(env, byte_length, &dst, result);
  if (st != napi_ok) return st;
  if (external_data && dst && byte_length > 0) {
    std::memcpy(dst, external_data, byte_length);
  }
  if (!external_data && byte_length == 0) {
    napi_detach_arraybuffer(env, *result);
  }
  if (*result && ToJS(*result).isObject()) {
    JSC::VM& vm = env->global->vm();
    ToJS(*result).getObject()->putDirect(
        vm, JSC::Identifier::fromString(vm, "__corkUntransferable"_s),
        JSC::jsBoolean(true),
        static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
  }
  if (finalize_cb && *result) {
    JSC::JSValue v = ToJS(*result);
    if (v.isCell()) {
      AddCellFinalizer(env, v.asCell(), external_data, finalize_cb,
                       finalize_hint, false);
    }
  }
  return SetStatus(env, napi_ok);
}

static JSC::JSValue WrapUint8AsNodeBuffer(napi_env env, JSC::JSValue u8) {
  JSC::VM& vm = env->global->vm();
  JSC::JSValue buf_ctor =
      env->global->get(env->global, JSC::Identifier::fromString(vm, "Buffer"_s));
  if (buf_ctor && buf_ctor.isObject()) {
    JSC::JSValue from_fn = buf_ctor.getObject()->get(
        env->global, JSC::Identifier::fromString(vm, "from"_s));
    if (from_fn && from_fn.isObject()) {
      auto cd = JSC::getCallData(from_fn);
      if (cd.type != JSC::CallData::Type::None) {
        if (JSC::JSArrayBufferView* view = dynamicDowncast<JSC::JSArrayBufferView>(u8)) {
          JSC::MarkedArgumentBuffer args;
          args.append(view->possiblySharedJSBuffer(env->global));
          args.append(JSC::jsNumber(view->byteOffset()));
          args.append(JSC::jsNumber(view->byteLength()));
          JSC::JSValue b = JSC::call(env->global, from_fn, cd, buf_ctor, args);
          if (b && b.isObject()) return b;
        }
      }
    }
  }
  return u8;
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_buffer(napi_env env,
                                                      size_t length,
                                                      void** data,
                                                      napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue u8 = cork::bindings::NewUint8Array(env->global, length);
  uint8_t* ptr = nullptr;
  size_t blen = 0;
  cork::bindings::GetBackingStore(u8, &ptr, &blen);
  if (data) *data = ptr;
  *result = ToHandle(env, WrapUint8AsNodeBuffer(env, u8));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_buffer_copy(
    napi_env env, size_t length, const void* data, void** result_data,
    napi_value* result) {
  void* dst = nullptr;
  napi_status st = napi_create_buffer(env, length, &dst, result);
  if (st != napi_ok) return st;
  if (data && dst && length > 0) std::memcpy(dst, data, length);
  if (result_data) *result_data = dst;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_external_buffer(
    napi_env env, size_t length, void* data, napi_finalize finalize_cb,
    void* finalize_hint, napi_value* result) {
  napi_status st = napi_create_buffer_copy(env, length, data, nullptr, result);
  if (st != napi_ok) return st;
  if (*result && ToJS(*result).isObject()) {
    JSC::VM& vm = env->global->vm();
    ToJS(*result).getObject()->putDirect(
        vm, JSC::Identifier::fromString(vm, "__corkUntransferable"_s),
        JSC::jsBoolean(true),
        static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
  }
  if (finalize_cb && *result) {
    JSC::JSValue v = ToJS(*result);
    if (v.isCell()) {
      AddCellFinalizer(env, v.asCell(), data, finalize_cb, finalize_hint,
                       false, true);
    }
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_typedarray(
    napi_env env, napi_typedarray_type type, size_t length,
    napi_value arraybuffer, size_t byte_offset, napi_value* result) {
  if (!env || !arraybuffer || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSArrayBuffer* js_ab = dynamicDowncast<JSC::JSArrayBuffer>(ToJS(arraybuffer));
  if (!js_ab || !js_ab->impl()) return SetStatus(env, napi_invalid_arg);
  RefPtr<JSC::ArrayBuffer> ab = js_ab->impl();
  JSC::JSObject* view = nullptr;
  switch (type) {
    case napi_int8_array:
      view = JSC::JSInt8Array::create(env->global, env->global->typedArrayStructure(JSC::TypeInt8, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_uint8_array:
      view = JSC::JSUint8Array::create(env->global, env->global->typedArrayStructure(JSC::TypeUint8, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_uint8_clamped_array:
      view = JSC::JSUint8ClampedArray::create(env->global, env->global->typedArrayStructure(JSC::TypeUint8Clamped, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_int16_array:
      view = JSC::JSInt16Array::create(env->global, env->global->typedArrayStructure(JSC::TypeInt16, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_uint16_array:
      view = JSC::JSUint16Array::create(env->global, env->global->typedArrayStructure(JSC::TypeUint16, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_int32_array:
      view = JSC::JSInt32Array::create(env->global, env->global->typedArrayStructure(JSC::TypeInt32, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_uint32_array:
      view = JSC::JSUint32Array::create(env->global, env->global->typedArrayStructure(JSC::TypeUint32, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_float32_array:
      view = JSC::JSFloat32Array::create(env->global, env->global->typedArrayStructure(JSC::TypeFloat32, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_float64_array:
      view = JSC::JSFloat64Array::create(env->global, env->global->typedArrayStructure(JSC::TypeFloat64, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_bigint64_array:
      view = JSC::JSBigInt64Array::create(env->global, env->global->typedArrayStructure(JSC::TypeBigInt64, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_biguint64_array:
      view = JSC::JSBigUint64Array::create(env->global, env->global->typedArrayStructure(JSC::TypeBigUint64, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    case napi_float16_array:
      view = JSC::JSFloat16Array::create(env->global, env->global->typedArrayStructure(JSC::TypeFloat16, ab->isShared()), WTF::move(ab), byte_offset, length);
      break;
    default:
      return SetStatus(env, napi_invalid_arg);
  }
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, view);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_dataview(
    napi_env env, size_t length, napi_value arraybuffer, size_t byte_offset,
    napi_value* result) {
  if (!env || !arraybuffer || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSArrayBuffer* js_ab = dynamicDowncast<JSC::JSArrayBuffer>(ToJS(arraybuffer));
  if (!js_ab || !js_ab->impl()) return SetStatus(env, napi_arraybuffer_expected);
  RefPtr<JSC::ArrayBuffer> ab = js_ab->impl();
  JSC::JSDataView* dv = JSC::JSDataView::create(
      env->global, env->global->typedArrayStructure(JSC::TypeDataView, ab->isShared()),
      WTF::move(ab), byte_offset, length);
  *result = ToHandle(env, dv);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_function(
    napi_env env, const char* utf8name, size_t length, napi_callback cb,
    void* data, napi_value* result) {
  if (!env || !cb || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  std::string name;
  if (utf8name) {
    name = (length == NAPI_AUTO_LENGTH) ? std::string(utf8name)
                                        : std::string(utf8name, length);
  }
  *result = ToHandle(env, CreateNapiJSFunction(env, name.c_str(), cb, data, false));
  return SetStatus(env, napi_ok);
}

}  // extern "C"

extern "C" {

// --- Type checks / coercion --------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_typeof(napi_env env,
                                               napi_value value,
                                               napi_valuetype* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (v.isUndefined()) *result = napi_undefined;
  else if (v.isNull()) *result = napi_null;
  else if (v.isBoolean()) *result = napi_boolean;
  else if (v.isNumber()) *result = napi_number;
  else if (v.isString()) *result = napi_string;
  else if (v.isSymbol()) *result = napi_symbol;
  else if (v.isBigInt()) *result = napi_bigint;
  else if (v.isCell() && env->externals.count(v.asCell())) *result = napi_external;
  else if (v.isCallable()) *result = napi_function;
  else if (v.isObject()) *result = napi_object;
  else *result = napi_undefined;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_coerce_to_bool(napi_env env,
                                                       napi_value value,
                                                       napi_value* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToHandle(env, JSC::jsBoolean(ToJS(value).toBoolean(env->global)));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_coerce_to_number(napi_env env,
                                                         napi_value value,
                                                         napi_value* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  double n = ToJS(value).toNumber(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, JSC::jsNumber(n));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_coerce_to_object(napi_env env,
                                                         napi_value value,
                                                         napi_value* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSObject* obj = ToJS(value).toObject(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, obj);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_coerce_to_string(napi_env env,
                                                         napi_value value,
                                                         napi_value* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSString* s = ToJS(value).toString(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, s);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_array(napi_env env,
                                                 napi_value value,
                                                 bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = JSC::isArray(env->global, ToJS(value));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_arraybuffer(napi_env env,
                                                       napi_value value,
                                                       bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = dynamicDowncast<JSC::JSArrayBuffer>(ToJS(value)) != nullptr;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_buffer(napi_env env,
                                                  napi_value value,
                                                  bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = dynamicDowncast<JSC::JSArrayBufferView>(ToJS(value)) != nullptr;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_dataview(napi_env env,
                                                    napi_value value,
                                                    bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = dynamicDowncast<JSC::JSDataView>(ToJS(value)) != nullptr;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_date(napi_env env,
                                                napi_value value,
                                                bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = dynamicDowncast<JSC::DateInstance>(ToJS(value)) != nullptr;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_error(napi_env env,
                                                 napi_value value,
                                                 bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (dynamicDowncast<JSC::ErrorInstance>(v)) {
    *result = true;
    return SetStatus(env, napi_ok);
  }
  if (v.isObject()) {
    JSC::JSValue err_ctor = env->global->errorConstructor();
    if (err_ctor.isObject()) {
      *result = err_ctor.getObject()->hasInstance(env->global, v);
      return SetStatus(env, napi_ok);
    }
  }
  *result = false;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_function(napi_env env,
                                                    napi_value value,
                                                    bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isCallable();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_number(napi_env env,
                                                  napi_value value,
                                                  bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isNumber();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_object(napi_env env,
                                                  napi_value value,
                                                  bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isObject();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_promise(napi_env env,
                                                   napi_value value,
                                                   bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = dynamicDowncast<JSC::JSPromise>(ToJS(value)) != nullptr;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_string(napi_env env,
                                                  napi_value value,
                                                  bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isString();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_symbol(napi_env env,
                                                  napi_value value,
                                                  bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isSymbol();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_typedarray(napi_env env,
                                                      napi_value value,
                                                      bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  *result = dynamicDowncast<JSC::JSArrayBufferView>(v) != nullptr &&
            dynamicDowncast<JSC::JSDataView>(v) == nullptr;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_bigint(napi_env env,
                                                  napi_value value,
                                                  bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isBigInt();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_boolean(napi_env env,
                                                   napi_value value,
                                                   bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isBoolean();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_undefined(napi_env env,
                                                     napi_value value,
                                                     bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isUndefined();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_null(napi_env env,
                                                napi_value value,
                                                bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  *result = ToJS(value).isNull();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_detached_arraybuffer(
    napi_env env, napi_value value, bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSArrayBuffer* ab = dynamicDowncast<JSC::JSArrayBuffer>(ToJS(value));
  if (!ab || !ab->impl()) {
    *result = false;
    return SetStatus(env, napi_ok);
  }
  *result = ab->impl()->isDetached();
  return SetStatus(env, napi_ok);
}

// --- Value accessors ---------------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_bool(napi_env env,
                                                       napi_value value,
                                                       bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isBoolean()) return SetStatus(env, napi_boolean_expected);
  *result = v.asBoolean();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_double(napi_env env,
                                                         napi_value value,
                                                         double* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isNumber()) return SetStatus(env, napi_number_expected);
  *result = v.asNumber();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_int32(napi_env env,
                                                        napi_value value,
                                                        int32_t* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isNumber()) return SetStatus(env, napi_number_expected);
  *result = v.toInt32(env->global);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_uint32(napi_env env,
                                                         napi_value value,
                                                         uint32_t* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isNumber()) return SetStatus(env, napi_number_expected);
  *result = v.toUInt32(env->global);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_int64(napi_env env,
                                                        napi_value value,
                                                        int64_t* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isNumber()) return SetStatus(env, napi_number_expected);
  double d = v.asNumber();
  if (!std::isfinite(d)) {
    *result = 0;
  } else if (d >= 9223372036854775808.0) {
    *result = INT64_MAX;
  } else if (d < -9223372036854775808.0) {
    *result = INT64_MIN;
  } else {
    *result = static_cast<int64_t>(std::trunc(d));
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_bigint_int64(
    napi_env env, napi_value value, int64_t* result, bool* lossless) {
  if (!env || !value || !result || !lossless)
    return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isBigInt()) return SetStatus(env, napi_bigint_expected);
  int64_t i64 = JSC::JSBigInt::toBigInt64(v);
  *result = i64;
  JSC::JSBigInt* check = JSC::JSBigInt::createFrom(env->global, i64);
  *lossless = JSC::JSBigInt::equals(v.asHeapBigInt(), check);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_bigint_uint64(
    napi_env env, napi_value value, uint64_t* result, bool* lossless) {
  if (!env || !value || !result || !lossless)
    return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isBigInt()) return SetStatus(env, napi_bigint_expected);
  uint64_t u64 = JSC::JSBigInt::toBigUInt64(v);
  *result = u64;
  JSC::JSBigInt* check = JSC::JSBigInt::createFrom(env->global, u64);
  *lossless = JSC::JSBigInt::equals(v.asHeapBigInt(), check);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_bigint_words(
    napi_env env, napi_value value, int* sign_bit, size_t* word_count,
    uint64_t* words) {
  if (!env || !value || !word_count || (words && !sign_bit))
    return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isBigInt()) return SetStatus(env, napi_bigint_expected);
#if USE(BIGINT32)
  if (v.isBigInt32()) {
    int32_t i32 = v.bigInt32AsInt32();
    if (sign_bit) *sign_bit = (i32 < 0) ? 1 : 0;
    if (i32 == 0) {
      *word_count = 0;
      return SetStatus(env, napi_ok);
    }
    if (words && *word_count >= 1) {
      words[0] = (i32 < 0) ? static_cast<uint64_t>(-static_cast<int64_t>(i32))
                           : static_cast<uint64_t>(i32);
    }
    *word_count = 1;
    return SetStatus(env, napi_ok);
  }
#endif
  JSC::JSBigInt* bi = v.asHeapBigInt();
  unsigned dlen = bi->length();
  if (sign_bit) *sign_bit = bi->sign() ? 1 : 0;
  size_t needed = (sizeof(JSC::JSBigInt::Digit) == 8)
                      ? static_cast<size_t>(dlen)
                      : static_cast<size_t>((dlen + 1) / 2);
  if (words) {
    size_t cap = *word_count;
    size_t n = (needed < cap) ? needed : cap;
    for (size_t i = 0; i < n; ++i) {
      if constexpr (sizeof(JSC::JSBigInt::Digit) == 8) {
        words[i] = static_cast<uint64_t>(bi->digit(static_cast<unsigned>(i)));
      } else {
        uint64_t lo = static_cast<uint64_t>(bi->digit(static_cast<unsigned>(i * 2)));
        uint64_t hi = (i * 2 + 1 < dlen)
                          ? static_cast<uint64_t>(bi->digit(static_cast<unsigned>(i * 2 + 1)))
                          : 0ULL;
        words[i] = lo | (hi << 32);
      }
    }
  }
  *word_count = needed;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_external(napi_env env,
                                                           napi_value value,
                                                           void** result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isCell()) return SetStatus(env, napi_invalid_arg);
  auto it = env->externals.find(v.asCell());
  if (it == env->externals.end()) return SetStatus(env, napi_invalid_arg);
  *result = it->second;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_string_utf8(
    napi_env env, napi_value value, char* buf, size_t bufsize, size_t* result) {
  if (!env || !value) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isString()) return SetStatus(env, napi_string_expected);
  std::string utf8 = cork::bindings::ToUtf8(env->global, v);
  if (!buf) {
    if (!result) return SetStatus(env, napi_invalid_arg);
    *result = utf8.size();
    return SetStatus(env, napi_ok);
  }
  if (bufsize == 0) {
    if (result) *result = 0;
    return SetStatus(env, napi_ok);
  }
  size_t copy_len = (utf8.size() < bufsize - 1) ? utf8.size() : (bufsize - 1);
  if (copy_len < utf8.size()) {
    while (copy_len > 0 &&
           (static_cast<uint8_t>(utf8.data()[copy_len]) & 0xC0) == 0x80) {
      --copy_len;
    }
  }
  if (copy_len > 0) std::memcpy(buf, utf8.data(), copy_len);
  buf[copy_len] = '\0';
  if (result) *result = copy_len;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_string_latin1(
    napi_env env, napi_value value, char* buf, size_t bufsize, size_t* result) {
  if (!env || !value) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isString()) return SetStatus(env, napi_string_expected);
  JSC::JSString* js_str = v.toString(env->global);
  WTF::String s = js_str->value(env->global);
  size_t len = s.length();
  if (!buf) {
    if (!result) return SetStatus(env, napi_invalid_arg);
    *result = len;
    return SetStatus(env, napi_ok);
  }
  if (bufsize == 0) {
    if (result) *result = 0;
    return SetStatus(env, napi_ok);
  }
  size_t copy_len = (len < bufsize - 1) ? len : (bufsize - 1);
  for (size_t i = 0; i < copy_len; ++i) {
    buf[i] = static_cast<char>(static_cast<uint8_t>(s[static_cast<unsigned>(i)] & 0xFF));
  }
  buf[copy_len] = '\0';
  if (result) *result = copy_len;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_value_string_utf16(
    napi_env env, napi_value value, char16_t* buf, size_t bufsize,
    size_t* result) {
  if (!env || !value) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isString()) return SetStatus(env, napi_string_expected);
  JSC::JSString* js_str = v.toString(env->global);
  WTF::String s = js_str->value(env->global);
  size_t len = s.length();
  if (!buf) {
    if (!result) return SetStatus(env, napi_invalid_arg);
    *result = len;
    return SetStatus(env, napi_ok);
  }
  if (bufsize == 0) {
    if (result) *result = 0;
    return SetStatus(env, napi_ok);
  }
  size_t copy_len = (len < bufsize - 1) ? len : (bufsize - 1);
  for (size_t i = 0; i < copy_len; ++i) {
    buf[i] = static_cast<uint16_t>(s[static_cast<unsigned>(i)]);
  }
  buf[copy_len] = 0;
  if (result) *result = copy_len;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_array_length(napi_env env,
                                                         napi_value value,
                                                         uint32_t* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!JSC::isArray(env->global, v)) return SetStatus(env, napi_array_expected);
  JSC::JSObject* obj = v.getObject();
  JSC::JSValue len_val =
      obj->get(env->global, JSC::Identifier::fromString(env->global->vm(), "length"_s));
  *result = len_val.toUInt32(env->global);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_arraybuffer_info(
    napi_env env, napi_value arraybuffer, void** data, size_t* byte_length) {
  if (!env || !arraybuffer) return SetStatus(env, napi_invalid_arg);
  JSC::JSArrayBuffer* ab = dynamicDowncast<JSC::JSArrayBuffer>(ToJS(arraybuffer));
  if (!ab || !ab->impl()) return SetStatus(env, napi_invalid_arg);
  if (data) *data = ab->impl()->data();
  if (byte_length) *byte_length = ab->impl()->byteLength();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_buffer_info(napi_env env,
                                                        napi_value value,
                                                        void** data,
                                                        size_t* length) {
  if (!env || !value) return SetStatus(env, napi_invalid_arg);
  uint8_t* ptr = nullptr;
  size_t len = 0;
  if (!cork::bindings::GetBackingStore(ToJS(value), &ptr, &len))
    return SetStatus(env, napi_invalid_arg);
  if (data) *data = ptr;
  if (length) *length = len;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_dataview_info(
    napi_env env, napi_value dataview, size_t* byte_length, void** data,
    napi_value* arraybuffer, size_t* byte_offset) {
  if (!env || !dataview) return SetStatus(env, napi_invalid_arg);
  JSC::JSDataView* dv = dynamicDowncast<JSC::JSDataView>(ToJS(dataview));
  if (!dv) return SetStatus(env, napi_invalid_arg);
  if (byte_length) *byte_length = dv->byteLength();
  if (data) *data = dv->vector();
  if (byte_offset) *byte_offset = dv->byteOffset();
  if (arraybuffer) *arraybuffer = ToHandle(env, dv->possiblySharedJSBuffer(env->global));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_date_value(napi_env env,
                                                       napi_value value,
                                                       double* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::DateInstance* dt = dynamicDowncast<JSC::DateInstance>(ToJS(value));
  if (!dt) return SetStatus(env, napi_date_expected);
  *result = dt->internalNumber();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_typedarray_info(
    napi_env env, napi_value typedarray, napi_typedarray_type* type,
    size_t* length, void** data, napi_value* arraybuffer, size_t* byte_offset) {
  if (!env || !typedarray) return SetStatus(env, napi_invalid_arg);
  JSC::JSArrayBufferView* view =
      dynamicDowncast<JSC::JSArrayBufferView>(ToJS(typedarray));
  if (!view || dynamicDowncast<JSC::JSDataView>(ToJS(typedarray)))
    return SetStatus(env, napi_invalid_arg);
  napi_typedarray_type t = napi_uint8_array;
  size_t elem_size = 1;
  switch (view->type()) {
    case JSC::Int8ArrayType: t = napi_int8_array; elem_size = 1; break;
    case JSC::Uint8ArrayType: t = napi_uint8_array; elem_size = 1; break;
    case JSC::Uint8ClampedArrayType: t = napi_uint8_clamped_array; elem_size = 1; break;
    case JSC::Int16ArrayType: t = napi_int16_array; elem_size = 2; break;
    case JSC::Uint16ArrayType: t = napi_uint16_array; elem_size = 2; break;
    case JSC::Int32ArrayType: t = napi_int32_array; elem_size = 4; break;
    case JSC::Uint32ArrayType: t = napi_uint32_array; elem_size = 4; break;
    case JSC::Float32ArrayType: t = napi_float32_array; elem_size = 4; break;
    case JSC::Float64ArrayType: t = napi_float64_array; elem_size = 8; break;
    case JSC::BigInt64ArrayType: t = napi_bigint64_array; elem_size = 8; break;
    case JSC::BigUint64ArrayType: t = napi_biguint64_array; elem_size = 8; break;
    case JSC::Float16ArrayType: t = napi_float16_array; elem_size = 2; break;
    default: break;
  }
  if (type) *type = t;
  if (length) *length = view->byteLength() / elem_size;
  if (data) *data = view->vector();
  if (byte_offset) *byte_offset = view->byteOffset();
  if (arraybuffer) *arraybuffer = ToHandle(env, view->possiblySharedJSBuffer(env->global));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_detach_arraybuffer(
    napi_env env, napi_value arraybuffer) {
  if (!env || !arraybuffer) return SetStatus(env, napi_invalid_arg);
  JSC::JSArrayBuffer* ab = dynamicDowncast<JSC::JSArrayBuffer>(ToJS(arraybuffer));
  if (!ab || !ab->impl()) return SetStatus(env, napi_arraybuffer_expected);
  JSC::ArrayBufferContents dummy;
  ab->impl()->transferTo(env->global->vm(), dummy);
  return SetStatus(env, napi_ok);
}

// --- Equality / prototypes ---------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_strict_equals(napi_env env,
                                                      napi_value lhs,
                                                      napi_value rhs,
                                                      bool* result) {
  if (!env || !lhs || !rhs || !result) return SetStatus(env, napi_invalid_arg);
  *result = JSC::JSValue::strictEqual(env->global, ToJS(lhs), ToJS(rhs));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_instanceof(napi_env env,
                                                   napi_value object,
                                                   napi_value constructor,
                                                   bool* result) {
  if (!env || !object || !constructor || !result)
    return SetStatus(env, napi_invalid_arg);
  if (env->has_pending_exception)
    return SetStatus(env, napi_pending_exception);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue ctor = ToJS(constructor);
  if (!ctor.isObject()) {
    env->pending_exception.set(
        vm, JSC::createTypeError(env->global,
                                 "Right-hand side of 'instanceof' is not an object"_s));
    env->has_pending_exception = true;
    return SetStatus(env, napi_pending_exception);
  }
  JSC::JSObject* ctor_obj = ctor.getObject();
  JSC::JSValue has_inst =
      ctor_obj->get(env->global, vm.propertyNames->hasInstanceSymbol);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  if (!has_inst.isUndefinedOrNull() || ctor.isCallable()) {
    *result = ctor_obj->hasInstance(env->global, ToJS(object), has_inst);
    if (scope.exception()) {
      CaptureJscException(env, scope);
      return SetStatus(env, napi_pending_exception);
    }
    return SetStatus(env, napi_ok);
  }
  env->pending_exception.set(
      vm, JSC::createTypeError(env->global,
                               "Right-hand side of 'instanceof' is not callable"_s));
  env->has_pending_exception = true;
  return SetStatus(env, napi_pending_exception);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_prototype(napi_env env,
                                                      napi_value object,
                                                      napi_value* result) {
  if (!env || !object || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  *result = ToHandle(env, v.getObject()->getPrototypeDirect());
  return SetStatus(env, napi_ok);
}

}  // extern "C"

extern "C" {

// --- Object property operations ----------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_get_named_property(napi_env env,
                                                           napi_value object,
                                                           const char* utf8name,
                                                           napi_value* result) {
  if (!env || !object || !utf8name || !result)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  JSC::JSValue prop = cork::bindings::GetProperty(env->global, obj, utf8name);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, prop);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_set_named_property(napi_env env,
                                                           napi_value object,
                                                           const char* utf8name,
                                                           napi_value value) {
  if (!env || !object || !utf8name || !value)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  JSC::Identifier ident =
      JSC::Identifier::fromString(vm, WTF::String::fromUTF8(utf8name));
  JSC::PutPropertySlot slot(obj);
  obj->methodTable()->put(obj, env->global, ident, ToJS(value), slot);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_has_named_property(napi_env env,
                                                           napi_value object,
                                                           const char* utf8name,
                                                           bool* result) {
  if (!env || !object || !utf8name || !result)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  JSC::Identifier ident =
      JSC::Identifier::fromString(vm, WTF::String::fromUTF8(utf8name));
  *result = obj->hasProperty(env->global, ident);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_property(napi_env env,
                                                     napi_value object,
                                                     napi_value key,
                                                     napi_value* result) {
  if (!env || !object || !key || !result)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  auto ident = ToJS(key).toPropertyKey(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  JSC::JSValue prop = obj->get(env->global, ident);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, prop);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_set_property(napi_env env,
                                                     napi_value object,
                                                     napi_value key,
                                                     napi_value value) {
  if (!env || !object || !key || !value)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  auto ident = ToJS(key).toPropertyKey(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  JSC::PutPropertySlot slot(obj);
  obj->methodTable()->put(obj, env->global, ident, ToJS(value), slot);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_has_property(napi_env env,
                                                     napi_value object,
                                                     napi_value key,
                                                     bool* result) {
  if (!env || !object || !key || !result)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  auto ident = ToJS(key).toPropertyKey(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = obj->hasProperty(env->global, ident);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_has_own_property(napi_env env,
                                                         napi_value object,
                                                         napi_value key,
                                                         bool* result) {
  if (!env || !object || !key || !result)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue k = ToJS(key);
  if (!k.isString() && !k.isSymbol()) return SetStatus(env, napi_name_expected);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  auto ident = k.toPropertyKey(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = obj->hasOwnProperty(env->global, ident);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_delete_property(napi_env env,
                                                        napi_value object,
                                                        napi_value key,
                                                        bool* result) {
  if (!env || !object || !key) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  auto ident = ToJS(key).toPropertyKey(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  bool ok = obj->deleteProperty(env->global, ident);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  if (result) *result = ok;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_element(napi_env env,
                                                    napi_value object,
                                                    uint32_t index,
                                                    napi_value* result) {
  if (!env || !object || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  JSC::JSValue elem = obj->getIndex(env->global, index);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, elem);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_set_element(napi_env env,
                                                    napi_value object,
                                                    uint32_t index,
                                                    napi_value value) {
  if (!env || !object || !value) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  obj->methodTable()->putByIndex(obj, env->global, index, ToJS(value), false);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_has_element(napi_env env,
                                                    napi_value object,
                                                    uint32_t index,
                                                    bool* result) {
  if (!env || !object || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  *result = obj->hasProperty(env->global, index);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_delete_element(napi_env env,
                                                       napi_value object,
                                                       uint32_t index,
                                                       bool* result) {
  if (!env || !object) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  bool ok = obj->methodTable()->deletePropertyByIndex(obj, env->global, index);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  if (result) *result = ok;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_all_property_names(
    napi_env env, napi_value object, napi_key_collection_mode key_mode,
    napi_key_filter key_filter, napi_key_conversion key_conversion,
    napi_value* result) {
  if (!env || !object || !result) return SetStatus(env, napi_invalid_arg);
  if (key_mode != napi_key_include_prototypes && key_mode != napi_key_own_only)
    return SetStatus(env, napi_invalid_arg);
  if (key_conversion != napi_key_keep_numbers &&
      key_conversion != napi_key_numbers_to_strings)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (v.isUndefinedOrNull()) return SetStatus(env, napi_object_expected);
  JSC::JSObject* obj = v.toObject(env->global);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }

  bool want_strings = !(key_filter & napi_key_skip_strings);
  bool want_symbols = !(key_filter & napi_key_skip_symbols);
  JSC::JSArray* arr = JSC::constructEmptyArray(env->global, nullptr, 0);
  unsigned out_idx = 0;
  std::vector<WTF::UniquedStringImpl*> seen;

  JSC::JSObject* cur = obj;
  while (cur) {
    JSC::PropertyNameArrayBuilder names(
        vm, JSC::PropertyNameMode::StringsAndSymbols,
        JSC::PrivateSymbolMode::Exclude);
    cur->methodTable()->getOwnPropertyNames(
        cur, env->global, names, JSC::DontEnumPropertiesMode::Include);
    if (scope.exception()) {
      CaptureJscException(env, scope);
      return SetStatus(env, napi_pending_exception);
    }
    for (const auto& ident : names) {
      bool dup = false;
      for (auto* s : seen) {
        if (s == ident.impl()) { dup = true; break; }
      }
      if (dup) continue;
      seen.push_back(ident.impl());

      if (ident.isSymbol() && !want_symbols) continue;
      if (!ident.isSymbol() && !want_strings) continue;

      JSC::PropertySlot slot(cur, JSC::PropertySlot::InternalMethodType::GetOwnProperty);
      bool has = cur->methodTable()->getOwnPropertySlot(cur, env->global, ident, slot);
      if (scope.exception()) {
        CaptureJscException(env, scope);
        return SetStatus(env, napi_pending_exception);
      }
      if (!has) continue;
      unsigned attrs = slot.attributes();
      if ((key_filter & napi_key_enumerable) &&
          (attrs & JSC::PropertyAttribute::DontEnum))
        continue;
      if ((key_filter & napi_key_writable) &&
          ((attrs & JSC::PropertyAttribute::ReadOnly) ||
           (attrs & JSC::PropertyAttribute::Accessor)))
        continue;
      if ((key_filter & napi_key_configurable) &&
          (attrs & JSC::PropertyAttribute::DontDelete))
        continue;

      JSC::JSValue key_val;
      if (ident.isSymbol()) {
        key_val = JSC::Symbol::create(
            vm, static_cast<WTF::SymbolImpl&>(*ident.impl()));
      } else if (key_conversion == napi_key_keep_numbers) {
        if (auto idx = JSC::parseIndex(ident)) {
          key_val = JSC::jsNumber(*idx);
        } else {
          key_val = JSC::jsString(vm, ident.string());
        }
      } else {
        key_val = JSC::jsString(vm, ident.string());
      }
      arr->putDirectIndex(env->global, out_idx++, key_val);
    }
    if (key_mode == napi_key_own_only) break;
    JSC::JSValue proto = cur->getPrototype(env->global);
    if (scope.exception()) {
      CaptureJscException(env, scope);
      return SetStatus(env, napi_pending_exception);
    }
    if (!proto.isObject() || proto.getObject() == env->global->objectPrototype())
      break;
    cur = proto.getObject();
  }
  *result = ToHandle(env, arr);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_property_names(napi_env env,
                                                           napi_value object,
                                                           napi_value* result) {
  return napi_get_all_property_names(
      env, object, napi_key_include_prototypes,
      static_cast<napi_key_filter>(napi_key_enumerable | napi_key_skip_symbols),
      napi_key_numbers_to_strings, result);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_object_freeze(napi_env env,
                                                      napi_value object) {
  if (!env || !object) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  JSC::objectConstructorFreeze(env->global, v.getObject());
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_object_seal(napi_env env,
                                                    napi_value object) {
  if (!env || !object) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = ToJS(object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  JSC::objectConstructorSeal(env->global, v.getObject());
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  return SetStatus(env, napi_ok);
}

static bool DefineSingleProperty(napi_env env, JSC::JSObject* target,
                                 const napi_property_descriptor& p) {
  JSC::VM& vm = env->global->vm();
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::Identifier ident;
  if (p.utf8name) {
    ident = JSC::Identifier::fromString(vm, WTF::String::fromUTF8(p.utf8name));
  } else if (p.name) {
    ident = ToJS(p.name).toPropertyKey(env->global);
    if (scope.exception()) {
      CaptureJscException(env, scope);
      return false;
    }
  } else {
    return false;
  }

  JSC::PropertyDescriptor desc;
  desc.setEnumerable((p.attributes & napi_enumerable) != 0);
  desc.setConfigurable((p.attributes & napi_configurable) != 0);

  if (p.getter || p.setter) {
    if (p.getter) {
      desc.setGetter(CreateNapiJSFunction(env, p.utf8name ? p.utf8name : "get", p.getter, p.data));
    }
    if (p.setter) {
      desc.setSetter(CreateNapiJSFunction(env, p.utf8name ? p.utf8name : "set", p.setter, p.data));
    }
  } else if (p.method) {
    desc.setWritable((p.attributes & napi_writable) != 0);
    desc.setValue(CreateNapiJSFunction(env, p.utf8name ? p.utf8name : "method", p.method, p.data));
  } else {
    desc.setWritable((p.attributes & napi_writable) != 0);
    desc.setValue(ToJS(p.value));
  }
  target->methodTable()->defineOwnProperty(target, env->global, ident, desc, true);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return false;
  }
  return true;
}

NAPI_EXTERN napi_status NAPI_CDECL napi_define_properties(
    napi_env env, napi_value object, size_t property_count,
    const napi_property_descriptor* properties) {
  if (!env || !object || (property_count > 0 && !properties))
    return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  JSC::JSLockHolder lock(env->global->vm());
  JSC::JSObject* obj = v.getObject();
  for (size_t i = 0; i < property_count; ++i) {
    if (!DefineSingleProperty(env, obj, properties[i])) {
      return SetStatus(env, env->has_pending_exception ? napi_pending_exception
                                                       : napi_invalid_arg);
    }
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_define_class(
    napi_env env, const char* utf8name, size_t length,
    napi_callback constructor, void* data, size_t property_count,
    const napi_property_descriptor* properties, napi_value* result) {
  if (!env || !utf8name || !constructor || !result ||
      (property_count > 0 && !properties))
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  std::string cname;
  if (utf8name) {
    cname = (length == NAPI_AUTO_LENGTH) ? std::string(utf8name)
                                         : std::string(utf8name, length);
  }
  JSC::JSFunction* ctor =
      CreateNapiJSFunction(env, cname.c_str(), constructor, data, true);
  JSC::JSObject* proto =
      JSC::constructEmptyObject(env->global, env->global->objectPrototype());
  proto->putDirect(vm, JSC::Identifier::fromString(vm, "constructor"_s), ctor,
                   static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
  ctor->putDirect(vm, JSC::Identifier::fromString(vm, "prototype"_s), proto,
                  static_cast<unsigned>(JSC::PropertyAttribute::DontDelete |
                                        JSC::PropertyAttribute::ReadOnly));

  for (size_t i = 0; i < property_count; ++i) {
    JSC::JSObject* target =
        (properties[i].attributes & napi_static) ? static_cast<JSC::JSObject*>(ctor) : proto;
    if (!DefineSingleProperty(env, target, properties[i])) {
      return SetStatus(env, env->has_pending_exception ? napi_pending_exception
                                                       : napi_invalid_arg);
    }
  }
  *result = ToHandle(env, ctor);
  return SetStatus(env, napi_ok);
}

}  // extern "C"

extern "C" {

// --- Object wrapping / references --------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_create_reference(
    napi_env env, napi_value value, uint32_t initial_refcount,
    napi_ref* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  bool can_be_weak = v.isObject() || v.isCallable() || v.isSymbol();
  if (env->module_api_version <= 9 && !can_be_weak) {
    return SetStatus(env, napi_invalid_arg);
  }
  auto* ref = new napi_ref__();
  ref->env = env;
  ref->refcount = initial_refcount;
  ref->raw_value = v;
  ref->can_be_weak = can_be_weak;
  if (v.isSymbol() && JSC::asSymbol(v)->uid().isRegistered()) {
    ref->always_strong = true;
  }
  if (v.isCell()) {
    ref->is_cell = true;
    if (can_be_weak) {
      ref->weak = JSC::Weak<JSC::JSCell>(v.asCell());
    }
    if (initial_refcount > 0 || ref->always_strong) {
      ref->strong.set(env->global->vm(), v);
    }
  }
  *result = ref;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_delete_reference(napi_env env,
                                                         napi_ref ref) {
  if (!env || !ref) return SetStatus(env, napi_invalid_arg);
  CancelRefFinalizer(env, ref);
  ref->strong.clear();
  ref->weak.clear();
  delete ref;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_reference_ref(napi_env env,
                                                      napi_ref ref,
                                                      uint32_t* result) {
  if (!env || !ref) return SetStatus(env, napi_invalid_arg);
  ref->refcount++;
  if (ref->refcount == 1 && ref->is_cell) {
    if (JSC::JSCell* c = ref->weak.get()) {
      ref->strong.set(env->global->vm(), JSC::JSValue(c));
    }
  }
  if (result) *result = ref->refcount;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_reference_unref(napi_env env,
                                                        napi_ref ref,
                                                        uint32_t* result) {
  if (!env || !ref || ref->refcount == 0)
    return SetStatus(env, napi_invalid_arg);
  ref->refcount--;
  if (ref->refcount == 0 && !ref->always_strong) {
    ref->strong.clear();
  }
  if (result) *result = ref->refcount;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_reference_value(
    napi_env env, napi_ref ref, napi_value* result) {
  if (!env || !ref || !result) return SetStatus(env, napi_invalid_arg);
  if (ref->strong) {
    *result = ToHandle(env, ref->strong.get());
  } else if (ref->refcount > 0) {
    *result = ToHandle(env, ref->raw_value);
  } else if (ref->can_be_weak && ref->is_cell) {
    JSC::JSCell* c = ref->weak.get();
    *result = c ? ToHandle(env, JSC::JSValue(c)) : nullptr;
  } else {
    *result = nullptr;
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_wrap(
    napi_env env, napi_value js_object, void* native_object,
    napi_finalize finalize_cb, void* finalize_hint, napi_ref* result) {
  if (!env || !js_object) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(js_object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  const JSC::JSCell* cell = v.asCell();
  if (env->wraps.count(cell) && env->wraps[cell].is_wrapped) {
    return SetStatus(env, napi_invalid_arg);
  }
  WrapEntry& we = env->wraps[cell];
  we.is_wrapped = true;
  we.native_object = native_object;
  we.finalize_cb = finalize_cb;
  we.finalize_hint = finalize_hint;
  if (result) {
    napi_create_reference(env, js_object, 0, &we.ref);
    *result = we.ref;
  } else {
    we.ref = nullptr;
  }
  if (finalize_cb) {
    AddCellFinalizer(env, cell, native_object, finalize_cb, finalize_hint, true,
                     false, nullptr, we.ref);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_unwrap(napi_env env,
                                               napi_value js_object,
                                               void** result) {
  if (!env || !js_object || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(js_object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  auto it = env->wraps.find(v.asCell());
  if (it == env->wraps.end() || !it->second.is_wrapped)
    return SetStatus(env, napi_invalid_arg);
  *result = it->second.native_object;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_remove_wrap(napi_env env,
                                                    napi_value js_object,
                                                    void** result) {
  if (!env || !js_object) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(js_object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  auto it = env->wraps.find(v.asCell());
  if (it == env->wraps.end() || !it->second.is_wrapped)
    return SetStatus(env, napi_invalid_arg);
  if (result) *result = it->second.native_object;
  it->second.is_wrapped = false;
  it->second.native_object = nullptr;
  it->second.finalize_cb = nullptr;
  CancelWrapFinalizer(env, v.asCell());
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_add_finalizer(
    napi_env env, napi_value js_object, void* finalize_data,
    napi_finalize finalize_cb, void* finalize_hint, napi_ref* result) {
  if (!env || !js_object || !finalize_cb)
    return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(js_object);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  napi_ref ref = nullptr;
  if (result) {
    napi_create_reference(env, js_object, 0, &ref);
    ref->finalize_cb = finalize_cb;
    ref->finalize_data = finalize_data;
    ref->finalize_hint = finalize_hint;
    *result = ref;
  }
  AddCellFinalizer(env, v.asCell(), finalize_data, finalize_cb, finalize_hint,
                   false, false, nullptr, ref);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_type_tag_object(
    napi_env env, napi_value value, const napi_type_tag* type_tag) {
  if (!env || !value || !type_tag) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  WrapEntry& we = env->wraps[v.asCell()];
  if (we.has_tag) return SetStatus(env, napi_invalid_arg);
  we.has_tag = true;
  we.tag = *type_tag;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_check_object_type_tag(
    napi_env env, napi_value value, const napi_type_tag* type_tag,
    bool* result) {
  if (!env || !value || !type_tag || !result)
    return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  if (!v.isObject()) return SetStatus(env, napi_object_expected);
  auto it = env->wraps.find(v.asCell());
  if (it == env->wraps.end() || !it->second.has_tag) {
    *result = false;
  } else {
    *result = (it->second.tag.lower == type_tag->lower &&
               it->second.tag.upper == type_tag->upper);
  }
  return SetStatus(env, napi_ok);
}

// --- Function calls ----------------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_call_function(
    napi_env env, napi_value recv, napi_value func, size_t argc,
    const napi_value* argv, napi_value* result) {
  if (!env || !func || (argc > 0 && !argv))
    return SetStatus(env, napi_invalid_arg);
  if (env->has_pending_exception)
    return SetStatus(env, napi_pending_exception);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue fn_val = ToJS(func);
  auto cd = JSC::getCallData(fn_val);
  if (cd.type == JSC::CallData::Type::None)
    return SetStatus(env, napi_function_expected);

  JSC::MarkedArgumentBuffer args;
  for (size_t i = 0; i < argc; ++i) args.append(ToJS(argv[i]));
  JSC::JSValue this_val = recv ? ToJS(recv) : JSC::jsUndefined();
  JSC::JSValue ret = JSC::call(env->global, fn_val, cd, this_val, args);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  if (result) *result = ToHandle(env, ret);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_new_instance(
    napi_env env, napi_value constructor, size_t argc, const napi_value* argv,
    napi_value* result) {
  if (!env || !constructor || !result || (argc > 0 && !argv))
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue ctor_val = ToJS(constructor);
  auto cd = JSC::getConstructData(ctor_val);
  if (cd.type == JSC::CallData::Type::None)
    return SetStatus(env, napi_function_expected);

  JSC::MarkedArgumentBuffer args;
  for (size_t i = 0; i < argc; ++i) args.append(ToJS(argv[i]));
  JSC::JSObject* inst = JSC::construct(env->global, ctor_val, cd, args);
  if (scope.exception()) {
    CaptureJscException(env, scope);
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, inst);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_cb_info(
    napi_env env, napi_callback_info cbinfo, size_t* argc, napi_value* argv,
    napi_value* this_arg, void** data) {
  if (!env || !cbinfo) return SetStatus(env, napi_invalid_arg);
  if (argc) {
    size_t actual = cbinfo->frame ? cbinfo->frame->argumentCount() : 0;
    if (argv) {
      size_t count = (*argc < actual) ? *argc : actual;
      for (size_t i = 0; i < count; ++i) {
        argv[i] = ToHandle(env, cbinfo->frame->argument(i));
      }
      for (size_t i = count; i < *argc; ++i) {
        argv[i] = ToHandle(env, JSC::jsUndefined());
      }
    }
    *argc = actual;
  }
  if (this_arg) {
    *this_arg = ToHandle(env, cbinfo->this_val ? cbinfo->this_val : JSC::jsUndefined());
  }
  if (data) *data = cbinfo->data;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_new_target(
    napi_env env, napi_callback_info cbinfo, napi_value* result) {
  if (!env || !cbinfo || !result) return SetStatus(env, napi_invalid_arg);
  if (cbinfo->new_target && !cbinfo->new_target.isUndefined()) {
    *result = ToHandle(env, cbinfo->new_target);
  } else {
    *result = nullptr;
  }
  return SetStatus(env, napi_ok);
}

// --- Errors ------------------------------------------------------------------

static JSC::JSObject* BuildErrorObj(napi_env env, JSC::JSObject* (*factory)(JSC::JSGlobalObject*, const WTF::String&),
                                    napi_value code, napi_value msg) {
  JSC::VM& vm = env->global->vm();
  std::string m = cork::bindings::ToUtf8(env->global, ToJS(msg));
  JSC::JSObject* err = factory(env->global, WTF::String::fromUTF8(m.c_str()));
  if (code) {
    JSC::JSValue cval = ToJS(code);
    if (!cval.isUndefinedOrNull()) {
      err->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s), cval);
    }
  }
  return err;
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_error(napi_env env,
                                                     napi_value code,
                                                     napi_value msg,
                                                     napi_value* result) {
  if (!env || !msg || !result || !ToJS(msg).isString())
    return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, BuildErrorObj(env, JSC::createError, code, msg));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_type_error(napi_env env,
                                                          napi_value code,
                                                          napi_value msg,
                                                          napi_value* result) {
  if (!env || !msg || !result || !ToJS(msg).isString())
    return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, BuildErrorObj(env, JSC::createTypeError, code, msg));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_range_error(napi_env env,
                                                           napi_value code,
                                                           napi_value msg,
                                                           napi_value* result) {
  if (!env || !msg || !result || !ToJS(msg).isString())
    return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, BuildErrorObj(env, JSC::createRangeError, code, msg));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_throw(napi_env env, napi_value error) {
  if (!env || !error) return SetStatus(env, napi_invalid_arg);
  env->pending_exception.set(env->global->vm(), ToJS(error));
  env->has_pending_exception = true;
  return SetStatus(env, napi_ok);
}

static napi_status ThrowWithFactory(napi_env env,
                                    JSC::JSObject* (*factory)(JSC::JSGlobalObject*, const WTF::String&),
                                    const char* code, const char* msg) {
  if (!env || !msg) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSObject* err = factory(env->global, WTF::String::fromUTF8(msg));
  if (code && *code) {
    err->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s),
                   JSC::jsString(vm, WTF::String::fromUTF8(code)));
  }
  env->pending_exception.set(vm, err);
  env->has_pending_exception = true;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_throw_error(napi_env env,
                                                    const char* code,
                                                    const char* msg) {
  return ThrowWithFactory(env, JSC::createError, code, msg);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_throw_type_error(napi_env env,
                                                         const char* code,
                                                         const char* msg) {
  return ThrowWithFactory(env, JSC::createTypeError, code, msg);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_throw_range_error(napi_env env,
                                                          const char* code,
                                                          const char* msg) {
  return ThrowWithFactory(env, JSC::createRangeError, code, msg);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_is_exception_pending(napi_env env,
                                                             bool* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = env->has_pending_exception;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL
napi_get_and_clear_last_exception(napi_env env, napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  if (!env->has_pending_exception) {
    *result = ToHandle(env, JSC::jsUndefined());
    return SetStatus(env, napi_ok);
  }
  JSC::JSValue ex = env->pending_exception.get();
  env->pending_exception.clear();
  env->has_pending_exception = false;
  *result = ToHandle(env, ex);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN void NAPI_CDECL napi_fatal_error(const char* location,
                                             size_t location_len,
                                             const char* message,
                                             size_t message_len) {
  std::string loc = location ? (location_len == NAPI_AUTO_LENGTH
                                    ? std::string(location)
                                    : std::string(location, location_len))
                             : std::string();
  std::string msg = message ? (message_len == NAPI_AUTO_LENGTH
                                   ? std::string(message)
                                   : std::string(message, message_len))
                            : std::string("fatal error");
  std::fprintf(stderr, "FATAL ERROR: %s %s\n", loc.c_str(), msg.c_str());
  std::fflush(stderr);
  std::abort();
}

NAPI_EXTERN napi_status NAPI_CDECL napi_fatal_exception(napi_env env,
                                                        napi_value error) {
  if (!env || !error) return SetStatus(env, napi_invalid_arg);
  if (env->has_pending_exception) return SetStatus(env, napi_pending_exception);
  env->pending_exception.set(env->global->vm(), ToJS(error));
  env->has_pending_exception = true;
  DispatchUncaughtNapiException(env);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_run_script(napi_env env,
                                                   napi_value script,
                                                   napi_value* result) {
  if (!env || !script || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue s = ToJS(script);
  if (!s.isString()) return SetStatus(env, napi_string_expected);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  std::string code = cork::bindings::ToUtf8(env->global, s);
  WTF::NakedPtr<JSC::Exception> ex;
  JSC::JSValue out = JSC::evaluate(
      env->global,
      JSC::makeSource(WTF::String::fromUTF8(code.c_str()),
                      JSC::SourceOrigin(), JSC::SourceTaintedOrigin::Untainted),
      JSC::JSValue(), ex);
  if (ex) {
    env->pending_exception.set(vm, ex->value());
    env->has_pending_exception = true;
    return SetStatus(env, napi_pending_exception);
  }
  *result = ToHandle(env, out);
  return SetStatus(env, napi_ok);
}

}  // extern "C"

extern "C" {

// --- Handle scopes -----------------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_open_handle_scope(
    napi_env env, napi_handle_scope* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  env->scopes.push_back(std::make_unique<napi_handle_scope__>());
  *result = env->scopes.back().get();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_close_handle_scope(
    napi_env env, napi_handle_scope scope) {
  if (!env || !scope || env->scopes.size() <= 1 ||
      env->scopes.back().get() != scope) {
    return SetStatus(env, napi_handle_scope_mismatch);
  }
  env->scopes.pop_back();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_open_escapable_handle_scope(
    napi_env env, napi_escapable_handle_scope* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  auto sc = std::make_unique<napi_handle_scope__>();
  sc->escapable = true;
  env->scopes.push_back(std::move(sc));
  *result = reinterpret_cast<napi_escapable_handle_scope>(env->scopes.back().get());
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_close_escapable_handle_scope(
    napi_env env, napi_escapable_handle_scope scope) {
  if (!env || !scope) return SetStatus(env, napi_handle_scope_mismatch);
  auto* raw = reinterpret_cast<napi_handle_scope__*>(scope);
  if (env->scopes.size() <= 1 || env->scopes.back().get() != raw || !raw->escapable) {
    return SetStatus(env, napi_handle_scope_mismatch);
  }
  env->scopes.pop_back();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_escape_handle(
    napi_env env, napi_escapable_handle_scope scope, napi_value escapee,
    napi_value* result) {
  if (!env || !scope || !escapee || !result)
    return SetStatus(env, napi_invalid_arg);
  auto* raw = reinterpret_cast<napi_handle_scope__*>(scope);
  if (!raw->escapable || env->scopes.size() < 2)
    return SetStatus(env, napi_handle_scope_mismatch);
  if (raw->escaped) return SetStatus(env, napi_escape_called_twice);
  raw->escaped = true;

  auto& parent = env->scopes[env->scopes.size() - 2];
  auto& box = parent->values.emplace_back();
  box.value = escapee->value;
  if (box.value.isCell()) {
    box.strong.set(env->global->vm(), box.value);
  }
  *result = &box;
  return SetStatus(env, napi_ok);
}

// --- Deferred / promises -----------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_create_promise(
    napi_env env, napi_deferred* deferred, napi_value* promise) {
  if (!env || !deferred || !promise) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSPromise* p = JSC::JSPromise::create(vm, env->global->promiseStructure());
  auto* def = new napi_deferred__();
  def->promise.set(vm, p);
  *deferred = def;
  *promise = ToHandle(env, p);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_resolve_deferred(
    napi_env env, napi_deferred deferred, napi_value resolution) {
  if (!env || !deferred || !resolution)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  if (deferred->promise) {
    deferred->promise.get()->resolve(env->global, vm, ToJS(resolution));
    vm.drainMicrotasks();
  }
  deferred->promise.clear();
  delete deferred;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_reject_deferred(
    napi_env env, napi_deferred deferred, napi_value rejection) {
  if (!env || !deferred || !rejection)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  if (deferred->promise) {
    deferred->promise.get()->reject(vm, ToJS(rejection));
    vm.drainMicrotasks();
  }
  deferred->promise.clear();
  delete deferred;
  return SetStatus(env, napi_ok);
}

// --- Async work --------------------------------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_create_async_work(
    napi_env env, napi_value /*async_resource*/,
    napi_value /*async_resource_name*/, napi_async_execute_callback execute,
    napi_async_complete_callback complete, void* data,
    napi_async_work* result) {
  if (!env || !execute || !result) return SetStatus(env, napi_invalid_arg);
  auto* w = new napi_async_work__();
  w->env = env;
  w->execute = execute;
  w->complete = complete;
  w->data = data;
  w->req.data = w;
  *result = w;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_delete_async_work(
    napi_env env, napi_async_work work) {
  if (!env || !work) return SetStatus(env, napi_invalid_arg);
  delete work;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_queue_async_work(
    napi_env env, napi_async_work work) {
  if (!env || !work) return SetStatus(env, napi_invalid_arg);
  uv_loop_s* loop = env->loop ? env->loop : cork::bindings::event_loop();
  if (!loop) return SetStatus(env, napi_generic_failure);

  int rc = uv_queue_work(
      loop, &work->req,
      [](uv_work_t* r) {
        auto* w = static_cast<napi_async_work__*>(r->data);
        if (w->execute && !w->cancelled) {
          w->execute(w->env, w->data);
        }
      },
      [](uv_work_t* r, int status) {
        auto* w = static_cast<napi_async_work__*>(r->data);
        if (!w->complete) return;
        napi_env e = w->env;
        g_current_env = e;
        JSC::VM& vm = e->global->vm();
        JSC::JSLockHolder lock(vm);
        e->scopes.push_back(std::make_unique<napi_handle_scope__>());
        napi_status st = (status == UV_ECANCELED || w->cancelled)
                             ? napi_cancelled
                             : (status == 0 ? napi_ok : napi_generic_failure);
        w->complete(e, st, w->data);
        if (e->scopes.size() > 1) e->scopes.pop_back();
        if (e->has_pending_exception) {
          DispatchUncaughtNapiException(e);
        }
        cork::bindings::DrainTicks(e->global);
        vm.drainMicrotasks();
        cork::bindings::DrainTicks(e->global);
      });
  return SetStatus(env, rc == 0 ? napi_ok : napi_generic_failure);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_cancel_async_work(
    napi_env env, napi_async_work work) {
  if (!env || !work) return SetStatus(env, napi_invalid_arg);
  work->cancelled = true;
  int rc = uv_cancel(reinterpret_cast<uv_req_t*>(&work->req));
  return SetStatus(env, rc == 0 ? napi_ok : napi_generic_failure);
}

// --- Callback scopes ---------------------------------------------------------

static JSC::JSObject* GetNapiAsyncHooksBridge(napi_env env) {
  if (!env || !env->global) return nullptr;
  JSC::VM& vm = env->global->vm();
  auto scope = DECLARE_CATCH_SCOPE(vm);
  JSC::Symbol* sym = JSC::Symbol::create(
      vm, vm.symbolRegistry().symbolForKey("cork.napiAsyncHooks"_s));
  JSC::JSValue hooks = env->global->get(env->global, sym->privateName());
  if (scope.exception()) {
    (void)scope.tryClearException();
    return nullptr;
  }
  return hooks.isObject() ? hooks.getObject() : nullptr;
}

static void CallAsyncHooksBefore(napi_env env, napi_async_context ctx,
                                 JSC::JSValue explicit_res = JSC::JSValue()) {
  if (!env || !env->global || !ctx || ctx->async_id <= 0) return;
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSObject* bridge = GetNapiAsyncHooksBridge(env);
  if (!bridge) return;
  auto scope = DECLARE_CATCH_SCOPE(vm);
  JSC::JSValue fn = bridge->get(env->global, JSC::Identifier::fromString(vm, "before"_s));
  if (scope.exception() || !fn.isCallable()) {
    (void)scope.tryClearException();
    return;
  }
  JSC::JSValue res = explicit_res;
  if (!res || res.isUndefinedOrNull()) {
    if (JSC::JSCell* c = ctx->weak_resource.get()) {
      res = JSC::JSValue(c);
    } else {
      res = JSC::constructEmptyObject(env->global, env->global->objectPrototype());
    }
  }
  JSC::MarkedArgumentBuffer args;
  args.append(JSC::jsNumber(ctx->async_id));
  args.append(res);
  JSC::call(env->global, fn, JSC::getCallData(fn), bridge, args);
  if (scope.exception()) (void)scope.tryClearException();
}

static void CallAsyncHooksAfter(napi_env env, napi_async_context ctx) {
  if (!env || !env->global || !ctx || ctx->async_id <= 0) return;
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSObject* bridge = GetNapiAsyncHooksBridge(env);
  if (!bridge) return;
  auto scope = DECLARE_CATCH_SCOPE(vm);
  JSC::JSValue fn = bridge->get(env->global, JSC::Identifier::fromString(vm, "after"_s));
  if (scope.exception() || !fn.isCallable()) {
    (void)scope.tryClearException();
    return;
  }
  JSC::MarkedArgumentBuffer args;
  args.append(JSC::jsNumber(ctx->async_id));
  JSC::call(env->global, fn, JSC::getCallData(fn), bridge, args);
  if (scope.exception()) (void)scope.tryClearException();
}

NAPI_EXTERN napi_status NAPI_CDECL napi_open_callback_scope(
    napi_env env, napi_value resource_object, napi_async_context context,
    napi_callback_scope* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  auto* sc = new napi_callback_scope__{env, context};
  CallAsyncHooksBefore(env, context, resource_object ? ToJS(resource_object) : JSC::JSValue());
  *result = sc;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_close_callback_scope(
    napi_env env, napi_callback_scope scope) {
  if (!env || !scope) return SetStatus(env, napi_invalid_arg);
  CallAsyncHooksAfter(env, scope->async_ctx);
  delete scope;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_make_callback(
    napi_env env, napi_async_context context, napi_value recv,
    napi_value func, size_t argc, const napi_value* argv, napi_value* result) {
  if (!env || !func || (argc > 0 && !argv))
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);

  JSC::JSObject* dom_obj = nullptr;
  if (recv && ToJS(recv).isObject()) {
    auto cs = DECLARE_CATCH_SCOPE(vm);
    JSC::JSValue dv = ToJS(recv).getObject()->get(
        env->global, JSC::Identifier::fromString(vm, "domain"_s));
    if (!cs.exception() && dv.isObject()) {
      dom_obj = dv.getObject();
      JSC::JSValue enter_fn = dom_obj->get(
          env->global, JSC::Identifier::fromString(vm, "enter"_s));
      if (!cs.exception() && enter_fn.isCallable()) {
        JSC::MarkedArgumentBuffer eargs;
        JSC::call(env->global, enter_fn, JSC::getCallData(enter_fn), dom_obj, eargs);
      }
    }
    if (cs.exception()) (void)cs.tryClearException();
  }

  if (context && context->weak_resource &&
      HasExecArgvFlag(env, "--gc-global")) {
    JSC::VM& gvm = env->global->vm();
    JSC::sanitizeStackForVM(gvm);
    gvm.finalizeSynchronousJSExecution();
    gvm.heap.collectNow(JSC::Synchronousness::Sync,
                        JSC::GCRequest(JSC::CollectionScope::Full));
    cork::napi_impl::DrainPendingFinalizers(env->global);
  }
  CallAsyncHooksBefore(env, context);
  napi_status st = napi_call_function(env, recv, func, argc, argv, result);
  CallAsyncHooksAfter(env, context);

  if (dom_obj && st == napi_ok) {
    auto cs = DECLARE_CATCH_SCOPE(vm);
    JSC::JSValue exit_fn = dom_obj->get(
        env->global, JSC::Identifier::fromString(vm, "exit"_s));
    if (!cs.exception() && exit_fn.isCallable()) {
      JSC::MarkedArgumentBuffer eargs;
      JSC::call(env->global, exit_fn, JSC::getCallData(exit_fn), dom_obj, eargs);
    }
    if (cs.exception()) (void)cs.tryClearException();
  }

  if (st == napi_ok && env->global && env->js_call_depth == 0) {
    cork::bindings::DrainTicks(env->global);
    vm.drainMicrotasks();
    cork::bindings::DrainTicks(env->global);
  }
  return st;
}

// --- Threadsafe functions ----------------------------------------------------

static void DrainTsfnOnMainThread(napi_threadsafe_function tsfn) {
  std::deque<void*> items;
  bool should_finalize = false;
#if defined(CORK_ENABLE_RUST)
  {
    void** raw_items = nullptr;
    size_t raw_count = 0;
    uint8_t fin = 0;
    cork_rust_napi_tsfn_drain(tsfn->rust_queue, &raw_items, &raw_count, &fin);
    for (size_t i = 0; i < raw_count; ++i) items.push_back(raw_items[i]);
    cork_rust_ptr_list_free(raw_items, raw_count);
    should_finalize = (fin != 0);
  }
#else
  {
    std::lock_guard<std::mutex> lk(tsfn->mu);
    items.swap(tsfn->queue);
    if (tsfn->closing.load() && tsfn->queue.empty()) {
      should_finalize = true;
    }
  }
#endif
  napi_env env = tsfn->env;
  g_current_env = env;
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);

  for (void* data : items) {
    env->scopes.push_back(std::make_unique<napi_handle_scope__>());
    napi_value js_cb = tsfn->js_func ? ToHandle(env, tsfn->js_func.get()) : nullptr;
    if (tsfn->call_js_cb) {
      tsfn->call_js_cb(env, js_cb, tsfn->context, data);
    } else if (js_cb) {
      napi_value undef = nullptr;
      napi_get_undefined(env, &undef);
      napi_call_function(env, undef, js_cb, 0, nullptr, nullptr);
    }
    if (env->scopes.size() > 1) env->scopes.pop_back();
    if (env->has_pending_exception) {
      if (HasExecArgvFlag(env, "--no-force-node-api-uncaught-exceptions-policy") ||
          (env->module_api_version < 10 &&
           !HasExecArgvFlag(env, "--force-node-api-uncaught-exceptions-policy"))) {
        env->pending_exception.clear();
        env->has_pending_exception = false;
      } else {
        DispatchUncaughtNapiException(env);
      }
    }
  }
  cork::bindings::DrainTicks(env->global);
  vm.drainMicrotasks();
  cork::bindings::DrainTicks(env->global);

  if (should_finalize) {
    if (tsfn->finalizer_cb) {
      env->scopes.push_back(std::make_unique<napi_handle_scope__>());
      tsfn->finalizer_cb(env, tsfn->thread_finalize_data, tsfn->context);
      if (env->scopes.size() > 1) env->scopes.pop_back();
      if (env->has_pending_exception) {
        if (HasExecArgvFlag(env, "--no-force-node-api-uncaught-exceptions-policy") ||
            (env->module_api_version < 10 &&
             !HasExecArgvFlag(env, "--force-node-api-uncaught-exceptions-policy"))) {
          env->pending_exception.clear();
          env->has_pending_exception = false;
        } else {
          DispatchUncaughtNapiException(env);
        }
      }
    }
    tsfn->js_func.clear();
    if (tsfn->async_handle) {
      uv_async_t* h = tsfn->async_handle;
      tsfn->async_handle = nullptr;
      uv_close(reinterpret_cast<uv_handle_t*>(h), [](uv_handle_t* ch) {
        auto* t = static_cast<napi_threadsafe_function>(ch->data);
        delete reinterpret_cast<uv_async_t*>(ch);
        delete t;
      });
    }
  }
}

NAPI_EXTERN napi_status NAPI_CDECL napi_create_threadsafe_function(
    napi_env env, napi_value func, napi_value /*async_resource*/,
    napi_value async_resource_name, size_t max_queue_size,
    size_t initial_thread_count, void* thread_finalize_data,
    napi_threadsafe_function_finalizer_callback thread_finalize_cb,
    void* context, napi_threadsafe_function_call_js call_js_cb,
    napi_threadsafe_function* result) {
  if (!env || !async_resource_name || initial_thread_count == 0 || !result ||
      (!func && !call_js_cb)) {
    return SetStatus(env, napi_invalid_arg);
  }
  uv_loop_s* loop = env->loop ? env->loop : cork::bindings::event_loop();
  if (!loop) return SetStatus(env, napi_generic_failure);

  auto* tsfn = new napi_threadsafe_function__();
  tsfn->env = env;
  if (func && ToJS(func).isCallable()) {
    tsfn->js_func.set(env->global->vm(), ToJS(func));
  }
  tsfn->context = context;
  tsfn->call_js_cb = call_js_cb;
  tsfn->finalizer_cb = thread_finalize_cb;
  tsfn->thread_finalize_data = thread_finalize_data;
#if defined(CORK_ENABLE_RUST)
  tsfn->rust_queue = cork_rust_napi_tsfn_new(max_queue_size, initial_thread_count);
#else
  tsfn->max_queue_size = max_queue_size;
  tsfn->thread_count.store(initial_thread_count);
#endif
  tsfn->async_handle = new uv_async_t{};
  tsfn->async_handle->data = tsfn;
  uv_async_init(loop, tsfn->async_handle, [](uv_async_t* h) {
    DrainTsfnOnMainThread(static_cast<napi_threadsafe_function>(h->data));
  });
  *result = tsfn;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_call_threadsafe_function(
    napi_threadsafe_function func, void* data,
    napi_threadsafe_function_call_mode /*mode*/) {
  if (!func) return napi_invalid_arg;
#if defined(CORK_ENABLE_RUST)
  int32_t rc = cork_rust_napi_tsfn_call(func->rust_queue, data);
  if (rc == CORK_RUST_TSFN_CLOSING) return napi_closing;
  if (rc == CORK_RUST_TSFN_QUEUE_FULL) return napi_queue_full;
  if (func->async_handle) uv_async_send(func->async_handle);
  return napi_ok;
#else
  std::lock_guard<std::mutex> lk(func->mu);
  if (func->closing.load() || func->thread_count.load() == 0) {
    return napi_closing;
  }
  if (func->max_queue_size > 0 && func->queue.size() >= func->max_queue_size) {
    return napi_queue_full;
  }
  func->queue.push_back(data);
  if (func->async_handle) uv_async_send(func->async_handle);
  return napi_ok;
#endif
}

NAPI_EXTERN napi_status NAPI_CDECL napi_acquire_threadsafe_function(
    napi_threadsafe_function func) {
  if (!func) return napi_invalid_arg;
#if defined(CORK_ENABLE_RUST)
  return cork_rust_napi_tsfn_acquire(func->rust_queue) == CORK_RUST_TSFN_OK
             ? napi_ok
             : napi_closing;
#else
  if (func->closing.load()) return napi_closing;
  func->thread_count.fetch_add(1);
  return napi_ok;
#endif
}

NAPI_EXTERN napi_status NAPI_CDECL napi_release_threadsafe_function(
    napi_threadsafe_function func,
    napi_threadsafe_function_release_mode mode) {
  if (!func) return napi_invalid_arg;
#if defined(CORK_ENABLE_RUST)
  uint8_t should_signal = 0;
  int32_t rc = cork_rust_napi_tsfn_release(
      func->rust_queue, mode == napi_tsfn_abort ? 1 : 0, &should_signal);
  if (rc != CORK_RUST_TSFN_OK) return napi_closing;
  if (should_signal && func->async_handle) uv_async_send(func->async_handle);
  return napi_ok;
#else
  std::lock_guard<std::mutex> lk(func->mu);
  if (func->thread_count.load() == 0) return napi_closing;
  size_t rem = func->thread_count.fetch_sub(1) - 1;
  if (mode == napi_tsfn_abort || rem == 0) {
    func->closing.store(true);
    if (func->async_handle) uv_async_send(func->async_handle);
  }
  return napi_ok;
#endif
}

NAPI_EXTERN napi_status NAPI_CDECL napi_ref_threadsafe_function(
    napi_env env, napi_threadsafe_function func) {
  if (!env || !func) return SetStatus(env, napi_invalid_arg);
  if (func->async_handle) {
    uv_ref(reinterpret_cast<uv_handle_t*>(func->async_handle));
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_unref_threadsafe_function(
    napi_env env, napi_threadsafe_function func) {
  if (!env || !func) return SetStatus(env, napi_invalid_arg);
  if (func->async_handle) {
    uv_unref(reinterpret_cast<uv_handle_t*>(func->async_handle));
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_threadsafe_function_context(
    napi_threadsafe_function func, void** result) {
  if (!func || !result) return napi_invalid_arg;
  *result = func->context;
  return napi_ok;
}

// --- Cleanup hooks / external memory -----------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_add_env_cleanup_hook(
    napi_env env, void (*fun)(void* arg), void* arg) {
  if (!env || !fun) return SetStatus(env, napi_invalid_arg);
#if defined(CORK_ENABLE_RUST)
  if (cork_rust_napi_cleanup_add(env->cleanup_hooks, reinterpret_cast<void*>(fun), arg) == 0) {
    return SetStatus(env, napi_invalid_arg);
  }
  return SetStatus(env, napi_ok);
#else
  for (const auto& h : env->cleanup_hooks) {
    if (h.fun == fun && h.arg == arg) return SetStatus(env, napi_invalid_arg);
  }
  env->cleanup_hooks.push_back({fun, arg});
  return SetStatus(env, napi_ok);
#endif
}

NAPI_EXTERN napi_status NAPI_CDECL napi_remove_env_cleanup_hook(
    napi_env env, void (*fun)(void* arg), void* arg) {
  if (!env || !fun) return SetStatus(env, napi_invalid_arg);
#if defined(CORK_ENABLE_RUST)
  if (cork_rust_napi_cleanup_remove(env->cleanup_hooks, reinterpret_cast<void*>(fun), arg) == 0) {
    return SetStatus(env, napi_invalid_arg);
  }
  return SetStatus(env, napi_ok);
#else
  for (auto it = env->cleanup_hooks.begin(); it != env->cleanup_hooks.end(); ++it) {
    if (it->fun == fun && it->arg == arg) {
      env->cleanup_hooks.erase(it);
      return SetStatus(env, napi_ok);
    }
  }
  return SetStatus(env, napi_invalid_arg);
#endif
}

NAPI_EXTERN napi_status NAPI_CDECL napi_add_async_cleanup_hook(
    napi_env env, napi_async_cleanup_hook hook, void* arg,
    napi_async_cleanup_hook_handle* remove_handle) {
  if (!env || !hook) return SetStatus(env, napi_invalid_arg);
  auto* ach = new napi_async_cleanup_hook_handle__{env, hook, arg, false};
  env->async_cleanup_hooks.push_back(ach);
  if (remove_handle) *remove_handle = ach;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_remove_async_cleanup_hook(
    napi_async_cleanup_hook_handle remove_handle) {
  if (!remove_handle || remove_handle->removed) return napi_invalid_arg;
  remove_handle->removed = true;
  if (napi_env env = remove_handle->env) {
    for (auto it = env->async_cleanup_hooks.begin();
         it != env->async_cleanup_hooks.end(); ++it) {
      if (*it == remove_handle) {
        env->async_cleanup_hooks.erase(it);
        break;
      }
    }
  }
  delete remove_handle;
  return napi_ok;
}

NAPI_EXTERN napi_status NAPI_CDECL napi_adjust_external_memory(
    napi_env env, int64_t change_in_bytes, int64_t* adjusted) {
  if (!env || !adjusted) return SetStatus(env, napi_invalid_arg);
  env->external_memory += change_in_bytes;
  if (env->external_memory < 0) env->external_memory = 0;
  *adjusted = env->external_memory;
  return SetStatus(env, napi_ok);
}

// --- Instance data & v9/v10 extensions ---------------------------------------

NAPI_EXTERN napi_status NAPI_CDECL napi_set_instance_data(
    napi_env env, void* data, napi_finalize finalize_cb, void* finalize_hint) {
  if (!env) return SetStatus(env, napi_invalid_arg);
  auto& slot = env->addon_instance_data[env->current_addon_id];
  if (slot.finalize_cb) {
    slot.finalize_cb(env, slot.data, slot.finalize_hint);
  }
  slot.data = data;
  slot.finalize_cb = finalize_cb;
  slot.finalize_hint = finalize_hint;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_get_instance_data(
    napi_env env, void** data) {
  if (!env || !data) return SetStatus(env, napi_invalid_arg);
  auto it = env->addon_instance_data.find(env->current_addon_id);
  *data = (it != env->addon_instance_data.end()) ? it->second.data : nullptr;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_async_init(
    napi_env env, napi_value async_resource,
    napi_value async_resource_name, napi_async_context* result) {
  if (!env || !async_resource_name || !result)
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  auto* ctx = new napi_async_context__();
  ctx->env = env;
  JSC::JSObject* res_obj = nullptr;
  if (async_resource && ToJS(async_resource).isObject()) {
    res_obj = ToJS(async_resource).getObject();
  } else {
    res_obj = JSC::constructEmptyObject(env->global, env->global->objectPrototype());
  }
  ctx->weak_resource = JSC::Weak<JSC::JSCell>(res_obj);
  if (JSC::JSObject* bridge = GetNapiAsyncHooksBridge(env)) {
    auto cs = DECLARE_CATCH_SCOPE(vm);
    JSC::JSValue init_fn = bridge->get(
        env->global, JSC::Identifier::fromString(vm, "init"_s));
    if (!cs.exception() && init_fn.isCallable()) {
      JSC::MarkedArgumentBuffer args;
      args.append(ToJS(async_resource_name));
      args.append(res_obj);
      JSC::JSValue id_val = JSC::call(
          env->global, init_fn, JSC::getCallData(init_fn), bridge, args);
      if (!cs.exception() && id_val.isNumber()) {
        ctx->async_id = id_val.toInt32(env->global);
      }
    }
    if (cs.exception()) (void)cs.tryClearException();
  }
  *result = ctx;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL napi_async_destroy(
    napi_env env, napi_async_context async_context) {
  if (!env || !async_context) return SetStatus(env, napi_invalid_arg);
  if (async_context->async_id > 0 && env->global) {
    JSC::VM& vm = env->global->vm();
    JSC::JSLockHolder lock(vm);
    if (JSC::JSObject* bridge = GetNapiAsyncHooksBridge(env)) {
      auto cs = DECLARE_CATCH_SCOPE(vm);
      JSC::JSValue destroy_fn = bridge->get(
          env->global, JSC::Identifier::fromString(vm, "destroy"_s));
      if (!cs.exception() && destroy_fn.isCallable()) {
        JSC::MarkedArgumentBuffer args;
        args.append(JSC::jsNumber(async_context->async_id));
        JSC::call(env->global, destroy_fn, JSC::getCallData(destroy_fn),
                  bridge, args);
      }
      if (cs.exception()) (void)cs.tryClearException();
    }
  }
  async_context->weak_resource.clear();
  delete async_context;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_get_module_file_name(
    node_api_basic_env env, const char** result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  *result = env->current_module_filename.c_str();
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_syntax_error(
    napi_env env, napi_value code, napi_value msg, napi_value* result) {
  if (!env || !msg || !result || !ToJS(msg).isString())
    return SetStatus(env, napi_invalid_arg);
  JSC::JSLockHolder lock(env->global->vm());
  *result = ToHandle(env, BuildErrorObj(env, JSC::createSyntaxError, code, msg));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_throw_syntax_error(
    napi_env env, const char* code, const char* msg) {
  if (!env || !msg) return SetStatus(env, napi_invalid_arg);
  if (env->has_pending_exception) return SetStatus(env, napi_pending_exception);
  napi_value m = nullptr, c = nullptr, err = nullptr;
  napi_create_string_utf8(env, msg, NAPI_AUTO_LENGTH, &m);
  if (code) napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &c);
  node_api_create_syntax_error(env, c, m, &err);
  return napi_throw(env, err);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_symbol_for(
    napi_env env, const char* utf8description, size_t length,
    napi_value* result) {
  if (!env || !result || (!utf8description && length != 0 && length != NAPI_AUTO_LENGTH))
    return SetStatus(env, napi_invalid_arg);
  size_t len = (length == NAPI_AUTO_LENGTH)
                   ? (utf8description ? std::strlen(utf8description) : 0)
                   : length;
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  WTF::String key = WTF::String::fromUTF8(
      std::span<const char>(utf8description ? utf8description : "", len));
  *result = ToHandle(env, JSC::Symbol::create(vm, vm.symbolRegistry().symbolForKey(key)));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_property_key_latin1(
    napi_env env, const char* str, size_t length, napi_value* result) {
  return napi_create_string_latin1(env, str, length, result);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_property_key_utf8(
    napi_env env, const char* str, size_t length, napi_value* result) {
  return napi_create_string_utf8(env, str, length, result);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_property_key_utf16(
    napi_env env, const char16_t* str, size_t length, napi_value* result) {
  return napi_create_string_utf16(env, str, length, result);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_external_string_latin1(
    napi_env env, char* str, size_t length,
    node_api_basic_finalize finalize_callback, void* finalize_hint,
    napi_value* result, bool* copied) {
  napi_status st = napi_create_string_latin1(env, str, length, result);
  if (st != napi_ok) return st;
  if (copied) *copied = false;
  if (finalize_callback && *result && ToJS(*result).isCell()) {
    AddCellFinalizer(env, ToJS(*result).asCell(), str, finalize_callback,
                     finalize_hint, false);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_external_string_utf16(
    napi_env env, char16_t* str, size_t length,
    node_api_basic_finalize finalize_callback, void* finalize_hint,
    napi_value* result, bool* copied) {
  napi_status st = napi_create_string_utf16(env, str, length, result);
  if (st != napi_ok) return st;
  if (copied) *copied = false;
  if (finalize_callback && *result && ToJS(*result).isCell()) {
    AddCellFinalizer(env, ToJS(*result).asCell(), str, finalize_callback,
                     finalize_hint, false);
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_set_prototype(
    napi_env env, napi_value object, napi_value value) {
  if (!env || !object || !value) return SetStatus(env, napi_invalid_arg);
  if (env->has_pending_exception) return SetStatus(env, napi_pending_exception);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue obj_v = ToJS(object);
  JSC::JSValue proto_v = ToJS(value);
  if (!obj_v.isObject()) return SetStatus(env, napi_object_expected);
  if (!proto_v.isObject() && !proto_v.isNull())
    return SetStatus(env, napi_object_expected);
  obj_v.getObject()->setPrototypeDirect(vm, proto_v);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_post_finalizer(
    node_api_basic_env env, napi_finalize finalize_cb, void* finalize_data,
    void* finalize_hint) {
  if (!env || !finalize_cb) return SetStatus(env, napi_invalid_arg);
  bool prev_in_gc = env->in_gc_finalizer;
  env->in_gc_finalizer = false;
  finalize_cb(env, finalize_data, finalize_hint);
  env->in_gc_finalizer = prev_in_gc;
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_is_sharedarraybuffer(
    napi_env env, napi_value value, bool* result) {
  if (!env || !value || !result) return SetStatus(env, napi_invalid_arg);
  JSC::JSValue v = ToJS(value);
  auto* ab = dynamicDowncast<JSC::JSArrayBuffer>(v);
  *result = (ab && ab->impl() && ab->impl()->isShared());
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_sharedarraybuffer(
    napi_env env, size_t byte_length, void** data, napi_value* result) {
  if (!env || !result) return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  RefPtr<JSC::ArrayBuffer> ab = JSC::ArrayBuffer::tryCreate(byte_length, 1);
  if (!ab) return SetStatus(env, napi_generic_failure);
  ab->makeShared();
  std::memset(ab->data(), 0, byte_length);
  if (data) *data = ab->data();
  JSC::JSArrayBuffer* js_ab = JSC::JSArrayBuffer::create(
      vm, env->global->arrayBufferStructure(JSC::ArrayBufferSharingMode::Shared),
      WTF::move(ab));
  *result = ToHandle(env, js_ab);
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_external_sharedarraybuffer(
    napi_env env, void* external_data, size_t byte_length,
    void (*finalize_cb)(void* finalize_data, void* finalize_hint), void* finalize_hint,
    napi_value* result) {
  void* dst = nullptr;
  napi_status st = node_api_create_sharedarraybuffer(env, byte_length, &dst, result);
  if (st != napi_ok) return st;
  if (external_data && dst && byte_length > 0) {
    std::memcpy(dst, external_data, byte_length);
  }
  if (finalize_cb && *result && ToJS(*result).isCell()) {
    AddCellFinalizer(
        env, ToJS(*result).asCell(), external_data, nullptr, finalize_hint,
        false, true, reinterpret_cast<void (*)(void*, void*)>(finalize_cb));
  }
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_buffer_from_arraybuffer(
    napi_env env, napi_value arraybuffer, size_t byte_offset,
    size_t byte_length, napi_value* result) {
  if (!env || !arraybuffer || !result) return SetStatus(env, napi_invalid_arg);
  napi_value u8 = nullptr;
  napi_status st = napi_create_typedarray(
      env, napi_uint8_array, byte_length, arraybuffer, byte_offset, &u8);
  if (st != napi_ok) return st;
  *result = ToHandle(env, WrapUint8AsNodeBuffer(env, ToJS(u8)));
  return SetStatus(env, napi_ok);
}

NAPI_EXTERN napi_status NAPI_CDECL node_api_create_object_with_properties(
    napi_env env, napi_value prototype_or_null,
    const napi_value* property_names, const napi_value* property_values,
    size_t property_count, napi_value* result) {
  if (!env || !result ||
      (property_count > 0 && (!property_names || !property_values)))
    return SetStatus(env, napi_invalid_arg);
  JSC::VM& vm = env->global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSObject* obj = nullptr;
  if (prototype_or_null) {
    JSC::JSValue pv = ToJS(prototype_or_null);
    if (pv.isNull()) {
      obj = JSC::constructEmptyObject(vm, env->global->nullPrototypeObjectStructure());
    } else if (pv.isObject()) {
      obj = JSC::constructEmptyObject(env->global, pv.getObject());
    } else {
      return SetStatus(env, napi_object_expected);
    }
  } else {
    obj = JSC::constructEmptyObject(env->global, env->global->objectPrototype());
  }
  napi_value obj_h = ToHandle(env, obj);
  for (size_t i = 0; i < property_count; ++i) {
    napi_status st = napi_set_property(env, obj_h, property_names[i], property_values[i]);
    if (st != napi_ok) return st;
  }
  *result = obj_h;
  return SetStatus(env, napi_ok);
}

}  // extern "C"

#endif  // CORK_ENABLE_JSC
