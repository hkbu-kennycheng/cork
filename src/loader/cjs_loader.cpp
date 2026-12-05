#include <limits.h>
#include <stdlib.h>
// Cork — CommonJS loader implementation.
//
// Pure-C++ core: file I/O, BOM strip, wrapper construction, named-export
// lexing, module-record cache with Node's cache-before-eval semantics.
// The JSC layer (CjsLoader) is compiled only when JavaScriptCore headers are
// available (see cjs_loader.hpp).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "loader/cjs_loader.hpp"
#include "cork_rust.h"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <sstream>
#include <filesystem>
#include <fstream>
#include <string>
#include <string_view>
#include <vector>

#include "loader/builtin_registry.hpp"

namespace cork {
namespace loader {
namespace {

constexpr size_t npos_ = std::string_view::npos;
std::string TakeRustString(char* p) {
  if (!p) return {};
  std::string s(p);
  cork_rust_string_free(p);
  return s;
}
std::vector<std::string> TakeRustStringList(char** items, size_t count) {
  std::vector<std::string> out;
  out.reserve(count);
  for (size_t i = 0; i < count; ++i) {
    out.emplace_back(items[i] ? items[i] : "");
  }
  cork_rust_string_list_free(items, count);
  return out;
}

// Reads an entire file into `out`. Returns false on any I/O failure.
bool ReadFileToString(const std::string& path, std::string* out) {
  std::ifstream in(path, std::ios::binary);
  if (!in) return false;
  std::ostringstream ss;
  ss << in.rdbuf();
  if (in.bad()) return false;
  *out = ss.str();
  return true;
}

// True if `s` starts with the UTF-8 BOM (EF BB BF).
bool StartsBom(std::string_view s) {
  return s.size() >= 3 && static_cast<unsigned char>(s[0]) == 0xEF &&
         static_cast<unsigned char>(s[1]) == 0xBB &&
         static_cast<unsigned char>(s[2]) == 0xBF;
}

}  // namespace

// ---------------------------------------------------------------------------
// JSC-free core functions.
// ---------------------------------------------------------------------------

void StripBom(std::string& source) {
  if (StartsBom(source)) source.erase(0, 3);
}

std::optional<CjsSource> LoadCjsSource(const std::string& url,
                                       Resolver& resolver) {
  // Builtins are handled by the JSC layer (embedded sources).
  if (url.compare(0, 5, "node:") == 0) return std::nullopt;
  if (url.compare(0, 5, "data:") == 0) return std::nullopt;

  std::string filename;
  try {
    filename = file_url_to_path(url);
  } catch (const ResolverError&) {
    return std::nullopt;
  }

  CjsSource src;
  src.filename = filename;
  src.url = url;
  if (!ReadFileToString(filename, &src.source)) {
    ResolverError err("ERR_MODULE_NOT_FOUND",
                      "Cannot find module " + filename);
    err.set_url(url);
    throw err;
  }
  StripBom(src.source);

  src.format = resolver.detect_format_for_url(url);
  if (src.format != ModuleFormat::kJson && src.source.size() >= 2 &&
      src.source[0] == '#' && src.source[1] == '!') {
    size_t nl = src.source.find('\n');
    if (nl == std::string::npos) {
      src.source.clear();
    } else {
      src.source.erase(0, nl + 1);
      StripBom(src.source);
      src.source.insert(0, 1, '\n');
    }
  }
  if (auto pkg = resolver.get_package_json_config(url)) {
    src.package_json_url = pkg->id;
    src.package_type = pkg->type;
  }
  return src;
}

std::string WrapCjsSource(std::string_view source) {
  return TakeRustString(cork_rust_cjs_wrap_source(source.data(), source.size()));
}


bool ContainsEsmSyntax(std::string_view src) {
  return cork_rust_cjs_contains_esm_syntax(src.data(), src.size()) != 0;
}



std::vector<std::string> LexCjsNamedExports(std::string_view source) {
  char** names = nullptr;
  size_t count = 0;
  cork_rust_cjs_lex_named_exports(source.data(), source.size(), &names, &count);
  return TakeRustStringList(names, count);
}

std::string BuildCjsEsmWrapper(const std::string& cjs_id,
                                const std::vector<std::string>& named_exports) {
  std::vector<const char*> ptrs;
  std::vector<size_t> lens;
  ptrs.reserve(named_exports.size());
  lens.reserve(named_exports.size());
  for (const auto& n : named_exports) {
    ptrs.push_back(n.data());
    lens.push_back(n.size());
  }
  return TakeRustString(cork_rust_cjs_build_esm_wrapper(
      cjs_id.data(), cjs_id.size(), ptrs.data(), lens.data(), named_exports.size()));
}

// ---------------------------------------------------------------------------
// CjsLoaderCore
// ---------------------------------------------------------------------------

CjsLoaderCore::CjsLoaderCore(Resolver& resolver, BuiltinRegistry& registry)
    : resolver_(resolver), registry_(registry) {}

std::string CjsLoaderCore::ResolveRequest(std::string_view request,
                                          const std::string& parent_dir) {
  // Builtins first (core modules beat node_modules, matching Node).
  if (is_builtin_module(request)) {
    return normalize_builtin_specifier(request);
  }
  // require.resolve semantics: CJS conditions, extension probing.
  ResolveOptions opts;
  opts.conditions = {"node", "require", "module-sync", "default"};
  opts.require_mode = true;
  std::string filename = resolver_.require_resolve(request, parent_dir, opts);
  return filename;
}

std::string CjsLoaderCore::ResolveAsFilename(
    std::string_view request, const std::vector<std::string>& paths) {
  ResolveOptions opts;
  opts.conditions = {"node", "require", "default"};
  opts.require_mode = true;
  if (paths.empty()) {
    throw ResolverError("ERR_INVALID_ARG_VALUE",
                        "paths argument must be a non-empty array");
  }
  ResolverError last("MODULE_NOT_FOUND",
                      "Cannot find module '" + std::string(request) + "'");
  for (const std::string& dir : paths) {
    try {
      return resolver_.require_resolve(request, dir, opts);
    } catch (const ResolverError&) {
      // keep walking the paths list (Node aggregates the failures)
    }
  }
  throw last;
}

CjsModuleRecord& CjsLoaderCore::Load(const std::string& id,
                                      const Evaluator& evaluate) {
  auto it = records_.find(id);
  if (it != records_.end()) {
    return *it->second;
  }
  // Cache BEFORE evaluation: a circular require() of `id` observes the
  // partially-populated record (Node's Module._load semantics).
  auto record = std::make_shared<CjsModuleRecord>();
  record->id = id;
  if (id.compare(0, 5, "node:") == 0) {
    record->is_builtin = true;
    record->url = id;
  } else {
    record->filename = id;
    record->url = path_to_file_url(id);
  }
  records_.emplace(id, record);
  try {
    evaluate(*record);
    record->loaded = true;
  } catch (...) {
    // Evaluation failure removes the partial record (Node deletes cache entries
    // for modules that throw during load).
    records_.erase(id);
    throw;
  }
  return *record;
}

void CjsLoaderCore::ClearCache() { records_.clear(); }

void CjsLoaderCore::Erase(const std::string& id) { records_.erase(id); }

}  // namespace loader
}  // namespace cork

// ---------------------------------------------------------------------------
// JSC layer (compiled when JavaScriptCore headers are available).
// ---------------------------------------------------------------------------
#if defined(CORK_HAS_JSC)
#include "napi/napi_jsc.hpp"
#include "bindings/binding_common.hpp"

#include <uv.h>

#include <JavaScriptCore/ArgList.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/Error.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/Identifier.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/JSCJSValuePropertyInlines.h>
#include <JavaScriptCore/JSCellInlines.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/SourceCode.h>
#include <JavaScriptCore/SourceOrigin.h>
#include <JavaScriptCore/SourceTaintedOrigin.h>
#include <JavaScriptCore/VM.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/WTFString.h>

#include <unordered_map>

namespace cork {
namespace loader {

namespace {

WTF::String ToWtfStr(const std::string& s) {
  return WTF::String::fromUTF8(std::span<const char>(s.data(), s.size()));
}

std::string FromWtfStr(const WTF::String& s) {
  auto utf8 = s.utf8();
  return std::string(utf8.data(), utf8.length());
}

// Process-wide active loader (single VM). Set by InstallGlobalPrimitives().
thread_local CjsLoader* g_active_loader = nullptr;
CjsLoader* ActiveLoader(JSC::VM&) { return g_active_loader; }

// Build a Node-shaped Error for a ResolverError: the message carries the
// human-readable text ("Cannot find module '...'") and `.code` carries the
// machine-readable code ("MODULE_NOT_FOUND" / "ERR_MODULE_NOT_FOUND" / ...),
// matching what Node's require() throws.
JSC::JSValue MakeModuleError(JSC::JSGlobalObject* global,
                             const ResolverError& err,
                             const std::string& req_path = {}) {
  JSC::VM& vm = global->vm();
  JSC::JSObject* error = JSC::createError(global, ToWtfStr(err.message()));
  // Node uses MODULE_NOT_FOUND for CJS requires; the resolver speaks the
  // ESM-flavoured ERR_MODULE_NOT_FOUND. Map it so `catch (e) e.code` matches.
  std::string code = err.code();
  if (code == "ERR_MODULE_NOT_FOUND") code = "MODULE_NOT_FOUND";
  {
    JSC::JSObject* obj = error;
    obj->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s),
                   JSC::jsString(vm, ToWtfStr(code)));
    if (!err.url().empty()) {
      obj->putDirect(vm, JSC::Identifier::fromString(vm, "url"_s),
                     JSC::jsString(vm, ToWtfStr(err.url())));
      if (err.message().find("valid \"main\" entry") != std::string::npos &&
          err.url().rfind("file://", 0) == 0) {
        obj->putDirect(vm, JSC::Identifier::fromString(vm, "path"_s),
                       JSC::jsString(vm, ToWtfStr(file_url_to_path(err.url()))));
        if (!req_path.empty()) {
          obj->putDirect(vm, JSC::Identifier::fromString(vm, "requestPath"_s),
                         JSC::jsString(vm, ToWtfStr(req_path)));
        }
      }
    }
  }
  return error;
}

// __corkRequire(request, parentFilename, isMain). The per-module `require`
// wrapper (installed by the bootstrap expression in
// CorkGlobalObject::installNodeGlobals) binds the calling module's filename
// into the parent argument.
std::string ResolveParentDir(std::string parent) {
  if (parent.empty() || parent == "[eval]" || parent == "<bootstrap>") {
    char buf[4096];
    size_t size = sizeof(buf);
    if (uv_cwd(buf, &size) == 0) return std::string(buf, size);
    return ".";
  }
  if (parent.compare(0, 7, "file://") == 0) {
    parent = file_url_to_path(parent);
  }
  if (parent.size() > 1 && parent.back() == '/') {
    return path_normalize(parent);
  }
  return path_dirname(parent);
}

JSC::JSObject* ThrowNodeCodeError(JSC::JSGlobalObject* global,
                                  const std::string& code,
                                  const std::string& message) {
  JSC::VM& vm = global->vm();
  JSC::JSObject* err = JSC::createError(global, ToWtfStr(message));
  err->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s),
                 JSC::jsString(vm, ToWtfStr(code)));
  if (code == "ERR_REQUIRE_CYCLE_MODULE") {
    auto cs = DECLARE_CATCH_SCOPE(vm);
    JSC::JSValue st = err->get(global, JSC::Identifier::fromString(vm, "stack"_s));
    std::string st_str = (!cs.exception() && st.isString()) ? FromWtfStr(st.toWTFString(global)) : "";
    if (cs.exception()) (void)cs.tryClearException();
    std::string full = "Error [" + code + "]: " + message + (st_str.empty() ? "" : ("\n" + st_str));
    err->putDirect(vm, JSC::Identifier::fromString(vm, "stack"_s),
                   JSC::jsString(vm, ToWtfStr(full)));
  }
  return err;
}

