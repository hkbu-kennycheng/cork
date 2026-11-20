// Standalone C++20 unit tests for the Cork module resolver.
// Build & run (no JSC, no libuv required):
//   g++ -std=c++20 -Isrc -o /tmp/test_resolver \
//       tests/unit/test_resolver.cpp src/loader/resolver.cpp && /tmp/test_resolver
//
// Coverage mirrors Node's resolver semantics: path helpers, file URL
// round-trips, ESM PACKAGE_RESOLVE (relative / bare / node_modules walk-up),
// package.json "main"/"type", "exports" conditional resolution & encapsulation,
// "#imports" subpath resolution, subpath patterns ("*"), and the CJS legacy
// loader (extension probing, directory/index, node_modules).

#include "loader/resolver.hpp"

#include <sys/types.h>
#include <unistd.h>

#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>

namespace fs = std::filesystem;
using cork::loader::ModuleFormat;
using cork::loader::ResolveOptions;
using cork::loader::ResolveResult;
using cork::loader::Resolver;
using cork::loader::ResolverError;

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------

static int g_pass = 0;
static int g_fail = 0;

#define CHECK(cond)                                                       \
  do {                                                                    \
    if (cond) {                                                           \
      ++g_pass;                                                           \
    } else {                                                              \
      ++g_fail;                                                           \
      std::cerr << "FAIL " << __FILE__ << ":" << __LINE__ << ": " #cond  \
                << "\n";                                                  \
    }                                                                     \
  } while (0)

#define CHECK_EQ(a, b)                                          \
  do {                                                          \
    auto _va = (a);                                             \
    auto _vb = (b);                                             \
    if (_va == _vb) {                                           \
      ++g_pass;                                                 \
    } else {                                                    \
      ++g_fail;                                                 \
      std::cerr << "FAIL " << __FILE__ << ":" << __LINE__      \
                << ": " #a " == " #b "\n  left:  " << _va      \
                << "\n  right: " << _vb << "\n";               \
    }                                                           \
  } while (0)

// Enum-aware equality (ModuleFormat has no operator<<).
#define CHECK_FMT(a, b)                                         \
  do {                                                          \
    auto _va = (a);                                             \
    auto _vb = (b);                                             \
    if (_va == _vb) {                                           \
      ++g_pass;                                                 \
    } else {                                                    \
      ++g_fail;                                                 \
      std::cerr << "FAIL " << __FILE__ << ":" << __LINE__      \
                << ": " #a " == " #b "\n  left:  "             \
                << cork::loader::module_format_name(_va)       \
                << "\n  right: "                               \
                << cork::loader::module_format_name(_vb) << "\n"; \
    }                                                           \
  } while (0)

#define CHECK_THROWS_CODE(expr, expected_code)                   \
  do {                                                           \
    bool _caught = false;                                        \
    std::string _got;                                            \
    try {                                                        \
      (void)(expr);                                              \
    } catch (const ResolverError& _e) {                          \
      _caught = true;                                            \
      _got = _e.code();                                          \
    } catch (...) {                                              \
      _caught = true;                                            \
      _got = "<non-ResolverError>";                              \
    }                                                            \
    if (_caught && _got == (expected_code)) {                    \
      ++g_pass;                                                  \
    } else {                                                     \
      ++g_fail;                                                  \
      std::cerr << "FAIL " << __FILE__ << ":" << __LINE__       \
                << ": expected " #expected_code " from " #expr   \
                << " (got " << (_caught ? _got : "no throw")     \
                << ")\n";                                        \
    }                                                            \
  } while (0)

// ---------------------------------------------------------------------------
// Fixture tree helpers (unique temp dir per run).
// ---------------------------------------------------------------------------

class Fixture {
 public:
  explicit Fixture(std::string name)
      : root_(fs::temp_directory_path() / ("cork-resolver-" + name + "-" +
                                           std::to_string(getpid_unique()))) {
    fs::remove_all(root_);
    fs::create_directories(root_);
  }
  ~Fixture() {
    std::error_code ec;
    fs::remove_all(root_, ec);
  }
  Fixture(const Fixture&) = delete;
  Fixture& operator=(const Fixture&) = delete;

