// Cork — ESM loader implementation.
//
// JSC-free core: ESM resolution, source synthesis (verbatim / JSON /
// CJS-interop / builtin), import.meta computation. The JSC moduleLoader
// hooks (EsmLoader) are compiled only when JavaScriptCore headers are
// available (see esm_loader.hpp).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "loader/esm_loader.hpp"

#include <cctype>
#include <string>
#include <string_view>
#include <vector>

#include "loader/builtin_registry.hpp"
#include "loader/cjs_loader.hpp"

namespace cork {
namespace loader {
namespace {

constexpr size_t kNpos = std::string_view::npos;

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

void JsonStripBom(std::string_view* s) {
  if (s->size() >= 3 && static_cast<unsigned char>((*s)[0]) == 0xEF &&
      static_cast<unsigned char>((*s)[1]) == 0xBB &&
      static_cast<unsigned char>((*s)[2]) == 0xBF) {
    s->remove_prefix(3);
  }
}

// True if `name` is a valid JS identifier and not a reserved word
// (for `export const <name> = ...`).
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

}  // namespace

std::vector<std::string> LexJsonTopLevelKeys(std::string_view json) {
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
}

std::string BuildJsonEsmSource(std::string_view json_source) {
  std::string_view body = json_source;
  JsonStripBom(&body);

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
}

std::string BuildBuiltinEsmSource(const std::string& builtin_id,
                                  std::string_view cjs_source) {
  std::vector<std::string> names = LexCjsNamedExports(cjs_source);
  return BuildCjsEsmWrapper(builtin_id, names);
}

ImportMetaInfo ComputeImportMeta(const std::string& url) {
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
  return resolver_.resolve(specifier, referrer_url, opts);
}

EsmSource EsmLoaderCore::Fetch(const ResolveResult& result) {
  EsmSource out;
  out.url = result.url;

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
      // CJS target imported from ESM: synthetic interop wrapper with static
      // named exports (the lightweight cjs-module-lexer equivalent).
      std::vector<std::string> names = LexCjsNamedExports(loaded->source);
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