JSC_DEFINE_HOST_FUNCTION(HostRequire, (JSC::JSGlobalObject* global,
                                       JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  CjsLoader* self = ActiveLoader(vm);
  if (!self) {
    JSC::throwTypeError(global, scope, "require() is not installed"_s);
    return JSC::encodedJSUndefined();
  }
  std::string request = FromWtfStr(frame->argument(0).toWTFString(global));
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  if (request.find('\0') != std::string::npos) {
    ResolverError err("MODULE_NOT_FOUND", "Cannot find module '" + request + "'");
    JSC::throwVMError(global, scope, MakeModuleError(global, err, request));
    return JSC::encodedJSUndefined();
  }
  std::string parent;
  if (frame->argumentCount() > 1 && frame->argument(1).isString()) {
    parent = FromWtfStr(frame->argument(1).toWTFString(global));
    RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  }
  bool is_main =
      frame->argumentCount() > 2 && frame->argument(2).toBoolean(global);
  try {
    JSC::JSValue exports = is_main
        ? self->RequireMain(global, request)
        : self->Require(global, request, parent);
    return JSC::JSValue::encode(exports);
  } catch (const ResolverError& err) {
    JSC::throwVMError(global, scope, MakeModuleError(global, err, request));
    return JSC::encodedJSUndefined();
  }
}

// __corkResolveFilename(request, parentFilename)
JSC_DEFINE_HOST_FUNCTION(HostResolveFilename, (JSC::JSGlobalObject* global,
                                               JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  CjsLoader* self = ActiveLoader(vm);
  if (!self) return JSC::encodedJSUndefined();
  std::string request = FromWtfStr(frame->argument(0).toWTFString(global));
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  if (request.find('\0') != std::string::npos) {
    ResolverError err("MODULE_NOT_FOUND", "Cannot find module '" + request + "'");
    JSC::throwVMError(global, scope, MakeModuleError(global, err, request));
    return JSC::encodedJSUndefined();
  }
  std::string parent;
  if (frame->argumentCount() > 1 && frame->argument(1).isString()) {
    parent = FromWtfStr(frame->argument(1).toWTFString(global));
    RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  }
  try {
    std::string parent_dir = ResolveParentDir(parent);
    std::string id = self->core().ResolveRequest(request, parent_dir);
    if (id.rfind("node:", 0) == 0 && request.rfind("node:", 0) != 0) {
      id = id.substr(5);
    }
    return JSC::JSValue::encode(JSC::jsString(vm, ToWtfStr(id)));
  } catch (const ResolverError& err) {
    JSC::throwVMError(global, scope, MakeModuleError(global, err));
    return JSC::encodedJSUndefined();
  }
}

// __corkIsBuiltin(request)
JSC_DEFINE_HOST_FUNCTION(HostIsBuiltin, (JSC::JSGlobalObject* global,
                                         JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  auto scope = DECLARE_THROW_SCOPE(vm);
  std::string request = FromWtfStr(frame->argument(0).toWTFString(global));
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  if (!is_builtin_module(request)) {
    return JSC::JSValue::encode(JSC::jsBoolean(false));
  }
  std::string stripped = (request.rfind("node:", 0) == 0) ? request.substr(5) : request;
  if (stripped.rfind("internal/", 0) == 0) {
    return JSC::JSValue::encode(JSC::jsBoolean(false));
  }
  return JSC::JSValue::encode(JSC::jsBoolean(true));
}

// __corkSetModuleHooks(moduleCache, wrapFn, runMainFn)
JSC_DEFINE_HOST_FUNCTION(HostSetModuleHooks, (JSC::JSGlobalObject* global,
                                              JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  CjsLoader* self = ActiveLoader(vm);
  if (self && frame->argumentCount() >= 3) {
    auto* cacheObj = dynamicDowncast<JSC::JSObject>(frame->argument(0));
    auto* wrapFn = dynamicDowncast<JSC::JSObject>(frame->argument(1));
    auto* runMainFn = dynamicDowncast<JSC::JSObject>(frame->argument(2));
    self->SetModuleHooks(vm, cacheObj, wrapFn, runMainFn);
  }
  return JSC::encodedJSUndefined();
}

// __corkRunMain(mainPath)
JSC_DEFINE_HOST_FUNCTION(HostRunMain, (JSC::JSGlobalObject* global,
                                       JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  CjsLoader* self = ActiveLoader(vm);
  if (!self) return JSC::encodedJSUndefined();
  std::string main_path;
  if (frame->argumentCount() >= 1 && frame->argument(0).isString()) {
    main_path = FromWtfStr(frame->argument(0).toWTFString(global));
    RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  }
  try {
    return JSC::JSValue::encode(self->RequireMain(global, main_path));
  } catch (const ResolverError& err) {
    JSC::throwVMError(global, scope, MakeModuleError(global, err));
    return JSC::encodedJSUndefined();
  }
}

// __corkBuiltinIds() -> string[]
JSC_DEFINE_HOST_FUNCTION(HostBuiltinIds, (JSC::JSGlobalObject* global,
                                          JSC::CallFrame*)) {
  JSC::VM& vm = global->vm();
  std::vector<std::string> ids = BuiltinRegistry::instance().PublicModuleIds();
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<unsigned>(ids.size()));
  for (size_t i = 0; i < ids.size(); ++i)
    arr->putDirectIndex(global, static_cast<uint32_t>(i),
                        JSC::jsString(vm, ToWtfStr(ids[i])));
  return JSC::JSValue::encode(arr);
}

}  // namespace

CjsLoader::CjsLoader(Resolver& resolver, BuiltinRegistry& registry)
    : resolver_(resolver), registry_(registry), core_(resolver, registry) {}

CjsLoader::~CjsLoader() = default;

void CjsLoader::InstallGlobalPrimitives(JSC::VM& vm,
                                        JSC::JSGlobalObject* global) {
  JSC::JSLockHolder lock(vm);
  global_ = global;
  g_active_loader = this;

  auto put = [&](const char* name, JSC::NativeFunction fn, unsigned len) {
    WTF::String wname = WTF::String::fromUTF8(name);
    global->putDirect(vm, JSC::Identifier::fromString(vm, wname),
                      JSC::JSFunction::create(
                          vm, global, len, wname, fn,
                          JSC::ImplementationVisibility::Public));
  };
  put("__corkRequire", HostRequire, 3);
  put("__corkResolveFilename", HostResolveFilename, 2);
  put("__corkIsBuiltin", HostIsBuiltin, 1);
  put("__corkBuiltinIds", HostBuiltinIds, 0);
  put("__corkSetModuleHooks", HostSetModuleHooks, 3);
  put("__corkRunMain", HostRunMain, 1);
}

void CjsLoader::SetModuleHooks(JSC::VM& vm, JSC::JSObject* module_cache,
                               JSC::JSObject* wrap_fn,
                               JSC::JSObject* run_main_fn) {
  if (module_cache) module_cache_obj_ = JSC::Strong<JSC::JSObject>(vm, module_cache);
  if (wrap_fn) wrap_fn_ = JSC::Strong<JSC::JSObject>(vm, wrap_fn);
  if (run_main_fn) run_main_fn_ = JSC::Strong<JSC::JSObject>(vm, run_main_fn);
}

JSC::JSValue CjsLoader::Require(JSC::JSGlobalObject* global,
                                std::string_view request,
                                std::string_view parent_url) {
  return RequireInternal(global, request, parent_url, false);
}

JSC::JSValue CjsLoader::RequireMain(JSC::JSGlobalObject* global,
                                    const std::string& path) {
  return RequireInternal(global, path, "", true);
}


namespace {
struct TlaLoc {
  std::string url;
  int line;
  int column;
  std::string source_line;
};

void CollectStaticImports(std::string_view src, std::vector<std::string>& specs) {
  char** items = nullptr;
  size_t count = 0;
  cork_rust_cjs_collect_static_imports(src.data(), src.size(), &items, &count);
  auto vec = TakeRustStringList(items, count);
  specs.insert(specs.end(), std::make_move_iterator(vec.begin()),
               std::make_move_iterator(vec.end()));
  return;
}

void ScanTopLevelAwait(const std::string& url, std::string_view src, std::vector<TlaLoc>& out) {
  CorkRustTlaLoc* locs = nullptr;
  size_t count = 0;
  cork_rust_cjs_scan_tla(src.data(), src.size(), &locs, &count);
  out.reserve(out.size() + count);
  for (size_t i = 0; i < count; ++i) {
    out.push_back({url, locs[i].line, locs[i].column,
                   locs[i].source_line ? std::string(locs[i].source_line) : std::string()});
  }
  cork_rust_tla_list_free(locs, count);
  return;
}


bool FindMissingNamedExport(const std::string& file_url, Resolver& resolver,
                            std::string& out_spec, std::string& out_name) {
  auto src_opt = LoadCjsSource(file_url, resolver);
  if (!src_opt) return false;
  std::string_view src = src_opt->source;
  auto is_ws = [](char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r'; };
  size_t pos = 0;
  while (pos < src.size()) {
    size_t imp = src.find("import", pos);
    if (imp == std::string_view::npos) break;
    pos = imp + 6;
    if (imp > 0 && (std::isalnum(static_cast<unsigned char>(src[imp - 1])) || src[imp - 1] == '_' || src[imp - 1] == '$')) continue;
    size_t i = imp + 6;
    while (i < src.size() && is_ws(src[i])) ++i;
    if (i >= src.size() || src[i] != '{') continue;
    size_t close_brace = src.find('}', i + 1);
    if (close_brace == std::string_view::npos) break;
    std::string_view names_sv = src.substr(i + 1, close_brace - i - 1);
    size_t from_pos = src.find("from", close_brace + 1);
    if (from_pos == std::string_view::npos) break;
    size_t q = from_pos + 4;
    while (q < src.size() && is_ws(src[q])) ++q;
    if (q >= src.size() || (src[q] != '\'' && src[q] != '"')) continue;
    char quote = src[q];
    size_t qend = src.find(quote, q + 1);
    if (qend == std::string_view::npos) break;
    std::string spec(src.substr(q + 1, qend - q - 1));
    pos = qend + 1;
    if (is_builtin_module(spec)) continue;
    try {
      ResolveOptions ropts;
      ropts.conditions = {"node", "import", "default"};
      ropts.require_mode = false;
      auto res = resolver.resolve(spec, file_url, ropts);
      if (res.url.empty() || res.url.rfind("file://", 0) != 0) continue;
      auto target_opt = LoadCjsSource(res.url, resolver);
      if (!target_opt) continue;
      std::string_view tsrc = target_opt->source;
      size_t start = 0;
      while (start < names_sv.size()) {
        size_t comma = names_sv.find(',', start);
        if (comma == std::string_view::npos) comma = names_sv.size();
        std::string_view item = names_sv.substr(start, comma - start);
        start = comma + 1;
        while (!item.empty() && is_ws(item.front())) item.remove_prefix(1);
        while (!item.empty() && is_ws(item.back())) item.remove_suffix(1);
        if (item.empty()) continue;
        size_t as_pos = item.find(" as ");
        if (as_pos != std::string_view::npos) item = item.substr(0, as_pos);
        while (!item.empty() && is_ws(item.back())) item.remove_suffix(1);
        if (item.empty() || item == "default") continue;
        std::string nm(item);
        if (tsrc.find("export *") != std::string_view::npos) continue;
        if (tsrc.find(nm) == std::string_view::npos) {
          out_spec = spec;
          out_name = nm;
          return true;
        }
      }
    } catch (...) {}
  }
  return false;
}


struct CycleHit {
  bool is_cjs = false;
  std::string spec;
  std::string from_url;
};

bool FindCycleInEsmGraph(
    const std::string& file_url, Resolver& resolver,
    const std::unordered_set<std::string>& eval_esm,
    const std::unordered_set<std::string>& eval_cjs,
    std::unordered_set<std::string>& visited,
    CycleHit& hit) {
  if (!visited.insert(file_url).second) return false;
  auto src_opt = LoadCjsSource(file_url, resolver);
  if (!src_opt) return false;
  std::vector<std::string> specs;
  CollectStaticImports(src_opt->source, specs);
  for (const auto& spec : specs) {
    if (is_builtin_module(spec)) continue;
    try {
      ResolveOptions ropts;
      ropts.conditions = {"node", "import", "default"};
      ropts.require_mode = false;
      auto res = resolver.resolve(spec, file_url, ropts);
      if (res.url.empty() || res.url.rfind("file://", 0) != 0) continue;
      if (eval_esm.count(res.url)) {
        hit = {false, spec, file_url};
        return true;
      }
      if (eval_cjs.count(res.url)) {
        hit = {true, spec, file_url};
        return true;
      }
      bool is_esm = false;
      if (res.url.size() >= 4 && res.url.compare(res.url.size() - 4, 4, ".mjs") == 0) {
        is_esm = true;
      } else if (res.url.size() >= 3 && res.url.compare(res.url.size() - 3, 3, ".js") == 0) {
        auto pkg = resolver.get_package_json_config(res.url);
        if (pkg && pkg->type == "module") is_esm = true;
      }
      if (is_esm && FindCycleInEsmGraph(res.url, resolver, eval_esm, eval_cjs, visited, hit)) {
        return true;
      }
    } catch (...) {}
  }
  return false;
}

void MarkGraphInFlight(const std::string& file_url, Resolver& resolver,
                       std::unordered_set<std::string>& in_flight,
                       std::unordered_set<std::string>& visited) {
  if (!visited.insert(file_url).second) return;
  in_flight.insert(file_url);
  std::optional<CjsSource> src_opt;
  try {
    src_opt = LoadCjsSource(file_url, resolver);
  } catch (...) {
    return;
  }
  if (!src_opt) return;
  std::vector<std::string> specs;
  CollectStaticImports(src_opt->source, specs);
  for (const auto& spec : specs) {
    if (is_builtin_module(spec)) continue;
    try {
      ResolveOptions ropts;
      ropts.conditions = {"node", "import", "default"};
      ropts.require_mode = false;
      auto res = resolver.resolve(spec, file_url, ropts);
      if (!res.url.empty() && res.url.rfind("file://", 0) == 0) {
        MarkGraphInFlight(res.url, resolver, in_flight, visited);
      }
    } catch (...) {}
  }
}

void FindTopLevelAwaitInGraph(const std::string& file_url, Resolver& resolver,
                              std::unordered_set<std::string>& visited,
                              std::vector<TlaLoc>& out) {
  if (!visited.insert(file_url).second) return;
  auto src_opt = LoadCjsSource(file_url, resolver);
  if (!src_opt) return;
  bool is_esm = false;
  if (file_url.size() >= 4 && file_url.compare(file_url.size() - 4, 4, ".mjs") == 0) {
    is_esm = true;
  } else if (file_url.size() >= 3 && file_url.compare(file_url.size() - 3, 3, ".js") == 0) {
    auto pkg = resolver.get_package_json_config(file_url);
    if (pkg && pkg->type == "module") is_esm = true;
    else if ((!pkg || pkg->type.empty()) && ContainsEsmSyntax(src_opt->source)) is_esm = true;
  }
  if (!is_esm) return;
  ScanTopLevelAwait(file_url, src_opt->source, out);
  std::vector<std::string> specs;
  CollectStaticImports(src_opt->source, specs);
  for (const auto& spec : specs) {
    if (is_builtin_module(spec)) continue;
    try {
      ResolveOptions ropts;
      ropts.conditions = {"node", "import", "default"};
      ropts.require_mode = false;
      auto res = resolver.resolve(spec, file_url, ropts);
      if (!res.url.empty() && res.url.rfind("file://", 0) == 0) {
        FindTopLevelAwaitInGraph(res.url, resolver, visited, out);
      }
    } catch (...) {}
  }
}
}  // namespace


void CjsLoader::EnterEsmEval(const std::string& file_url) {
  evaluating_esm_counts_[file_url]++;
  evaluating_esm_.insert(file_url);
  async_import_in_flight_.erase(file_url);
}

void CjsLoader::LeaveEsmEval(const std::string& file_url) {
  auto it = evaluating_esm_counts_.find(file_url);
  if (it != evaluating_esm_counts_.end()) {
    if (--it->second <= 0) {
      evaluating_esm_counts_.erase(it);
      evaluating_esm_.erase(file_url);
    }
  } else {
    evaluating_esm_.erase(file_url);
  }
}

void CjsLoader::MarkAsyncImportInFlight(const std::string& file_url) {
  std::unordered_set<std::string> visited;
  MarkGraphInFlight(file_url, resolver_, async_import_in_flight_, visited);
}

JSC::JSValue CjsLoader::LoadEsmSync(JSC::JSGlobalObject* global,
                                    const std::string& file_url,
                                    const std::string& parent_url,
                                    bool is_main) {
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);

  if (!is_main && !allow_require_esm_) {
    std::string disp = (file_url.compare(0, 7, "file://") == 0)
                           ? file_url_to_path(file_url)
                           : file_url;
    std::string pdisp = (parent_url.compare(0, 7, "file://") == 0)
                            ? file_url_to_path(parent_url)
                            : parent_url;
    std::string basename = disp;
    size_t slash = disp.find_last_of("/\\");
    if (slash != std::string::npos) basename = disp.substr(slash + 1);
    std::string msg = "require() of ES Module " + disp;
    if (!pdisp.empty()) msg += " from " + pdisp;
    msg += " not supported.\n";
    bool is_js_in_pkg_module = false;
    std::string pjson_path;
    if (disp.size() >= 3 && disp.compare(disp.size() - 3, 3, ".js") == 0) {
      std::filesystem::path dir = std::filesystem::path(disp).parent_path();
      while (!dir.empty()) {
        std::filesystem::path candidate = dir / "package.json";
        std::error_code ec;
        if (std::filesystem::is_regular_file(candidate, ec)) {
          std::ifstream pf(candidate);
          std::string pcontent((std::istreambuf_iterator<char>(pf)), std::istreambuf_iterator<char>());
          if (pcontent.find("\"type\"") != std::string::npos && pcontent.find("\"module\"") != std::string::npos) {
            // Check if the .js file looks like CJS (no ESM import/export syntax)
            std::ifstream sf(disp);
            std::string scontent((std::istreambuf_iterator<char>(sf)), std::istreambuf_iterator<char>());
            bool has_esm_kw = (scontent.find("export ") != std::string::npos ||
                               scontent.find("export{") != std::string::npos ||
                               scontent.find("export\n") != std::string::npos ||
                               scontent.find("import ") != std::string::npos ||
                               scontent.find("import{") != std::string::npos ||
                               scontent.find("import\n") != std::string::npos);
            if (!has_esm_kw) {
              is_js_in_pkg_module = true;
              pjson_path = candidate.string();
            }
          }
          break;
        }
        auto parent = dir.parent_path();
        if (parent == dir) break;
        dir = parent;
      }
    }
    if (is_js_in_pkg_module) {
      msg += basename + " is treated as an ES module file as it is a .js file whose nearest parent package.json contains \"type\": \"module\" which declares all .js files in that package scope as ES modules.\n";
      msg += "Instead either rename " + basename + " to end in .cjs, change the requiring code to use dynamic import() which is available in all CommonJS modules, or change \"type\": \"module\" to \"type\": \"commonjs\" in " + pjson_path + " to treat all .js files as CommonJS (using .mjs for all ES modules instead).\n";
    } else {
      msg += "Instead change the require of " + basename;
      if (!pdisp.empty()) msg += " in " + pdisp;
      msg += " to a dynamic import() which is available in all CommonJS modules.\n";
    }
    JSC::throwVMError(global, scope,
                      ThrowNodeCodeError(global, "ERR_REQUIRE_ESM", msg));
    return JSC::jsUndefined();
  }

  std::string disp = (file_url.compare(0, 7, "file://") == 0)
                         ? file_url_to_path(file_url)
                         : file_url;
  std::string parent_disp = (parent_url.compare(0, 7, "file://") == 0)
                                ? file_url_to_path(parent_url)
                                : parent_url;

  if (!is_main && evaluating_esm_.count(file_url)) {
    std::string from_disp = parent_disp;
    if (auto pit = esm_require_parent_.find(file_url); pit != esm_require_parent_.end()) {
      from_disp = pit->second;
    }
    JSC::throwVMError(
        global, scope,
        ThrowNodeCodeError(
            global, "ERR_REQUIRE_CYCLE_MODULE",
            "Cannot require() ES Module " + disp + " in a cycle. (from " + from_disp + ")"));
    return JSC::jsUndefined();
  }
  if (!is_main && async_import_in_flight_.count(file_url)) {
    std::unordered_set<std::string> tla_v;
    std::vector<TlaLoc> tla_locs_check;
    FindTopLevelAwaitInGraph(file_url, resolver_, tla_v, tla_locs_check);
    if (tla_locs_check.empty()) {
      JSC::throwVMError(
          global, scope,
          ThrowNodeCodeError(
              global, "ERR_REQUIRE_ESM_RACE_CONDITION",
              "Cannot require() ES Module " + disp + " because it is currently being loaded asynchronously"));
      return JSC::jsUndefined();
    }
  }
  if (!is_main) {
    std::unordered_set<std::string> cvisited;
    CycleHit hit;
    if (FindCycleInEsmGraph(file_url, resolver_, evaluating_esm_, evaluating_cjs_, cvisited, hit)) {
      std::string from_path = (hit.from_url.compare(0, 7, "file://") == 0)
                                  ? file_url_to_path(hit.from_url)
                                  : hit.from_url;
      std::string msg = hit.is_cjs
                            ? ("Cannot import CommonJS Module " + hit.spec + " in a cycle. (from " + from_path + ")")
                            : ("Cannot import Module " + hit.spec + " in a cycle. (from " + from_path + ")");
      JSC::throwVMError(global, scope,
                        ThrowNodeCodeError(global, "ERR_REQUIRE_CYCLE_MODULE", msg));
      return JSC::jsUndefined();
    }
  }

  auto make_tla_error = [&](const std::vector<TlaLoc>& locs) {
    bool print_tla = false;
    auto cscope = DECLARE_CATCH_SCOPE(vm);
    JSC::JSValue proc = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
    if (!cscope.exception() && proc.isObject()) {
      JSC::JSValue ea = proc.getObject()->get(global, JSC::Identifier::fromString(vm, "execArgv"_s));
      if (!cscope.exception() && ea.isObject()) {
        JSC::JSObject* arr = ea.getObject();
        uint64_t len = arr->get(global, vm.propertyNames->length).toUInt32(global);
        for (uint64_t k = 0; k < len; ++k) {
          JSC::JSValue v = arr->getIndex(global, static_cast<unsigned>(k));
          if (v.isString() && v.toWTFString(global) == "--experimental-print-required-tla"_s) {
            print_tla = true;
            break;
          }
        }
      }
    }
    if (cscope.exception()) (void)cscope.tryClearException();

    std::string msg = "require() cannot be used on an ESM graph with top-level await";
    if (!print_tla) {
      msg += ". To see where the top-level await comes from, use --experimental-print-required-tla";
    }
    JSC::JSObject* err = ThrowNodeCodeError(global, "ERR_REQUIRE_ASYNC_MODULE", msg);
    err->putDirect(vm, JSC::Identifier::fromString(vm, "requiredModule"_s),
                   JSC::jsString(vm, ToWtfStr(disp)),
                   static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));

    JSC::JSArray* rstack = JSC::JSArray::create(vm, global->originalArrayStructureForIndexingType(JSC::ArrayWithContiguous), 0);
    unsigned ridx = 0;
    for (auto it = require_stack_.rbegin(); it != require_stack_.rend(); ++it) {
      rstack->putDirectIndex(global, ridx++, JSC::jsString(vm, ToWtfStr(*it)));
    }
    err->putDirect(vm, JSC::Identifier::fromString(vm, "requireStack"_s), rstack,
                   static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));

    JSC::JSArray* tlocs = JSC::JSArray::create(vm, global->originalArrayStructureForIndexingType(JSC::ArrayWithContiguous), 0);
    unsigned tidx = 0;
    for (const auto& l : locs) {
      JSC::JSObject* lo = JSC::JSFinalObject::create(vm, global->nullPrototypeObjectStructure());
      lo->putDirect(vm, JSC::Identifier::fromString(vm, "url"_s), JSC::jsString(vm, ToWtfStr(l.url)));
      lo->putDirect(vm, JSC::Identifier::fromString(vm, "line"_s), JSC::jsNumber(l.line));
      lo->putDirect(vm, JSC::Identifier::fromString(vm, "column"_s), JSC::jsNumber(l.column));
      lo->putDirect(vm, JSC::Identifier::fromString(vm, "sourceLine"_s), JSC::jsString(vm, ToWtfStr(l.source_line)));
      tlocs->putDirectIndex(global, tidx++, lo);
    }
    err->putDirect(vm, JSC::Identifier::fromString(vm, "topLevelAwaitLocations"_s), tlocs,
                   static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
    return err;
  };


  if (!is_main) {
    auto wscope = DECLARE_CATCH_SCOPE(vm);
    std::string trace_mode;
    JSC::JSValue proc = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
    if (!wscope.exception() && proc.isObject()) {
      JSC::JSValue ea = proc.getObject()->get(global, JSC::Identifier::fromString(vm, "execArgv"_s));
      if (!wscope.exception() && ea.isObject()) {
        JSC::JSObject* arr = ea.getObject();
        uint64_t len = arr->get(global, vm.propertyNames->length).toUInt32(global);
        for (uint64_t k = 0; k < len; ++k) {
          JSC::JSValue v = arr->getIndex(global, static_cast<unsigned>(k));
          if (v.isString()) {
            std::string s = FromWtfStr(v.toWTFString(global));
            if (s.rfind("--trace-require-module=", 0) == 0) trace_mode = s.substr(23);
          }
        }
      }
    }
    if (wscope.exception()) (void)wscope.tryClearException();
    bool should_warn = (trace_mode == "all") ||
                       (trace_mode == "no-node-modules" &&
                        parent_disp.find("/node_modules/") == std::string::npos);
    if (should_warn && proc.isObject()) {
      JSC::JSValue emit_fn = proc.getObject()->get(global, JSC::Identifier::fromString(vm, "emitWarning"_s));
      if (!wscope.exception() && emit_fn.isCallable()) {
        std::string wmsg = "CommonJS module " + parent_disp + " is loading ES Module " + disp +
                           " using require().\nSupport for loading ES Module in require() is an experimental feature and might change at any time";
        JSC::MarkedArgumentBuffer wargs;
        wargs.append(JSC::jsString(vm, ToWtfStr(wmsg)));
        wargs.append(JSC::jsString(vm, WTF::String("ExperimentalWarning"_s)));
        JSC::call(global, emit_fn, JSC::getCallData(emit_fn), proc, wargs);
      }
      if (wscope.exception()) (void)wscope.tryClearException();
    }
  }

  std::vector<TlaLoc> tla_locs;
  if (!is_main) {
    std::unordered_set<std::string> visited;
    FindTopLevelAwaitInGraph(file_url, resolver_, visited, tla_locs);
    if (!tla_locs.empty()) {
      std::string miss_spec, miss_name;
      if (FindMissingNamedExport(file_url, resolver_, miss_spec, miss_name)) {
        JSC::throwSyntaxError(
            global, scope,
            ToWtfStr("The requested module '" + miss_spec + "' does not provide an export named '" + miss_name + "'"));
        return JSC::jsUndefined();
      }
      JSC::throwVMError(global, scope, make_tla_error(tla_locs));
      return JSC::jsUndefined();
    }
  }

  EnterEsmEval(file_url);
  bool added_req_parent = false;
  if (!is_main && !parent_disp.empty() && !esm_require_parent_.count(file_url)) {
    esm_require_parent_[file_url] = parent_disp;
    added_req_parent = true;
  }
  struct EvalEsmGuard {
    CjsLoader* self;
    std::string key;
    bool clear_parent;
    ~EvalEsmGuard() {
      self->LeaveEsmEval(key);
      if (clear_parent) self->esm_require_parent_.erase(key);
    }
  } eval_esm_guard{this, file_url, added_req_parent};

  std::string ref = parent_url.empty() ? file_url : parent_url;
  JSC::JSPromise* promise = JSC::importModule(
      global, JSC::Identifier::fromString(vm, ToWtfStr(file_url)),
      JSC::Identifier::fromString(vm, ToWtfStr(ref)), nullptr, nullptr);
  RETURN_IF_EXCEPTION(scope, JSC::jsUndefined());

  vm.drainMicrotasks();
  if (drain_hook_) drain_hook_();

  if (!promise) return JSC::jsUndefined();
  auto status = promise->status();
  if (!is_main && status == JSC::JSPromise::Status::Pending) {
    JSC::throwVMError(global, scope, make_tla_error(tla_locs));
    return JSC::jsUndefined();
  }
  if (status == JSC::JSPromise::Status::Rejected) {
    JSC::JSValue err_val = promise->result();
    if (err_val.isObject()) {
      auto cscope = DECLARE_CATCH_SCOPE(vm);
      JSC::JSObject* err_obj = err_val.getObject();
      JSC::JSValue name_v = err_obj->get(global, vm.propertyNames->name);
      JSC::JSValue msg_v = err_obj->get(global, vm.propertyNames->message);
      if (!cscope.exception() && name_v.isString() && msg_v.isString()) {
        std::string ename = FromWtfStr(name_v.toWTFString(global));
        std::string emsg = FromWtfStr(msg_v.toWTFString(global));
        static constexpr const char kPrefix[] = "Can't find variable: ";
        if (ename == "ReferenceError" && emsg.rfind(kPrefix, 0) == 0) {
          std::string var = emsg.substr(sizeof(kPrefix) - 1);
          if (var == "exports" || var == "require" || var == "module" ||
              var == "__filename" || var == "__dirname") {
            std::string nmsg = var + " is not defined in ES module scope";
            if (var == "require") nmsg += ", you can use import instead";
            err_obj->putDirect(vm, vm.propertyNames->message,
                               JSC::jsString(vm, ToWtfStr(nmsg)));
          }
        }
      }
      if (cscope.exception()) (void)cscope.tryClearException();
    }
    scope.throwException(global, err_val);
    return JSC::jsUndefined();
  }
  if (is_main) return JSC::jsUndefined();

  JSC::JSValue ns = promise->result();
  JSC::JSValue ret = ns;
  if (JSC::JSObject* ns_obj = dynamicDowncast<JSC::JSObject>(ns)) {
    JSC::Identifier me_ident = JSC::Identifier::fromString(vm, "module.exports"_s);
    if (ns_obj->hasOwnProperty(global, me_ident)) {
      ret = ns_obj->get(global, me_ident);
      RETURN_IF_EXCEPTION(scope, JSC::jsUndefined());
    } else {
      JSC::Identifier def_ident = JSC::Identifier::fromString(vm, "default"_s);
      JSC::Identifier esm_ident = JSC::Identifier::fromString(vm, "__esModule"_s);
      if (ns_obj->hasOwnProperty(global, def_ident) && !ns_obj->hasOwnProperty(global, esm_ident)) {
        JSC::JSObject* wrapped = JSC::JSFinalObject::create(
            vm, global->nullPrototypeObjectStructure());
        JSC::PropertyNameArrayBuilder names(vm, JSC::PropertyNameMode::Strings,
                                            JSC::PrivateSymbolMode::Exclude);
        ns_obj->methodTable()->getOwnPropertyNames(ns_obj, global, names,
                                    JSC::DontEnumPropertiesMode::Exclude);
        RETURN_IF_EXCEPTION(scope, JSC::jsUndefined());
        for (const auto& prop : names) {
          JSC::JSValue val = ns_obj->get(global, prop);
          RETURN_IF_EXCEPTION(scope, JSC::jsUndefined());
          wrapped->putDirect(vm, prop, val);
        }
        wrapped->putDirect(vm, esm_ident, JSC::jsBoolean(true),
                           static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
        wrapped->putDirect(vm, vm.propertyNames->toStringTagSymbol,
                           JSC::jsString(vm, WTF::String("Module"_s)),
                           static_cast<unsigned>(JSC::PropertyAttribute::DontEnum |
                                                 JSC::PropertyAttribute::ReadOnly));
        ret = wrapped;
      }
    }
  }
  std::string cache_key = (file_url.compare(0, 7, "file://") == 0)
                              ? file_url_to_path(file_url)
                              : file_url;
  cache_[cache_key] = JSC::Strong<JSC::Unknown>(vm, ret);
  if (JSC::JSObject* mod_cache = module_cache_obj_.get()) {
    JSC::JSObject* rec = JSC::constructEmptyObject(global, global->objectPrototype());
    rec->putDirect(vm, JSC::Identifier::fromString(vm, "id"_s),
                   JSC::jsString(vm, ToWtfStr(cache_key)));
    rec->putDirect(vm, JSC::Identifier::fromString(vm, "filename"_s),
                   JSC::jsString(vm, ToWtfStr(cache_key)));
    rec->putDirect(vm, JSC::Identifier::fromString(vm, "exports"_s), ret);
    rec->putDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s),
                   JSC::jsBoolean(true));
    mod_cache->putDirect(vm, JSC::Identifier::fromString(vm, ToWtfStr(cache_key)), rec);
  }
  return ret;
}

JSC::JSValue CjsLoader::RequireInternal(JSC::JSGlobalObject* global,
                                        std::string_view request,
                                        std::string_view parent_url,
                                        bool is_main) {
  std::string req(request);
  std::string parent(parent_url);
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);

  if (!is_main && req.rfind("node:", 0) == 0 && !is_builtin_module(req)) {
    JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
    JSC::throwVMError(global, scope,
                      ThrowNodeCodeError(global, "ERR_UNKNOWN_BUILTIN_MODULE",
                                         "No such built-in module: " + req));
    return JSC::jsUndefined();
  }
  if (!is_main && is_builtin_module(req)) {
    if (req.rfind("node:", 0) != 0) {
      if (JSC::JSObject* mc = module_cache_obj_.get()) {
        auto catchScope = DECLARE_CATCH_SCOPE(vm);
        JSC::Identifier key = JSC::Identifier::fromString(vm, ToWtfStr(req));
        if (mc->hasOwnProperty(global, key)) {
          JSC::JSValue entry = mc->get(global, key);
          if (JSC::JSObject* entry_obj = dynamicDowncast<JSC::JSObject>(entry)) {
            JSC::JSValue cached_exp = entry_obj->get(
                global, JSC::Identifier::fromString(vm, "exports"_s));
            if (catchScope.exception()) (void)catchScope.tryClearException();
            else return cached_exp;
          }
        }
        if (catchScope.exception()) (void)catchScope.tryClearException();
      }
    }
    {
      std::string bname = normalize_builtin_specifier(req);
      if (bname == "stream/iter" || bname == "node:stream/iter") {
        bool has_flag = false;
        auto fscope = DECLARE_CATCH_SCOPE(vm);
        JSC::JSValue pv = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
        if (!fscope.exception() && pv.isObject()) {
          JSC::JSValue ea = pv.getObject()->get(global, JSC::Identifier::fromString(vm, "execArgv"_s));
          if (!fscope.exception() && ea.isObject()) {
            JSC::JSObject* arr = ea.getObject();
            uint64_t len = arr->get(global, vm.propertyNames->length).toUInt32(global);
            for (uint64_t k = 0; k < len; ++k) {
              JSC::JSValue v = arr->getIndex(global, static_cast<unsigned>(k));
              if (v.isString() && v.toWTFString(global) == "--experimental-stream-iter"_s) {
                has_flag = true;
                break;
              }
            }
          }
        }
        if (fscope.exception()) (void)fscope.tryClearException();
        if (!has_flag) {
          auto tscope = DECLARE_THROW_SCOPE(vm);
          if (req.rfind("node:", 0) == 0) {
            JSC::throwVMError(global, tscope,
                              ThrowNodeCodeError(global, "ERR_UNKNOWN_BUILTIN_MODULE",
                                                 "No such built-in module: " + req));
          } else {
            JSC::throwVMError(global, tscope,
                              ThrowNodeCodeError(global, "MODULE_NOT_FOUND",
                                                 "Cannot find module '" + req + "'"));
          }
          return JSC::jsUndefined();
        }
      }
      return LoadBuiltin(global, bname);
    }
  }

  if (req.rfind("data:", 0) == 0) {
    std::string p_url = parent.empty() ? req : (parent.rfind("file://", 0) == 0 ? parent : path_to_file_url(parent));
    return LoadEsmSync(global, req, p_url, is_main);
  }

  std::string parent_dir = ResolveParentDir(parent);
  std::string id;
  if (is_builtin_module(req)) {
    id = normalize_builtin_specifier(req);
  } else {
    ResolveOptions opts;
    opts.require_mode = true;
    opts.conditions = allow_require_esm_
        ? std::vector<std::string>{"node", "module-sync", "require", "default"}
        : std::vector<std::string>{"node", "require", "default"};
    std::string dep0128_warn;
    try {
      id = resolver_.require_resolve(req, parent_dir, opts, &dep0128_warn);
    } catch (const ResolverError& err) {
      if (err.code() == "ERR_MODULE_NOT_FOUND" &&
          req != "." && req != ".." &&
          req.rfind("./", 0) != 0 && req.rfind("../", 0) != 0 &&
          req.rfind("/", 0) != 0 && req.rfind("#", 0) != 0) {
        std::vector<std::string> gpaths;
        {
          auto gs = DECLARE_CATCH_SCOPE(vm);
          JSC::JSValue mod_cls = global->get(global, JSC::Identifier::fromString(vm, "Module"_s));
          if (!gs.exception() && mod_cls.isObject()) {
            JSC::JSValue gp_val = mod_cls.getObject()->get(global, JSC::Identifier::fromString(vm, "globalPaths"_s));
            if (!gs.exception() && gp_val.isObject()) {
              if (auto* arr = dynamicDowncast<JSC::JSArray>(gp_val)) {
                for (uint32_t i = 0; i < arr->length(); ++i) {
                  JSC::JSValue v = arr->getIndex(global, i);
                  if (gs.exception()) break;
                  if (v.isString()) gpaths.push_back(FromWtfStr(v.toWTFString(global)));
                }
              }
            }
          }
          if (gpaths.empty()) {
            JSC::JSValue proc_v = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
            if (!gs.exception() && proc_v.isObject()) {
              JSC::JSValue ep_v = proc_v.getObject()->get(global, JSC::Identifier::fromString(vm, "execPath"_s));
              if (!gs.exception() && ep_v.isString()) {
                std::string ep = FromWtfStr(ep_v.toWTFString(global));
                std::string prefix = path_dirname(path_dirname(ep));
                if (!prefix.empty()) gpaths.push_back(path_join(prefix, "lib/node"));
              }
            }
            if (const char* home = ::getenv("HOME"); home && *home) {
              gpaths.insert(gpaths.begin(), path_join(home, ".node_libraries"));
              gpaths.insert(gpaths.begin(), path_join(home, ".node_modules"));
            }
            if (const char* np = ::getenv("NODE_PATH")) {
              std::string s(np);
              size_t start = 0;
              while (start <= s.size()) {
                size_t sep = s.find(':', start);
                std::string part = (sep == std::string::npos) ? s.substr(start) : s.substr(start, sep - start);
                if (!part.empty()) gpaths.push_back(part);
                if (sep == std::string::npos) break;
                start = sep + 1;
              }
            }
          }
          if (gs.exception()) (void)gs.tryClearException();
        }
        bool resolved_global = false;
        for (const auto& gp : gpaths) {
          if (gp.empty()) continue;
          try {
            id = resolver_.require_resolve("./" + req, gp, opts, &dep0128_warn);
            resolved_global = true;
            break;
          } catch (const ResolverError&) {}
        }
        if (!resolved_global) throw;
      } else {
        throw;
      }
    }
    if (!dep0128_warn.empty()) {
      auto wscope = DECLARE_CATCH_SCOPE(vm);
      JSC::JSValue proc = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
      if (!wscope.exception() && proc.isObject()) {
        JSC::JSValue emit_fn = proc.getObject()->get(global, JSC::Identifier::fromString(vm, "emitWarning"_s));
        if (!wscope.exception() && emit_fn.isCallable()) {
          JSC::MarkedArgumentBuffer wargs;
          wargs.append(JSC::jsString(vm, ToWtfStr(dep0128_warn)));
          wargs.append(JSC::jsString(vm, WTF::String("DeprecationWarning"_s)));
          wargs.append(JSC::jsString(vm, WTF::String("DEP0128"_s)));
          JSC::call(global, emit_fn, JSC::getCallData(emit_fn), proc, wargs);
        }
      }
      if (wscope.exception()) (void)wscope.tryClearException();
    }
    bool preserve_symlinks = false;
    {
      auto cs = DECLARE_CATCH_SCOPE(vm);
      JSC::JSValue procVal = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
      if (!cs.exception() && procVal.isObject()) {
        JSC::JSValue argvVal = procVal.get(global, JSC::Identifier::fromString(vm, "execArgv"_s));
        if (!cs.exception() && argvVal.isObject()) {
          if (auto* arr = dynamicDowncast<JSC::JSArray>(argvVal)) {
            for (uint32_t i = 0; i < arr->length(); ++i) {
              JSC::JSValue v = arr->getIndex(global, i);
              if (cs.exception()) break;
              if (v.isString()) {
                std::string arg = FromWtfStr(v.toWTFString(global));
                if ((is_main && arg == "--preserve-symlinks-main") || (!is_main && arg == "--preserve-symlinks")) { preserve_symlinks = true; break; }
              }
            }
          }
        }
      
        if (!preserve_symlinks && !cs.exception()) {
          JSC::JSValue envVal = procVal.get(global, JSC::Identifier::fromString(vm, "env"_s));
          if (!cs.exception() && envVal.isObject()) {
            const char* env_key = is_main ? "NODE_PRESERVE_SYMLINKS_MAIN" : "NODE_PRESERVE_SYMLINKS";
            JSC::JSValue ev = envVal.get(global, JSC::Identifier::fromString(vm, ToWtfStr(env_key)));
            if (!cs.exception() && ev.isString() && FromWtfStr(ev.toWTFString(global)) == "1") {
              preserve_symlinks = true;
            }
          }
        }
      }
      if (cs.exception()) (void)cs.tryClearException();
    }
    if (!preserve_symlinks) {
      char rp_buf[PATH_MAX];
      if (::realpath(id.c_str(), rp_buf) != nullptr) {
        id = rp_buf;
      }
    }
  }
  if (is_builtin_module(id)) {
    std::string bname = normalize_builtin_specifier(id);
    if (bname == "stream/iter" || bname == "node:stream/iter") {
      bool has_flag = false;
      auto fscope = DECLARE_CATCH_SCOPE(vm);
      JSC::JSValue pv = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
      if (!fscope.exception() && pv.isObject()) {
        JSC::JSValue ea = pv.getObject()->get(global, JSC::Identifier::fromString(vm, "execArgv"_s));
        if (!fscope.exception() && ea.isObject()) {
          JSC::JSObject* arr = ea.getObject();
          uint64_t len = arr->get(global, vm.propertyNames->length).toUInt32(global);
          for (uint64_t k = 0; k < len; ++k) {
            JSC::JSValue v = arr->getIndex(global, static_cast<unsigned>(k));
            if (v.isString() && v.toWTFString(global) == "--experimental-stream-iter"_s) {
              has_flag = true;
              break;
            }
          }
        }
      }
      if (fscope.exception()) (void)fscope.tryClearException();
      if (!has_flag) {
        auto tscope = DECLARE_THROW_SCOPE(vm);
        if (req.rfind("node:", 0) == 0) {
          JSC::throwVMError(global, tscope,
                            ThrowNodeCodeError(global, "ERR_UNKNOWN_BUILTIN_MODULE",
                                               "No such built-in module: " + req));
        } else {
          JSC::throwVMError(global, tscope,
                            ThrowNodeCodeError(global, "MODULE_NOT_FOUND",
                                               "Cannot find module '" + req + "'"));
        }
        return JSC::jsUndefined();
      }
    }
    return LoadBuiltin(global, bname);
  }

  if (!is_main && !evaluating_esm_.count(path_to_file_url(id))) {
    if (JSC::JSObject* mc = module_cache_obj_.get()) {
      auto catchScope = DECLARE_CATCH_SCOPE(vm);
      JSC::Identifier key = JSC::Identifier::fromString(vm, ToWtfStr(id));
      if (mc->hasOwnProperty(global, key)) {
        JSC::JSValue entry = mc->get(global, key);
        if (JSC::JSObject* entry_obj = dynamicDowncast<JSC::JSObject>(entry)) {
          if (!eval_stack_.empty()) {
            if (JSC::JSObject* parent_mod = eval_stack_.back().get()) {
              JSC::JSValue pchildren = parent_mod->getDirect(
                  vm, JSC::Identifier::fromString(vm, "children"_s));
              if (auto* arr = pchildren ? dynamicDowncast<JSC::JSArray>(pchildren) : nullptr) {
                bool has_child = false;
                const uint32_t len = arr->length();
                for (uint32_t i = 0; i < len; ++i) {
                  if (arr->getIndex(global, i) == JSC::JSValue(entry_obj)) {
                    has_child = true;
                    break;
                  }
                }
                if (!has_child) arr->push(global, entry_obj);
              }
            }
          }
          JSC::JSValue cached_exp = entry_obj->get(
              global, JSC::Identifier::fromString(vm, "exports"_s));
          if (catchScope.exception()) {
            (void)catchScope.tryClearException();
          } else {
            JSC::JSValue loaded_v = entry_obj->getDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s));
            if (loaded_v.isFalse() && cached_exp.isObject() &&
                cached_exp.getObject()->type() != JSC::ProxyObjectType) {
              JSC::JSValue wrap_circ = global->getDirect(
                  vm, JSC::Identifier::fromString(vm, "__corkWrapCircularExports"_s));
              if (wrap_circ && wrap_circ.isCallable()) {
                JSC::MarkedArgumentBuffer wargs;
                wargs.append(entry_obj);
                JSC::call(global, wrap_circ, JSC::getCallData(wrap_circ),
                          JSC::jsUndefined(), JSC::ArgList(wargs));
                if (catchScope.exception()) (void)catchScope.tryClearException();
              }
            }
            return cached_exp;
          }
        }
      }
      if (catchScope.exception()) (void)catchScope.tryClearException();
    } else {
      auto cache_it = cache_.find(id);
      if (cache_it != cache_.end()) return cache_it->second.get();
    }
  }

  // Cache BEFORE evaluation: a circular require() observes the partially
  // populated exports object.

  if (cork::napi_impl::IsAddonPath(id)) {
    JSC::JSObject* module_obj =
        JSC::constructEmptyObject(global, global->objectPrototype());
    JSC::JSObject* exports_obj =
        JSC::constructEmptyObject(global, global->objectPrototype());
    module_obj->putDirect(vm, JSC::Identifier::fromString(vm, "exports"_s),
                          exports_obj);
    cache_[id] = JSC::Strong<JSC::Unknown>(vm, exports_obj);
    std::string err;
    if (!cork::napi_impl::Dlopen(global, cork::bindings::event_loop(), id,
                                 module_obj, &err)) {
      cache_.erase(id);
      auto throwScope = DECLARE_THROW_SCOPE(vm);
      if (!throwScope.exception()) {
        JSC::JSObject* e =
            JSC::createError(global, WTF::String::fromUTF8(err.c_str()));
        e->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s),
                     JSC::jsString(vm, ToWtfStr("ERR_DLOPEN_FAILED")));
        JSC::throwException(global, throwScope, e);
      }
      return JSC::jsUndefined();
    }
    JSC::JSValue final_exports =
        module_obj->get(global, JSC::Identifier::fromString(vm, "exports"_s));
    cache_[id] = JSC::Strong<JSC::Unknown>(vm, final_exports);
    if (JSC::JSObject* mc = module_cache_obj_.get()) {
      mc->putDirect(vm, JSC::Identifier::fromString(vm, ToWtfStr(id)), module_obj);
    }
    return final_exports;
  }

  std::optional<CjsSource> source =
      LoadCjsSource(path_to_file_url(id), resolver_);
  if (!source) {
    throw ResolverError("ERR_UNSUPPORTED_ESM_URL_SCHEME",
                        "Unsupported module format: " + id);
  }

  std::string file_url = path_to_file_url(id);
  ModuleFormat resolved_fmt = resolver_.detect_format_for_url(file_url);
  bool detected_esm = false;
  auto is_js_or_noext = [](const std::string& p) {
    if (p.size() >= 3 && p.compare(p.size() - 3, 3, ".js") == 0) return true;
    size_t slash = p.find_last_of('/');
    std::string_view base = (slash == std::string::npos) ? std::string_view(p) : std::string_view(p).substr(slash + 1);
    return base.find('.') == std::string_view::npos;
  };
  if (allow_require_esm_ && (resolved_fmt == ModuleFormat::kCommonJS || resolved_fmt == ModuleFormat::kUnknown) &&
      is_js_or_noext(id)) {
    auto pkg = resolver_.get_package_json_config(file_url);
    if (!pkg || pkg->type.empty()) {
      detected_esm = ContainsEsmSyntax(source->source);
    }
  }
  if (is_main && resolved_fmt == ModuleFormat::kUnknown && source->format == ModuleFormat::kUnknown) {
    auto pkg = resolver_.get_package_json_config(file_url);
    if (pkg && pkg->type == "module") {
      throw ResolverError("ERR_UNKNOWN_FILE_EXTENSION",
                          "Unknown file extension for " + id);
    }
  }
  if (resolved_fmt == ModuleFormat::kModule || source->format == ModuleFormat::kModule || detected_esm) {
    std::string p_url = parent.empty()
        ? file_url
        : (parent.rfind("file://", 0) == 0 ? parent : path_to_file_url(parent));
    return LoadEsmSync(global, file_url, p_url, is_main);
  }

  JSC::JSObject* provisional = JSC::constructEmptyObject(global, global->objectPrototype());
  cache_[id] = JSC::Strong<JSC::Unknown>(vm, provisional);

  JSC::JSValue exports;
  if (source->format == ModuleFormat::kJson) {
    exports = LoadJson(global, *source);
  } else {
    exports = LoadFile(global, *source, is_main);
  }
  if (auto throwScope = DECLARE_THROW_SCOPE(vm); throwScope.exception()) {
    JSC::Exception* ex = throwScope.exception();
    JSC::JSValue ex_val = ex ? ex->value() : JSC::jsUndefined();
    (void)throwScope.tryClearException();
    bool is_syntax_err = false;
    if (ex_val.isObject()) {
      auto cs = DECLARE_CATCH_SCOPE(vm);
      JSC::JSValue name_v = ex_val.getObject()->get(global, vm.propertyNames->name);
      if (!cs.exception() && name_v.isString()) {
        is_syntax_err = (FromWtfStr(name_v.toWTFString(global)) == "SyntaxError");
      }
      if (cs.exception()) (void)cs.tryClearException();
    }
    cache_.erase(id);
    if (JSC::JSObject* mc = module_cache_obj_.get()) {
      mc->deleteProperty(global, JSC::Identifier::fromString(vm, ToWtfStr(id)));
    }
    bool is_cjs_wrapper_redecl = false;
    if (is_syntax_err && ex_val.isObject()) {
      auto cs = DECLARE_CATCH_SCOPE(vm);
      JSC::JSValue msg_v = ex_val.getObject()->get(global, vm.propertyNames->message);
      if (!cs.exception() && msg_v.isString()) {
        std::string msg = FromWtfStr(msg_v.toWTFString(global));
        if (msg.find("Cannot declare a") != std::string::npos &&
            (msg.find("'require'") != std::string::npos ||
             msg.find("'exports'") != std::string::npos ||
             msg.find("'module'") != std::string::npos ||
             msg.find("'__filename'") != std::string::npos ||
             msg.find("'__dirname'") != std::string::npos)) {
          is_cjs_wrapper_redecl = true;
        }
      }
      if (cs.exception()) (void)cs.tryClearException();
    }
    if (is_syntax_err && (ContainsEsmSyntax(source->source) || is_cjs_wrapper_redecl) && !is_main && allow_require_esm_ &&
        (resolved_fmt == ModuleFormat::kCommonJS || resolved_fmt == ModuleFormat::kUnknown) &&
        is_js_or_noext(id)) {
      auto pkg = resolver_.get_package_json_config(file_url);
      if (!pkg || pkg->type.empty()) {
        if (is_cjs_wrapper_redecl) {
          forced_esm_urls_.insert(file_url);
        }
        std::string p_url = parent.empty()
            ? file_url
            : (parent.rfind("file://", 0) == 0 ? parent : path_to_file_url(parent));
        return LoadEsmSync(global, file_url, p_url, is_main);
      }
    }
    if (ex) {
      throwScope.throwException(global, ex);
    } else {
      JSC::throwException(global, throwScope, ex_val);
    }
    return JSC::jsUndefined();
  }
  if (source->format == ModuleFormat::kJson) {
    if (JSC::JSObject* mc = module_cache_obj_.get()) {
      auto cs = DECLARE_CATCH_SCOPE(vm);
      JSC::JSObject* mod_obj = JSC::constructEmptyObject(global, global->objectPrototype());
      mod_obj->putDirect(vm, JSC::Identifier::fromString(vm, "id"_s), JSC::jsString(vm, ToWtfStr(id)));
      mod_obj->putDirect(vm, JSC::Identifier::fromString(vm, "filename"_s), JSC::jsString(vm, ToWtfStr(id)));
      mod_obj->putDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s), JSC::jsBoolean(true));
      mod_obj->putDirect(vm, JSC::Identifier::fromString(vm, "exports"_s), exports);
      mc->putDirect(vm, JSC::Identifier::fromString(vm, ToWtfStr(id)), mod_obj);
      if (cs.exception()) (void)cs.tryClearException();
    }
  }
  cache_[id] = JSC::Strong<JSC::Unknown>(vm, exports);
  return exports;
}

