// Unit tests for the JSC-free ESM loader core (src/loader/esm_loader.cpp).
// Compiles and runs with plain g++ -std=c++20:
//   g++ -std=c++20 -Isrc tests/unit/test_esm_loader.cpp
//     src/loader/esm_loader.cpp src/loader/cjs_loader.cpp
//     src/loader/resolver.cpp src/loader/builtin_registry.cpp
//       src/loader/generated/stdlib_data.cpp -o /tmp/test_esm && /tmp/test_esm
#include <cassert>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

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

using cork::loader::BuildBuiltinEsmSource;
using cork::loader::BuildJsonEsmSource;
using cork::loader::ComputeImportMeta;
using cork::loader::EsmLoaderCore;
using cork::loader::EsmSource;
using cork::loader::ImportMetaInfo;
using cork::loader::LexJsonTopLevelKeys;
using cork::loader::ModuleFormat;
using cork::loader::Resolver;
using cork::loader::ResolveResult;
namespace fs = std::filesystem;

// ---------------------------------------------------------------------------
// LexJsonTopLevelKeys
// ---------------------------------------------------------------------------
void TestLexJson() {
  {
    auto v = LexJsonTopLevelKeys(R"({"a":1,"b":{"c":2},"d":[1,2]})");
    CHECK_EQ(v.size(), size_t(3));
    CHECK_EQ(v[0], std::string("a"));
    CHECK_EQ(v[1], std::string("b"));
    CHECK_EQ(v[2], std::string("d"));
  }
  // Non-identifier keys are skipped; reserved words are skipped.
  {
    auto v = LexJsonTopLevelKeys(
        R"({"ok":1,"1bad":2,"kebab-key":3,"default":4,"__proto__":5,"$x":6})");
    CHECK_EQ(v.size(), size_t(2));
    CHECK_EQ(v[0], std::string("ok"));
    CHECK_EQ(v[1], std::string("$x"));
  }
  // Nested keys don't leak.
  {
    auto v = LexJsonTopLevelKeys(R"({"a":{"b":1}})");
    CHECK_EQ(v.size(), size_t(1));
    CHECK_EQ(v[0], std::string("a"));
  }
  // Escaped keys: key `a"b` (escaped quote) is not a valid identifier;
  // \u0061 unescapes to 'a'.
  {
    auto v = LexJsonTopLevelKeys(R"({"a\"b":1, "b":2, "\u0061":3})");
    CHECK_EQ(v.size(), size_t(2));
    CHECK_EQ(v[0], std::string("b"));
    CHECK_EQ(v[1], std::string("a"));
  }
  // Non-object roots produce nothing.
  CHECK_EQ(LexJsonTopLevelKeys("[1,2,3]").size(), size_t(0));
  CHECK_EQ(LexJsonTopLevelKeys("42").size(), size_t(0));
  CHECK_EQ(LexJsonTopLevelKeys("null").size(), size_t(0));
  // Whitespace / newlines around keys.
  {
    auto v = LexJsonTopLevelKeys("{\n  \"x\" : 1,\n  \"y\" : 2\n}");
    CHECK_EQ(v.size(), size_t(2));
    CHECK_EQ(v[0], std::string("x"));
    CHECK_EQ(v[1], std::string("y"));
  }
  // BOM tolerated.
  {
    std::string bom = "\xEF\xBB\xBF" "{\"a\":1}";
    auto v = LexJsonTopLevelKeys(bom);
    CHECK_EQ(v.size(), size_t(1));
    CHECK_EQ(v[0], std::string("a"));
  }
}

// ---------------------------------------------------------------------------
// BuildJsonEsmSource
// ---------------------------------------------------------------------------
void TestBuildJson() {
  auto src = BuildJsonEsmSource(R"({"name":"pkg","version":"1.0.0","n":42})");
  CHECK(src.find("const __json = (") != std::string::npos);
  CHECK(src.find("export default __json;") != std::string::npos);
  CHECK(src.find("export const name = __json[\"name\"];") != std::string::npos);
  CHECK(src.find("export const version = __json[\"version\"];") !=
        std::string::npos);
  CHECK(src.find("export const n = __json[\"n\"];") != std::string::npos);
}

// ---------------------------------------------------------------------------
// BuildBuiltinEsmSource
// ---------------------------------------------------------------------------
void TestBuildBuiltin() {
  auto src = BuildBuiltinEsmSource("node:fs", "exports.readFile = 1;\nexports.stat = 2;");
  CHECK(src.find("__corkRequire(\"node:fs\")") != std::string::npos);
  CHECK(src.find("export const readFile = __cork_m[\"readFile\"];") !=
        std::string::npos);
  CHECK(src.find("export const stat = __cork_m[\"stat\"];") !=
        std::string::npos);
  CHECK(src.find("export default __cork_m;") != std::string::npos);
}

// ---------------------------------------------------------------------------
// ComputeImportMeta
// ---------------------------------------------------------------------------
void TestImportMeta() {
  auto info = ComputeImportMeta("file:///app/sub/main.js");
  CHECK_EQ(info.url, std::string("file:///app/sub/main.js"));
  CHECK_EQ(info.filename, std::string("/app/sub/main.js"));
  CHECK_EQ(info.dirname, std::string("/app/sub"));

  auto builtin = ComputeImportMeta("node:fs");
  CHECK_EQ(builtin.url, std::string("node:fs"));
  CHECK(builtin.filename.empty());
  CHECK(builtin.dirname.empty());

  // Percent-decoded paths.
  auto spaced = ComputeImportMeta("file:///a%20b/c%20d.js");
  CHECK_EQ(spaced.filename, std::string("/a b/c d.js"));
}

