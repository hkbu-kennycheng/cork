// CorkGlobalObject implementation. Compiled only when CORK_ENABLE_JSC=ON.
//
// The JSC headers are pulled in here, not in the public header, so host-only
// tests and the ABI tests build without JSCOnly.

#if CORK_ENABLE_JSC

#include "engine/cork_global_object.hpp"

#include <JavaScriptCore/APICast.h>
#include <JavaScriptCore/ArgList.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/Error.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/Identifier.h>
#include <JavaScriptCore/InternalFunction.h>
#include <JavaScriptCore/JSCast.h>
#include <JavaScriptCore/JSCJSValuePropertyInlines.h>
#include <JavaScriptCore/JSCellInlines.h>
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/JSModuleRecord.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSPromiseConstructor.h>
#include <JavaScriptCore/runtime/JSPromisePrototype.h>
#include <JavaScriptCore/JSCell.h>
#include <JavaScriptCore/JSSourceCode.h>
#include <JavaScriptCore/JSStringInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <JavaScriptCore/ScriptFetcher.h>
#include <JavaScriptCore/SourceCode.h>
#include <JavaScriptCore/SourceOrigin.h>
#include <JavaScriptCore/SourceTaintedOrigin.h>
#include <JavaScriptCore/StructureInlines.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/VM.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/WTFString.h>

#include <cstdio>
#include <string>

#include "bindings/binding_common.hpp"
#include "engine/cork_vm.hpp"
#include "loader/builtin_registry.hpp"
#include "loader/cjs_loader.hpp"
#include "loader/esm_loader.hpp"
#include "loader/resolver.hpp"