  void write(const std::string& rel, const std::string& content) {
    fs::path p = root_ / rel;
    fs::create_directories(p.parent_path());
    std::ofstream out(p, std::ios::binary);
    out << content;
  }
  void mkdir(const std::string& rel) { fs::create_directories(root_ / rel); }
  std::string root() const { return root_.string(); }
  std::string file_url(const std::string& rel) const {
    return cork::loader::path_to_file_url((root_ / rel).string());
  }

 private:
  static int getpid_unique() {
    static int pid = static_cast<int>(::getpid());
    return pid;
  }
  fs::path root_;
};

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

static void test_path_helpers() {
  using cork::loader::path_dirname;
  using cork::loader::path_join;
  using cork::loader::path_normalize;

  CHECK_EQ(path_normalize("/a/b/c"), std::string("/a/b/c"));
  CHECK_EQ(path_normalize("/a/./b"), std::string("/a/b"));
  CHECK_EQ(path_normalize("/a/b/../c"), std::string("/a/c"));
  CHECK_EQ(path_normalize("/a/b/../../c"), std::string("/c"));
  CHECK_EQ(path_normalize("/a/../../b"), std::string("/b"));
  CHECK_EQ(path_normalize("a/b/../c"), std::string("a/c"));
  CHECK_EQ(path_normalize("/a//b/"), std::string("/a/b/"));
  CHECK_EQ(path_normalize("/"), std::string("/"));
  // Node: path.normalize('a/..') === '.'
  CHECK_EQ(path_normalize("a/.."), std::string("."));

  CHECK_EQ(path_join("/a", "b"), std::string("/a/b"));
  CHECK_EQ(path_join("/a/", "b"), std::string("/a/b"));
  CHECK_EQ(path_join("/a", "/b"), std::string("/b"));
  CHECK_EQ(path_join("/a", "./b"), std::string("/a/./b"));

  CHECK_EQ(path_dirname("/a/b/c"), std::string("/a/b"));
  CHECK_EQ(path_dirname("/a"), std::string("/"));
  CHECK_EQ(path_dirname("a/b"), std::string("a"));
}

static void test_url_helpers() {
  using cork::loader::file_url_to_path;
  using cork::loader::path_to_file_url;
  using cork::loader::url_has_scheme;
  using cork::loader::url_resolve;

  CHECK_EQ(path_to_file_url("/a b/c.js"),
           std::string("file:///a%20b/c.js"));
  CHECK_EQ(file_url_to_path("file:///a%20b/c.js"),
           std::string("/a b/c.js"));
  CHECK_EQ(file_url_to_path("file:///a.js#frag"), std::string("/a.js"));
  CHECK_EQ(file_url_to_path("file://localhost/a.js"), std::string("/a.js"));
  CHECK_THROWS_CODE(file_url_to_path("https://example.com/a.js"),
                    "ERR_INVALID_URL");
  CHECK_THROWS_CODE(file_url_to_path("file://evil/a.js"),
                    "ERR_INVALID_FILE_URL_HOST");

  CHECK(url_has_scheme("file:///a"));
  CHECK(url_has_scheme("node:fs"));
  CHECK(url_has_scheme("data:text/javascript,"));
  CHECK(!url_has_scheme("./fs"));
  CHECK(!url_has_scheme("/abs/path"));
  CHECK(!url_has_scheme("1abc:"));  // scheme must start with ALPHA

  CHECK_EQ(url_resolve("file:///pkg/index.js", "./dep.js"),
           std::string("file:///pkg/dep.js"));
  CHECK_EQ(url_resolve("file:///a/b/index.js", "../c.js"),
           std::string("file:///a/c.js"));
  CHECK_EQ(url_resolve("file:///a/b/index.js", "/abs.js"),
           std::string("file:///abs.js"));
  CHECK_EQ(url_resolve("file:///a/b/index.js", "node:fs"),
           std::string("node:fs"));
  CHECK_THROWS_CODE(url_resolve("https://example.com/index.js", "./x.js"),
                    "ERR_UNSUPPORTED_ESM_URL_SCHEME");
}