JSC::JSValue CjsLoader::LoadBuiltin(JSC::JSGlobalObject* global,
                                    const std::string& id) {
  // The registry keys embedded sources by bare id ("process"), while callers
  // pass normalized specifiers ("node:process"). Normalize for lookup; keep
  // `id` (the specifier form) for the cache key / module id.
  std::string bare_id = id;
  if (bare_id.rfind("node:", 0) == 0) bare_id = bare_id.substr(5);

  auto it = cache_.find(id);
  if (it != cache_.end()) return it->second.get();

  EmbeddedSource embedded;
  if (!registry_.Lookup(bare_id, &embedded)) {
    throw ResolverError("ERR_UNKNOWN_BUILTIN_MODULE",
                        "No such built-in module: " + id);
  }

  if (auto it = cache_.find(id); it != cache_.end()) {
    return it->second.get();
  }
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSObject* provisional = JSC::constructEmptyObject(global, global->objectPrototype());
  cache_[id] = JSC::Strong<JSC::Unknown>(vm, provisional);

  std::string wrapped = WrapCjsSource(embedded.source);
  JSC::JSValue exports = EvaluateCommonJS(global, wrapped, id, id, false);
  // On failure the exception stays on the VM; leave it pending so the
  // caller (Require) observes it, and drop the provisional cache entry.
  {
    auto throwScope = DECLARE_THROW_SCOPE(vm);
    if (throwScope.exception()) {
      cache_.erase(id);
      return JSC::jsUndefined();
    }
  }
  cache_[id] = JSC::Strong<JSC::Unknown>(vm, exports);
  return exports;
}