namespace cork {

// internalBinding(name) — native binding registry lookup (defined below).
JSC::EncodedJSValue InternalBindingTrampoline(JSC::JSGlobalObject* global,
                                              JSC::CallFrame* frame);

namespace {

WTF::String ToWtf(const std::string& s) {
  return WTF::String::fromUTF8(std::span<const char>(s.data(), s.size()));
}

std::string FromWtf(const WTF::String& s) {
  auto utf8 = s.utf8();
  auto span = utf8.span();
  return std::string(span.data(), span.size());
}

// Root parent for builtin requires: bootstrap has no referencing module, so
// resolve builtins directly (they are looked up by id, ignoring the dir).
constexpr const char* kRootParent = "/";

// NOTE: JSValue::toWTFString / JSObject::get need a catchable ExceptionScope
// context; when called from a non-JS host stack (after evaluate() returns)
// they can silently yield an empty string. So this helper clears any pending
// exception first, stringifies on a guarded scope, and always falls back to
// "Error"/"<value>" so the fatal printout is never blank.
std::string ExceptionString(JSC::JSGlobalObject* global,
                            JSC::JSValue exception) {
  JSC::VM& vm = global->vm();
  auto guard = DECLARE_THROW_SCOPE(vm);
  // A pending exception left by the failing evaluate() must be cleared before
  // getters can run, otherwise every property lookup returns undefined.
  guard.tryClearException();
  if (exception.isObject()) {
    JSC::JSObject* obj = dynamicDowncast<JSC::JSObject>(exception);
    if (obj) {
      JSC::JSValue message =
          obj->get(global, JSC::Identifier::fromString(vm, "message"_s));
      JSC::JSValue stack =
          obj->get(global, JSC::Identifier::fromString(vm, "stack"_s));
      if (guard.exception()) guard.tryClearException();
      std::string msg = message.isString() ? FromWtf(message.toWTFString(global)) : "";
      if (guard.exception()) { guard.tryClearException(); msg.clear(); }
      std::string out = stack.isString() ? FromWtf(stack.toWTFString(global)) : "";
      if (guard.exception()) { guard.tryClearException(); out.clear(); }
      if (!msg.empty() && !out.empty()) return msg + "\n" + out;
      if (!msg.empty()) return msg;
      if (!out.empty()) return out;
      return "Error";
    }
  }
  JSC::JSString* s = exception.toString(global);
  std::string result = (s && !guard.exception()) ? FromWtf(s->value(global)) : "";
  if (guard.exception()) guard.tryClearException();
  if (result.empty()) result = "Uncaught exception";
  return result;
}

}  // namespace

// internalBinding(name) — native binding registry lookup.
JSC_DEFINE_HOST_FUNCTION(InternalBindingTrampoline, (JSC::JSGlobalObject* global,
                                                    JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = JSC::ThrowScope(vm);
  WTF::String name = frame->argument(0).toWTFString(global);
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  JSC::EncodedJSValue value = loader::BuiltinRegistry::instance().InternalBinding(
      global, FromWtf(name));
  if (!value) {
    JSC::throwTypeError(global, scope,
                        WTF::makeString("No such built-in module: "_s, name));
    return JSC::encodedJSUndefined();
  }
  return value;
}

// Static plumbing -----------------------------------------------------------

// ClassInfo.h's CREATE_METHOD_TABLE macro expands `JSCastingHelpers::...`
// unqualified (WebCore compiles it from inside namespace JSC). Alias it into
// `cork` so the macro expands correctly here.
namespace JSCastingHelpers = JSC::JSCastingHelpers;

const JSC::ClassInfo CorkGlobalObject::s_info = {
    "GlobalObject"_s, &Base::s_info, nullptr, nullptr,
    CREATE_METHOD_TABLE(CorkGlobalObject)};

CorkGlobalObject::CorkGlobalObject(JSC::VM& vm, JSC::Structure* structure)
    : Base(vm, structure, globalObjectMethodTable()) {}

CorkGlobalObject* CorkGlobalObject::create(JSC::VM& vm,
                                           JSC::Structure* structure,
                                           CorkVM* cork) {
  auto* cell = new (NotNull, JSC::allocateCell<CorkGlobalObject>(vm))
      CorkGlobalObject(vm, structure);
  cell->cork_ = cork;
  cell->finishCreation(vm);
  return cell;
}

JSC::Structure* CorkGlobalObject::createStructure(JSC::VM& vm,
                                                  JSC::JSValue prototype) {
  JSC::Structure* result = JSC::Structure::create(
      vm, nullptr, prototype,
      JSC::TypeInfo(JSC::GlobalObjectType, StructureFlags), info());
  result->setTransitionWatchpointIsLikelyToBeFired(true);
  return result;
}

const JSC::GlobalObjectMethodTable* CorkGlobalObject::globalObjectMethodTable() {
  static constexpr JSC::GlobalObjectMethodTable table{
      &supportsRichSourceInfo,
      &shouldInterruptScript,
      &javaScriptRuntimeFlags,
      &shouldInterruptScriptBeforeTimeout,
      nullptr,  // moduleLoaderImportModule (default importModule is used)
      &moduleLoaderResolve,
      &moduleLoaderFetch,
      &moduleLoaderCreateImportMetaProperties,
      nullptr,  // moduleLoaderEvaluate (default evaluateNonVirtual)
      &promiseRejectionTracker,
      &reportUncaughtExceptionAtEventLoop,
      &currentScriptExecutionOwner,
      &scriptExecutionStatus,
      &reportViolationForUnsafeEval,
      nullptr,  // defaultLanguage
      nullptr,  // compileStreaming
      nullptr,  // instantiateStreaming
      &deriveShadowRealmGlobalObject,
      &codeForEval,
      &canCompileStrings,
      &trustedScriptStructure,
  };
  return &table;
}

// ESM module loader hooks ----------------------------------------------------

JSC::Identifier CorkGlobalObject::moduleLoaderResolve(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader*, JSC::JSValue name,
    JSC::JSValue referrer, WTF::RefPtr<JSC::ScriptFetcher>, bool) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = JSC::ThrowScope(vm);

  std::string specifier = FromWtf(name.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, {});

  std::string referrer_url;
  if (referrer.isString())
    referrer_url = FromWtf(referrer.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, {});

  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();
  std::string url;
  std::string error;
  if (!cork->EsmResolve(specifier, referrer_url, &url, &error)) {
    JSC::throwVMError(globalObject, scope,
                      JSC::createError(globalObject, ToWtf(error)));
    return {};
  }
  return JSC::Identifier::fromString(vm, ToWtf(url));
}

JSC::JSPromise* CorkGlobalObject::moduleLoaderFetch(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader*, JSC::JSValue key,
    WTF::RefPtr<JSC::ScriptFetchParameters>, WTF::RefPtr<JSC::ScriptFetcher>) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = JSC::ThrowScope(vm);

  std::string url = FromWtf(key.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, nullptr);

  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();

  // JSPromise::create needs a Structure; the promise prototype cell owns the
  // canonical promise instance type. JSPromisePrototype.h lives in the WebKit
  // source tree (deps/webkit/Source, on the include path) — including it
  // completes the type so the JSCell* upcast compiles.
  JSC::JSCell* promise_proto_cell = globalObject->promisePrototype();
  JSC::JSPromise* promise =
      JSC::JSPromise::create(vm, promise_proto_cell->structure());

