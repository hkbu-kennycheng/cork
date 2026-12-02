// Cork — internalBinding('wasm') native binding over src/wasm/wasm_engine.
// Zero `long` types; thread-local handle tables for worker_threads safety.
#if __has_include(<JavaScriptCore/JavaScriptCore.h>)
#define CORK_HAS_JSC 1
#endif

#if CORK_HAS_JSC

#include "bindings/binding_common.hpp"
#include "wasm/wasm_engine.hpp"

#include <JavaScriptCore/ArrayConstructor.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSBigInt.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>
#include <JavaScriptCore/ThrowScope.h>

#include <cmath>
#include <cstdint>
#include <cstring>
#include <memory>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>

namespace cork {
namespace bindings {
namespace {

using JSC::CallFrame;
using JSC::EncodedJSValue;
using JSC::JSArray;
using JSC::JSGlobalObject;
using JSC::JSObject;
using JSC::JSValue;
using JSC::jsBoolean;
using JSC::jsNull;
using JSC::jsUndefined;

using namespace cork::wasm;

struct JsMemoryHolder {
  std::shared_ptr<MemoryObject> mem;
  std::unique_ptr<JSC::Strong<JSC::Unknown>> js_view;
  void* pin = nullptr;
  ~JsMemoryHolder() {
    if (pin) UnpinBuffer(pin);
  }
};

struct HostFuncEntry {
  std::unique_ptr<JSC::Strong<JSC::Unknown>> fn;
  FuncType sig;
};

struct JsInstanceHolder {
  std::shared_ptr<Instance> inst;
  std::vector<HostFuncEntry> host_funcs;
  std::vector<int32_t> memory_ids;
  std::vector<int32_t> table_ids;
  std::vector<int32_t> global_ids;
};

struct WasmRegistry {
  int32_t next_id = 1;
  std::unordered_map<int32_t, std::shared_ptr<Module>> modules;
  std::unordered_map<int32_t, std::shared_ptr<JsMemoryHolder>> memories;
  std::unordered_map<int32_t, std::shared_ptr<TableObject>> tables;
  std::unordered_map<int32_t, std::shared_ptr<GlobalObject>> globals;
  std::unordered_map<int32_t, std::shared_ptr<JsInstanceHolder>> instances;
};

thread_local WasmRegistry g_wasm;

int32_t AllocId() { return g_wasm.next_id++; }

// Attach a live zero-copy JS Uint8Array/ArrayBuffer backing store to a MemoryObject.
int32_t RegisterMemoryWithJsBuffer(JSGlobalObject* global, std::shared_ptr<MemoryObject> mem) {
  int32_t id = AllocId();
  auto holder = std::make_shared<JsMemoryHolder>();
  holder->mem = mem;

  auto allocView = [global, holder_weak = std::weak_ptr<JsMemoryHolder>(holder)](size_t new_bytes) -> uint8_t* {
    auto h = holder_weak.lock();
    if (!h) return nullptr;
    JSValue view = NewUint8Array(global, new_bytes);
    uint8_t* new_ptr = nullptr;
    size_t new_len = 0;
    if (!GetBackingStore(view, &new_ptr, &new_len)) return nullptr;
    // Copy old bytes if growing
    const uint8_t* old_ptr = h->mem->Data();
    size_t old_len = h->mem->ByteLength();
    if (old_ptr && old_len > 0 && new_ptr) {
      size_t to_copy = old_len < new_len ? old_len : new_len;
      std::memcpy(new_ptr, old_ptr, to_copy);
    }
    void* new_pin = PinBuffer(view);
    if (h->pin) UnpinBuffer(h->pin);
    h->pin = new_pin;
    h->js_view = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), view);
    h->mem->owned_data.clear();
    h->mem->owned_data.shrink_to_fit();
    return new_ptr;
  };

  // Initialize external JS buffer with current contents
  size_t init_bytes = mem->ByteLength() > 0 ? mem->ByteLength() : static_cast<size_t>(mem->pages) * kPageSize;
  uint8_t* ptr = allocView(init_bytes);
  mem->external_data = ptr;
  mem->external_size = init_bytes;
  mem->resize_cb = allocView;

