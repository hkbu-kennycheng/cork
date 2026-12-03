// Cork — ESM loader implementation.
//
// JSC-free core: ESM resolution, source synthesis (verbatim / JSON /
// CJS-interop / builtin), import.meta computation. The JSC moduleLoader
// hooks (EsmLoader) are compiled only when JavaScriptCore headers are
// available (see esm_loader.hpp).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "loader/esm_loader.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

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
#if defined(CORK_ENABLE_RUST)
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
#endif

#if !defined(CORK_ENABLE_RUST)
bool JsonIsIdentStart(char c) {
  return std::isalpha(static_cast<unsigned char>(c)) || c == '_' || c == '$';
}
bool JsonIsIdentChar(char c) {
  return std::isalnum(static_cast<unsigned char>(c)) || c == '_' || c == '$';
}

size_t JsonSkipString(std::string_view s, size_t i) {
  char quote = s[i];
  ++i;
  while (i < s.size()) {
    if (s[i] == '\\') {
      i += 2;
      continue;
    }
    if (s[i] == quote) return i + 1;
    ++i;
  }
  return kNpos;
}

#endif
void JsonStripBom(std::string_view* s) {
  if (s->size() >= 3 && static_cast<unsigned char>((*s)[0]) == 0xEF &&
      static_cast<unsigned char>((*s)[1]) == 0xBB &&
      static_cast<unsigned char>((*s)[2]) == 0xBF) {
    s->remove_prefix(3);
  }
}

// True if `name` is a valid JS identifier and not a reserved word
// (for `export const <name> = ...`).
#if !defined(CORK_ENABLE_RUST)
bool IsJsIdentifier(std::string_view name) {
  if (name.empty() || !JsonIsIdentStart(name[0])) return false;
  static const char* kReserved[] = {
      "default", "this", "null", "true", "false", "new", "typeof", "void",
      "delete", "in", "of", "if", "else", "for", "while", "do", "return",
      "var", "let", "const", "function", "class", "extends", "super",
      "import", "export", "await", "yield", "async", "break", "continue",
      "switch", "case", "try", "catch", "finally", "throw", "with",
      "debugger", "instanceof", "new", "__proto__", nullptr};
  for (char c : name) {
    if (!JsonIsIdentChar(c)) return false;
  }
  for (int i = 0; kReserved[i]; ++i) {
    if (name == kReserved[i]) return false;
  }
  return true;
}

// Unescapes a JSON string key (only \" \\ \/ \n \r \t \b \f \uXXXX are
// relevant; \uXXXX outside the BMP identifier range yields a name that fails
// IsJsIdentifier later, so a lossy decode is safe).
std::string UnescapeJsonKey(std::string_view raw) {
  std::string out;
  out.reserve(raw.size());
  for (size_t i = 0; i < raw.size(); ++i) {
    if (raw[i] == '\\' && i + 1 < raw.size()) {
      char nx = raw[++i];
      switch (nx) {
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case '/': out += '/'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'u': {
          // Decode BMP escape to UTF-8 (keys with non-ASCII codepoints fail
          // IsJsIdentifier for our purposes, so encode best-effort).
          if (i + 4 < raw.size()) {
            unsigned cp = 0;
            bool ok = true;
            for (int k = 1; k <= 4; ++k) {
              char h = raw[i + k];
              cp <<= 4;
              if (h >= '0' && h <= '9') cp |= static_cast<unsigned>(h - '0');
              else if (h >= 'a' && h <= 'f') cp |= static_cast<unsigned>(h - 'a' + 10);
              else if (h >= 'A' && h <= 'F') cp |= static_cast<unsigned>(h - 'A' + 10);
              else { ok = false; break; }
            }
            if (ok) {
              i += 4;
              if (cp < 0x80) {
                out += static_cast<char>(cp);
              } else if (cp < 0x800) {
                out += static_cast<char>(0xC0 | (cp >> 6));
                out += static_cast<char>(0x80 | (cp & 0x3F));
              } else {
                out += static_cast<char>(0xE0 | (cp >> 12));
                out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
                out += static_cast<char>(0x80 | (cp & 0x3F));
              }
              break;
            }
          }
          out += nx;
          break;
        }
        default: out += nx; break;
      }
      continue;
    }
    out += raw[i];
  }
  return out;
}

#endif
}  // namespace