  std::string source;
  std::string error;
  if (!cork->EsmFetch(url, &source, &error)) {
    promise->reject(vm, JSC::createError(globalObject, ToWtf(error)));
    return promise;
  }

  JSC::SourceOrigin origin{WTF::URL(ToWtf(url))};
  JSC::SourceCode code = JSC::makeSource(
      ToWtf(source), origin, JSC::SourceTaintedOrigin::Untainted, ToWtf(url),
      WTF::TextPosition(), JSC::SourceProviderSourceType::Module);
  JSC::JSSourceCode* sourceCodeJs =
      JSC::JSSourceCode::create(vm, std::move(code));
  promise->resolve(globalObject, vm, sourceCodeJs);
  return promise;
}

JSC::JSObject* CorkGlobalObject::moduleLoaderCreateImportMetaProperties(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader*, JSC::JSValue key,
    JSC::JSModuleRecord*, WTF::RefPtr<JSC::ScriptFetcher>) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = JSC::ThrowScope(vm);

  JSC::JSObject* meta =
      JSC::JSFinalObject::create(vm, globalObject->nullPrototypeObjectStructure());
  RETURN_IF_EXCEPTION(scope, nullptr);

  std::string url = FromWtf(key.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, nullptr);

  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();
  std::string filename;
  std::string dirname;
  cork->EsmImportMeta(url, &filename, &dirname);

  meta->putDirect(vm, JSC::Identifier::fromString(vm, "url"_s),
                  JSC::jsString(vm, ToWtf(url)));
  meta->putDirect(vm, JSC::Identifier::fromString(vm, "filename"_s),
                  JSC::jsString(vm, ToWtf(filename)));
  meta->putDirect(vm, JSC::Identifier::fromString(vm, "dirname"_s),
                  JSC::jsString(vm, ToWtf(dirname)));
  return meta;
}

// Promise rejection tracking -------------------------------------------------

void CorkGlobalObject::promiseRejectionTracker(
    JSC::JSGlobalObject*, JSC::JSPromise*, JSC::JSPromiseRejectionOperation) {
  // JSC's own unhandled-rejection reporting remains in effect; a
  // Node-compatible 'unhandledRejection' event bridge is a follow-up.
}

void CorkGlobalObject::reportUncaughtExceptionAtEventLoop(
    JSC::JSGlobalObject* globalObject, JSC::Exception* exception) {
  Base::reportUncaughtExceptionAtEventLoop(globalObject, exception);
}

// Bootstrap helpers ----------------------------------------------------------