  g_wasm.memories[id] = std::move(holder);
  return id;
}

bool JsToWasmVal(JSGlobalObject* global, JSValue v, ValType t, Val& out, std::string& err) {
  auto& vm = global->vm();
  auto scope = DECLARE_CATCH_SCOPE(vm);
  switch (t) {
    case ValType::kI32: {
      int32_t n = v.toInt32(global);
      if (scope.exception()) {
        err = "cannot convert value to i32";
        (void)scope.tryClearException();
        return false;
      }
      out = Val::MakeI32(n);
      return true;
    }
    case ValType::kI64: {
      int64_t n = v.toBigInt64(global);
      if (scope.exception()) {
        err = "Cannot convert value to a BigInt";
        (void)scope.tryClearException();
        return false;
      }
      out = Val::MakeI64(n);
      return true;
    }
    case ValType::kF32: {
      double d = v.toNumber(global);
      if (scope.exception()) {
        err = "cannot convert value to f32";
        (void)scope.tryClearException();
        return false;
      }
      out = Val::MakeF32(static_cast<float>(d));
      return true;
    }
    case ValType::kF64: {
      double d = v.toNumber(global);
      if (scope.exception()) {
        err = "cannot convert value to f64";
        (void)scope.tryClearException();
        return false;
      }
      out = Val::MakeF64(d);
      return true;
    }
    case ValType::kFuncRef:
    case ValType::kExternRef: {
      if (v.isUndefinedOrNull()) {
        out = Val::MakeRef(t, -1);
      } else {
        out = Val::MakeRef(t, v.toInt32(global));
      }
      return true;
    }
    default:
      out = Val::MakeI32(0);
      return true;
  }
}

JSValue WasmValToJs(JSGlobalObject* global, const Val& v) {
  auto& vm = global->vm();
  switch (v.type) {
    case ValType::kI32:
      return NewNumber(vm, static_cast<double>(v.u.i32));
    case ValType::kI64:
      return JSC::JSBigInt::makeHeapBigIntOrBigInt32(global, v.u.i64);
    case ValType::kF32:
      return NewNumber(vm, static_cast<double>(v.u.f32));
    case ValType::kF64:
      return NewNumber(vm, v.u.f64);
    case ValType::kFuncRef:
    case ValType::kExternRef:
      return v.u.ref < 0 ? jsNull() : NewNumber(vm, static_cast<double>(v.u.ref));
    default:
      return jsUndefined();
  }
}

ValType ParseValTypeStr(const std::string& s) {
  if (s == "i32") return ValType::kI32;
  if (s == "i64") return ValType::kI64;
  if (s == "f32") return ValType::kF32;
  if (s == "f64") return ValType::kF64;
  if (s == "funcref" || s == "anyfunc") return ValType::kFuncRef;
  if (s == "externref") return ValType::kExternRef;
  return ValType::kVoid;
}

// ---------------------------------------------------------------------------
// Native functions exposed via internalBinding('wasm')
// ---------------------------------------------------------------------------

// validate(bytes) -> boolean
EncodedJSValue js_validate(JSGlobalObject*, CallFrame* frame) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsBoolean(false));
  }
  CompileResult res = CompileModule(data, len);
  return JSValue::encode(jsBoolean(res.ok));
}

// compile(bytes, sourceUrl?) -> { ok, moduleId?, error? }
EncodedJSValue js_compile(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  JSValue out_v = NewPlainObject(global);
  JSObject* out = out_v.getObject();

  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    SetProperty(global, out, "ok", jsBoolean(false));
    SetProperty(global, out, "error", NewString(vm, "Argument 0 must be a buffer source"));
    return JSValue::encode(out_v);
  }
  std::string url;
  if (frame->argumentCount() >= 2 && frame->argument(1).isString()) {
    url = ToUtf8(global, frame->argument(1));
  }
  CompileResult res = CompileModule(data, len, url);
  if (!res.ok) {
    SetProperty(global, out, "ok", jsBoolean(false));
    SetProperty(global, out, "error", NewString(vm, res.error));
    return JSValue::encode(out_v);
  }
  int32_t id = AllocId();
  g_wasm.modules[id] = std::move(res.module);
  SetProperty(global, out, "ok", jsBoolean(true));
  SetProperty(global, out, "moduleId", NewNumber(vm, id));
  return JSValue::encode(out_v);
}