// ---------------------------------------------------------------------------
// Builtins
// ---------------------------------------------------------------------------

static void test_builtins() {
  using cork::loader::is_builtin_module;
  using cork::loader::normalize_builtin_specifier;

  CHECK(is_builtin_module("fs"));
  CHECK(is_builtin_module("node:fs"));
  CHECK(is_builtin_module("fs/promises"));
  CHECK(is_builtin_module("node:fs/promises"));
  CHECK(!is_builtin_module("./fs"));
  CHECK(!is_builtin_module("nope"));
  CHECK_EQ(normalize_builtin_specifier("fs"), std::string("node:fs"));
  CHECK_EQ(normalize_builtin_specifier("node:fs"), std::string("node:fs"));
  CHECK_EQ(normalize_builtin_specifier("bogus"), std::string(""));
}

// ---------------------------------------------------------------------------
// ESM: relative resolution, extension probing (ESM does NOT probe .js)
// ---------------------------------------------------------------------------

static void test_esm_relative() {
  Fixture f("esm-rel");
  f.write("app/index.js", "export const x = 1;");
  f.write("app/lib/util.js", "export const u = 2;");
  f.write("app/data.json", "{}");
  f.write("app/pkg/index.mjs", "export default 3;");

  Resolver r;
  const std::string base = f.file_url("app/index.js");

  ResolveResult r1 = r.resolve("./lib/util.js", base);
  CHECK_EQ(r1.filename, (f.root() + "/app/lib/util.js"));
  // No package.json in the tree -> ".js" defaults to CommonJS (Node semantics).
  CHECK_FMT(r1.format, ModuleFormat::kCommonJS);

  ResolveResult r2 = r.resolve("./data.json", base);
  CHECK_FMT(r2.format, ModuleFormat::kJson);

  // ESM does not probe extensions: "./lib/util" must fail.
  CHECK_THROWS_CODE(r.resolve("./lib/util", base), "ERR_MODULE_NOT_FOUND");

  // Directory import without package.json exports -> ERR_UNSUPPORTED_DIR_IMPORT
  f.mkdir("app/pkg");
  CHECK_THROWS_CODE(r.resolve("./pkg", base), "ERR_UNSUPPORTED_DIR_IMPORT");

  // Missing file.
  CHECK_THROWS_CODE(r.resolve("./nope.js", base), "ERR_MODULE_NOT_FOUND");
}

// ---------------------------------------------------------------------------
// ESM: bare specifiers & node_modules walk-up
// ---------------------------------------------------------------------------

static void test_esm_node_modules() {
  Fixture f("esm-nm");
  f.write("project/src/main.js", "");
  f.write("project/src/node_modules/lodash/package.json",
          R"({"name":"lodash"})");
  f.write("project/src/node_modules/lodash/index.js", "module.exports = {};");
  f.write("project/node_modules/upper/index.js", "export const u = 1;");
  // A deeper copy at the filesystem root: Node's "first package directory
  // wins" semantics means it must NEVER be reached.
  f.write("node_modules/upper/package.json", "{\"name\":\"upper\"}");
  f.write("node_modules/upper/index.js", "export const root = 1;");

  Resolver r;
  const std::string base = f.file_url("project/src/main.js");

  // Nearest node_modules wins (project/src/node_modules).
  ResolveResult r1 = r.resolve("lodash", base);
  CHECK_EQ(r1.filename, (f.root() + "/project/src/node_modules/lodash/index.js"));
  CHECK(r1.is_external);

  // No package.json in the nearest node_modules entry is fine (index.js).
  ResolveResult r2 = r.resolve("upper", base);
  CHECK_EQ(r2.filename, (f.root() + "/project/node_modules/upper/index.js"));
  // Node ESM: .js with no "type" in package.json -> CommonJS (interop default).
  CHECK_FMT(r2.format, ModuleFormat::kCommonJS);

  // Nonexistent package.
  CHECK_THROWS_CODE(r.resolve("missing-pkg", base), "ERR_MODULE_NOT_FOUND");
}