void CorkGlobalObject::installNodeGlobals(const std::string& exec_path,
                                          const std::string& main_path) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);

  CorkVM* cork = cork_;

  // internalBinding(name)
  putDirect(vm, JSC::Identifier::fromString(vm, "internalBinding"_s),
            JSC::JSFunction::create(
                vm, this, 1, "internalBinding"_s,
                InternalBindingTrampoline,
                JSC::ImplementationVisibility::Public));

  // __corkRequire / __corkResolveFilename / __corkResolvePaths /
  // __corkBuiltinIds / __corkIsBuiltin / __corkCompileWrapper.
  loader::CjsLoader* cjs = cork->cjs_loader();
  cjs->InstallGlobalPrimitives(vm, this);

  // --- process -------------------------------------------------------------
  JSC::JSValue process_exports = cjs->Require(this, "process", kRootParent);
  putDirect(vm, JSC::Identifier::fromString(vm, "process"_s), process_exports);

  // --- console -------------------------------------------------------------
  JSC::JSValue console_exports = cjs->Require(this, "console", kRootParent);
  putDirect(vm, JSC::Identifier::fromString(vm, "console"_s), console_exports);

  // --- Buffer + timers globals --------------------------------------------
  const char* globals_expr =
      "(function() {"
      "  const __require = globalThis.__corkRequire;"
      "  globalThis.__corkMakeRequire = function(parent) {"
      "    const req = function require(id) {"
      "      return __require(id, parent, false);"
      "    };"
      "    req.resolve = function resolve(id) {"
      "      return globalThis.__corkResolveFilename(id, parent);"
      "    };"
      "    req.main = globalThis.module ? globalThis.module._main : undefined;"
      "    return req;"
      "  };"
      "  const require = __corkMakeRequire('');"
      "  const b = require('buffer');"
      "  globalThis.Buffer = b.Buffer;"
      "  globalThis.process = require('process');"
      "  globalThis.Module = require('module');"
      "  globalThis.console = require('console');"
      "  const t = require('timers');"
      "  globalThis.setTimeout = t.setTimeout;"
      "  globalThis.clearTimeout = t.clearTimeout;"
      "  globalThis.setInterval = t.setInterval;"
      "  globalThis.clearInterval = t.clearInterval;"
      "  globalThis.setImmediate = t.setImmediate;"
      "  globalThis.clearImmediate = t.clearImmediate;"
      "  globalThis.queueMicrotask = t.queueMicrotask;"
      "  const url = require('url');"
      "  globalThis.URL = url.URL;"
      "  globalThis.URLSearchParams = url.URLSearchParams;"
      "  globalThis.global = globalThis;"
      // Web-platform globals that Node's test/common/index.js references
      // eagerly (AbortController, atob/btoa, EventTarget, structuredClone,
      // fetch, performance, navigator, ...). Node's JSC-based builds get
      // these from JSC's WebCore layer; Cork installs JS implementations.
      "  const g = globalThis;"
      "  if (typeof g.atob !== 'function') g.atob = b.atob;"
      "  if (typeof g.btoa !== 'function') g.btoa = b.btoa;"
      "  class EventTarget {"
      "    constructor() { this.__listeners = new Map(); }"
      "    addEventListener(t, fn, opts) {"
      "      if (!this.__listeners.has(t)) this.__listeners.set(t, new Set());"
      "      this.__listeners.get(t).add(fn);"
      "    }"
      "    removeEventListener(t, fn) {"
      "      if (this.__listeners.has(t)) this.__listeners.get(t).delete(fn);"
      "    }"
      "    dispatchEvent(ev) {"
      "      const set = this.__listeners.get(ev && ev.type);"
      "      if (set) for (const fn of [...set]) {"
      "        try { fn.call(this, ev); } catch (_e) {}"
      "      }"
      "      if (ev && typeof ev.target === 'undefined') {"
      "        try { ev.target = this; } catch (_e) {}"
      "      }"
      "      return !(ev && ev.defaultPrevented);"
      "    }"
      "  }"
      "  if (typeof g.EventTarget !== 'function') g.EventTarget = EventTarget;"
      "  if (typeof g.Event !== 'function') {"
      "    g.Event = class Event {"
      "      constructor(type, opts) {"
      "        opts = opts || {};"
      "        this.type = type;"
      "        this.bubbles = !!opts.bubbles;"
      "        this.cancelable = !!opts.cancelable;"
      "        this.composed = !!opts.composed;"
      "        this.defaultPrevented = false;"
      "        this.target = null;"
      "        this.currentTarget = null;"
      "        this.eventPhase = 0;"
      "        this.timeStamp = Date.now();"
      "        this.isTrusted = false;"
      "      }"
      "      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }"
      "      stopPropagation() {}"
      "      stopImmediatePropagation() {}"
      "      composedPath() { return []; }"
      "    };"
      "  }"
      "  if (typeof g.CustomEvent !== 'function') {"
      "    g.CustomEvent = class CustomEvent extends g.Event {"
      "      constructor(type, opts) {"
      "        super(type, opts);"
      "        this.detail = opts && opts.detail !== undefined ? opts.detail : null;"
      "      }"
      "    };"
      "  }"
      "  if (typeof g.AbortSignal !== 'function') {"
      "    g.AbortSignal = class AbortSignal extends EventTarget {"
      "      constructor() {"
      "        super();"
      "        this.aborted = false;"
      "        this.reason = undefined;"
      "        this.onabort = null;"
      "      }"
      "      static abort(reason) {"
      "        const s = new AbortSignal();"
      "        s.aborted = true;"
      "        s.reason = reason;"
      "        return s;"
      "      }"
      "      static timeout(ms) { return AbortSignal.abort(); }"
      "      addEventListener(t, fn, opts) { super.addEventListener(t, fn, opts); }"
      "      throwIfAborted() { if (this.aborted) throw this.reason; }"
      "    };"
      "  }"
      "  if (typeof g.AbortController !== 'function') {"
      "    g.AbortController = class AbortController {"
      "      constructor() { this.signal = new AbortSignal(); }"
      "      abort(reason) {"
      "        if (this.signal.aborted) return;"
      "        this.signal.aborted = true;"
      "        this.signal.reason = reason;"
      "        const ev = new Event('abort');"
      "        ev.target = this.signal;"
      "        this.signal.dispatchEvent(ev);"
      "        if (typeof this.signal.onabort === 'function') {"
      "          try { this.signal.onabort(ev); } catch (_e) {}"
      "        }"
      "      }"
      "    };"
      "  }"
      "  if (typeof g.structuredClone !== 'function') {"
      "    g.structuredClone = function structuredClone(value) {"
      "      return JSON.parse(JSON.stringify(value));"
      "    };"
      "  }"
      "  if (typeof g.performance === 'undefined') {"
      "    const proc = g.process;"
      "    const hr = proc && proc.hrtime ? proc.hrtime.bigint.bind(proc) : () => 0n;"
      "    const start = hr();"
      "    g.performance = {"
      "      now() { return Number(hr() - start) / 1e6; },"
      "      timeOrigin: Date.now(),"
      "      mark() {},"
      "      measure() {},"
      "      getEntriesByName() { return []; },"
      "      getEntriesByType() { return []; },"
      "      getEntries() { return []; },"
      "      clearMarks() {},"
      "      clearMeasures() {},"
      "      clearResourceTimings() {},"
      "      setResourceTimingBufferSize() {},"
      "      addEventListener() {},"
      "      removeEventListener() {},"
      "      dispatchEvent() { return false; },"
      "      markResourceTiming() {},"
      "      toJSON() { return {}; },"
      "      eventCounts: { size: 0, get() { return 0; } },"
      "      onresourcetimingbufferfull: null,"
      "    };"
      "  }"
      "  if (typeof g.navigator === 'undefined') {"
      "    g.navigator = {"
      "      userAgent: 'Cork/0.1',"
      "      hardwareConcurrency: 1,"
      "      language: 'en-US',"
      "      languages: ['en-US'],"
      "      platform: 'linux',"
      "      onLine: true,"
      "      clipboard: {},"
      "    };"
      "  }"
      "  if (typeof g.fetch !== 'function') {"
      "    g.fetch = function fetch() {"
      "      return Promise.reject("
      "        Object.assign(new Error('fetch is not implemented by Cork yet'), {"
      "          name: 'TypeError',"
      "          code: 'ERR_NOT_IMPLEMENTED',"
      "        }),"
      "      );"
      "    };"
      "  }"
      "  for (const k of ['AbortController','AbortSignal','Event','EventTarget',"
      "      'CustomEvent','structuredClone','performance','navigator','fetch',"
      "      'atob','btoa']) {"
      "    if (k in globalThis) {"
      "      const v = globalThis[k];"
      "      try {"
      "        delete globalThis[k];"
      "        Object.defineProperty(globalThis, k, {"
      "          value: v, writable: true, configurable: true, enumerable: false,"
      "        });"
      "      } catch (_e) { /* leave enumerable if non-configurable */ }"
      "    }"
      "  }"
      "  for (const k of ['internalBinding','__corkRequire',"
      "      '__corkResolveFilename','__corkIsBuiltin','__corkBuiltinIds',"
      "      '__corkResolvePaths','__corkCompileWrapper','__corkMakeRequire',"
      "      'process','Buffer','console','Module','URL','URLSearchParams']) {"
      "    if (k in globalThis) {"
      "      const v = globalThis[k];"
      "      try {"
      "        delete globalThis[k];"
      "        Object.defineProperty(globalThis, k, {"
      "          value: v, writable: true, configurable: true, enumerable: false,"
      "        });"
      "      } catch (_e) { /* leave enumerable if non-configurable */ }"
      "    }"
      "  }"
      "})();";
  WTF::NakedPtr<JSC::Exception> ex;
  JSC::evaluate(this,
                JSC::makeSource(ToWtf(globals_expr),
                                JSC::SourceOrigin{WTF::URL(ToWtf("<bootstrap>"))},
                                JSC::SourceTaintedOrigin::Untainted,
                                ToWtf("<bootstrap>")),
                JSC::JSValue(), ex);
  if (ex) {
    handleFatalException(ex->value());
    return;
  }

  // --- module builtin (Module.runMain etc.) -------------------------------
  cjs->Require(this, "module", kRootParent);

  (void)exec_path;
  (void)main_path;
}

