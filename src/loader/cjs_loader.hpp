// Cork — CommonJS (require) loader.
//
// Implements Node's CommonJS module loading:
//   * require("x") resolution via the shared Resolver (CJS conditions:
//     node/require/default, extension probing, node_modules walk-up)
//   * require.cache keyed by resolved filename (circular require: the module
//     record is inserted into the cache BEFORE evaluation, so cycles observe
//     the partially-initialized exports object — exactly Node's semantics)
//   * the classic CJS wrapper
//     (function (exports, require, module, __filename, __dirname) { ... })
//   * .json modules (UTF-8 BOM stripped, parsed to a JS value)
//   * built-in modules (node:* / embedded lib/*.js)
//   * require.resolve()
//
// The class is split into a JSC-free core (CjsLoaderCore: resolution, source
// loading, wrapper construction — unit-testable with plain g++) and the JSC
// layer (module records, cache as JS objects, evaluation) compiled only when
// JavaScriptCore headers are available.
//
// x32 ABI: int32_t/int64_t/size_t only.
#pragma once

#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include "loader/resolver.hpp"

#if __has_include(<JavaScriptCore/JavaScriptCore.h>)
#include <JavaScriptCore/JavaScript.h>
#include <JavaScriptCore/JSCJSValue.h>
#include <JavaScriptCore/JSCellInlines.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>
#define CORK_HAS_JSC 1
#endif

namespace cork {
namespace loader {

class BuiltinRegistry;

// ---------------------------------------------------------------------------
// JSC-free core (unit-testable).
// ---------------------------------------------------------------------------

// The shape of a loaded CommonJS module source after file I/O.
struct CjsSource {
  std::string filename;       // absolute filesystem path
  std::string url;            // file:// URL
  ModuleFormat format = ModuleFormat::kCommonJS;
  std::string source;         // source text (BOM stripped)
  std::string package_json_url;
  std::string package_type;
};

// Loads the source for a resolved CJS target (file read + BOM strip, JSON
// validation). `resolver` is used for format detection.
// Returns nullopt for builtins (handled by the JSC layer).
std::optional<CjsSource> LoadCjsSource(const std::string& url,
                                       Resolver& resolver);

// Strips a UTF-8 BOM (EF BB BF) from the front of `source` in place.
void StripBom(std::string& source);

// Wraps CommonJS source with Node's classic wrapper.
//   (function (exports, require, module, __filename, __dirname) { <src>
//   \n})
std::string WrapCjsSource(std::string_view source);

// Lightweight static named-export lexing for CJS->ESM interop.
// Scans a CJS module's source for `exports.<name> =` assignments (including
// `module.exports = { a, b, ... }` object literals at the top level) and
// returns the deduplicated, sorted list of export names. Used by the ESM
// loader to generate a synthetic ESM wrapper with static named exports.
std::vector<std::string> LexCjsNamedExports(std::string_view source);
bool ContainsEsmSyntax(std::string_view source);

// Builds the synthetic ESM wrapper source that re-exports a CJS module's
// static named exports (and a default export of module.exports).
// The generated source references the CJS module via __corkRequire.
std::string BuildCjsEsmWrapper(const std::string& cjs_id,
                                const std::vector<std::string>& named_exports);

// ---------------------------------------------------------------------------
// Module record (pure-C++ bookkeeping; JSC layer attaches JSValue wrappers).
// ---------------------------------------------------------------------------

struct CjsModuleRecord {
  std::string id;            // filename, "node:fs", ...
  std::string filename;
  std::string url;
  bool is_builtin = false;
  bool loaded = false;       // module.exports finalized
  std::string exports_json;  // JSON-serialized exports (for tests/debug)
};

// Pure-C++ loader core: owns the resolver + registry, the module record cache,
// and the require() resolution/evaluation pipeline (evaluation delegated to a
// host callback provided by the JSC layer, so the core stays testable).
class CjsLoaderCore {
 public:
  CjsLoaderCore(Resolver& resolver, BuiltinRegistry& registry);

  // Resolves `request` from `parent_dir` (the requiring module's directory),
  // handling builtins. Returns the resolved id: filename (CJS) or "node:*"
  // (builtin). Throws ResolverError on failure.
  std::string ResolveRequest(std::string_view request,
                             const std::string& parent_dir);

  // require.resolve(request, { paths: [...] }): returns the resolved filename
  // (throws on failure).
  std::string ResolveAsFilename(std::string_view request,
                                const std::vector<std::string>& paths);

  // Loads (and returns, from cache) the module record for `id`
  // ("node:fs", absolute filename). The evaluator callback is invoked exactly
  // once per module (cache-before-eval).
  // The evaluator receives the freshly-created record and must populate
  // `record.exports_json` (it is called with the record already inserted in
  // the cache — circular require visibility).
  using Evaluator = std::function<void(CjsModuleRecord&)>;
  CjsModuleRecord& Load(const std::string& id, const Evaluator& evaluate);

  // Clears the module cache (tests, --experimental-loader reload).
  void ClearCache();

  // Removes a single cached record (used on evaluation failure: a module that
  // threw during first evaluation is removed from the cache, matching Node).
  void Erase(const std::string& id);

  // The embedded-source registry (used by the JSC layer to fetch builtin JS).
  BuiltinRegistry& registry() { return registry_; }

  // Number of cached modules (tests).
  size_t CacheSize() const { return records_.size(); }