// moduleExports(moduleId) -> [{ name, kind }]
EncodedJSValue js_moduleExports(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  int32_t id = frame->argument(0).toInt32(global);
  JSArray* arr = JSC::constructEmptyArray(global, nullptr);
  auto it = g_wasm.modules.find(id);
  if (it == g_wasm.modules.end()) return JSValue::encode(arr);
  uint32_t idx = 0;
  for (const auto& ed : it->second->exports) {
    JSValue o = NewPlainObject(global);
    SetProperty(global, o.getObject(), "name", NewString(vm, ed.name));
    SetProperty(global, o.getObject(), "kind", NewString(vm, ExternalKindName(ed.kind)));
    arr->putDirectIndex(global, idx++, o);
  }
  return JSValue::encode(arr);
}

// moduleImports(moduleId) -> [{ module, name, kind, ... }]
EncodedJSValue js_moduleImports(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  int32_t id = frame->argument(0).toInt32(global);
  JSArray* arr = JSC::constructEmptyArray(global, nullptr);
  auto it = g_wasm.modules.find(id);
  if (it == g_wasm.modules.end()) return JSValue::encode(arr);
  uint32_t idx = 0;
  for (const auto& imp : it->second->imports) {
    JSValue o = NewPlainObject(global);
    SetProperty(global, o.getObject(), "module", NewString(vm, imp.module));
    SetProperty(global, o.getObject(), "name", NewString(vm, imp.name));
    SetProperty(global, o.getObject(), "kind", NewString(vm, ExternalKindName(imp.kind)));
    arr->putDirectIndex(global, idx++, o);
  }
  return JSValue::encode(arr);
}

// moduleCustomSections(moduleId, sectionName) -> [Uint8Array, ...]
EncodedJSValue js_moduleCustomSections(JSGlobalObject* global, CallFrame* frame) {
  int32_t id = frame->argument(0).toInt32(global);
  std::string name = ToUtf8(global, frame->argument(1));
  JSArray* arr = JSC::constructEmptyArray(global, nullptr);
  auto it = g_wasm.modules.find(id);
  if (it == g_wasm.modules.end()) return JSValue::encode(arr);
  uint32_t idx = 0;
  for (const auto& cs : it->second->custom_sections) {
    if (cs.name == name) {
      JSValue u8 = NewUint8ArrayFrom(global, cs.bytes.data(), cs.bytes.size());
      arr->putDirectIndex(global, idx++, u8);
    }
  }
  return JSValue::encode(arr);
}

// createMemory(initial, maximum, hasMax, shared) -> memId
EncodedJSValue js_createMemory(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  uint32_t initial = static_cast<uint32_t>(frame->argument(0).toInt32(global));
  uint32_t maximum = static_cast<uint32_t>(frame->argument(1).toInt32(global));
  bool has_max = frame->argument(2).toBoolean(global);
  bool shared = frame->argument(3).toBoolean(global);

  auto mem = std::make_shared<MemoryObject>();
  mem->has_max = has_max;
  mem->max_pages = has_max ? maximum : kMaxPages;
  mem->shared = shared;
  mem->pages = initial;
  mem->external_size = static_cast<size_t>(initial) * kPageSize;
  int32_t id = RegisterMemoryWithJsBuffer(global, mem);
  return JSValue::encode(NewNumber(vm, id));
}

// memoryView(memId) -> Uint8Array (its .buffer is the live linear memory ArrayBuffer)
EncodedJSValue js_memoryView(JSGlobalObject* global, CallFrame* frame) {
  int32_t id = frame->argument(0).toInt32(global);
  auto it = g_wasm.memories.find(id);
  if (it == g_wasm.memories.end() || !it->second->js_view) return JSValue::encode(jsNull());
  return JSValue::encode(it->second->js_view->get());
}

// memoryGrow(memId, delta) -> oldPages (or -1)
EncodedJSValue js_memoryGrow(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  int32_t id = frame->argument(0).toInt32(global);
  uint32_t delta = static_cast<uint32_t>(frame->argument(1).toInt32(global));
  auto it = g_wasm.memories.find(id);
  if (it == g_wasm.memories.end()) return JSValue::encode(NewNumber(vm, -1));
  int32_t old = it->second->mem->Grow(delta);
  return JSValue::encode(NewNumber(vm, old));
}

