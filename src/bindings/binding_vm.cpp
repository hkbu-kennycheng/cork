// Cork — `vm` module native binding (`internalBinding('vm')`).
//
// Provides JSC realm (context) creation and script evaluation:
//   createContext(value) -> context id (int32)
//   isContext(value) -> bool (value is a JSC global object / realm)
//   runInContext(code, ctxId, origin) -> [ok, value, thrown]
//   runInThisContext(code, origin) -> [ok, value, thrown]
//
// Realms are plain JSC realm globals (VmRealmGlobal, a JSGlobalObject
// subclass — Cork's own CorkGlobalObject carries Node-turn-model state that
// must not be duplicated per-realm). The registry holds strong roots.
// Results are [ok, value, thrown]: lib/vm.js re-throws the exception value by
// reference so cross-realm Error objects keep their realm prototypes and
// identity (Node's vm semantics).

#if CORK_ENABLE_JSC

#include "bindings/binding_common.hpp"
#include <wtf/Ref.h>  // NotNull lives in wtf
#include "engine/cork_global_object.hpp"

#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/PropertyNameArray.h>
#include <JavaScriptCore/SourceOrigin.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>
#include <JavaScriptCore/Structure.h>
#include <JavaScriptCore/StructureInlines.h>
#include <JavaScriptCore/VM.h>
#include <wtf/URL.h>
#include <wtf/Ref.h>
#include <wtf/RefCounted.h>
#include <wtf/Vector.h>
#include <wtf/text/WTFString.h>

#include <cstdint>
#include <filesystem>
#include <string>
#include <unordered_map>

namespace cork {
namespace bindings {
namespace {

// CREATE_METHOD_TABLE references JSCastingHelpers at the use site (see
// cork_global_object.cpp, which defines the same alias).
namespace JSCastingHelpers = JSC::JSCastingHelpers;

// Minimal JSC realm global: a plain JSGlobalObject with an accessible
// constructor (JSGlobalObject's ctor is protected).
class VmRealmGlobal final : public JSC::JSGlobalObject {
 public:
  using Base = JSC::JSGlobalObject;
  static const JSC::ClassInfo s_info;
  static const JSC::ClassInfo* info() { return &s_info; }

  VmRealmGlobal(JSC::VM& vm, JSC::Structure* structure,
                CorkGlobalObject* host, bool use_main_loader)
      : Base(vm, structure, globalObjectMethodTable()),
        host_(host),
        use_main_loader_(use_main_loader) {}

  static VmRealmGlobal* create(JSC::VM& vm, JSC::Structure* structure,
                               CorkGlobalObject* host, bool use_main_loader) {
    auto* cell =
        new (NotNull, JSC::allocateCell<VmRealmGlobal>(vm))
            VmRealmGlobal(vm, structure, host, use_main_loader);
    cell->finishCreation(vm);
    return cell;
  }

  static JSC::Structure* createStructure(JSC::VM& vm, JSC::JSValue prototype) {
    JSC::Structure* result = JSC::Structure::create(
        vm, nullptr, prototype,
        JSC::TypeInfo(JSC::GlobalObjectType, StructureFlags), info());
    result->setTransitionWatchpointIsLikelyToBeFired(true);
    return result;
  }

  static JSC::JSPromise* moduleLoaderImportModule(
      JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader* loader,
      JSC::JSString* moduleNameValue,
      WTF::RefPtr<JSC::ScriptFetchParameters> parameters,
      const JSC::SourceOrigin& sourceOrigin, bool deferred) {
    auto* self = static_cast<VmRealmGlobal*>(globalObject);
    if (self->use_main_loader_ && self->host_) {
      JSC::SourceOrigin eff = sourceOrigin;
      if (eff.isNull() || eff.string().isEmpty() || !eff.string().startsWith("file://"_s)) {
        std::error_code ec;
        std::string cwd = std::filesystem::current_path(ec).string();
        std::string url = "file://" + cwd + "/evalmachine.<anonymous>";
        eff = JSC::SourceOrigin{WTF::URL(WTF::String::fromUTF8(url))};
      }
      return static_cast<JSC::JSGlobalObject*>(self->host_)->globalObjectMethodTable()->moduleLoaderImportModule(
          self->host_, loader, moduleNameValue, WTF::move(parameters),
          eff, deferred);
    }
    JSC::VM& vm = globalObject->vm();
    JSC::JSObject* errObj = JSC::createTypeError(
        globalObject, "A dynamic import callback was not specified."_s);
    errObj->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s),
                      JSC::jsString(vm, WTF::String("ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING"_s)));
    return JSC::JSPromise::rejectedPromise(globalObject, errObj);
  }

  static void promiseRejectionTracker(JSC::JSGlobalObject*, JSC::JSPromise*,
                                      JSC::JSPromiseRejectionOperation) {}
  static void reportUncaughtExceptionAtEventLoop(JSC::JSGlobalObject*,
                                                 JSC::Exception*) {}

