// CorkGlobalObject: the JSC JSGlobalObject subclass that owns the Node.js
// turn model hooks, promise rejection tracking, and the ESM loader table.
//
// This header is only included by the .cpp files compiled under
// CORK_ENABLE_JSC; host-only tests never see the JSC types.

#pragma once

#if CORK_ENABLE_JSC

#include <JavaScriptCore/JavaScript.h>
#include <JavaScriptCore/JSCJSValue.h>
#include <JavaScriptCore/JSCell.h>
#include <JavaScriptCore/JSCellInlines.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/GlobalObjectMethodTable.h>
#include <JavaScriptCore/DestructionMode.h>
#include <JavaScriptCore/SubspaceAccess.h>
#include <JavaScriptCore/IsoSubspace.h>
#include <JavaScriptCore/Heap.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>

#include <string>
#include <vector>

namespace JSC {
class JSModuleLoader;
}  // namespace JSC

namespace cork {

class CorkVM;

// CorkGlobalObject subclasses JSC::JSGlobalObject and installs the Node.js
// extensions: the module loader method table (ESM hooks), the promise
// rejection tracker, and (via CorkVM) the CJS loader globals.
//
// Lifetime: the VM owns the global object; CorkVM holds a raw pointer to it
// for the duration of the process.
class CorkGlobalObject final : public JSC::JSGlobalObject {
 public:
  using Base = JSC::JSGlobalObject;

  static constexpr JSC::DestructionMode needsDestruction = JSC::NeedsDestruction;
  template <typename CellType, JSC::SubspaceAccess mode>
  static JSC::GCClient::IsoSubspace* subspaceFor(JSC::VM& vm) {
    return vm.globalObjectSpace<mode>();
  }
  using Base::subspaceFor;

  DECLARE_EXPORT_INFO;

  static CorkGlobalObject* create(JSC::VM& vm, JSC::Structure* structure,
                                  CorkVM* cork);

  static JSC::Structure* createStructure(JSC::VM& vm, JSC::JSValue prototype);

  CorkVM* cork_vm() const { return cork_; }

  // --- Bootstrap helpers (called by CorkVM; JSC types only in the .cpp) ---

  // Install internalBinding(), the __cork* CJS loader globals and evaluate
  // the embedded bootstrap that exposes process / console / Buffer / timers.
  void installNodeGlobals(const std::string& exec_path,
                          const std::string& main_path);

  // Install globalThis.gc() -> vm.heap.collectAllGarbage().
  void installGc();

  // Evaluate a JS source string as a top-level <script> program and report
  // (not throw) syntax/runtime failures through the process exception path.
  bool evaluateSource(const std::string& source, const std::string& filename);

  // Evaluate a JS source string as an ES module (`--input-type=module`).
  bool evaluateEsm(const std::string& source, const std::string& filename);

  // Evaluate CJS expression/statements and print util.inspect of completion (-p).
  bool evaluatePrint(const std::string& source, const std::string& filename);

  // Record the current --eval source string and module mode for error formatting.
  void setEvalSourceInfo(const std::string& source, bool is_cjs);

  // Load `path` as the CommonJS main module (Module._load(path, null, true)).
  bool runMain(const std::string& path);

  // Preload a CommonJS module (-r / --require).
  bool preload(const std::string& request);

  // Preload an ES module (--import).
  bool preloadEsm(const std::string& request);

  // Flush pending unhandledRejection / rejectionHandled events to process.
  void flushPromiseRejections();

  // Emit 'beforeExit'; returns true if new work was scheduled (loop must
  // continue).
  bool runBeforeExit();

  // process._fatalException(value) — print + set exit code 1 when no
  // 'uncaughtException' listener is registered. Returns true if caught/handled
  // by JS user handler so execution should continue; false if fatal.
  bool handleFatalException(JSC::JSValue exception);

  // Current process.exitCode.
  int exitCode();

 private:
  CorkGlobalObject(JSC::VM& vm, JSC::Structure* structure);
  struct TrackedRejection {
    JSC::Strong<JSC::JSPromise> promise;
    bool emitted_unhandled = false;
  };
  std::vector<TrackedRejection> pending_rejections_;

  static const JSC::GlobalObjectMethodTable* globalObjectMethodTable();

  // ESM module loader hooks (delegate to CorkVM's EsmLoader).
  static JSC::JSPromise* moduleLoaderImportModule(
      JSC::JSGlobalObject*, JSC::JSModuleLoader*, JSC::JSString*,
      WTF::RefPtr<JSC::ScriptFetchParameters>, const JSC::SourceOrigin&, bool);
  static JSC::Identifier moduleLoaderResolve(
      JSC::JSGlobalObject*, JSC::JSModuleLoader*, JSC::JSValue keyValue,
      JSC::JSValue referrerValue, WTF::RefPtr<JSC::ScriptFetcher>,
      bool useImportMap);
  static JSC::JSPromise* moduleLoaderFetch(
      JSC::JSGlobalObject*, JSC::JSModuleLoader*, JSC::JSValue key,
      WTF::RefPtr<JSC::ScriptFetchParameters>, WTF::RefPtr<JSC::ScriptFetcher>);
  static JSC::JSObject* moduleLoaderCreateImportMetaProperties(
      JSC::JSGlobalObject*, JSC::JSModuleLoader*, JSC::JSValue key,
      JSC::JSModuleRecord*, WTF::RefPtr<JSC::ScriptFetcher>);
  static JSC::JSValue moduleLoaderEvaluate(
      JSC::JSGlobalObject*, JSC::JSModuleLoader*, JSC::JSValue key,
      JSC::JSValue moduleRecordValue, WTF::RefPtr<JSC::ScriptFetcher>,
      JSC::JSValue sentValue, JSC::JSValue resumeMode);

  // promiseRejectionTracker: emit unhandledRejection / rejectionHandled and
  // (by default) terminate the process with the unhandled rejection.
  static void promiseRejectionTracker(JSC::JSGlobalObject*, JSC::JSPromise*,
                                      JSC::JSPromiseRejectionOperation);

  static void reportUncaughtExceptionAtEventLoop(JSC::JSGlobalObject*,
                                                 JSC::Exception*);

  void installErrorStackFormatting(JSC::VM& vm);

  CorkVM* cork_ = nullptr;
  JSC::JSObject* pending_error_proto_ = nullptr;
};

}  // namespace cork

#endif  // CORK_ENABLE_JSC
