// Engine layer for the Cork host shell.
//
// This layer wraps the JSC VM, the Node-compatible bootstrap (embedded stdlib,
// CJS require(), ESM import, native bindings) and the libuv event loop. It is
// compiled only when CORK_ENABLE_JSC=ON.
//
// All JSC types are confined to the .cpp files so this header can be included
// by host-only translation units without dragging in JSC headers.

#pragma once

#include <memory>
#include <string>
#include <vector>

#include "loop/event_loop.hpp"

struct JSGlobalObjectUnused;  // (no globals in this header)
namespace JSC {
class JSGlobalObject;
class VM;
class JSValue;
class JSPromise;
class JSString;
class JSModuleLoader;
class JSModuleRecord;
class ScriptFetcher;
class ScriptFetchParameters;
class SourceOrigin;
struct GlobalObjectMethodTable;
}  // namespace JSC

namespace cork {

class CorkGlobalObject;
namespace loader {
class Resolver;
class BuiltinRegistry;
class CjsLoader;
class EsmLoader;
}  // namespace loader

// Owns the JSC VM, the CorkGlobalObject, the loaders and the loop. Created
// once per process.
class CorkVM {
 public:
  CorkVM();
  ~CorkVM();

  CorkVM(const CorkVM&) = delete;
  CorkVM& operator=(const CorkVM&) = delete;

  // Initialise JSC, the VM, the global object, the loaders and the embedded
  // stdlib. Returns false on failure.
  bool Initialise();

  // Expose process.execPath / argv / arch / platform etc. and install the
  // Node.js globals (process, console, Buffer, timers). Must be called after
  // Initialise() and before running user code.
  void InstallProcessObject(const std::string& exec_path,
                            const std::vector<std::string>& argv,
                            const std::vector<std::string>& exec_argv);

  // Set the main module path used by Module.runMain / require.
  void SetMainPath(const std::string& path) { main_path_ = path; }

  // Install globalThis.gc() -> vm.heap.collectAllGarbage().
  void EnableExposeGc() { expose_gc_ = true; }

  // Control --[no-]experimental-require-module (enabled by default).
  void SetRequireModule(bool allow);

  // Load --experimental-package-map JSON file; returns false with error on failure.
  bool SetPackageMap(const std::string& path, std::string* err);

  // Run a JS source string as a top-level program (eval / REPL). After
  // evaluation the Node turn-model checkpoint is drained.
  bool Evaluate(const std::string& source, const std::string& filename);

  // Load and evaluate a CommonJS module as the main entry point (including
  // `--require` preloads beforehand). Runs the event loop afterwards.
  bool RunMain(const std::string& path);

  // Evaluate a source string as a CommonJS module (Node's `node -e`
  // semantics: require/module/__filename/__dirname bound).
  bool EvalModule(const std::string& source, const std::string& filename);

  // Evaluate a source string as an ES module (`--input-type=module --eval`).
  bool EvalEsm(const std::string& source, const std::string& filename);

  // Evaluate a source string as CJS and print util.inspect of completion value (-p).
  bool EvalPrint(const std::string& source, const std::string& filename);

  // Preload CommonJS modules (-r / --require).
  bool Preload(const std::vector<std::string>& modules);

  // Preload ES modules (--import).
  bool PreloadEsm(const std::vector<std::string>& modules);

  // Run the event loop. Returns the process exit code.
  int Run();

  // Run the Node turn checkpoint (nextTick + microtasks).
  void DrainMicrotasks();

  // Returns the exit code recorded via process.exit()/-1 for none.
  int RequestedExitCode();

  EventLoop& loop() { return loop_; }
  bool initialised() const { return initialised_; }

  // Internal: bootstrap helpers used by the global object's module hooks.
  JSC::JSGlobalObject* global() const;
  JSC::VM& vm() const;
  loader::CjsLoader* cjs_loader();
  loader::EsmLoader* esm_loader();
  loader::Resolver* resolver();

  // ESM resolution / fetch (implemented in cork_vm_esm.cpp: owns JSC types).
  bool EsmResolve(const std::string& specifier, const std::string& referrer,
                  std::string* url, std::string* error);
  bool EsmFetch(const std::string& url, std::string* source, std::string* error, bool expect_json = false);
  void EsmImportMeta(const std::string& url, std::string* filename,
                     std::string* dirname);

  // Uncaught exception handling used by the loop/first-tick paths.
  void FatalException(JSC::JSGlobalObject* global, JSC::JSValue exception);

 private:
  // Emit the terminal 'exit' event exactly once (process.emit('exit', code)).
  void emitExit();

  struct Impl;
  std::unique_ptr<Impl> impl_;
  EventLoop loop_;
  bool initialised_ = false;
  bool expose_gc_ = false;
  bool exit_emitted_ = false;
  bool draining_microtasks_ = false;
  std::string exec_path_;
  std::string main_path_;
  std::unique_ptr<loader::Resolver> resolver_;
};

}  // namespace cork