// createTable(elemTypeStr, initial, maximum, hasMax) -> tableId
EncodedJSValue js_createTable(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  ValType et = ParseValTypeStr(ToUtf8(global, frame->argument(0)));
  uint32_t initial = static_cast<uint32_t>(frame->argument(1).toInt32(global));
  uint32_t maximum = static_cast<uint32_t>(frame->argument(2).toInt32(global));
  bool has_max = frame->argument(3).toBoolean(global);
  auto tbl = std::make_shared<TableObject>();
  tbl->elem_type = et;
  tbl->has_max = has_max;
  tbl->max_size = maximum;
  tbl->elems.assign(initial, -1);
  int32_t id = AllocId();
  g_wasm.tables[id] = std::move(tbl);
  return JSValue::encode(NewNumber(vm, id));
}

EncodedJSValue js_tableLength(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  int32_t id = frame->argument(0).toInt32(global);
  auto it = g_wasm.tables.find(id);
  if (it == g_wasm.tables.end()) return JSValue::encode(NewNumber(vm, 0));
  return JSValue::encode(NewNumber(vm, static_cast<double>(it->second->elems.size())));
}

EncodedJSValue js_tableGet(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  int32_t id = frame->argument(0).toInt32(global);
  uint32_t idx = static_cast<uint32_t>(frame->argument(1).toInt32(global));
  auto it = g_wasm.tables.find(id);
  if (it == g_wasm.tables.end() || idx >= it->second->elems.size()) {
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(NewNumber(vm, it->second->elems[idx]));
}

EncodedJSValue js_tableSet(JSGlobalObject* global, CallFrame* frame) {
  int32_t id = frame->argument(0).toInt32(global);
  uint32_t idx = static_cast<uint32_t>(frame->argument(1).toInt32(global));
  int32_t val = frame->argument(2).toInt32(global);
  auto it = g_wasm.tables.find(id);
  if (it == g_wasm.tables.end() || idx >= it->second->elems.size()) {
    return JSValue::encode(jsBoolean(false));
  }
  it->second->elems[idx] = val;
  return JSValue::encode(jsBoolean(true));
}

EncodedJSValue js_tableGrow(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  int32_t id = frame->argument(0).toInt32(global);
  uint32_t delta = static_cast<uint32_t>(frame->argument(1).toInt32(global));
  int32_t init_v = frame->argument(2).toInt32(global);
  auto it = g_wasm.tables.find(id);
  if (it == g_wasm.tables.end()) return JSValue::encode(NewNumber(vm, -1));
  return JSValue::encode(NewNumber(vm, it->second->Grow(delta, init_v)));
}

// createGlobal(typeStr, mutable, jsInitVal) -> globalId
EncodedJSValue js_createGlobal(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  ValType vt = ParseValTypeStr(ToUtf8(global, frame->argument(0)));
  bool mut = frame->argument(1).toBoolean(global);
  Val init;
  std::string err;
  if (!JsToWasmVal(global, frame->argument(2), vt, init, err)) {
    Throw(global, NewError(global, err));
    return JSValue::encode(jsUndefined());
  }
  auto g = std::make_shared<GlobalObject>();
  g->type = vt;
  g->mutable_ = mut;
  g->value = init;
  int32_t id = AllocId();
  g_wasm.globals[id] = std::move(g);
  return JSValue::encode(NewNumber(vm, id));
}

EncodedJSValue js_globalGet(JSGlobalObject* global, CallFrame* frame) {
  int32_t id = frame->argument(0).toInt32(global);
  auto it = g_wasm.globals.find(id);
  if (it == g_wasm.globals.end()) return JSValue::encode(jsUndefined());
  return JSValue::encode(WasmValToJs(global, it->second->value));
}

EncodedJSValue js_globalSet(JSGlobalObject* global, CallFrame* frame) {
  int32_t id = frame->argument(0).toInt32(global);
  auto it = g_wasm.globals.find(id);
  if (it == g_wasm.globals.end()) return JSValue::encode(jsBoolean(false));
  if (!it->second->mutable_) return JSValue::encode(jsBoolean(false));
  Val v;
  std::string err;
  if (!JsToWasmVal(global, frame->argument(1), it->second->type, v, err)) {
    Throw(global, NewError(global, err));
    return JSValue::encode(jsBoolean(false));
  }
  it->second->value = v;
  return JSValue::encode(jsBoolean(true));
}

// instantiate(moduleId, resolvedImportsArray) -> { ok, instanceId, exports, ... }
// resolvedImportsArray has one entry per module import in order:
//   func:   { kind: 'function', fn: JSFunction }
//   memory: { kind: 'memory', id: memId }
//   table:  { kind: 'table', id: tableId }
//   global: { kind: 'global', id: globalId } or { kind: 'global', value: jsVal }
EncodedJSValue js_instantiate(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  JSValue out_v = NewPlainObject(global);
  JSObject* out = out_v.getObject();

  int32_t mod_id = frame->argument(0).toInt32(global);
  auto mit = g_wasm.modules.find(mod_id);
  if (mit == g_wasm.modules.end()) {
    SetProperty(global, out, "ok", jsBoolean(false));
    SetProperty(global, out, "errorKind", NewString(vm, "link"));
    SetProperty(global, out, "error", NewString(vm, "Invalid WebAssembly.Module"));
    return JSValue::encode(out_v);
  }
  auto mod = mit->second;

  auto holder = std::make_shared<JsInstanceHolder>();
  std::vector<FuncEntry> imp_funcs;
  std::vector<std::shared_ptr<TableObject>> imp_tables;
  std::vector<std::shared_ptr<MemoryObject>> imp_memories;
  std::vector<std::shared_ptr<GlobalObject>> imp_globals;
  std::vector<int32_t> imp_mem_ids;
  std::vector<int32_t> imp_tbl_ids;
  std::vector<int32_t> imp_glb_ids;

  JSObject* imp_arr = frame->argument(1).isObject() ? frame->argument(1).getObject() : nullptr;
  for (uint32_t i = 0; i < mod->imports.size(); ++i) {
    const auto& desc = mod->imports[i];
    if (!imp_arr) {
      SetProperty(global, out, "ok", jsBoolean(false));
      SetProperty(global, out, "errorKind", NewString(vm, "link"));
      SetProperty(global, out, "error", NewString(vm, "Missing import " + desc.module + "." + desc.name));
      return JSValue::encode(out_v);
    }
    JSValue entry_v = imp_arr->getIndex(global, i);
    JSObject* entry = entry_v.isObject() ? entry_v.getObject() : nullptr;
    if (!entry) {
      SetProperty(global, out, "ok", jsBoolean(false));
      SetProperty(global, out, "errorKind", NewString(vm, "link"));
      SetProperty(global, out, "error", NewString(vm, "Missing import " + desc.module + "." + desc.name));
      return JSValue::encode(out_v);
    }
    switch (desc.kind) {
      case ExternalKind::kFunc: {
        JSValue fn_v = GetProperty(global, entry, "fn");
        if (!fn_v.isCallable()) {
          SetProperty(global, out, "ok", jsBoolean(false));
          SetProperty(global, out, "errorKind", NewString(vm, "link"));
          SetProperty(global, out, "error", NewString(vm, "Import " + desc.module + "." + desc.name + " must be a function"));
          return JSValue::encode(out_v);
        }
        uint32_t host_id = static_cast<uint32_t>(holder->host_funcs.size());
        HostFuncEntry hf;
        hf.fn = std::make_unique<JSC::Strong<JSC::Unknown>>(vm, fn_v);
        hf.sig = mod->types[desc.type_idx];
        holder->host_funcs.push_back(std::move(hf));

        FuncEntry fe;
        fe.is_host = true;
        fe.type_idx = desc.type_idx;
        fe.host_id = host_id;
        fe.sig = mod->types[desc.type_idx];
        imp_funcs.push_back(std::move(fe));
        break;
      }
      case ExternalKind::kMemory: {
        int32_t mem_id = GetProperty(global, entry, "id").toInt32(global);
        auto it = g_wasm.memories.find(mem_id);
        if (it == g_wasm.memories.end()) {
          SetProperty(global, out, "ok", jsBoolean(false));
          SetProperty(global, out, "errorKind", NewString(vm, "link"));
          SetProperty(global, out, "error", NewString(vm, "Import " + desc.module + "." + desc.name + " must be a WebAssembly.Memory"));
          return JSValue::encode(out_v);
        }
        auto m = it->second->mem;
        if (m->pages < desc.limits.initial ||
            (desc.limits.has_max && (!m->has_max || m->max_pages > desc.limits.maximum))) {
          SetProperty(global, out, "ok", jsBoolean(false));
          SetProperty(global, out, "errorKind", NewString(vm, "link"));
          SetProperty(global, out, "error", NewString(vm, "Incompatible imported memory limits"));
          return JSValue::encode(out_v);
        }
        imp_memories.push_back(m);
        imp_mem_ids.push_back(mem_id);
        break;
      }
      case ExternalKind::kTable: {
        int32_t tbl_id = GetProperty(global, entry, "id").toInt32(global);
        auto it = g_wasm.tables.find(tbl_id);
        if (it == g_wasm.tables.end()) {
          SetProperty(global, out, "ok", jsBoolean(false));
          SetProperty(global, out, "errorKind", NewString(vm, "link"));
          SetProperty(global, out, "error", NewString(vm, "Import " + desc.module + "." + desc.name + " must be a WebAssembly.Table"));
          return JSValue::encode(out_v);
        }
        imp_tables.push_back(it->second);
        imp_tbl_ids.push_back(tbl_id);
        break;
      }
      case ExternalKind::kGlobal: {
        JSValue id_v = GetProperty(global, entry, "id");
        if (id_v.isNumber()) {
          int32_t glb_id = id_v.toInt32(global);
          auto it = g_wasm.globals.find(glb_id);
          if (it == g_wasm.globals.end() || it->second->type != desc.global_type ||
              it->second->mutable_ != desc.global_mutable) {
            SetProperty(global, out, "ok", jsBoolean(false));
            SetProperty(global, out, "errorKind", NewString(vm, "link"));
            SetProperty(global, out, "error", NewString(vm, "Incompatible imported global"));
            return JSValue::encode(out_v);
          }
          imp_globals.push_back(it->second);
          imp_glb_ids.push_back(glb_id);
        } else {
          if (desc.global_mutable) {
            SetProperty(global, out, "ok", jsBoolean(false));
            SetProperty(global, out, "errorKind", NewString(vm, "link"));
            SetProperty(global, out, "error", NewString(vm, "Mutable global import must be a WebAssembly.Global"));
            return JSValue::encode(out_v);
          }
          Val v;
          std::string err;
          if (!JsToWasmVal(global, GetProperty(global, entry, "value"), desc.global_type, v, err)) {
            SetProperty(global, out, "ok", jsBoolean(false));
            SetProperty(global, out, "errorKind", NewString(vm, "link"));
            SetProperty(global, out, "error", NewString(vm, err));
            return JSValue::encode(out_v);
          }
          auto g = std::make_shared<GlobalObject>();
          g->type = desc.global_type;
          g->mutable_ = false;
          g->value = v;
          int32_t glb_id = AllocId();
          g_wasm.globals[glb_id] = g;
          imp_globals.push_back(g);
          imp_glb_ids.push_back(glb_id);
        }
        break;
      }
    }
  }

  // Host function call trampoline
  std::weak_ptr<JsInstanceHolder> weak_holder = holder;
  HostCallFn host_cb = [global, weak_holder](uint32_t host_id,
                                             const std::vector<Val>& args,
                                             std::vector<Val>& results,
                                             std::string& err_msg) -> bool {
    auto h = weak_holder.lock();
    if (!h || host_id >= h->host_funcs.size()) {
      err_msg = "invalid host function";
      return false;
    }
    auto& vm = global->vm();
    auto scope = DECLARE_CATCH_SCOPE(vm);
    const auto& hf = h->host_funcs[host_id];
    JSValue fn = hf.fn->get();
    JSC::MarkedArgumentBuffer arg_buf;
    for (const auto& a : args) arg_buf.append(WasmValToJs(global, a));
    auto call_data = JSC::getCallData(fn);
    JSValue ret = JSC::call(global, fn, call_data, jsUndefined(), arg_buf);
    if (scope.exception()) {
      JSValue ex = scope.exception()->value();
      err_msg = ToUtf8(global, ex);
      (void)scope.tryClearException();
      return false;
    }
    results.clear();
    if (hf.sig.results.size() == 1) {
      Val rv;
      if (!JsToWasmVal(global, ret, hf.sig.results[0], rv, err_msg)) return false;
      results.push_back(rv);
    } else if (hf.sig.results.size() > 1 && ret.isObject()) {
      JSObject* arr = ret.getObject();
      for (uint32_t k = 0; k < hf.sig.results.size(); ++k) {
        Val rv;
        if (!JsToWasmVal(global, arr->getIndex(global, k), hf.sig.results[k], rv, err_msg)) return false;
        results.push_back(rv);
      }
    }
    return true;
  };

  std::shared_ptr<Instance> inst;
  std::string err;
  bool is_link_err = false;
  TrapInfo trap;
  if (!InstantiateModule(mod, imp_funcs, imp_tables, imp_memories, imp_globals,
                         host_cb, inst, err, is_link_err, trap)) {
    SetProperty(global, out, "ok", jsBoolean(false));
    SetProperty(global, out, "errorKind", NewString(vm, is_link_err ? "link" : "runtime"));
    SetProperty(global, out, "error", NewString(vm, err));
    if (trap.trapped) {
      SetProperty(global, out, "funcIndex", NewNumber(vm, trap.func_index));
      SetProperty(global, out, "offset", NewNumber(vm, trap.bytecode_offset));
      SetProperty(global, out, "sourceUrl", NewString(vm, mod->source_url));
    }
    return JSValue::encode(out_v);
  }

  holder->inst = inst;
  // Register defined memories with live JS ArrayBuffers, plus tables and globals.
  holder->memory_ids = imp_mem_ids;
  for (size_t i = imp_memories.size(); i < inst->memories.size(); ++i) {
    holder->memory_ids.push_back(RegisterMemoryWithJsBuffer(global, inst->memories[i]));
  }
  holder->table_ids = imp_tbl_ids;
  for (size_t i = imp_tables.size(); i < inst->tables.size(); ++i) {
    int32_t tid = AllocId();
    g_wasm.tables[tid] = inst->tables[i];
    holder->table_ids.push_back(tid);
  }
  holder->global_ids = imp_glb_ids;
  for (size_t i = imp_globals.size(); i < inst->globals.size(); ++i) {
    int32_t gid = AllocId();
    g_wasm.globals[gid] = inst->globals[i];
    holder->global_ids.push_back(gid);
  }

  int32_t inst_id = AllocId();
  g_wasm.instances[inst_id] = holder;

  // Build exports metadata array for JS wrapper construction
  JSArray* exps = JSC::constructEmptyArray(global, nullptr);
  uint32_t eidx = 0;
  for (const auto& ed : mod->exports) {
    JSValue eo = NewPlainObject(global);
    SetProperty(global, eo.getObject(), "name", NewString(vm, ed.name));
    SetProperty(global, eo.getObject(), "kind", NewString(vm, ExternalKindName(ed.kind)));
    switch (ed.kind) {
      case ExternalKind::kFunc:
        SetProperty(global, eo.getObject(), "index", NewNumber(vm, ed.index));
        SetProperty(global, eo.getObject(), "arity", NewNumber(vm, static_cast<double>(inst->funcs[ed.index].sig.params.size())));
        break;
      case ExternalKind::kMemory:
        SetProperty(global, eo.getObject(), "id", NewNumber(vm, holder->memory_ids[ed.index]));
        break;
      case ExternalKind::kTable:
        SetProperty(global, eo.getObject(), "id", NewNumber(vm, holder->table_ids[ed.index]));
        break;
      case ExternalKind::kGlobal:
        SetProperty(global, eo.getObject(), "id", NewNumber(vm, holder->global_ids[ed.index]));
        SetProperty(global, eo.getObject(), "valueType", NewString(vm, ValTypeName(inst->globals[ed.index]->type)));
        SetProperty(global, eo.getObject(), "mutable", jsBoolean(inst->globals[ed.index]->mutable_));
        break;
    }
    exps->putDirectIndex(global, eidx++, eo);
  }

  SetProperty(global, out, "ok", jsBoolean(true));
  SetProperty(global, out, "instanceId", NewNumber(vm, inst_id));
  SetProperty(global, out, "exports", exps);
  return JSValue::encode(out_v);
}

// callExport(instanceId, funcIdx, argsArray) -> { ok, results?, error?, funcIndex?, offset?, sourceUrl? }
EncodedJSValue js_callExport(JSGlobalObject* global, CallFrame* frame) {
  auto& vm = global->vm();
  JSValue out_v = NewPlainObject(global);
  JSObject* out = out_v.getObject();

  int32_t inst_id = frame->argument(0).toInt32(global);
  uint32_t func_idx = static_cast<uint32_t>(frame->argument(1).toInt32(global));
  auto it = g_wasm.instances.find(inst_id);
  if (it == g_wasm.instances.end() || func_idx >= it->second->inst->funcs.size()) {
    SetProperty(global, out, "ok", jsBoolean(false));
    SetProperty(global, out, "error", NewString(vm, "invalid WebAssembly function"));
    return JSValue::encode(out_v);
  }
  auto& inst = *it->second->inst;
  const FuncType& sig = inst.funcs[func_idx].sig;

  std::vector<Val> args(sig.params.size());
  JSObject* js_args = frame->argument(2).isObject() ? frame->argument(2).getObject() : nullptr;
  for (uint32_t i = 0; i < sig.params.size(); ++i) {
    JSValue av = js_args ? js_args->getIndex(global, i) : jsUndefined();
    std::string err;
    if (!JsToWasmVal(global, av, sig.params[i], args[i], err)) {
      SetProperty(global, out, "ok", jsBoolean(false));
      SetProperty(global, out, "errorKind", NewString(vm, "type"));
      SetProperty(global, out, "error", NewString(vm, err));
      return JSValue::encode(out_v);
    }
  }

  std::vector<Val> results;
  TrapInfo trap;
  if (!CallFunction(inst, func_idx, args, results, trap, 0)) {
    SetProperty(global, out, "ok", jsBoolean(false));
    SetProperty(global, out, "errorKind", NewString(vm, "runtime"));
    SetProperty(global, out, "error", NewString(vm, trap.message));
    SetProperty(global, out, "funcIndex", NewNumber(vm, trap.func_index));
    SetProperty(global, out, "offset", NewNumber(vm, trap.bytecode_offset));
    SetProperty(global, out, "sourceUrl", NewString(vm, inst.module->source_url));
    return JSValue::encode(out_v);
  }

  SetProperty(global, out, "ok", jsBoolean(true));
  if (results.empty()) {
    SetProperty(global, out, "value", jsUndefined());
  } else if (results.size() == 1) {
    SetProperty(global, out, "value", WasmValToJs(global, results[0]));
  } else {
    JSArray* rarr = JSC::constructEmptyArray(global, nullptr);
    for (uint32_t i = 0; i < results.size(); ++i) {
      rarr->putDirectIndex(global, i, WasmValToJs(global, results[i]));
    }
    SetProperty(global, out, "value", rarr);
  }
  return JSValue::encode(out_v);
}

EncodedJSValue ProvideWasm(JSGlobalObject* global, const std::string&) {
  JSValue obj_v = NewPlainObject(global);
  JSObject* obj = obj_v.getObject();
  auto add = [&](const char* name, JSC::NativeFunction fn) {
    SetProperty(global, obj, name, NewFunction(global, name, fn));
  };
  add("validate", js_validate);
  add("compile", js_compile);
  add("moduleExports", js_moduleExports);
  add("moduleImports", js_moduleImports);
  add("moduleCustomSections", js_moduleCustomSections);
  add("createMemory", js_createMemory);
  add("memoryView", js_memoryView);
  add("memoryGrow", js_memoryGrow);
  add("createTable", js_createTable);
  add("tableLength", js_tableLength);
  add("tableGet", js_tableGet);
  add("tableSet", js_tableSet);
  add("tableGrow", js_tableGrow);
  add("createGlobal", js_createGlobal);
  add("globalGet", js_globalGet);
  add("globalSet", js_globalSet);
  add("instantiate", js_instantiate);
  add("callExport", js_callExport);
  return JSValue::encode(obj_v);
}

}  // namespace

const BindingRegistrar kWasmRegistrar("wasm", ProvideWasm);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