// ---------------------------------------------------------------------------
// package.json "main" + "type"
// ---------------------------------------------------------------------------

static void test_package_main_and_type() {
  Fixture f("pkg-main");
  f.write("project/app.js", "");
  f.write("project/node_modules/entry/package.json",
          R"({"name":"entry","main":"./dist/main.js"})");
  f.write("project/node_modules/entry/dist/main.js", "module.exports = 1;");
  f.write("project/node_modules/typed/package.json",
          R"({"name":"typed","type":"module","main":"./index.js"})");
  f.write("project/node_modules/typed/index.js", "export default 1;");

  Resolver r;
  const std::string base = f.file_url("project/app.js");

  ResolveResult r1 = r.resolve("entry", base);
  CHECK_EQ(r1.filename,
           (f.root() + "/project/node_modules/entry/dist/main.js"));
  CHECK_FMT(r1.format, ModuleFormat::kCommonJS);

  ResolveResult r2 = r.resolve("typed", base);
  CHECK_EQ(r2.filename, (f.root() + "/project/node_modules/typed/index.js"));
  CHECK_FMT(r2.format, ModuleFormat::kModule);
}

// ---------------------------------------------------------------------------
// ESM: "exports" — conditions, encapsulation, patterns
// ---------------------------------------------------------------------------

static void test_esm_exports() {
  Fixture f("esm-exports");
  f.write("project/app.js", "");
  f.write("project/node_modules/pkg/package.json",
          R"JSON({
            "name": "pkg",
            "exports": {
              ".": {
                "node": { "require": "./dist/cjs/index.cjs",
                          "import": "./esm/index.mjs" },
                "default": "./esm/index.mjs"
              },
              "./feature": "./lib/feature.js",
              "./feature-deep": "./lib/deep/feature.js",
              "./plugin/*": "./plugins/*.js",
              "./admin/*": { "node": "./admin/*.js" }
            }
          })JSON");
  f.write("project/node_modules/pkg/dist/cjs/index.cjs", "module.exports=1;");
  f.write("project/node_modules/pkg/esm/index.mjs", "export default 1;");
  f.write("project/node_modules/pkg/lib/feature.js", "export const f=1;");
  f.write("project/node_modules/pkg/lib/deep/feature.js", "export const d=1;");
  f.write("project/node_modules/pkg/plugins/auth.js", "export const a=1;");
  f.write("project/node_modules/pkg/admin/settings.js", "export const s=1;");

  Resolver r;
  const std::string base = f.file_url("project/app.js");

  // Import condition (default ESM conditions: node, import, default).
  ResolveResult r1 = r.resolve("pkg", base);
  CHECK_EQ(r1.filename,
           (f.root() + "/project/node_modules/pkg/esm/index.mjs"));

  // Require condition.
  ResolveOptions req_opts;
  req_opts.conditions = {"node", "require", "default"};
  req_opts.require_mode = true;
  ResolveResult r2 = r.resolve("pkg", base, req_opts);
  CHECK_EQ(r2.filename,
           (f.root() + "/project/node_modules/pkg/dist/cjs/index.cjs"));

  // Plain subpath.
  ResolveResult r3 = r.resolve("pkg/feature", base);
  CHECK_EQ(r3.filename, (f.root() + "/project/node_modules/pkg/lib/feature.js"));

  // Deep subpath key.
  ResolveResult r4 = r.resolve("pkg/feature-deep", base);
  CHECK_EQ(r4.filename,
           (f.root() + "/project/node_modules/pkg/lib/deep/feature.js"));

  // Subpath pattern "*".
  ResolveResult r5 = r.resolve("pkg/plugin/auth", base);
  CHECK_EQ(r5.filename,
           (f.root() + "/project/node_modules/pkg/plugins/auth.js"));

  // Conditional + pattern combination.
  ResolveResult r6 = r.resolve("pkg/admin/settings", base);
  CHECK_EQ(r6.filename,
           (f.root() + "/project/node_modules/pkg/admin/settings.js"));

  // Encapsulation: path not listed in exports is NOT EXPORTED even if the
  // file exists on disk.
  f.write("project/node_modules/pkg/internal.js", "export const s = 1;");
  CHECK_THROWS_CODE(r.resolve("pkg/internal", base),
                    "ERR_PACKAGE_PATH_NOT_EXPORTED");

  // Nonexistent pattern target.
  CHECK_THROWS_CODE(r.resolve("pkg/plugin/missing", base),
                    "ERR_MODULE_NOT_FOUND");
}