JSC::JSValue CjsLoader::LoadFile(JSC::JSGlobalObject* global,
                                 const CjsSource& source, bool is_main) {
  require_stack_.push_back(source.filename);
  struct StackPop {
    std::vector<std::string>& st;
    ~StackPop() { st.pop_back(); }
  } stack_pop{require_stack_};
  std::string wrapped;
  if (JSC::JSObject* wrap_obj = wrap_fn_.get(); wrap_obj && JSC::JSValue(wrap_obj).isCallable()) {
    JSC::VM& vm = global->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSC::MarkedArgumentBuffer args;
    args.append(JSC::jsString(vm, ToWtfStr(source.source)));
    JSC::JSValue res = JSC::call(global, wrap_obj, JSC::getCallData(wrap_obj),
                                 JSC::jsUndefined(), JSC::ArgList(args));
    if (!scope.exception() && res.isString()) {
      wrapped = FromWtfStr(res.toWTFString(global));
    }
    if (scope.exception()) (void)scope.tryClearException();
  }
  if (wrapped.empty()) wrapped = WrapCjsSource(source.source);
  return EvaluateCommonJS(global, wrapped, source.filename, source.filename,
                          is_main);
}

JSC::JSValue CjsLoader::LoadJson(JSC::JSGlobalObject* global,
                                 const CjsSource& source) {
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue json_val = global->get(global, JSC::Identifier::fromString(vm, "JSON"_s));
  if (scope.exception()) return JSC::jsUndefined();
  JSC::JSValue parse_fn = JSC::jsUndefined();
  if (auto* json_obj = dynamicDowncast<JSC::JSObject>(json_val)) {
    parse_fn = json_obj->get(global, JSC::Identifier::fromString(vm, "parse"_s));
    if (scope.exception()) return JSC::jsUndefined();
  }
  JSC::JSValue value;
  if (parse_fn.isCallable()) {
    JSC::MarkedArgumentBuffer args;
    args.append(JSC::jsString(vm, ToWtfStr(source.source)));
    value = JSC::call(global, parse_fn, JSC::getCallData(parse_fn), json_val,
                      JSC::ArgList(args));
  } else {
    JSC::SourceOrigin origin{WTF::URL(ToWtfStr(source.url))};
    WTF::NakedPtr<JSC::Exception> ex;
    value = JSC::evaluate(
        global,
        JSC::makeSource(WTF::makeString("("_s, ToWtfStr(source.source), ")"_s),
                        origin, JSC::SourceTaintedOrigin::Untainted,
                        ToWtfStr(source.filename)),
        JSC::JSValue(), ex);
    if (ex) {
      scope.throwException(global, ex.get());
    }
  }
  if (scope.exception()) {
    JSC::Exception* ex = scope.exception();
    JSC::JSValue thrown = ex ? ex->value() : JSC::jsUndefined();
    (void)scope.tryClearException();
    if (auto* ex_obj = dynamicDowncast<JSC::JSObject>(thrown)) {
      JSC::JSValue msg_v = ex_obj->get(global, JSC::Identifier::fromString(vm, "message"_s));
      if (!scope.exception() && msg_v.isString()) {
        std::string msg = source.filename + ": " + FromWtfStr(msg_v.toWTFString(global));
        ex_obj->putDirect(vm, JSC::Identifier::fromString(vm, "message"_s),
                          JSC::jsString(vm, ToWtfStr(msg)));
      }
      if (scope.exception()) (void)scope.tryClearException();
    }
    JSC::throwException(global, scope, thrown);
    return JSC::jsUndefined();
  }
  JSC::JSObject* parent_mod =
      eval_stack_.empty() ? nullptr : eval_stack_.back().get();
  JSC::JSObject* module =
      JSC::constructEmptyObject(global, global->objectPrototype());
  module->putDirect(vm, JSC::Identifier::fromString(vm, "exports"_s), value);
  module->putDirect(vm, JSC::Identifier::fromString(vm, "id"_s),
                    JSC::jsString(vm, ToWtfStr(source.filename)));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "filename"_s),
                    JSC::jsString(vm, ToWtfStr(source.filename)));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "path"_s),
                    JSC::jsString(vm, ToWtfStr(path_dirname(source.filename))));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s),
                    JSC::jsBoolean(true));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "parent"_s),
                    parent_mod ? JSC::JSValue(parent_mod) : JSC::jsNull());
  module->putDirect(vm, JSC::Identifier::fromString(vm, "children"_s),
                    JSC::constructEmptyArray(global, nullptr, 0));
  if (JSC::JSObject* mc = module_cache_obj_.get()) {
    mc->putDirect(vm, JSC::Identifier::fromString(vm, ToWtfStr(source.filename)), module);
  }
  if (parent_mod) {
    JSC::JSValue pchildren = parent_mod->getDirect(vm, JSC::Identifier::fromString(vm, "children"_s));
    if (auto* arr = pchildren ? dynamicDowncast<JSC::JSArray>(pchildren) : nullptr) {
      arr->push(global, module);
      if (scope.exception()) (void)scope.tryClearException();
    }
  }
  return value;
}

