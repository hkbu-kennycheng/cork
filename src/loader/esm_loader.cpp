// Cork — ESM loader implementation.
//
// JSC-free core: ESM resolution, source synthesis (verbatim / JSON /
// CJS-interop / builtin), import.meta computation. The JSC moduleLoader
// hooks (EsmLoader) are compiled only when JavaScriptCore headers are
// available (see esm_loader.hpp).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "loader/esm_loader.hpp"
#include "cork_rust.h"

#include <cctype>
#include <string>
#include <string_view>
#include <algorithm>
#include <vector>

#include "loader/builtin_registry.hpp"
#include "loader/cjs_loader.hpp"

namespace cork {
namespace loader {
namespace {

constexpr size_t kNpos = std::string_view::npos;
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

void JsonStripBom(std::string_view* s) {
  if (s->size() >= 3 && static_cast<unsigned char>((*s)[0]) == 0xEF &&
      static_cast<unsigned char>((*s)[1]) == 0xBB &&
      static_cast<unsigned char>((*s)[2]) == 0xBF) {
    s->remove_prefix(3);
  }
}

// True if `name` is a valid JS identifier and not a reserved word
// (for `export const <name> = ...`).
}  // namespace

std::vector<std::string> LexJsonTopLevelKeys(std::string_view json) {
  char** keys = nullptr;
  size_t count = 0;
  cork_rust_esm_lex_json_top_level_keys(json.data(), json.size(), &keys, &count);
  return TakeRustStringList(keys, count);
}

std::string BuildJsonEsmSource(std::string_view json_source) {
  return TakeRustString(
      cork_rust_esm_build_json_source(json_source.data(), json_source.size()));
}

std::string BuildBuiltinEsmSource(const std::string& builtin_id,
                                  std::string_view cjs_source) {
  std::vector<std::string> names = LexCjsNamedExports(cjs_source);
  return BuildCjsEsmWrapper(builtin_id, names);
}

ImportMetaInfo ComputeImportMeta(const std::string& url) {
  char* u = nullptr;
  char* fn = nullptr;
  char* dn = nullptr;
  cork_rust_esm_compute_import_meta(url.data(), url.size(), &u, &fn, &dn);
  ImportMetaInfo info;
  info.url = TakeRustString(u);
  info.filename = TakeRustString(fn);
  info.dirname = TakeRustString(dn);
  return info;
}

// ---------------------------------------------------------------------------
// EsmLoaderCore
// ---------------------------------------------------------------------------

EsmLoaderCore::EsmLoaderCore(Resolver& resolver, BuiltinRegistry& registry)
    : resolver_(resolver), registry_(registry) {}

ResolveResult EsmLoaderCore::Resolve(std::string_view specifier,
                                     std::string_view referrer_url) {
  ResolveOptions opts;
  opts.conditions = {"node", "import", "default"};
  opts.require_mode = false;
  try {
    ResolveResult r = resolver_.resolve(specifier, referrer_url, opts);
    if (r.url.compare(0, 7, "file://") == 0) {
      resolved_cache_[r.url] = r;
    }
    return r;
  } catch (const ResolverError& err) {
    if (err.code() == "ERR_MODULE_NOT_FOUND") {
      auto it = resolved_cache_.find(std::string(specifier));
      if (it != resolved_cache_.end()) return it->second;
    }
    throw;
  }
}

static std::string DecodeDataUrl(std::string_view url, std::string* mime_out) {
  char* mime = nullptr;
  char* payload = nullptr;
  cork_rust_esm_decode_data_url(url.data(), url.size(), &mime, &payload);
  std::string m = TakeRustString(mime);
  if (mime_out) *mime_out = std::move(m);
  return TakeRustString(payload);
}

EsmSource EsmLoaderCore::Fetch(const ResolveResult& result) {
  EsmSource out;
  out.url = result.url;

  if (result.url.compare(0, 5, "data:") == 0) {
    std::string mime;
    std::string decoded = DecodeDataUrl(result.url, &mime);
    if (mime == "application/json") {
      std::string_view body = decoded;
      JsonStripBom(&body);
      bool in_str = false;
      bool esc = false;
      for (size_t i = 0; i < body.size(); ++i) {
        char c = body[i];
        if (in_str) {
          if (esc) { esc = false; continue; }
          if (c == '\\') { esc = true; continue; }
          if (c == '"') in_str = false;
        } else {
          if (c == '"') in_str = true;
        }
      }
      if (in_str) {
        out.source = "throw new SyntaxError(\"Unterminated string in JSON at position " +
                     std::to_string(body.size()) + "\");\nexport default undefined;\n";
      } else {
        out.source = "const __json = (";
        out.source.append(body.data(), body.size());
        out.source += ");\nexport default __json;\n";
      }
      out.format = ModuleFormat::kJson;
      out.is_synthetic = true;
      return out;
    }
    if (mime == "text/javascript" || mime == "application/javascript") {
      out.source = std::move(decoded);
      out.format = ModuleFormat::kModule;
      return out;
    }
    ResolverError err("ERR_UNKNOWN_MODULE_FORMAT",
                      "Unknown module format: " + mime + " for URL " + result.url);
    err.set_url(result.url);
    throw err;
  }

  if (result.format == ModuleFormat::kBuiltins) {
    // Built-in: synthesize an ESM view over the embedded CJS source.
    EmbeddedSource embedded;
    std::string id = result.url;
    if (id.compare(0, 5, "node:") == 0) id = id.substr(5);
    if (!registry_.Lookup(id, &embedded)) {
      ResolverError err("ERR_UNKNOWN_BUILTIN_MODULE",
                        "No such built-in module: " + result.url);
      err.set_url(result.url);
      throw err;
    }
    out.source = BuildBuiltinEsmSource(result.url, embedded.source);
    out.format = ModuleFormat::kBuiltins;
    out.is_synthetic = true;
    return out;
  }

  std::optional<CjsSource> loaded = LoadCjsSource(result.url, resolver_);
  if (!loaded) {
    ResolverError err("ERR_UNSUPPORTED_ESM_URL_SCHEME",
                      "Unsupported URL scheme for " + result.url);
    err.set_url(result.url);
    throw err;
  }

  switch (result.format) {
    case ModuleFormat::kJson:
      out.source = BuildJsonEsmSource(loaded->source);
      out.format = ModuleFormat::kJson;
      out.is_synthetic = true;
      return out;
    case ModuleFormat::kModule:
      out.source = std::move(loaded->source);
      out.format = ModuleFormat::kModule;
      return out;
    case ModuleFormat::kCommonJS: {
      if (result.url.size() >= 3 &&
          result.url.compare(result.url.size() - 3, 3, ".js") == 0) {
        auto pkg = resolver_.get_package_json_config(result.url);
        if ((!pkg || pkg->type.empty()) && ContainsEsmSyntax(loaded->source)) {
          out.source = std::move(loaded->source);
          out.format = ModuleFormat::kModule;
          return out;
        }
      }
      // CJS target imported from ESM: synthetic interop wrapper with static
      // named exports (the lightweight cjs-module-lexer equivalent).
      std::vector<std::string> names = LexCjsNamedExports(loaded->source);
      // Also follow simple CJS re-exports: `module.exports = require('...')`
      // and Babel/TS `__exportStar` (`Object.keys(x).forEach(...)` over `require('...')`).
      {
        std::vector<std::string> reexport_specs;
        {
          char** specs_ptr = nullptr;
          size_t specs_cnt = 0;
          cork_rust_esm_extract_cjs_reexports(loaded->source.data(), loaded->source.size(),
                                              &specs_ptr, &specs_cnt);
          reexport_specs = TakeRustStringList(specs_ptr, specs_cnt);
        }
        if (!reexport_specs.empty()) {
          std::string parent_dir;
          try {
            std::string ppath = file_url_to_path(result.url);
            size_t sl = ppath.find_last_of('/');
            if (sl != std::string::npos) parent_dir = ppath.substr(0, sl);
          } catch (...) {}
          if (!parent_dir.empty()) {
            ResolveOptions ropts;
            ropts.conditions = {"node", "require", "default"};
            ropts.require_mode = true;
            for (const auto& spec : reexport_specs) {
              try {
                std::string target = resolver_.require_resolve(spec, parent_dir, ropts);
                if (!target.empty() && target != result.url) {
                  std::string target_url = (target.rfind("file://", 0) == 0) ? target : path_to_file_url(target);
                  if (auto sub = LoadCjsSource(target_url, resolver_)) {
                    for (const auto& n : LexCjsNamedExports(sub->source)) {
                      if (std::find(names.begin(), names.end(), n) == names.end()) {
                        names.push_back(n);
                      }
                    }
                  }
                }
              } catch (...) {}
            }
          }
        }
      }
      out.source = BuildCjsEsmWrapper(loaded->url, names);
      out.format = ModuleFormat::kCommonJS;
      out.is_synthetic = true;
      return out;
    }
    case ModuleFormat::kAddons: {
      ResolverError err("ERR_UNKNOWN_FILE_EXTENSION",
                        ".node addons are not supported by the Cork ESM loader");
      err.set_url(result.url);
      throw err;
    }
    case ModuleFormat::kUnknown: {
      size_t slash = result.url.find_last_of('/');
      std::string_view base = (slash == std::string_view::npos)
          ? std::string_view(result.url)
          : std::string_view(result.url).substr(slash + 1);
      if (base.find('.') == std::string_view::npos && ContainsEsmSyntax(loaded->source)) {
        out.source = std::move(loaded->source);
        out.format = ModuleFormat::kModule;
        return out;
      }
      ResolverError err("ERR_UNKNOWN_FILE_EXTENSION",
                        std::string("Unknown file type ") +
                            module_format_name(result.format));
      err.set_url(result.url);
      throw err;
    }
    default: {
      ResolverError err("ERR_UNKNOWN_FILE_EXTENSION",
                        std::string("Unknown file type ") +
                            module_format_name(result.format));
      err.set_url(result.url);
      throw err;
    }
  }
}

EsmSource EsmLoaderCore::ResolveAndFetch(std::string_view specifier,
                                         std::string_view referrer_url) {
  return Fetch(Resolve(specifier, referrer_url));
}

// ---------------------------------------------------------------------------
// JSC layer.
// ---------------------------------------------------------------------------
#if defined(CORK_HAS_JSC)

EsmLoader::EsmLoader(Resolver& resolver, BuiltinRegistry& registry)
    : resolver_(resolver), registry_(registry), core_(resolver, registry) {}

EsmLoader::~EsmLoader() = default;

void EsmLoader::Install(JSC::VM& vm) {
  vm_ = &vm;
  // Track 2's engine bootstrap instantiates the JSC::ModuleLoader subclass
  // that delegates moduleLoaderResolve / moduleLoaderFetch /
  // createImportMetaProperties to core() (Resolve / Fetch / ComputeImportMeta)
  // and registers it on this VM. Keeping the JSC vtable in Track 2 avoids
  // coupling the loader to a specific JSC version's module API.
}

#endif  // CORK_HAS_JSC

}  // namespace loader
}  // namespace cork