  static const JSC::GlobalObjectMethodTable* globalObjectMethodTable() {
    static constexpr JSC::GlobalObjectMethodTable table{
        &supportsRichSourceInfo,
        &shouldInterruptScript,
        &javaScriptRuntimeFlags,
        &shouldInterruptScriptBeforeTimeout,
        &moduleLoaderImportModule,
        nullptr,  // moduleLoaderResolve
        nullptr,  // moduleLoaderFetch
        nullptr,  // moduleLoaderCreateImportMetaProperties
        nullptr,  // moduleLoaderEvaluate
        &promiseRejectionTracker,
        &reportUncaughtExceptionAtEventLoop,
        &currentScriptExecutionOwner,
        &scriptExecutionStatus,
        &reportViolationForUnsafeEval,
        nullptr,  // defaultLanguage
        nullptr,  // compileStreaming
        nullptr,  // instantiateStreaming
        nullptr,  // deriveShadowRealmGlobalObject
        &codeForEval,
        &canCompileStrings,
        &trustedScriptStructure,
    };
    return &table;
  }

 private:
  CorkGlobalObject* host_;
  bool use_main_loader_;
};

const JSC::ClassInfo VmRealmGlobal::s_info = {
    "VmRealmGlobal"_s, &JSC::JSGlobalObject::s_info, nullptr, nullptr,
    CREATE_METHOD_TABLE(VmRealmGlobal)};

thread_local std::unordered_map<int32_t, JSC::Strong<JSC::JSGlobalObject>> g_contexts;
thread_local int32_t g_next_context_id = 1;

JSC::JSGlobalObject* ContextById(JSC::VM& vm, int32_t id) {
  (void)vm;
  auto it = g_contexts.find(id);
  if (it == g_contexts.end()) return nullptr;
  return it->second.get();
}

// Builds the [ok, value, thrown] triple as a plain JS array.
JSC::JSValue MakeResult(JSC::JSGlobalObject* global, JSC::JSValue value,
                        bool thrown) {
  JSC::VM& vm = global->vm();
  JSC::JSArray* arr = JSC::JSArray::tryCreate(
      vm,
      global->arrayStructureForIndexingTypeDuringAllocation(
          JSC::ArrayWithContiguous),
      3);
  arr->putDirectIndex(global, 0, JSC::jsBoolean(!thrown));
  arr->putDirectIndex(global, 1, value);
  arr->putDirectIndex(global, 2, JSC::jsBoolean(thrown));
  return arr;
}

// Evaluate `code` as a top-level program in `realm`.
JSC::JSValue EvaluateInRealm(JSC::JSGlobalObject* caller_global,
                             JSC::JSGlobalObject* realm,
                             const WTF::String& code,
                             const WTF::String& origin) {
  JSC::VM& vm = caller_global->vm();
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::SourceOrigin source_origin{WTF::URL(origin)};
  JSC::SourceCode source = JSC::makeSource(
      code, WTF::move(source_origin), JSC::SourceTaintedOrigin::Untainted,
      origin);

  WTF::NakedPtr<JSC::Exception> exception;
  JSC::JSValue result =
      JSC::evaluate(realm, source, JSC::jsUndefined(), exception);
  if (exception) {
    JSC::JSValue ex_value = exception->value();
    (void)scope.tryClearException();
    return MakeResult(caller_global, ex_value, true);
  }
  return MakeResult(caller_global, result, false);
}

// createContext(value) -> id. Copies own enumerable properties of `value`
// into a fresh realm global (the minimum-viable Node contextify semantics).
JSC::EncodedJSValue JsCreateContext(JSC::JSGlobalObject* global,
                                    JSC::CallFrame* call_frame) {
  JSC::VM& vm = global->vm();
  JSC::JSValue sandbox = call_frame->argument(0);

  bool use_main_loader = call_frame->argument(1).toBoolean(global);
  auto* host = dynamicDowncast<CorkGlobalObject>(global);
  JSC::Structure* structure = VmRealmGlobal::createStructure(vm, JSC::jsNull());
  JSC::JSGlobalObject* realm = VmRealmGlobal::create(vm, structure, host, use_main_loader);

  if (sandbox.isObject()) {
    JSC::JSObject* src = sandbox.getObject();
    JSC::PropertyNameArrayBuilder builder(vm, JSC::PropertyNameMode::Strings,
                                          JSC::PrivateSymbolMode::Exclude);
    JSC::JSObject::getOwnPropertyNames(src, global, builder,
                                       JSC::DontEnumPropertiesMode::Exclude);
    for (const auto& ident : builder) {
      JSC::JSValue v = src->get(global, ident);
      realm->putDirect(vm, ident, v);
    }
  }

  int32_t id = g_next_context_id++;
  g_contexts.emplace(id, JSC::Strong<JSC::JSGlobalObject>(vm, realm));
  return JSC::JSValue::encode(JSC::jsNumber(id));
}

// setGlobal(ctxId, name, value) -> undefined. Used by lib/vm.js to (re-)sync
// sandbox properties into the realm global before each run.
JSC::EncodedJSValue JsSetGlobal(JSC::JSGlobalObject* global,
                                JSC::CallFrame* call_frame) {
  JSC::VM& vm = global->vm();
  int32_t ctx_id = call_frame->argument(0).toInt32(global);
  WTF::String name = call_frame->argument(1).toWTFString(global);
  JSC::JSValue value = call_frame->argument(2);

  JSC::JSGlobalObject* realm = ContextById(vm, ctx_id);
  if (!realm) {
    return JSC::JSValue::encode(JSC::jsUndefined());
  }
  realm->putDirect(vm, JSC::Identifier::fromString(vm, name), value);
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// getGlobals(ctxId) -> object. Returns the realm global's own *enumerable*
// string properties (user globals; JSC built-ins are non-enumerable). Used by
// lib/vm.js to copy sandbox-visible globals back after a run (Node's
// contextify keeps sandbox properties live by reference).
JSC::EncodedJSValue JsGetGlobals(JSC::JSGlobalObject* global,
                                 JSC::CallFrame* call_frame) {
  JSC::VM& vm = global->vm();
  auto scope = DECLARE_THROW_SCOPE(vm);
  int32_t ctx_id = call_frame->argument(0).toInt32(global);

  JSC::JSObject* out = NewPlainObject(global).getObject();
  JSC::JSGlobalObject* realm = ContextById(vm, ctx_id);
  if (!realm) {
    return JSC::JSValue::encode(out);
  }
  JSC::PropertyNameArrayBuilder builder(vm, JSC::PropertyNameMode::Strings,
                                        JSC::PrivateSymbolMode::Exclude);
  JSC::JSObject::getOwnPropertyNames(realm, realm, builder,
                                     JSC::DontEnumPropertiesMode::Exclude);
  RETURN_IF_EXCEPTION(scope, JSC::JSValue::encode(out));
  for (const auto& ident : builder) {
    JSC::JSValue v = realm->get(realm, ident);
    (void)scope.tryClearException();
    out->putDirect(vm, ident, v);
  }
  return JSC::JSValue::encode(out);
}

// isContext(value) -> bool
JSC::EncodedJSValue JsIsContext(JSC::JSGlobalObject* global,
                                JSC::CallFrame* call_frame) {
  (void)global;
  JSC::JSValue v = call_frame->argument(0);
  if (!v.isCell()) return JSC::JSValue::encode(JSC::jsBoolean(false));
  const bool is = v.asCell()->inherits<JSC::JSGlobalObject>();
  return JSC::JSValue::encode(JSC::jsBoolean(is));
}

// runInContext(code, ctxId, origin) -> [ok, value, thrown]
JSC::EncodedJSValue JsRunInContext(JSC::JSGlobalObject* global,
                                   JSC::CallFrame* call_frame) {
  JSC::VM& vm = global->vm();
  WTF::String code = call_frame->argument(0).toWTFString(global);
  int32_t ctx_id = call_frame->argument(1).toInt32(global);
  WTF::String origin = call_frame->argument(2).toWTFString(global);

  JSC::JSGlobalObject* realm = ContextById(vm, ctx_id);
  if (!realm) {
    return JSC::JSValue::encode(
        MakeResult(global, NewString(vm, "Context has been disposed"), true));
  }
  return JSC::JSValue::encode(EvaluateInRealm(global, realm, code, origin));
}

// runInThisContext(code, origin) -> [ok, value, thrown]
JSC::EncodedJSValue JsRunInThisContext(JSC::JSGlobalObject* global,
                                       JSC::CallFrame* call_frame) {
  WTF::String code = call_frame->argument(0).toWTFString(global);
  WTF::String origin = call_frame->argument(1).toWTFString(global);
  return JSC::JSValue::encode(EvaluateInRealm(global, global, code, origin));
}

JSC::EncodedJSValue ProvideVm(JSC::JSGlobalObject* global,
                              const std::string& name) {
  (void)name;
  JSC::JSObject* target = NewPlainObject(global).getObject();
  auto reg = [&](const char* name, JSC::NativeFunction fn) {
    SetProperty(global, target, name, NewFunction(global, name, fn));
  };
  reg("createContext", JsCreateContext);
  reg("setGlobal", JsSetGlobal);
  reg("getGlobals", JsGetGlobals);
  reg("isContext", JsIsContext);
  reg("runInContext", JsRunInContext);
  reg("runInThisContext", JsRunInThisContext);
  return JSC::JSValue::encode(target);
}

const BindingRegistrar kVmRegistrar("vm", ProvideVm);

}  // namespace
}  // namespace bindings
}  // namespace cork

#endif  // CORK_ENABLE_JSC