std::vector<std::string> LexJsonTopLevelKeys(std::string_view json) {
#if defined(CORK_ENABLE_RUST)
  char** keys = nullptr;
  size_t count = 0;
  cork_rust_esm_lex_json_top_level_keys(json.data(), json.size(), &keys, &count);
  return TakeRustStringList(keys, count);
#else
  std::vector<std::string> out;
  JsonStripBom(&json);

  size_t i = 0;
  const size_t n = json.size();
  while (i < n && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
  // Only object roots produce named exports.
  if (i >= n || json[i] != '{') return out;

  int depth = 0;
  bool at_key_position = true;
  for (size_t j = i; j < n;) {
    char c = json[j];
    if (c == '"') {
      size_t e = JsonSkipString(json, j);
      if (e == kNpos) break;
      if (depth == 1 && at_key_position) {
        std::string key = UnescapeJsonKey(json.substr(j + 1, e - j - 2));
        if (IsJsIdentifier(key)) {
          bool dup = false;
          for (const std::string& s : out) {
            if (s == key) { dup = true; break; }
          }
          if (!dup) out.push_back(std::move(key));
        }
      }
      j = e;
      continue;
    }
    if (c == '{' || c == '[') {
      ++depth;
      ++j;
      continue;
    }
    if (c == '}' || c == ']') {
      --depth;
      ++j;
      if (depth == 0) break;
      continue;
    }
    if (c == ',') {
      at_key_position = true;
      ++j;
      continue;
    }
    if (c == ':') {
      at_key_position = false;
      ++j;
      continue;
    }
    ++j;
  }
  return out;
#endif
}

std::string BuildJsonEsmSource(std::string_view json_source) {
#if defined(CORK_ENABLE_RUST)
  return TakeRustString(
      cork_rust_esm_build_json_source(json_source.data(), json_source.size()));
#else
  std::string_view body = json_source;
  JsonStripBom(&body);

  // Detect unterminated JSON string literals so dynamic/static JSON imports
  // report a clear JSON SyntaxError with position (matching Node/V8).
  {
    bool in_str = false;
    bool esc = false;
    for (size_t i = 0; i < body.size(); ++i) {
      char c = body[i];
      if (in_str) {
        if (esc) { esc = false; continue; }
        if (c == '\\') { esc = true; continue; }
        if (c == '"') { in_str = false; }
      } else {
        if (c == '"') { in_str = true; }
      }
    }
    if (in_str) {
      return "throw new SyntaxError(\"Unterminated string in JSON at position " +
             std::to_string(body.size()) + "\");\nexport default undefined;\n";
    }
  }

  std::string out;
  out.reserve(json_source.size() + 64);
  // JSON is a subset of JS expression syntax (U+2028/U+2029 in string
  // literals are valid JS since ES2019), so embed the document verbatim.
  out += "const __json = (";
  out.append(body.data(), body.size());
  out += ");\n";
  out += "export default __json;\n";
  for (const std::string& key : LexJsonTopLevelKeys(json_source)) {
    out += "export const " + key + " = __json[\"" + key + "\"];\n";
  }
  return out;
#endif
}

std::string BuildBuiltinEsmSource(const std::string& builtin_id,
                                  std::string_view cjs_source) {
  std::vector<std::string> names = LexCjsNamedExports(cjs_source);
  return BuildCjsEsmWrapper(builtin_id, names);
}

ImportMetaInfo ComputeImportMeta(const std::string& url) {
#if defined(CORK_ENABLE_RUST)
  char* u = nullptr;
  char* fn = nullptr;
  char* dn = nullptr;
  cork_rust_esm_compute_import_meta(url.data(), url.size(), &u, &fn, &dn);
  ImportMetaInfo info;
  info.url = TakeRustString(u);
  info.filename = TakeRustString(fn);
  info.dirname = TakeRustString(dn);
  return info;
#else
  ImportMetaInfo info;
  info.url = url;
  if (url.compare(0, 5, "file:") == 0) {
    try {
      info.filename = file_url_to_path(url);
      info.dirname = path_dirname(info.filename);
    } catch (const ResolverError&) {
      // Malformed file URL: leave filename/dirname empty (the JSC layer
      // surfaces the raw URL; Node throws ERR_INVALID_FILE_URL_PATH here).
    }
  }
  return info;
#endif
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
#if defined(CORK_ENABLE_RUST)
  char* mime = nullptr;
  char* payload = nullptr;
  cork_rust_esm_decode_data_url(url.data(), url.size(), &mime, &payload);
  std::string m = TakeRustString(mime);
  if (mime_out) *mime_out = std::move(m);
  return TakeRustString(payload);
#else
  size_t comma = url.find(',');
  if (comma == kNpos) return {};
  std::string_view meta = url.substr(5, comma - 5);
  std::string_view payload = url.substr(comma + 1);
  bool is_base64 = false;
  if (meta.size() >= 7 && meta.substr(meta.size() - 7) == ";base64") {
    is_base64 = true;
    meta = meta.substr(0, meta.size() - 7);
  }
  if (mime_out) {
    size_t semi = meta.find(';');
    *mime_out = std::string(semi == kNpos ? meta : meta.substr(0, semi));
  }
  if (!is_base64) {
    std::string decoded;
    decoded.reserve(payload.size());
    auto hex = [](char c) -> int {
      if (c >= '0' && c <= '9') return c - '0';
      if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
      if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
      return -1;
    };
    for (size_t i = 0; i < payload.size(); ++i) {
      if (payload[i] == '%' && i + 2 < payload.size()) {
        int h = hex(payload[i + 1]);
        int l = hex(payload[i + 2]);
        if (h >= 0 && l >= 0) {
          decoded.push_back(static_cast<char>((h << 4) | l));
          i += 2;
          continue;
        }
      }
      decoded.push_back(payload[i]);
    }
    return decoded;
  }
  static const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  int tbl[256];
  for (int& v : tbl) v = -1;
  for (int i = 0; i < 64; ++i) tbl[static_cast<unsigned char>(kB64[i])] = i;
  std::string decoded;
  decoded.reserve((payload.size() * 3) / 4);
  int val = 0, valb = -8;
  for (unsigned char c : payload) {
    if (tbl[c] == -1) continue;
    val = (val << 6) + tbl[c];
    valb += 6;
    if (valb >= 0) {
      decoded.push_back(static_cast<char>((val >> valb) & 0xFF));
      valb -= 8;
    }
  }
  return decoded;
#endif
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
#if defined(CORK_ENABLE_RUST)
        {
          char** specs_ptr = nullptr;
          size_t specs_cnt = 0;
          cork_rust_esm_extract_cjs_reexports(loaded->source.data(), loaded->source.size(),
                                              &specs_ptr, &specs_cnt);
          reexport_specs = TakeRustStringList(specs_ptr, specs_cnt);
        }
#else
        std::string_view src_sv = loaded->source;
        // Find `module.exports = require('...')`
        for (size_t pos = 0; (pos = src_sv.find("module.exports", pos)) != std::string_view::npos; pos += 14) {
          size_t q = pos + 14;
          while (q < src_sv.size() && (src_sv[q] == ' ' || src_sv[q] == '\t')) ++q;
          if (q < src_sv.size() && src_sv[q] == '=' && (q + 1 >= src_sv.size() || src_sv[q + 1] != '=')) {
            ++q;
            while (q < src_sv.size() && (src_sv[q] == ' ' || src_sv[q] == '\t')) ++q;
            if (src_sv.substr(q, 7) == "require") {
              q += 7;
              while (q < src_sv.size() && (src_sv[q] == ' ' || src_sv[q] == '\t')) ++q;
              if (q < src_sv.size() && src_sv[q] == '(') {
                ++q;
                while (q < src_sv.size() && (src_sv[q] == ' ' || src_sv[q] == '\t')) ++q;
                if (q < src_sv.size() && (src_sv[q] == '\'' || src_sv[q] == '"')) {
                  char quote = src_sv[q++];
                  size_t end = src_sv.find(quote, q);
                  if (end != std::string_view::npos) {
                    reexport_specs.emplace_back(src_sv.substr(q, end - q));
                  }
                }
              }
            }
          }
        }
        // Find `Object.keys(<var>).forEach(` and resolve `var <var> = require('...')`
        if (src_sv.find("Object.keys(") != std::string_view::npos &&
            src_sv.find(".forEach(") != std::string_view::npos) {
          for (size_t pos = 0; (pos = src_sv.find("require(", pos)) != std::string_view::npos; pos += 8) {
            size_t q = pos + 8;
            while (q < src_sv.size() && (src_sv[q] == ' ' || src_sv[q] == '\t')) ++q;
            if (q < src_sv.size() && (src_sv[q] == '\'' || src_sv[q] == '"')) {
              char quote = src_sv[q++];
              size_t end = src_sv.find(quote, q);
              if (end != std::string_view::npos) {
                reexport_specs.emplace_back(src_sv.substr(q, end - q));
              }
            }
          }
        }
#endif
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