JSC::JSValue CjsLoader::EvalModule(JSC::JSGlobalObject* global,
                                   const std::string& source,
                                   const std::string& filename) {
  if (filename == "[eval]") {
    JSC::VM& vm = global->vm();
    JSC::JSLockHolder lock(vm);
    static const char* kEvalGlobalsScript =
        "(function() {"
        "  const M = globalThis.Module;"
        "  if (!M || !Array.isArray(M.builtinModules)) return;"
        "  for (const id of M.builtinModules) {"
        "    if (id.indexOf('/') !== -1 || (id in globalThis)) continue;"
        "    Object.defineProperty(globalThis, id, {"
        "      get() { return globalThis.__corkRequire(id, '[eval]', false); },"
        "      set(v) { Object.defineProperty(globalThis, id, { value: v, writable: true, configurable: true, enumerable: true }); },"
        "      configurable: true, enumerable: false"
        "    });"
        "  }"
        "})();";
    WTF::NakedPtr<JSC::Exception> ex;
    JSC::evaluate(global,
                  JSC::makeSource(WTF::String::fromUTF8(kEvalGlobalsScript),
                                  JSC::SourceOrigin{WTF::URL("cork://eval-globals"_s)},
                                  JSC::SourceTaintedOrigin::Untainted,
                                  "eval-globals"_s),
                  JSC::JSValue(), ex);
  }
  // Node's `node -e`: wrap in the CJS wrapper and run as the main module.
  return EvaluateCommonJS(global, WrapCjsSource(source), filename, filename,
                          true);
}

