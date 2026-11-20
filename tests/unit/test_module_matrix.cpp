// Module-matrix fixtures (Step 3.5): exercises the resolver + loader-source
// pipeline over the fixture tree in tests/unit/module-matrix/.
//
// Resolution-level checks (which URL/format a specifier resolves to) run here
// in pure C++. The *runtime* interop semantics (circular-require partial
// exports, ESM live bindings, CJS->ESM named exports) are asserted by
// test_cjs_loader.cpp / test_esm_loader.cpp and by the JS fixtures' internal
// contracts (each fixture file documents its expected Node semantics).
//
// Build/run (from the repo root):
//   g++ -std=c++20 -Isrc tests/unit/test_module_matrix.cpp
//     src/loader/resolver.cpp src/loader/builtin_registry.cpp
//     src/loader/cjs_loader.cpp src/loader/esm_loader.cpp
//     src/loader/generated/stdlib_data.cpp -o /tmp/test_matrix && /tmp/test_matrix
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <string>

#include "loader/builtin_registry.hpp"
#include "loader/cjs_loader.hpp"
#include "loader/esm_loader.hpp"
#include "loader/resolver.hpp"

namespace {

int g_checks = 0;
int g_failures = 0;

#define CHECK(cond)                                                     \
  do {                                                                  \
    ++g_checks;                                                         \
    if (!(cond)) {                                                      \
      ++g_failures;                                                     \
      std::cout << "FAIL " << __FILE__ << ":" << __LINE__ << " " #cond \
                << std::endl;                                           \
    }                                                                   \
  } while (0)

#define CHECK_EQ(a, b)                                                         \
  do {                                                                         \
    ++g_checks;                                                                \
    if (!((a) == (b))) {                                                       \
      ++g_failures;                                                            \
      std::cout << "FAIL " << __FILE__ << ":" << __LINE__ << " " #a " == " #b \
                << " (" << (a) << " vs " << (b) << ")" << std::endl;           \
    }                                                                          \
  } while (0)

namespace fs = std::filesystem;
using cork::loader::EsmLoaderCore;
using cork::loader::ModuleFormat;
using cork::loader::Resolver;
using cork::loader::ResolveOptions;
using cork::loader::ResolveResult;

std::string FixtureRoot() {
  // Repo root = directory containing tests/ (cwd is the repo root in CI).
  return (fs::current_path() / "tests" / "unit" / "module-matrix").string();
}

std::string Url(std::string_view rel) {
  return cork::loader::path_to_file_url(FixtureRoot() + "/" + std::string(rel));
}

// ---------------------------------------------------------------------------
// 1. circular-cjs: a <-> b. Both files must resolve to each other by relative
//    path with extension probing, format commonjs.
// ---------------------------------------------------------------------------
void TestCircularCjs() {
  Resolver resolver;
  ResolveOptions opts;
  opts.conditions = {"node", "require", "default"};
  opts.require_mode = true;

  std::string parent_dir = FixtureRoot() + "/circular-cjs";
  auto a = resolver.require_resolve("./a", parent_dir, opts);
  auto b = resolver.require_resolve("./b", parent_dir, opts);
  CHECK(a.size() > 0 && a.substr(a.size() - 4) == "a.js");
  CHECK(b.size() > 0 && b.substr(b.size() - 4) == "b.js");

  // Extensionless requests resolve to .js (LOAD_AS_FILE probing).
  CHECK_EQ(a, resolver.require_resolve("./a.js", parent_dir, opts));

  // The CJS loader's format detection (drives the wrapper, not ESM):
  CHECK(resolver.detect_format_for_url(cork::loader::path_to_file_url(a)) ==
        ModuleFormat::kCommonJS);
}

// ---------------------------------------------------------------------------
// 2. circular-esm: a.mjs <-> b.mjs resolve with ESM semantics (no extension
//    probing: './b.mjs' resolves exactly).
// ---------------------------------------------------------------------------
void TestCircularEsm() {
  Resolver resolver;
  std::string main = Url("circular-esm/a.mjs");
  auto r = resolver.resolve("./b.mjs", main);
  CHECK_EQ(r.url, Url("circular-esm/b.mjs"));
  CHECK(r.format == ModuleFormat::kModule);

  auto back = resolver.resolve("./a.mjs", Url("circular-esm/b.mjs"));
  CHECK_EQ(back.url, main);

  // ESM does NOT extension-probe: './b' must fail (ERR_MODULE_NOT_FOUND).
  bool threw = false;
  try {
    resolver.resolve("./b", main);
  } catch (const cork::loader::ResolverError& e) {
    threw = true;
    CHECK_EQ(e.code(), std::string("ERR_MODULE_NOT_FOUND"));
  }
  CHECK(threw);
}

// ---------------------------------------------------------------------------
// 3. esm-imports-cjs: importing a .cjs from ESM resolves to format commonjs;
//    the ESM loader's Fetch produces a synthetic interop wrapper (named
//    exports alpha/beta + default).
// ---------------------------------------------------------------------------
void TestEsmImportsCjs() {
  Resolver resolver;
  cork::loader::BuiltinRegistry& registry =
      cork::loader::BuiltinRegistry::instance();
  EsmLoaderCore esm(resolver, registry);

  auto r = esm.Resolve("./dep.cjs", Url("esm-imports-cjs/main.mjs"));
  CHECK_EQ(r.url, Url("esm-imports-cjs/dep.cjs"));
  CHECK(r.format == ModuleFormat::kCommonJS);

  auto src = esm.Fetch(r);
  CHECK(src.is_synthetic);
  // Static named exports the lexer can see:
  CHECK(src.source.find("export const alpha = __cork_m[\"alpha\"];") !=
        std::string::npos);
  CHECK(src.source.find("export const beta = __cork_m[\"beta\"];") !=
        std::string::npos);
  // Syntax-based lexing (like Node's cjs-module-lexer) detects the static
  // `exports.dynamic` assignment even inside the env-guarded block.
  CHECK(src.source.find("export const dynamic = __cork_m[\"dynamic\"];") !=
        std::string::npos);
  CHECK(src.source.find("export default __cork_m;") != std::string::npos);
}

// ---------------------------------------------------------------------------
// 4. cjs-dynamic-import: a .cjs module's dynamic import('./dep.mjs') — the
//    referrer is the CJS file's URL; ESM resolution applies to the specifier.
// ---------------------------------------------------------------------------
void TestCjsDynamicImport() {
  Resolver resolver;
  auto r = resolver.resolve("./dep.mjs", Url("cjs-dynamic-import/main.cjs"));
  CHECK_EQ(r.url, Url("cjs-dynamic-import/dep.mjs"));
  CHECK(r.format == ModuleFormat::kModule);
}

// ---------------------------------------------------------------------------
// 5. subpath-exports: package.json "exports" conditions, pattern subpaths,
//    and extensionless subpath resolution.
// ---------------------------------------------------------------------------
void TestSubpathExports() {
  Resolver resolver;
  std::string main = Url("subpath-exports/main.mjs");

  // "pkg" -> exports["."] -> lib/main.js (type:module -> ESM)
  auto r1 = resolver.resolve("pkg", main);
  CHECK_EQ(r1.url, Url("subpath-exports/node_modules/pkg/lib/main.js"));
  CHECK(r1.format == ModuleFormat::kModule);

  // "pkg/feature" from an ESM importer: import condition -> .mjs target
  auto r2 = resolver.resolve("pkg/feature", main);
  CHECK_EQ(r2.url, Url("subpath-exports/node_modules/pkg/lib/feature.mjs"));

  // require("pkg/feature"): require condition -> .cjs target
  ResolveOptions cjs_opts;
  cjs_opts.conditions = {"node", "require", "default"};
  cjs_opts.require_mode = true;
  auto r3 = resolver.resolve("pkg/feature",
                             Url("subpath-exports/main.cjs"), cjs_opts);
  CHECK_EQ(r3.url, Url("subpath-exports/node_modules/pkg/lib/feature.cjs"));

  // Pattern subpath: "pkg/patterns/util" -> lib/patterns/util.js
  auto r4 = resolver.resolve("pkg/patterns/util", main);
  CHECK_EQ(r4.url, Url("subpath-exports/node_modules/pkg/lib/patterns/util.js"));

  // Unmapped subpath is not exported.
  bool threw = false;
  try {
    resolver.resolve("pkg/not-exported", main);
  } catch (const cork::loader::ResolverError& e) {
    threw = true;
    CHECK_EQ(e.code(), std::string("ERR_PACKAGE_PATH_NOT_EXPORTED"));
  }
  CHECK(threw);
}

// ---------------------------------------------------------------------------
// 6. node-prefix-override: a node_modules/fs package must NEVER shadow the
//    builtin fs module (both require and ESM import).
// ---------------------------------------------------------------------------
void TestBuiltinBeatsNodeModules() {
  Resolver resolver;
  std::string parent = FixtureRoot() + "/node-prefix-override";

  // require('fs') from a directory that has a node_modules/fs decoy.
  ResolveOptions cjs_opts;
  cjs_opts.conditions = {"node", "require", "default"};
  cjs_opts.require_mode = true;
  auto r = resolver.require_resolve("fs", parent, cjs_opts);
  CHECK_EQ(r, std::string("node:fs"));  // builtin wins

  // ESM import 'fs' / 'node:fs' both normalize to the builtin id.
  auto r2 = resolver.resolve("fs", Url("node-prefix-override/main.mjs"));
  CHECK_EQ(r2.url, std::string("node:fs"));
  CHECK(r2.format == ModuleFormat::kBuiltins);

  auto r3 = resolver.resolve("node:fs", Url("node-prefix-override/main.mjs"));
  CHECK_EQ(r3.url, std::string("node:fs"));

  // The decoy is reachable by relative path (not shadowing behavior, just
  // confirming the fixture is wired): ./node_modules/fs/index.js
  auto decoy = resolver.require_resolve("./node_modules/fs/index.js", parent,
                                       cjs_opts);
  CHECK(decoy.find("node_modules/fs/index.js") != std::string::npos);
}

}  // namespace

int main() {
  if (!fs::exists(FixtureRoot() + "/circular-cjs/a.js")) {
    std::cout << "FAIL: run from the repo root (fixtures not found at "
              << FixtureRoot() << ")" << std::endl;
    return 1;
  }
  TestCircularCjs();
  TestCircularEsm();
  TestEsmImportsCjs();
  TestCjsDynamicImport();
  TestSubpathExports();
  TestBuiltinBeatsNodeModules();
  std::cout << (g_failures == 0 ? "OK" : "FAILURES") << ": "
            << (g_checks - g_failures) << "/" << g_checks << " checks passed"
            << std::endl;
  return g_failures == 0 ? 0 : 1;
}