 private:
  Resolver& resolver_;
  BuiltinRegistry& registry_;
  std::map<std::string, std::shared_ptr<CjsModuleRecord>> records_;
};

// ---------------------------------------------------------------------------
// JSC layer (compiled when JavaScriptCore headers are available).
// ---------------------------------------------------------------------------
#if defined(CORK_HAS_JSC)

// Owns the JS-side Module machinery: globalThis.require, require.cache,
// require.resolve, the CJS wrapper, ESM<->CJS interop, and integration with
// internalBinding(). Created once at startup by the engine bootstrap and
// passed to CjsLoaderCore via the evaluator.
class CjsLoader {
 public:
  CjsLoader(Resolver& resolver, BuiltinRegistry& registry);
  ~CjsLoader();

  CjsLoader(const CjsLoader&) = delete;
  CjsLoader& operator=(const CjsLoader&) = delete;

  // Installs the __corkRequire / __corkResolveFilename / __corkIsBuiltin /
  // __corkBuiltinIds host functions on the global object. The engine bootstrap
  // layers the higher-level `require` machinery (lib/module.js) on top.
  void InstallGlobalPrimitives(JSC::VM& vm, JSC::JSGlobalObject* global);

  // require(request) from a parent module identified by `parent_url` (a
  // file:// URL, "node:*", or an absolute path / directory). Returns
  // module.exports.
  JSC::JSValue Require(JSC::JSGlobalObject* global, std::string_view request,
                       std::string_view parent_url);

  // Load a file/builtin as the main entry point.
  JSC::JSValue RequireMain(JSC::JSGlobalObject* global, const std::string& path);

  // Evaluate a source string as a CommonJS module (used by -e and ESM loader).
  JSC::JSValue EvalModule(JSC::JSGlobalObject* global, const std::string& source,
                           const std::string& filename);

  void SetAllowRequireEsm(bool allow) { allow_require_esm_ = allow; }
  void SetPackageMap(const std::string& path) { resolver_.set_package_map(path); }
  bool allow_require_esm() const { return allow_require_esm_; }

  void SetModuleHooks(JSC::VM& vm, JSC::JSObject* module_cache,
                      JSC::JSObject* wrap_fn, JSC::JSObject* run_main_fn);
  JSC::JSObject* run_main_fn() const { return run_main_fn_.get(); }
  JSC::JSObject* main_module() const { return main_module_.get(); }

  // The pure-C++ core (exposed for ESM loader interop: dynamic import() of
  // CJS modules goes through Require()).
  CjsLoaderCore& core() { return core_; }

  // Drain hook: invoked after a module's synchronous evaluation completes
  // (both builtin and file modules), before Require returns to the embedder.
  // The engine uses this to run the Node turn checkpoint (nextTick +
  // microtasks) at the exact point Node does — module evaluation is a
  // synchronous checkpoint boundary. Set once at bootstrap.
  using DrainHook = std::function<void()>;
  void SetDrainHook(DrainHook hook) { drain_hook_ = std::move(hook); }
  bool IsForcedEsm(const std::string& file_url) const {
    return forced_esm_urls_.count(file_url) > 0;
  }
  void EnterEsmEval(const std::string& file_url);
  void LeaveEsmEval(const std::string& file_url);
  void MarkAsyncImportInFlight(const std::string& file_url);

 private:
  JSC::JSValue RequireInternal(JSC::JSGlobalObject* global,
                               std::string_view request,
                               std::string_view parent_url, bool is_main);
  JSC::JSValue LoadEsmSync(JSC::JSGlobalObject* global,
                           const std::string& filename,
                           const std::string& parent_url, bool is_main);
  JSC::JSValue LoadBuiltin(JSC::JSGlobalObject* global, const std::string& id);
  JSC::JSValue LoadFile(JSC::JSGlobalObject* global, const CjsSource& source,
                        bool is_main);
  JSC::JSValue LoadJson(JSC::JSGlobalObject* global, const CjsSource& source);
  JSC::JSValue EvaluateCommonJS(JSC::JSGlobalObject* global,
                                const std::string& wrapped,
                                const std::string& filename,
                                const std::string& id, bool is_main);

  Resolver& resolver_;
  BuiltinRegistry& registry_;
  CjsLoaderCore core_;
  JSC::JSGlobalObject* global_ = nullptr;
  bool allow_require_esm_ = true;
  std::unordered_map<std::string, JSC::Strong<JSC::Unknown>> cache_;
  JSC::Strong<JSC::JSObject> module_cache_obj_;
  JSC::Strong<JSC::JSObject> wrap_fn_;
  JSC::Strong<JSC::JSObject> run_main_fn_;
  JSC::Strong<JSC::JSObject> main_module_;
  std::vector<JSC::Strong<JSC::JSObject>> eval_stack_;
  std::vector<std::string> require_stack_;
  std::unordered_set<std::string> evaluating_esm_;
  std::unordered_map<std::string, int32_t> evaluating_esm_counts_;
  std::unordered_map<std::string, std::string> esm_require_parent_;
  std::unordered_set<std::string> evaluating_cjs_;
  std::unordered_set<std::string> async_import_in_flight_;
  std::unordered_set<std::string> forced_esm_urls_;
  DrainHook drain_hook_;
};

#endif  // CORK_HAS_JSC

}  // namespace loader
}  // namespace cork
