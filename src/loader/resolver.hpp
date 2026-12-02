// Cork — Unified Node.js-compatible module resolver.
//
// Implements the Node.js ES module resolution algorithm (SPECIFIER_RESOLUTION,
// PACKAGE_RESOLVE, PACKAGE_EXPORTS_RESOLVE, PACKAGE_TARGET_RESOLVE,
// PACKAGE_IMPORTS_RESOLVE) and the CommonJS legacy resolution algorithm
// (LOAD_AS_FILE / LOAD_AS_DIRECTORY / LOAD_NODE_MODULES), with structured
// Node-style errors (ERR_MODULE_NOT_FOUND, ERR_PACKAGE_PATH_NOT_EXPORTED,
// ERR_INVALID_PACKAGE_CONFIG, ERR_INVALID_PACKAGE_TARGET,
// ERR_UNSUPPORTED_DIR_IMPORT, ERR_UNSUPPORTED_ESM_URL_SCHEME,
// ERR_INVALID_MODULE_SPECIFIER, ERR_PACKAGE_IMPORT_NOT_DEFINED,
// ERR_UNKNOWN_FILE_EXTENSION).
//
// This module is intentionally free of JSC/libuv dependencies so it compiles
// and unit-tests with plain g++ -std=c++20. It is the single source of truth
// for resolution shared by both the CJS loader and the JSC ESM loader hooks.
//
// x32 ABI note: no `long`/`unsigned long` in any public interface.
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace cork {
namespace loader {

// Module formats, mirroring Node's `Module._readPackageType` / ESM format
// strings ('commonjs', 'module', 'json', 'addons', 'builtin', 'commonjs-shim').
enum class ModuleFormat : uint8_t {
  kUnknown,
  kCommonJS,
  kModule,
  kJson,
  kAddons,
  kBuiltins,
  kWasm,
  kData,
  kRemote,
};

const char* module_format_name(ModuleFormat format);

// Node-style structured error. Carries the machine-readable `code`
// ('ERR_MODULE_NOT_FOUND' etc.) plus the ESM-style `url` field where relevant.
class ResolverError : public std::runtime_error {
 public:
  ResolverError(std::string code, std::string message);

  const std::string& code() const noexcept { return code_; }
  const std::string& message() const noexcept { return message_; }
  const std::string& url() const noexcept { return url_; }
  void set_url(std::string url) { url_ = std::move(url); }

 private:
  std::string code_;
  std::string message_;
  std::string url_;
};

// ---------------------------------------------------------------------------
// Pure helpers (exposed for unit tests & reuse by loaders/bindings).
// ---------------------------------------------------------------------------

// POSIX path helpers matching Node's `path` semantics (POSIX subset).
std::string path_normalize(std::string_view path);
std::string path_join(std::string_view base, std::string_view segment);
std::string path_dirname(std::string_view path);
bool path_is_absolute(std::string_view path);

// file:// URL <-> filesystem path (percent-decode/encode per WHATWG).
std::string path_to_file_url(std::string_view path);
// Throws ResolverError('ERR_INVALID_FILE_URL_HOST' / 'ERR_INVALID_URL') on
// non-file URLs.
std::string file_url_to_path(std::string_view url);
// True if the string parses as a URL with a scheme (e.g. "file://", "node:").
bool url_has_scheme(std::string_view url);
// Resolves `specifier` (relative "./x", "../x", "/x" or absolute URL) against
// an absolute `base_url` using WHATWG URL semantics.
std::string url_resolve(std::string_view base_url, std::string_view specifier);

// True for `fs`, `node:fs`, `fs/promises`, `node:fs/promises`, ... against the
// set of built-in modules (driven by the builtin registry — see builtin_registry.hpp).
bool is_builtin_module(std::string_view specifier);
// "fs" -> "node:fs" (validated against the builtin set); identity for "node:*".
std::string normalize_builtin_specifier(std::string_view specifier);
// Registers the canonical list of builtin module ids (core + "internal/*").
// Called once at startup by BuiltinRegistry.
void set_builtin_modules(std::vector<std::string> ids);

// ---------------------------------------------------------------------------
// package.json configuration (parsed & cached by Resolver).
// ---------------------------------------------------------------------------
struct JsonValue;  // defined in resolver.cpp

struct PackageJsonConfig {
  std::string id;         // file:// URL of the package.json itself
  std::string main;       // "main" field ("" if absent)
  std::string type;       // "commonjs" | "module" | ""
  bool has_exports = false;
  bool has_imports = false;
  // JSON trees (heap-allocated; JsonValue is declared in the .cpp)
  std::shared_ptr<JsonValue> exports;  // null-ish when !has_exports
  std::shared_ptr<JsonValue> imports;  // null-ish when !has_imports
};

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------
struct ResolveOptions {
  // Active conditions for "exports"/"imports" conditional resolution, in
  // priority order (e.g. {"node","import","default"} for ESM,
  // {"node","require","default"} for CJS require()).
  std::vector<std::string> conditions{"node", "import", "default"};
  bool require_mode = false;  // true when resolving for CJS require()
};

struct ResolveResult {
  std::string url;            // resolved URL ("file:///..." or "node:fs")
  std::string filename;       // decoded filesystem path ("" for node: builtins)
  ModuleFormat format = ModuleFormat::kUnknown;
  std::string package_json_url;  // nearest package.json ("" if none)
  std::string package_type;      // "commonjs" / "module" / ""
  bool is_imports = false;       // resolved via "#" imports map
  bool is_external = false;      // lives under a node_modules/ directory
};

class Resolver {
 public:
  Resolver();
  ~Resolver();
  Resolver(const Resolver&) = delete;
  Resolver& operator=(const Resolver&) = delete;

  // ESM-style resolution: specifier + referrer URL -> ResolveResult.
  // Throws ResolverError on failure (code mirrors Node).
  ResolveResult resolve(std::string_view specifier,
                        std::string_view referrer_url,
                        const ResolveOptions& options = {});

  // CommonJS resolution: `request` ("fs", "./x", "pkg/sub", absolute path)
  // resolved from a *filesystem directory* (the dirname of the requiring
  // module). Returns the resolved absolute filename. Throws on failure.
  std::string require_resolve(std::string_view request,
                              const std::string& parent_dir,
                              const ResolveOptions& options = {},
                              std::string* out_dep0128_warning = nullptr);

  // Detects the module format for a resolved file URL, consulting the nearest
  // package.json "type" for ".js" files.
  ModuleFormat detect_format_for_url(const std::string& url,
                                     std::string_view referrer_url = {});

  // package.json lookup walking up the directory tree from `url` (a file://
  // URL). Cached; returns null when no package.json exists on the path.
  std::shared_ptr<const PackageJsonConfig> get_package_json_config(
      const std::string& url);

  // Clears the package.json / resolution caches (used by tests & watch mode).
  void clear_cache();

  // Loads and validates a --experimental-package-map JSON file.
  // Throws ResolverError("ERR_PACKAGE_MAP_INVALID", ...) on error.
  void set_package_map(const std::string& map_path);

  // Internal implementation (exposed for the internal ResolverCore helpers
  // and unit tests; not part of the public integration surface).
  struct Impl;

 private:
  std::unique_ptr<Impl> impl_;
};

}  // namespace loader
}  // namespace cork