JSC::JSValue CjsLoader::EvaluateCommonJS(JSC::JSGlobalObject* global,
                                         const std::string& wrapped,
                                         const std::string& filename,
                                         const std::string& id,
                                         bool is_main) {
  std::string cjs_url;
  if (!filename.empty() && filename[0] == '/') {
    cjs_url = path_to_file_url(filename);
    evaluating_cjs_.insert(cjs_url);
  }
  struct EvalCjsGuard {
    std::unordered_set<std::string>& set;
    std::string key;
    ~EvalCjsGuard() { if (!key.empty()) set.erase(key); }
  } eval_cjs_guard{evaluating_cjs_, cjs_url};
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);

  JSC::JSObject* parent_mod =
      eval_stack_.empty() ? nullptr : eval_stack_.back().get();
  JSC::JSObject* module =
      JSC::constructEmptyObject(global, global->objectPrototype());
  JSC::JSObject* exports =
      JSC::constructEmptyObject(global, global->objectPrototype());
  std::string mod_id = is_main ? std::string(".") : id;
  module->putDirect(vm, JSC::Identifier::fromString(vm, "exports"_s), exports);
  module->putDirect(vm, JSC::Identifier::fromString(vm, "id"_s),
                    JSC::jsString(vm, ToWtfStr(mod_id)));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "filename"_s),
                    JSC::jsString(vm, ToWtfStr(filename)));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "path"_s),
                    JSC::jsString(vm, ToWtfStr(path_dirname(filename))));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s),
                    JSC::jsBoolean(false));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "parent"_s),
                    parent_mod ? JSC::JSValue(parent_mod) : JSC::jsNull());
  JSC::JSArray* children = JSC::constructEmptyArray(global, nullptr, 0);
  module->putDirect(vm, JSC::Identifier::fromString(vm, "children"_s), children);
  JSC::JSArray* mod_paths = JSC::constructEmptyArray(global, nullptr, 0);
  if (!filename.empty() && filename.rfind("node:", 0) != 0 && filename[0] == '/') {
    std::string dir = path_dirname(filename);
    while (!dir.empty()) {
      size_t slash = dir.find_last_of('/');
      std::string base = (slash == std::string::npos) ? dir : dir.substr(slash + 1);
      if (base != "node_modules") {
        std::string nm = (dir == "/") ? std::string("/node_modules") : (dir + "/node_modules");
        mod_paths->push(global, JSC::jsString(vm, ToWtfStr(nm)));
      }
      if (dir == "/") break;
      dir = (slash == 0) ? std::string("/") : (slash == std::string::npos ? std::string() : dir.substr(0, slash));
    }
  }
  module->putDirect(vm, JSC::Identifier::fromString(vm, "paths"_s), mod_paths);

  const bool is_builtin_mod = (id.rfind("node:", 0) == 0);
  JSC::JSArray* parent_children_arr = nullptr;
  if (parent_mod && !is_builtin_mod) {
    JSC::JSValue pchildren = parent_mod->getDirect(vm, JSC::Identifier::fromString(vm, "children"_s));
    if (auto* arr = pchildren ? dynamicDowncast<JSC::JSArray>(pchildren) : nullptr) {
      arr->push(global, module);
      if (scope.exception()) (void)scope.tryClearException();
      parent_children_arr = arr;
    }
  }
  if (is_main) {
    main_module_ = JSC::Strong<JSC::JSObject>(vm, module);
    JSC::JSValue proc_val = global->get(global, JSC::Identifier::fromString(vm, "process"_s));
    if (auto* proc_obj = dynamicDowncast<JSC::JSObject>(proc_val)) {
      proc_obj->putDirect(vm, JSC::Identifier::fromString(vm, "mainModule"_s), module);
    }
    if (scope.exception()) (void)scope.tryClearException();
  }
  const bool cache_file = !filename.empty() && filename.rfind("node:", 0) != 0 && filename != "[eval]";
  if (cache_file) {
    if (JSC::JSObject* mc = module_cache_obj_.get()) {
      mc->putDirect(vm, JSC::Identifier::fromString(vm, ToWtfStr(filename)), module);
    }
  }

  eval_stack_.emplace_back(vm, module);
  struct StackPop {
    std::vector<JSC::Strong<JSC::JSObject>>& stack;
    ~StackPop() { stack.pop_back(); }
  } stack_pop{eval_stack_};

  std::string url = (filename.rfind("node:", 0) == 0 ||
                     filename.find('/') == std::string::npos)
                        ? filename
                        : path_to_file_url(filename);
  JSC::SourceOrigin origin{WTF::URL(ToWtfStr(url))};
  JSC::SourceCode code = JSC::makeSource(
      ToWtfStr(wrapped), origin, JSC::SourceTaintedOrigin::Untainted,
      ToWtfStr(filename), WTF::TextPosition(),
      JSC::SourceProviderSourceType::Program);
  WTF::NakedPtr<JSC::Exception> ex;
  JSC::JSValue fn_value = JSC::evaluate(global, code, JSC::JSValue(), ex);
  if (ex) {
    if (parent_children_arr && parent_children_arr->length() > 0) {
      parent_children_arr->pop(global);
      if (scope.exception()) (void)scope.tryClearException();
    }
    if (cache_file) {
      if (JSC::JSObject* mc = module_cache_obj_.get()) {
        mc->deleteProperty(global, JSC::Identifier::fromString(vm, ToWtfStr(filename)));
        if (scope.exception()) (void)scope.tryClearException();
      }
    }
    scope.throwException(global, ex.get());
    return JSC::jsUndefined();
  }
  JSC::CallData call_data = JSC::getCallData(fn_value);
  if (call_data.type == JSC::CallData::Type::None) return exports;

  // Build a per-module `require` closure that threads the current filename
  // as the parent to __corkRequire. We bind it by installing a small JS
  // helper that closes over __corkRequire + the filename.
  JSC::JSValue make_req = global->getDirect(
      vm, JSC::Identifier::fromString(vm, "__corkMakeRequire"_s));
  JSC::JSValue require = JSC::jsUndefined();
  if (make_req && make_req.isCallable()) {
    JSC::MarkedArgumentBuffer mk_args;
    mk_args.append(JSC::jsString(vm, ToWtfStr(filename)));
    mk_args.append(module);
    JSC::CallData make_call = JSC::getCallData(make_req);
    require = JSC::call(global, make_req, make_call, JSC::jsUndefined(),
                        JSC::ArgList(mk_args));
    if (scope.exception() || !require) {
      if (scope.exception()) scope.tryClearException();
      require = JSC::jsUndefined();
    } else {
      module->putDirect(vm, JSC::Identifier::fromString(vm, "require"_s), require);
    }
  }
  if (!require || !require.isCallable()) {
    require = global->getDirect(
        vm, JSC::Identifier::fromString(vm, "__corkRequire"_s));
    if (!require) require = JSC::jsUndefined();
  }

  JSC::MarkedArgumentBuffer argv;
  argv.append(exports);
  argv.append(require);
  argv.append(module);
  argv.append(JSC::jsString(vm, ToWtfStr(filename)));
  argv.append(JSC::jsString(vm, ToWtfStr(path_dirname(filename))));
  JSC::ArgList args(argv);
  JSC::call(global, fn_value, call_data, exports, args);
  if (scope.exception()) {
    JSC::Exception* saved_ex = scope.exception();
    (void)scope.tryClearException();
    if (parent_children_arr && parent_children_arr->length() > 0) {
      parent_children_arr->pop(global);
      if (scope.exception()) (void)scope.tryClearException();
    }
    if (cache_file) {
      if (JSC::JSObject* mc = module_cache_obj_.get()) {
        mc->deleteProperty(global, JSC::Identifier::fromString(vm, ToWtfStr(filename)));
        if (scope.exception()) (void)scope.tryClearException();
      }
    }
    scope.throwException(global, saved_ex);
    return JSC::jsUndefined();
  }

  // Publish module.exports into cache_ before draining microtasks/nextTicks so
  // concurrent dynamic import()s (e.g. Promise.all([import('chalk'), ...]))
  // resuming inside drain_hook_() observe the module's real exports instead of
  // the empty provisional object.
  {
    JSC::JSValue cur_exports =
        module->get(global, JSC::Identifier::fromString(vm, "exports"_s));
    if (scope.exception()) {
      (void)scope.tryClearException();
    } else if (!cur_exports.isUndefined() && !cur_exports.isEmpty()) {
      if (cache_.find(id) != cache_.end()) {
        cache_[id] = JSC::Strong<JSC::Unknown>(vm, cur_exports);
      }
    }
  }

  // Module evaluation is one "turn" of the Node event loop: drain the
  // nextTick + microtask checkpoint now so a module that schedules
  // nextTicks has them run before the loader returns (Node semantics).
  if (drain_hook_) drain_hook_();

  module->putDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s),
                    JSC::jsBoolean(true));
  {
    JSC::JSValue unwrap_circ = global->getDirect(
        vm, JSC::Identifier::fromString(vm, "__corkUnwrapCircularExports"_s));
    if (unwrap_circ && unwrap_circ.isCallable()) {
      JSC::MarkedArgumentBuffer uargs;
      uargs.append(module);
      JSC::call(global, unwrap_circ, JSC::getCallData(unwrap_circ),
                JSC::jsUndefined(), JSC::ArgList(uargs));
      if (scope.exception()) (void)scope.tryClearException();
    }
  }
  JSC::JSValue final_exports =
      module->get(global, JSC::Identifier::fromString(vm, "exports"_s));
  if (scope.exception()) scope.tryClearException();
  if (final_exports.isUndefined() || final_exports.isEmpty()) return exports;
  return final_exports;
}

}  // namespace loader
}  // namespace cork

#endif  // CORK_HAS_JSC