// ---------------------------------------------------------------------------
// "exports" edge cases: string shorthand, array fallback, invalid targets
// ---------------------------------------------------------------------------

static void test_esm_exports_edge_cases() {
  Fixture f("esm-exports2");
  f.write("project/app.js", "");
  f.write("project/node_modules/short/package.json",
          R"({"name":"short","exports":"./index.js"})");
  f.write("project/node_modules/short/index.js", "export default 1;");
  // Array fallback: structurally invalid targets (a boolean ->
  // ERR_INVALID_PACKAGE_TARGET) are skipped; the first valid target wins.
  f.write("project/node_modules/arr/package.json",
          R"({"name":"arr","exports":{"./x":[false,"./ok.js"]}})");
  f.write("project/node_modules/arr/ok.js", "export const x=1;");
  f.write("project/node_modules/bad/package.json",
          R"({"name":"bad","exports":{"./x":"../escape.js"}})");
  f.write("project/node_modules/bad/escape.js", "");
  f.write("project/node_modules/esc2/package.json",
          R"({"name":"esc2","exports":{"./x":"/root/abs.js"}})");

  Resolver r;
  const std::string base = f.file_url("project/app.js");

  // String shorthand: exports applies to every subpath.
  ResolveResult r1 = r.resolve("short", base);
  CHECK_EQ(r1.filename, (f.root() + "/project/node_modules/short/index.js"));

  // Array fallback: first valid target wins.
  ResolveResult r2 = r.resolve("arr/x", base);
  CHECK_EQ(r2.filename, (f.root() + "/project/node_modules/arr/ok.js"));

  // ".." escape rejected: ERR_INVALID_MODULE_SPECIFIER.
  CHECK_THROWS_CODE(r.resolve("bad/x", base), "ERR_INVALID_MODULE_SPECIFIER");

  // Absolute target (not "./" / not a URL) rejected: ERR_INVALID_MODULE_SPECIFIER.
  CHECK_THROWS_CODE(r.resolve("esc2/x", base), "ERR_INVALID_MODULE_SPECIFIER");
}

// ---------------------------------------------------------------------------
// "#imports" (self-reference & private subpaths)
// ---------------------------------------------------------------------------

