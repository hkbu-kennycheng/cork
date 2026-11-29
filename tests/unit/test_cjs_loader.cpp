// Unit tests for the JSC-free CJS loader core (src/loader/cjs_loader.cpp).
// Compiles and runs with plain g++ -std=c++20 (no JSC required):
//   g++ -std=c++20 -Isrc tests/unit/test_cjs_loader.cpp src/loader/cjs_loader.cpp src/loader/resolver.cpp src/loader/builtin_registry.cpp -o /tmp/test_cjs && /tmp/test_cjs
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

#include "loader/cjs_loader.hpp"
#include "loader/builtin_registry.hpp"

namespace {

int g_checks = 0;
int g_failures = 0;

#define CHECK(cond)                                                       \
  do {                                                                    \
    ++g_checks;                                                           \
    if (!(cond)) {                                                        \
      ++g_failures;                                                       \
      std::cout << "FAIL " << __FILE__ << ":" << __LINE__ << " " #cond   \
                << std::endl;                                             \
    }                                                                     \
  } while (0)

#define CHECK_EQ(a, b)                                                    \
  do {                                                                    \
    ++g_checks;                                                           \
    if (!((a) == (b))) {                                                  \
      ++g_failures;                                                       \
      std::cout << "FAIL " << __FILE__ << ":" << __LINE__ << " " #a " == " \
                   #b " (" << (a) << " vs " << (b) << ")" << std::endl;  \
    }                                                                     \
  } while (0)

using cork::loader::BuildCjsEsmWrapper;
using cork::loader::CjsLoaderCore;
using cork::loader::CjsModuleRecord;
using cork::loader::CjsSource;
using cork::loader::LexCjsNamedExports;
using cork::loader::LoadCjsSource;
using cork::loader::Resolver;
using cork::loader::StripBom;
using cork::loader::WrapCjsSource;
namespace fs = std::filesystem;

// ---------------------------------------------------------------------------
// StripBom
// ---------------------------------------------------------------------------
void TestStripBom() {
  std::string a = "\xEF\xBB\xBFhello";
  StripBom(a);
  CHECK_EQ(a, std::string("hello"));

  std::string b = "hello";
  StripBom(b);
  CHECK_EQ(b, std::string("hello"));

  std::string c = "\xEF\xBB";
  StripBom(c);
  CHECK_EQ(c, std::string("\xEF\xBB"));

  std::string d = "\xEF\xBB\xBF";
  StripBom(d);
  CHECK_EQ(d, std::string(""));
}

// ---------------------------------------------------------------------------
// WrapCjsSource
// ---------------------------------------------------------------------------
void TestWrap() {
  std::string w = WrapCjsSource("a;");
  CHECK(w.rfind("(function (exports, require, module, __filename, __dirname) { a;", 0) == 0);
  CHECK(w.size() >= 3);
  CHECK_EQ(w.substr(w.size() - 3), std::string("\n})"));

  std::string empty = WrapCjsSource("");
  CHECK(empty.find("{ \n})") != std::string::npos);
}

// ---------------------------------------------------------------------------
// LexCjsNamedExports
// ---------------------------------------------------------------------------
void TestLex() {
  // Plain exports.x =
  {
    auto v = LexCjsNamedExports("exports.foo = 1;\nexports.bar = 2;");
    CHECK_EQ(v.size(), size_t(2));
    CHECK_EQ(v[0], std::string("bar"));
    CHECK_EQ(v[1], std::string("foo"));
  }
  // Dedup + sorted.
  {
    auto v = LexCjsNamedExports("exports.a=1; exports.b=2; exports.a=3;");
    CHECK_EQ(v.size(), size_t(2));
    CHECK_EQ(v[0], std::string("a"));
    CHECK_EQ(v[1], std::string("b"));
  }
  // module.exports = { ... } object literal keys.
  {
    auto v = LexCjsNamedExports(
        "module.exports = { alpha, beta: 1, 'gamma-delta': 2, nested: { x } };");
    CHECK_EQ(v.size(), size_t(4));  // 'x' is nested, not a top-level key
    CHECK_EQ(v[0], std::string("alpha"));
    CHECK_EQ(v[1], std::string("beta"));
    CHECK_EQ(v[2], std::string("gamma-delta"));
    CHECK_EQ(v[3], std::string("nested"));
  }
  // Skips comparisons (==, ===) and 'default' / 'prototype'.
  {
    auto v = LexCjsNamedExports(
        "if (exports.a == 1) {} if (exports.b === 2) {} exports.default = 1; exports.prototype = 2;");
    CHECK_EQ(v.size(), size_t(0));
  }
  // String keys.
  {
    auto v = LexCjsNamedExports("module.exports = { \"quoted-key\": 1, 'single': 2 };");
    CHECK_EQ(v.size(), size_t(2));
    CHECK_EQ(v[0], std::string("quoted-key"));
    CHECK_EQ(v[1], std::string("single"));
  }
  // Object.defineProperty(exports, 'name', ...)
  {
    auto v = LexCjsNamedExports(
        "Object.defineProperty(exports, 'named', { value: 1, enumerable: true });\n"
        "Object.defineProperty(exports, \"__esModule\", { value: true });\n");
    CHECK_EQ(v.size(), size_t(2));
    CHECK_EQ(v[0], std::string("__esModule"));
    CHECK_EQ(v[1], std::string("named"));
  }
  // Inside strings / comments — no false positives.
  {
    auto v = LexCjsNamedExports(
        "const s = 'exports.x = 1';\n"
        "// exports.y = 2\n"
        "/* exports.z = 3 */\n"
        "const t = \"module.exports = { fake: 1 }\";\n");
    CHECK_EQ(v.size(), size_t(0));
  }
  // exports.foo.bar = ... — not a named export (foo is accessed, not assigned).
  {
    auto v = LexCjsNamedExports("exports.foo.bar = 1;");
    CHECK_EQ(v.size(), size_t(0));
  }
  // module.exports.foo =
  {
    auto v = LexCjsNamedExports("module.exports.deep = 1;");
    CHECK_EQ(v.size(), size_t(1));
    CHECK_EQ(v[0], std::string("deep"));
  }
  // Whitespace variants: exports . foo  =  1
  {
    auto v = LexCjsNamedExports("exports\n  .foo  =  1;");
    CHECK_EQ(v.size(), size_t(1));
    CHECK_EQ(v[0], std::string("foo"));
  }
  // Regex literals don't confuse the scanner (division-like vs regex).
  {
    auto v = LexCjsNamedExports("const re = /exports.x = 1/;\nexports.real = 2;");
    CHECK_EQ(v.size(), size_t(1));
    CHECK_EQ(v[0], std::string("real"));
  }
  // Compound assignment exports.x += ... — counted (binding exists).
  {
    auto v = LexCjsNamedExports("exports.x += 1;");
    CHECK_EQ(v.size(), size_t(1));
    CHECK_EQ(v[0], std::string("x"));
  }
}

// ---------------------------------------------------------------------------
// BuildCjsEsmWrapper
// ---------------------------------------------------------------------------
void TestBuildWrapper() {
  auto src = BuildCjsEsmWrapper("/app/index.js", {"foo", "bar"});
  CHECK(src.find("__corkRequire(\"/app/index.js\")") != std::string::npos);
  CHECK(src.find("export const foo = __cork_m[\"foo\"];") != std::string::npos);
  CHECK(src.find("export const bar = __cork_m[\"bar\"];") != std::string::npos);
  CHECK(src.find("export default __cork_m;") != std::string::npos);

  // Id escaping.
  auto src2 = BuildCjsEsmWrapper("C:\\a\\b.js", {"x"});
  CHECK(src2.find("C:\\\\a\\\\b.js") != std::string::npos);
}

// ---------------------------------------------------------------------------
// LoadCjsSource (file read + BOM strip + format)
// ---------------------------------------------------------------------------
void TestLoadCjsSource() {
  fs::path dir = fs::temp_directory_path() / "cork_cjs_test_load";
  fs::remove_all(dir);
  fs::create_directories(dir);

  {
    std::ofstream f(dir / "hello.js");
    f << "\xEF\xBB\xBF"
      << "console.log(1);\n";
  }
  Resolver resolver;
  std::string url = cork::loader::path_to_file_url((dir / "hello.js").string());
  auto src = LoadCjsSource(url, resolver);
  CHECK(src.has_value());
  CHECK_EQ(src->filename, (dir / "hello.js").string());
  CHECK_EQ(src->source, std::string("console.log(1);\n"));
  CHECK(src->format == cork::loader::ModuleFormat::kCommonJS);

  // Builtins return nullopt.
  auto none = LoadCjsSource("node:fs", resolver);
  CHECK(!none.has_value());

  // Missing file throws ERR_MODULE_NOT_FOUND.
  bool threw = false;
  try {
    LoadCjsSource(cork::loader::path_to_file_url((dir / "missing.js").string()),
                  resolver);
  } catch (const cork::loader::ResolverError& e) {
    threw = true;
    CHECK_EQ(e.code(), std::string("ERR_MODULE_NOT_FOUND"));
  }
  CHECK(threw);

  fs::remove_all(dir);
}

// ---------------------------------------------------------------------------
// CjsLoaderCore
// ---------------------------------------------------------------------------
void TestCore() {
  Resolver resolver;
  cork::loader::BuiltinRegistry& registry = cork::loader::BuiltinRegistry::instance();
  CjsLoaderCore core(resolver, registry);

  // Load: evaluator runs exactly once, record cached.
  int evals = 0;
  CjsModuleRecord& a = core.Load("/app/a.js", [&](CjsModuleRecord& rec) {
    ++evals;
    rec.exports_json = "{\"ok\":true}";
  });
  CHECK_EQ(evals, 1);
  CHECK_EQ(a.id, std::string("/app/a.js"));
  CHECK_EQ(a.filename, std::string("/app/a.js"));
  CHECK_EQ(a.url, std::string("file:///app/a.js"));
  CHECK(a.loaded);
  CHECK_EQ(a.exports_json, std::string("{\"ok\":true}"));

  // Second Load hits the cache (no re-evaluation).
  CjsModuleRecord& a2 = core.Load("/app/a.js", [&](CjsModuleRecord&) { ++evals; });
  CHECK_EQ(evals, 1);
  CHECK(&a2 == &a);
  CHECK_EQ(core.CacheSize(), size_t(1));

  // Circular require: loading "a" whose evaluator requires "b", whose
  // evaluator requires "a" again. The inner Load("a") must return the SAME
  // record (cache-before-eval) and observe it as NOT yet loaded — exactly
  // Node's circular-require semantics.
  CjsModuleRecord* a_seen_by_b = nullptr;
  bool a_loaded_seen_by_b = true;
  CjsLoaderCore core2(resolver, registry);
  core2.Load("/app/a.js", [&](CjsModuleRecord& rec) {
    rec.exports_json = "a-init";
    core2.Load("/app/b.js", [&](CjsModuleRecord& brec) {
      // b requires a mid-evaluation: same record, loaded == false.
      CjsModuleRecord& inner = core2.Load("/app/a.js", [&](CjsModuleRecord&) {
        CHECK(false);  // must hit the cache, not re-evaluate
      });
      a_seen_by_b = &inner;
      a_loaded_seen_by_b = inner.loaded;
      brec.exports_json = "b";
    });
    rec.exports_json = "a-done";
  });
  CHECK(a_seen_by_b != nullptr);
  CHECK_EQ(a_seen_by_b->id, std::string("/app/a.js"));
  CHECK(!a_loaded_seen_by_b);            // observed mid-evaluation
  CHECK_EQ(a_seen_by_b->exports_json, std::string("a-done"));  // same object

  // Evaluation failure evicts the record.
  bool threw = false;
  try {
    core2.Load("/app/broken.js", [](CjsModuleRecord&) {
      throw std::runtime_error("boom");
    });
  } catch (const std::runtime_error&) {
    threw = true;
  }
  CHECK(threw);
  // Loading again re-evaluates (cache was cleared on failure).
  int second_eval = 0;
  core2.Load("/app/broken.js", [&](CjsModuleRecord&) { ++second_eval; });
  CHECK_EQ(second_eval, 1);

  // Builtin id gets a builtin record.
  core2.ClearCache();
  CjsModuleRecord& bi = core2.Load("node:fs", [](CjsModuleRecord& r) {
    r.exports_json = "{}";
  });
  CHECK(bi.is_builtin);
  CHECK_EQ(bi.url, std::string("node:fs"));
  CHECK(bi.loaded);

  // ClearCache.
  core2.ClearCache();
  CHECK_EQ(core2.CacheSize(), size_t(0));

  // ResolveAsFilename with an empty paths list throws.
  try {
    core2.ResolveAsFilename("nope", {});
    CHECK(false);
  } catch (const cork::loader::ResolverError& e) {
    CHECK_EQ(e.code(), std::string("ERR_INVALID_ARG_VALUE"));
  }

  // ResolveRequest: builtins normalize to node:*.
  CHECK_EQ(core2.ResolveRequest("fs", "/app"), std::string("node:fs"));
}

}  // namespace

int main() {
  TestStripBom();
  TestWrap();
  TestLex();
  TestBuildWrapper();
  TestLoadCjsSource();
  TestCore();
  std::cout << (g_failures == 0 ? "OK" : "FAILURES") << ": "
            << (g_checks - g_failures) << "/" << g_checks << " checks passed"
            << std::endl;
  return g_failures == 0 ? 0 : 1;
}