// ---------------------------------------------------------------------------
// EsmLoaderCore
// ---------------------------------------------------------------------------
void TestCore() {
  Resolver resolver;
  cork::loader::BuiltinRegistry& registry =
      cork::loader::BuiltinRegistry::instance();
  registry.LoadEmbeddedSources();  // loads the generated stdlib table
  EsmLoaderCore core(resolver, registry);

  fs::path dir = fs::temp_directory_path() / "cork_esm_test";
  fs::remove_all(dir);
  fs::create_directories(dir);

  // ESM file with named imports.
  {
    std::ofstream f(dir / "main.mjs");
    f << "import { x } from './dep.js';\nexport const y = x;\n";
  }
  {
    std::ofstream f(dir / "dep.js");  // .js under no package.json = CJS
    f << "exports.x = 1;\nexports.helper = function () { return 2; };\n";
  }
  std::string main_url = cork::loader::path_to_file_url((dir / "main.mjs").string());

  // Resolve: ESM relative specifier.
  auto r = core.Resolve("./dep.js", main_url);
  CHECK_EQ(r.url, cork::loader::path_to_file_url((dir / "dep.js").string()));
  CHECK(r.format == ModuleFormat::kCommonJS);  // .js with no package.json

  // Fetch: CJS target -> synthetic interop wrapper with static named exports.
  auto src = core.Fetch(r);
  CHECK(src.is_synthetic);
  CHECK(src.format == ModuleFormat::kCommonJS);
  CHECK(src.source.find("__corkRequire(\"") != std::string::npos);
  CHECK(src.source.find("export const x = __cork_m[\"x\"];") !=
        std::string::npos);
  CHECK(src.source.find("export const helper = __cork_m[\"helper\"];") !=
        std::string::npos);
  CHECK(src.source.find("export default __cork_m;") != std::string::npos);
  CHECK(src.source.find("export { __cork_m as \"module.exports\" };") !=
        std::string::npos);

  // ESM module file loads verbatim.
  {
    std::ofstream f(dir / "pure.mjs");
    f << "export const v = 1;\n";
  }
  auto r2 = core.Resolve("./pure.mjs", main_url);
  CHECK(r2.format == ModuleFormat::kModule);
  auto s2 = core.Fetch(r2);
  CHECK(!s2.is_synthetic);
  CHECK_EQ(s2.source, std::string("export const v = 1;\n"));

  // JSON module.
  {
    std::ofstream f(dir / "data.json");
    f << R"({"hello":"world","count":3})";
  }
  auto r3 = core.Resolve("./data.json", main_url);
  CHECK(r3.format == ModuleFormat::kJson);
  auto s3 = core.Fetch(r3);
  CHECK(s3.is_synthetic);
  CHECK(s3.source.find("export default __json;") != std::string::npos);
  CHECK(s3.source.find("export const hello = __json[\"hello\"];") !=
        std::string::npos);
  CHECK(s3.source.find("export const count = __json[\"count\"];") !=
        std::string::npos);

  // Builtin: node:fs -> synthetic wrapper over embedded source.
  {
    auto rb = core.Resolve("node:fs", main_url);
    CHECK(rb.url == "node:fs");
    CHECK(rb.format == ModuleFormat::kBuiltins);
    auto sb = core.Fetch(rb);
    CHECK(sb.is_synthetic);
    CHECK(sb.url == "node:fs");
    // The wrapper references the builtin id for __corkRequire.
    CHECK(sb.source.find("__corkRequire(\"node:fs\")") != std::string::npos);
    // fs.js exports statSync etc. — lexer should have picked some up.
    CHECK(sb.source.find("export const ") != std::string::npos);
  }

  // Bare builtin specifier normalizes to node:* (resolver handles it).
  {
    auto rb = core.Resolve("fs", main_url);
    CHECK_EQ(rb.url, std::string("node:fs"));
  }

  // Resolution failure propagates a Node-shaped error.
  bool threw = false;
  try {
    core.Resolve("./missing.mjs", main_url);
  } catch (const cork::loader::ResolverError& e) {
    threw = true;
    CHECK_EQ(e.code(), std::string("ERR_MODULE_NOT_FOUND"));
  }
  CHECK(threw);

  // Unknown builtin id at fetch time.
  {
    ResolveResult fake;
    fake.url = "node:nonexistent";
    fake.format = ModuleFormat::kBuiltins;
    bool t2 = false;
    try {
      core.Fetch(fake);
    } catch (const cork::loader::ResolverError& e) {
      t2 = true;
      CHECK_EQ(e.code(), std::string("ERR_UNKNOWN_BUILTIN_MODULE"));
    }
    CHECK(t2);
  }

  // ResolveAndFetch convenience path.
  auto s4 = core.ResolveAndFetch("./dep.js", main_url);
  CHECK(s4.is_synthetic);

  fs::remove_all(dir);
}

}  // namespace

int main() {
  TestLexJson();
  TestBuildJson();
  TestBuildBuiltin();
  TestImportMeta();
  TestCore();
  std::cout << (g_failures == 0 ? "OK" : "FAILURES") << ": "
            << (g_checks - g_failures) << "/" << g_checks << " checks passed"
            << std::endl;
  return g_failures == 0 ? 0 : 1;
}