static void test_imports() {
  Fixture f("imports");
  f.write("project/package.json",
          R"JSON({
            "name": "app",
            "type": "module",
            "imports": {
              "#dep": "./src/dep.js",
              "#utils/*": "./src/utils/*.js",
              "#conditional": { "node": "./src/node-only.js",
                                 "default": "./src/fallback.js" }
            }
          })JSON");
  f.write("project/src/main.js", "import '#dep';");
  f.write("project/src/dep.js", "export const dep = 1;");
  f.write("project/src/utils/format.js", "export const f = 1;");
  f.write("project/src/node-only.js", "export const n = 1;");
  f.write("project/src/fallback.js", "export const d = 1;");
  f.write("project/src/entry.js", "");

  Resolver r;
  const std::string base = f.file_url("project/src/main.js");

  ResolveResult r1 = r.resolve("#dep", base);
  CHECK_EQ(r1.filename, (f.root() + "/project/src/dep.js"));
  CHECK(r1.is_imports);

  ResolveResult r2 = r.resolve("#utils/format", base);
  CHECK_EQ(r2.filename, (f.root() + "/project/src/utils/format.js"));

  ResolveResult r3 = r.resolve("#conditional", base);
  CHECK_EQ(r3.filename, (f.root() + "/project/src/node-only.js"));

  // Unknown import specifier.
  CHECK_THROWS_CODE(r.resolve("#nope", base),
                    "ERR_PACKAGE_IMPORT_NOT_DEFINED");

  // Self-reference: import "app" from inside the package uses "exports"
  // (not defined here) -> ERR_PACKAGE_PATH_NOT_EXPORTED.
  {
    Fixture f2("self-ref");
    f2.write("p/package.json", R"({"name":"app","exports":{"./feature":"./feature.js"}})");
    f2.write("p/main.js", "");
    f2.write("p/feature.js", "export const f = 1;");
    Resolver r2;
    ResolveResult rr = r2.resolve("app/feature", f2.file_url("p/main.js"));
    CHECK_EQ(rr.filename, (f2.root() + "/p/feature.js"));
    CHECK_THROWS_CODE(r2.resolve("app/secret", f2.file_url("p/main.js")),
                      "ERR_PACKAGE_PATH_NOT_EXPORTED");
  }
}

// ---------------------------------------------------------------------------
// CJS: require() resolution
// ---------------------------------------------------------------------------