void CorkGlobalObject::installGc() {
  auto fn = JSC::JSNativeStdFunction::create(
      vm(), this, 0, "gc"_s,
      [](JSC::JSGlobalObject* g, JSC::CallFrame*) -> JSC::EncodedJSValue {
        JSC::VM& vm = g->vm();
        vm.heap.collect(JSC::Synchronousness::Sync,
                        JSC::GCRequest(JSC::CollectionScope::Full));
        return JSC::encodedJSUndefined();
      });
  putDirect(vm(), JSC::Identifier::fromString(vm(), "gc"_s), fn);
}

bool CorkGlobalObject::evaluateSource(const std::string& source,
                                      const std::string& filename) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);

  JSC::SourceOrigin origin{WTF::URL(ToWtf(filename))};
  JSC::SourceCode code = JSC::makeSource(
      ToWtf(source), origin, JSC::SourceTaintedOrigin::Untainted,
      ToWtf(filename));
  WTF::NakedPtr<JSC::Exception> exception;
  JSC::evaluate(this, code, JSC::JSValue(), exception);
  if (exception) {
    handleFatalException(exception->value());
    return false;
  }
  return true;
}

bool CorkGlobalObject::runMain(const std::string& path) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::ThrowScope scope = JSC::ThrowScope(vm);
  try {
    cork_->cjs_loader()->RequireMain(this, path);
    if (scope.exception()) {
      JSC::JSValue ex = scope.exception();
      scope.tryClearException();
      handleFatalException(ex);
      return false;
    }
    return true;
  } catch (const loader::ResolverError& err) {
    std::fprintf(stderr, "Error: %s\n", err.what());
    return false;
  }
}