static void test_cjs_resolution() {
  Fixture f("cjs");
  f.write("project/app.js", "");
  f.write("project/lib/helper.js", "module.exports = {};");
  f.write("project/lib/data.json", "{}");
  f.write("project/lib/ext/addon.node", "");
  f.write("project/empty-dir/.keep", "");
  f.write("project/node_modules/legacy/package.json", R"({"name":"legacy"})");
  f.write("project/node_modules/legacy/index.js", "module.exports = 1;");
  f.write("project/node_modules/legacy/sub/deep.js", "module.exports = 2;");
  f.write("project/node_modules/exp/package.json",
          R"({"name":"exp","exports":{"./a":"./a.js"}})");
  f.write("project/node_modules/exp/a.js", "module.exports = 3;");
  f.write("project/node_modules/exp/hidden.js", "module.exports = 4;");
  f.write("project/node_modules/main-pkg/package.json",
          R"({"name":"main-pkg","main":"./cli.js"})");
  f.write("project/node_modules/main-pkg/cli.js", "module.exports = 5;");

  Resolver r;
  const std::string parent = f.root() + "/project";

  // Builtins win first.
  CHECK_EQ(r.require_resolve("fs", parent), std::string("node:fs"));
  CHECK_EQ(r.require_resolve("node:fs", parent), std::string("node:fs"));

  // Relative file with explicit ext.
  CHECK_EQ(r.require_resolve("./lib/helper.js", parent),
           (f.root() + "/project/lib/helper.js"));
  // Extension probing (.js first).
  CHECK_EQ(r.require_resolve("./lib/helper", parent),
           (f.root() + "/project/lib/helper.js"));
  CHECK_EQ(r.require_resolve("./lib/data", parent),
           (f.root() + "/project/lib/data.json"));
  CHECK_EQ(r.require_resolve("./lib/ext/addon", parent),
           (f.root() + "/project/lib/ext/addon.node"));

  // Absolute path.
  CHECK_EQ(r.require_resolve(f.root() + "/project/lib/helper.js", parent),
           (f.root() + "/project/lib/helper.js"));

  // Directory: index probing.
  f.write("project/dir-index/index.js", "module.exports = 1;");
  CHECK_EQ(r.require_resolve("./dir-index", parent),
           (f.root() + "/project/dir-index/index.js"));

  // Directory with package.json main.
  CHECK_EQ(r.require_resolve("main-pkg", parent),
           (f.root() + "/project/node_modules/main-pkg/cli.js"));

  // Bare package with implicit index.
  CHECK_EQ(r.require_resolve("legacy", parent),
           (f.root() + "/project/node_modules/legacy/index.js"));
  // Bare package subpath (no exports): extension probing.
  CHECK_EQ(r.require_resolve("legacy/sub/deep", parent),
           (f.root() + "/project/node_modules/legacy/sub/deep.js"));

  // Exports map respected by require() ("require" condition).
  CHECK_EQ(r.require_resolve("exp/a", parent),
           (f.root() + "/project/node_modules/exp/a.js"));
  CHECK_THROWS_CODE(r.require_resolve("exp/hidden", parent),
                    "ERR_PACKAGE_PATH_NOT_EXPORTED");

  // Missing.
  CHECK_THROWS_CODE(r.require_resolve("./does-not-exist", parent),
                    "ERR_MODULE_NOT_FOUND");

  // "#imports" from a CJS parent package.
  f.write("project/package.json",
          R"({"name":"app","imports":{"#dep":"./lib/helper.js"}})");
  CHECK_EQ(r.require_resolve("#dep", parent),
           (f.root() + "/project/lib/helper.js"));
  CHECK_THROWS_CODE(r.require_resolve("#missing", parent),
                    "ERR_PACKAGE_IMPORT_NOT_DEFINED");
}

// ---------------------------------------------------------------------------
// package.json type resolution via detect_format_for_url
// ---------------------------------------------------------------------------

static void test_format_detection() {
  Fixture f("fmt");
  f.write("esm/package.json", R"({"type":"module"})");
  f.write("esm/a.js", "");
  f.write("esm/b.cjs", "");
  f.write("esm/c.mjs", "");
  f.write("cjs/package.json", R"({"type":"commonjs"})");
  f.write("cjs/a.js", "");
  f.write("plain/a.js", "");
  f.write("plain/b.json", "");

  Resolver r;
  CHECK_FMT(r.detect_format_for_url(f.file_url("esm/a.js")), ModuleFormat::kModule);
  CHECK_FMT(r.detect_format_for_url(f.file_url("esm/b.cjs")), ModuleFormat::kCommonJS);
  CHECK_FMT(r.detect_format_for_url(f.file_url("esm/c.mjs")), ModuleFormat::kModule);
  CHECK_FMT(r.detect_format_for_url(f.file_url("cjs/a.js")), ModuleFormat::kCommonJS);
  CHECK_FMT(r.detect_format_for_url(f.file_url("plain/a.js")), ModuleFormat::kCommonJS);
  CHECK_FMT(r.detect_format_for_url(f.file_url("plain/b.json")), ModuleFormat::kJson);
}

// ---------------------------------------------------------------------------
// Node-style error payloads
// ---------------------------------------------------------------------------

static void test_error_shapes() {
  Resolver r;
  try {
    r.resolve("./missing.js", "file:///pkg/index.js");
    CHECK(false);
  } catch (const ResolverError& e) {
    CHECK_EQ(std::string(e.code()), std::string("ERR_MODULE_NOT_FOUND"));
    CHECK(std::string(e.what()).find("missing.js") != std::string::npos);
    CHECK_EQ(e.url(), std::string("file:///pkg/missing.js"));
  }
}

int main() {
  test_path_helpers();
  test_url_helpers();
  test_builtins();
  test_esm_relative();
  test_esm_node_modules();
  test_package_main_and_type();
  test_esm_exports();
  test_esm_exports_edge_cases();
  test_imports();
  test_cjs_resolution();
  test_format_detection();
  test_error_shapes();

  std::cout << "resolver: " << g_pass << " passed, " << g_fail << " failed\n";
  return g_fail == 0 ? 0 : 1;
}