bool CorkGlobalObject::preload(const std::string& request) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::ThrowScope scope = JSC::ThrowScope(vm);
  try {
    cork_->cjs_loader()->Require(this, request, "");
    if (scope.exception()) {
      JSC::JSValue ex = scope.exception();
      scope.tryClearException();
      handleFatalException(ex);
      return false;
    }
    return true;
  } catch (const loader::ResolverError&) {
    std::fprintf(stderr, "Error: Cannot find module '%s'\n", request.c_str());
    return false;
  }
}

bool CorkGlobalObject::runBeforeExit() {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue process =
      get(this, JSC::Identifier::fromString(vm, "process"_s));
  if (!process.isObject()) return false;
  JSC::JSObject* obj = dynamicDowncast<JSC::JSObject>(process);
  JSC::JSValue fn =
      obj->get(this, JSC::Identifier::fromString(vm, "_runBeforeExit"_s));
  {
    auto catchScope = DECLARE_CATCH_SCOPE(vm);
    if (!fn.isCallable()) return false;
  }
  JSC::CallData call_data = JSC::getCallData(fn);
  JSC::MarkedArgumentBuffer argv;
  JSC::ArgList args(argv);
  JSC::call(this, fn, call_data, process, args);
  {
    auto catchScope = DECLARE_CATCH_SCOPE(vm);
  }
  return true;
}

void CorkGlobalObject::handleFatalException(JSC::JSValue exception) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  // An uncaught JS throw reaches the embedder as a JSC Exception wrapper
  // (isObject() is false — its type is CellType). Unwrap the thrown value for
  // reporting: a boxed Error is a JSObject; anything else falls back to the
  // raw value's toString (matches Node's "throw 42" -> "Uncaught 42").
  JSC::JSValue thrown = exception;
  if (exception.isCell() && !exception.isObject()) {
    if (auto* cell = exception.asCell();
        cell->classInfo() != nullptr &&
        cell->classInfo()->className == "Exception"_s) {
      thrown = static_cast<JSC::Exception*>(cell)->value();
    }
  }
  std::string message = ExceptionString(this, thrown);
  std::string out = message.empty() ? std::string("Uncaught exception") : message;
  out += "\n";
  // Route through the process binding's stderr writer so output interleaves
  // correctly with JS-originated console output.
  bindings::StderrWrite(out);
  bindings::SetRequestedExitCode(1);
  cork_->loop().SetExitCode(1);
}

int CorkGlobalObject::exitCode() {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue process =
      get(this, JSC::Identifier::fromString(vm, "process"_s));
  if (!process.isObject()) return 0;
  JSC::JSValue code = dynamicDowncast<JSC::JSObject>(process)->get(
      this, JSC::Identifier::fromString(vm, "exitCode"_s));
  if (code.isNumber()) return static_cast<int>(code.toNumber(this));
  return 0;
}

}  // namespace cork

#endif  // CORK_ENABLE_JSC
