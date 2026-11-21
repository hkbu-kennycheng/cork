// Cork — CommonJS loader implementation.
//
// Pure-C++ core: file I/O, BOM strip, wrapper construction, named-export
// lexing, module-record cache with Node's cache-before-eval semantics.
// The JSC layer (CjsLoader) is compiled only when JavaScriptCore headers are
// available (see cjs_loader.hpp).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "loader/cjs_loader.hpp"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

#include "loader/builtin_registry.hpp"

namespace cork {
namespace loader {
namespace {

constexpr size_t npos_ = std::string_view::npos;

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

// Identifiers in CJS named-export lexing must be valid JS identifiers.
bool IsIdentStart(char c) {
  return std::isalpha(static_cast<unsigned char>(c)) || c == '_' || c == '$';
}
bool IsIdentChar(char c) {
  return std::isalnum(static_cast<unsigned char>(c)) || c == '_' || c == '$';
}

// Skips a JS string literal starting at `s[i]` (the opening quote).
// Returns the index just past the closing quote, or npos on EOF.
size_t SkipString(std::string_view s, size_t i) {
  char quote = s[i];
  ++i;
  while (i < s.size()) {
    char c = s[i];
    if (c == '\\') {
      i += 2;
      continue;
    }
    if (c == quote) return i + 1;
    if (c == '\n' && quote != '`') return npos_;  // unterminated
    ++i;
  }
  return npos_;
}

// Skips a JS regex literal starting at `s[i]` ('/'). Best-effort: scans for
// an unescaped closing '/' on the same line. Returns index past it, or npos.
size_t SkipRegex(std::string_view s, size_t i) {
  ++i;
  bool in_class = false;
  while (i < s.size()) {
    char c = s[i];
    if (c == '\\') {
      i += 2;
      continue;
    }
    if (c == '\n') return npos_;  // not a regex after all
    if (c == '[') in_class = true;
    else if (c == ']') in_class = false;
    else if (c == '/' && !in_class) return i + 1;
    ++i;
  }
  return npos_;
}

// True if a '/' at position `i` begins a regex literal (not division).
// Decided by the previous significant token character, matching the common
// heuristic used by lightweight lexers.
bool RegexAllowed(std::string_view s, size_t i) {
  for (size_t j = i; j-- > 0;) {
    char c = s[j];
    if (std::isspace(static_cast<unsigned char>(c))) continue;
    if (std::isalnum(static_cast<unsigned char>(c)) || c == '_' || c == '$' ||
        c == ')' || c == ']' || c == '}' || c == '"' || c == '\'' ||
        c == '`') {
      // `)` / `]` / `}` are ambiguous (keywords end with them); conservative
      // "not a regex" is the safe choice for our scanning needs.
      return false;
    }
    return true;  // operators, commas, '=', '(', etc. — regex allowed
  }
  return true;  // start of file
}

// True if the characters at `pos` begin an assignment operator (`=`, `+=`,
// `-=`, ...) as opposed to a comparison (`==`, `===`) or `=>` arrow.
bool IsAssignOp(std::string_view s, size_t pos) {
  if (pos >= s.size()) return false;
  char c = s[pos];
  if (c == '=') {
    // `==` / `===` are comparisons; `=>` is an arrow.
    if (pos + 1 < s.size() && (s[pos + 1] == '=' || s[pos + 1] == '>'))
      return false;
    return true;
  }
  // Compound: one of + - * / % & | ^ (optionally followed by a second
  // operator char) then '='.
  const char* ops = "+-*/%&|^";
  if (std::strchr(ops, c) == nullptr) return false;
  size_t j = pos + 1;
  // Two-char operator forms: '**=', '<<=', '>>='; logical '&&=', '||=',
  // '??=' (second char equals the first).
  if (j < s.size() && (s[j] == c || (c == '<' && s[j] == '<') ||
                       (c == '>' && s[j] == '>')))
    ++j;
  return j < s.size() && s[j] == '=';
}

// Collects identifier names from an object literal body `s[i..close)` where
// `s[i]` is '{'. Handles shorthand `{ a, b }`, `key: value`, nested objects,
// strings, comments, and computed keys (which are skipped). Adds the top-level
// key names to `out` (dedup happens in the caller).
void CollectObjectLiteralKeys(std::string_view s, size_t i,
                              std::vector<std::string>& out);

// Skips balanced brackets from position `i` (which must be one of ({[),
// respecting strings/comments/regex. Returns index past the matching close.
size_t SkipBalanced(std::string_view s, size_t i) {
  char open = s[i];
  char close = open == '(' ? ')' : open == '[' ? ']' : '}';
  int depth = 0;
  while (i < s.size()) {
    char c = s[i];
    if (c == '"' || c == '\'' || c == '`') {
      size_t e = SkipString(s, i);
      if (e == npos_) return npos_;
      i = e;
      continue;
    }
    if (c == '/' && i + 1 < s.size()) {
      char n = s[i + 1];
      if (n == '/' || n == '*') {
        // line / block comment
        if (n == '/') {
          i += 2;
          while (i < s.size() && s[i] != '\n') ++i;
        } else {
          i += 2;
          while (i + 1 < s.size() && !(s[i] == '*' && s[i + 1] == '/')) ++i;
          if (i + 1 >= s.size()) return npos_;
          i += 2;
        }
        continue;
      }
    }
    if (c == open) {
      ++depth;
    } else if (c == close) {
      --depth;
      if (depth == 0) return i + 1;
    }
    ++i;
  }
  return npos_;
}

void CollectObjectLiteralKeys(std::string_view s, size_t i,
                               std::vector<std::string>& out) {
  // s[i] == '{'. Walk top-level members.
  int depth = 0;  // nesting inside the literal (we capture depth==1 keys)
  size_t j = i;
  const size_t n = s.size();
  bool at_key_position = true;  // next token is an object key
  while (j < n) {
    char c = s[j];
    if (c == '"' || c == '\'' || c == '`') {
      size_t e = SkipString(s, j);
      if (e == npos_) return;
      if (depth == 1 && at_key_position) {
        // String key: `{ "name": v }` — unescape minimally.
        out.push_back(std::string(s.substr(j + 1, e - j - 2)));
      }
      j = e;
      continue;
    }
    if (c == '/' && j + 1 < n) {
      char nx = s[j + 1];
      if (nx == '/' || nx == '*') {
        if (nx == '/') {
          j += 2;
          while (j < n && s[j] != '\n') ++j;
        } else {
          j += 2;
          while (j + 1 < n && !(s[j] == '*' && s[j + 1] == '/')) ++j;
          if (j + 1 >= n) return;
          j += 2;
        }
        continue;
      }
    }
    if (c == '{' || c == '[' || c == '(') {
      ++depth;
      ++j;
      continue;
    }
    if (c == '}' || c == ']' || c == ')') {
      --depth;
      ++j;
      if (depth == 0) return;
      continue;
    }
    // Identifier token at depth 1 → candidate key.
    if (depth == 1 && IsIdentStart(c)) {
      size_t start = j;
      while (j < n && IsIdentChar(s[j])) ++j;
      std::string name(s.substr(start, j - start));
      size_t k = j;
      while (k < n && std::isspace(static_cast<unsigned char>(s[k]))) ++k;
      if (at_key_position && k < n && s[k] == ':') {
        out.push_back(std::move(name));  // `name: value`
        j = k + 1;
        at_key_position = false;
        continue;
      }
      if (at_key_position && k < n && (s[k] == ',' || s[k] == '}')) {
        out.push_back(std::move(name));  // shorthand `{ a }` / `{ a, b }`
        // stay at the ',' — the comma handler flips the state below
        j = k;
        continue;
      }
      at_key_position = false;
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
}

// Adds `name` to `out` if not already present.
void AddUnique(std::vector<std::string>& out, std::string_view name) {
  if (name.empty()) return;
  for (const std::string& e : out) {
    if (e == name) return;
  }
  out.emplace_back(name);
}

// Escapes a module id for embedding inside a double-quoted JS string literal.
std::string EscapeJsString(std::string_view s) {
  std::string out;
  out.reserve(s.size() + 8);
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default: out += c; break;
    }
  }
  return out;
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
  if (auto pkg = resolver.get_package_json_config(url)) {
    src.package_json_url = pkg->id;
    src.package_type = pkg->type;
  }
  return src;
}

std::string WrapCjsSource(std::string_view source) {
  static const char kPrefix[] =
      "(function (exports, require, module, __filename, __dirname) { ";
  static const char kSuffix[] = "\n})";
  std::string out;
  out.reserve(sizeof(kPrefix) - 1 + source.size() + sizeof(kSuffix) - 1);
  out.append(kPrefix, sizeof(kPrefix) - 1);
  out.append(source.data(), source.size());
  out.append(kSuffix, sizeof(kSuffix) - 1);
  return out;
}

std::vector<std::string> LexCjsNamedExports(std::string_view source) {
  std::vector<std::string> out;
  const size_t n = source.size();
  size_t i = 0;

  // Token scanner: skips strings/comments, tracks "previous significant
  // char" for regex detection. We look for the patterns:
  //   exports.<name> =           (not '==')
  //   module.exports.<name> =
  //   module.exports = { ... }   (object literal keys)
  //   Object.defineProperty(exports, '<name>', ...)
  //   exports.<name> += / ++ (not exported value shape; include — Node's
  //   cjs-module-lexer includes compound assignments as bindings)
  while (i < n) {
    char c = source[i];

    // Skip strings.
    if (c == '"' || c == '\'' || c == '`') {
      size_t e = SkipString(source, i);
      if (e == npos_) break;
      i = e;
      continue;
    }
    // Skip comments.
    if (c == '/' && i + 1 < n) {
      char nx = source[i + 1];
      if (nx == '/') {
        i += 2;
        while (i < n && source[i] != '\n') ++i;
        continue;
      }
      if (nx == '*') {
        i += 2;
        while (i + 1 < n && !(source[i] == '*' && source[i + 1] == '/')) ++i;
        if (i + 1 >= n) break;
        i += 2;
        continue;
      }
      if (RegexAllowed(source, i)) {
        size_t e = SkipRegex(source, i);
        if (e != npos_) {
          i = e;
          continue;
        }
      }
    }

    // `exports` keyword occurrence.
    if (source.compare(i, 7, "exports") == 0 &&
        (i == 0 || !IsIdentChar(source[i - 1])) &&
        (i + 7 >= n || !IsIdentChar(source[i + 7]))) {
      size_t j = i + 7;
      // `module . exports` — scan backward: ws* '.' ws* 'module' (with the
      // word boundary before "module").
      bool is_module_exports = false;
      {
        size_t k = i;
        while (k > 0 && std::isspace(static_cast<unsigned char>(source[k - 1])))
          --k;
        if (k > 0 && source[k - 1] == '.') {
          size_t d = k - 1;
          while (d > 0 && std::isspace(static_cast<unsigned char>(source[d - 1])))
            --d;
          if (d >= 6 && source.compare(d - 6, 6, "module") == 0 &&
              (d - 6 == 0 || !IsIdentChar(source[d - 7]))) {
            is_module_exports = true;
          }
        }
      }

      if (!is_module_exports) {
        // exports.<name> = (with optional whitespace, and `+=`/`++` forms)
        size_t j2 = j;
        while (j2 < n && std::isspace(static_cast<unsigned char>(source[j2])))
          ++j2;
        if (j2 < n && source[j2] == '.') {
          size_t k = j2 + 1;
          while (k < n && std::isspace(static_cast<unsigned char>(source[k])))
            ++k;
          if (k < n && IsIdentStart(source[k])) {
            size_t s0 = k;
            while (k < n && IsIdentChar(source[k])) ++k;
            std::string_view name = source.substr(s0, k - s0);
            // `name =` (not `==` / `===` / `=>`) and not a reserved word.
            size_t e = k;
            while (e < n && std::isspace(static_cast<unsigned char>(source[e])))
              ++e;
            if (IsAssignOp(source, e) && name != "default" &&
                name != "prototype") {
              AddUnique(out, name);
            }
          }
        }
        i = j2;
        continue;
      }

      // module.exports = ...
      size_t e = j;
      while (e < n && std::isspace(static_cast<unsigned char>(source[e]))) ++e;
      if (e < n && source[e] == '.' &&
          e + 1 < n) {  // module.exports.<name> =
        size_t k = e + 1;
        while (k < n && std::isspace(static_cast<unsigned char>(source[k]))) ++k;
        if (k < n && IsIdentStart(source[k])) {
          size_t s0 = k;
          while (k < n && IsIdentChar(source[k])) ++k;
          std::string_view name = source.substr(s0, k - s0);
          size_t q = k;
          while (q < n && std::isspace(static_cast<unsigned char>(source[q])))
            ++q;
          if (IsAssignOp(source, q) && name != "default" &&
              name != "prototype") {
            AddUnique(out, name);
          }
        }
        i = e;
        continue;
      }
      if (IsAssignOp(source, e)) {
        // module.exports = <value>
        size_t v = e + 1;
        while (v < n && std::isspace(static_cast<unsigned char>(source[v])))
          ++v;
        if (v < n && source[v] == '{') {
          CollectObjectLiteralKeys(source, v, out);
          size_t end = SkipBalanced(source, v);
          if (end != npos_) {
            i = end;
            continue;
          }
        }
        i = v;
        continue;
      }

      // Object.defineProperty(exports, 'name', ...) / defineProperty(exports,
      // "name" | name, ...) — scanned on the `exports` token as well.
      i = j;
      continue;
    }

    // Object.defineProperty(exports, "<name>", ...)
    if (source.compare(i, 21, "Object.defineProperty") == 0 &&
        (i == 0 || !IsIdentChar(source[i - 1]))) {
      size_t j = i + 21;
      size_t k = j;
      while (k < n && std::isspace(static_cast<unsigned char>(source[k]))) ++k;
      if (k < n && source[k] == '(') {
        size_t a = k + 1;
        while (a < n && std::isspace(static_cast<unsigned char>(source[a]))) ++a;
        // First arg: must be `exports`.
        if (source.compare(a, 7, "exports") == 0 &&
            (a + 7 >= n || !IsIdentChar(source[a + 7]))) {
          size_t b = a + 7;
          while (b < n && std::isspace(static_cast<unsigned char>(source[b])))
            ++b;
          if (b < n && source[b] == ',') {
            ++b;
            while (b < n && std::isspace(static_cast<unsigned char>(source[b])))
              ++b;
            if (b < n && (source[b] == '"' || source[b] == '\'')) {
              size_t str_start = b;
              size_t str_end = SkipString(source, b);
              if (str_end != npos_) {
                std::string_view name =
                    source.substr(str_start + 1, str_end - str_start - 2);
                if (name != "default" && name != "__esModule" &&
                    name != "prototype") {
                  AddUnique(out, name);
                }
                i = str_end;
                continue;
              }
            }
          }
        }
      }
      i = j;
      continue;
    }

    ++i;
  }

  std::sort(out.begin(), out.end());
  out.erase(std::unique(out.begin(), out.end()), out.end());
  return out;
}

std::string BuildCjsEsmWrapper(const std::string& cjs_id,
                                const std::vector<std::string>& named_exports) {
  std::string out;
  out.reserve(64 + named_exports.size() * 32);
  out += "const __cork_m = __corkRequire(\"";
  out += EscapeJsString(cjs_id);
  out += "\");\n";
  out += "export const __esModule = true;\n";
  for (const std::string& name : named_exports) {
    out += "export const ";
    out += name;  // lexed names are valid identifiers by construction
    out += " = __cork_m[\"";
    out += EscapeJsString(name);
    out += "\"];\n";
  }
  out += "export default __cork_m;\n";
  return out;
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
  opts.conditions = {"node", "require", "default"};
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
                             const ResolverError& err) {
  JSC::VM& vm = global->vm();
  JSC::JSObject* error = JSC::createError(global, ToWtfStr(err.what()));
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
    }
  }
  return error;
}

// __corkRequire(request, parentFilename, isMain). The per-module `require`
// wrapper (installed by the bootstrap expression in
// CorkGlobalObject::installNodeGlobals) binds the calling module's filename
// into the parent argument.
JSC_DEFINE_HOST_FUNCTION(HostRequire, (JSC::JSGlobalObject* global,
                                       JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = JSC::ThrowScope(vm);
  CjsLoader* self = ActiveLoader(vm);
  if (!self) {
    JSC::throwTypeError(global, scope, "require() is not installed"_s);
    return JSC::encodedJSUndefined();
  }
  std::string request = FromWtfStr(frame->argument(0).toWTFString(global));
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  std::string parent = FromWtfStr(frame->argument(1).toWTFString(global));
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  bool is_main =
      frame->argumentCount() > 2 && frame->argument(2).toBoolean(global);
  try {
    JSC::JSValue exports = is_main
        ? self->Require(global, request, "")
        : self->Require(global, request, parent);
    return JSC::JSValue::encode(exports);
  } catch (const ResolverError& err) {
    JSC::throwVMError(global, scope, MakeModuleError(global, err));
    return JSC::encodedJSUndefined();
  }
}

// __corkResolveFilename(request, parentFilename)
JSC_DEFINE_HOST_FUNCTION(HostResolveFilename, (JSC::JSGlobalObject* global,
                                               JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = JSC::ThrowScope(vm);
  CjsLoader* self = ActiveLoader(vm);
  if (!self) return JSC::encodedJSUndefined();
  std::string request = FromWtfStr(frame->argument(0).toWTFString(global));
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  std::string parent = FromWtfStr(frame->argument(1).toWTFString(global));
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  try {
    std::string id = self->core().ResolveRequest(request, parent);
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
  return JSC::JSValue::encode(JSC::jsBoolean(is_builtin_module(request)));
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
}

JSC::JSValue CjsLoader::Require(JSC::JSGlobalObject* global,
                                std::string_view request,
                                std::string_view parent_url) {
  std::string req(request);
  std::string parent(parent_url);

  // Builtin modules are resolved and evaluated directly.
  if (is_builtin_module(req)) {
    return LoadBuiltin(global, normalize_builtin_specifier(req));
  }

  std::string parent_dir;
  if (parent.empty()) {
    char buf[4096];
    size_t size = sizeof(buf);
    if (uv_cwd(buf, &size) == 0) parent_dir = std::string(buf, size);
  } else if (parent.compare(0, 7, "file://") == 0) {
    parent_dir = path_dirname(file_url_to_path(parent));
  } else {
    parent_dir = path_dirname(parent);
  }

  std::string id = core_.ResolveRequest(req, parent_dir);
  if (is_builtin_module(id))
    return LoadBuiltin(global, normalize_builtin_specifier(id));

  auto cache_it = cache_.find(id);
  if (cache_it != cache_.end()) return cache_it->second.get();

  // Cache BEFORE evaluation: a circular require() observes the partially
  // populated exports object.
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);

  if (cork::napi_impl::IsAddonPath(id)) {
    JSC::JSObject* module_obj =
        JSC::constructEmptyObject(global, global->objectPrototype());
    JSC::JSObject* exports_obj =
        JSC::constructEmptyObject(global, global->objectPrototype());
    module_obj->putDirect(vm, JSC::Identifier::fromString(vm, "exports"_s),
                          exports_obj);
    cache_[id] = JSC::Strong<JSC::JSObject>(vm, exports_obj);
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
    if (JSC::JSObject* obj = dynamicDowncast<JSC::JSObject>(final_exports)) {
      cache_[id] = JSC::Strong<JSC::JSObject>(vm, obj);
    }
    return final_exports;
  }

  std::optional<CjsSource> source =
      LoadCjsSource(path_to_file_url(id), resolver_);
  if (!source) {
    throw ResolverError("ERR_UNSUPPORTED_ESM_URL_SCHEME",
                        "Unsupported module format: " + id);
  }

  // Pre-populate the cache with an empty exports object so cycles resolve.
  JSC::JSObject* provisional = JSC::constructEmptyObject(global, global->objectPrototype());
  cache_[id] = JSC::Strong<JSC::JSObject>(vm, provisional);

  JSC::JSValue exports;
  if (source->format == ModuleFormat::kJson) {
    exports = LoadJson(global, *source);
  } else {
    exports = LoadFile(global, *source);
  }
  // Leave any pending exception on the VM (clearing it would silently turn a
  // load failure into `undefined`); the caller sees the throw.
  if (auto throwScope = DECLARE_THROW_SCOPE(vm); throwScope.exception()) {
    cache_.erase(id);
    return JSC::jsUndefined();
  }
  if (JSC::JSObject* obj = dynamicDowncast<JSC::JSObject>(exports)) {
    cache_[id] = JSC::Strong<JSC::JSObject>(vm, obj);
  }
  return exports;
}

JSC::JSValue CjsLoader::RequireMain(JSC::JSGlobalObject* global,
                                    const std::string& path) {
  return Require(global, path, "");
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

  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSObject* provisional = JSC::constructEmptyObject(global, global->objectPrototype());
  cache_[id] = JSC::Strong<JSC::JSObject>(vm, provisional);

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
  if (JSC::JSObject* obj = dynamicDowncast<JSC::JSObject>(exports))
    cache_[id] = JSC::Strong<JSC::JSObject>(vm, obj);
  return exports;
}

JSC::JSValue CjsLoader::LoadFile(JSC::JSGlobalObject* global,
                                 const CjsSource& source) {
  std::string wrapped = WrapCjsSource(source.source);
  return EvaluateCommonJS(global, wrapped, source.filename, source.filename,
                          false);
}

JSC::JSValue CjsLoader::LoadJson(JSC::JSGlobalObject* global,
                                 const CjsSource& source) {
  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::SourceOrigin origin{WTF::URL(ToWtfStr(source.url))};
  WTF::NakedPtr<JSC::Exception> ex;
  JSC::JSValue value = JSC::evaluate(
      global,
      JSC::makeSource(WTF::makeString("("_s, ToWtfStr(source.source), ")"_s),
                      origin, JSC::SourceTaintedOrigin::Untainted,
                      ToWtfStr(source.filename)),
      JSC::JSValue(), ex);
  if (ex) {
    JSC::throwException(global, scope, ex->value());
    return JSC::jsUndefined();
  }
  return value;
}

JSC::JSValue CjsLoader::EvalModule(JSC::JSGlobalObject* global,
                                   const std::string& source,
                                   const std::string& filename) {
  // Node's `node -e`: wrap in the CJS wrapper and run as the main module.
  return EvaluateCommonJS(global, WrapCjsSource(source), filename, filename,
                          true);
}

JSC::JSValue CjsLoader::EvaluateCommonJS(JSC::JSGlobalObject* global,
                                         const std::string& wrapped,
                                         const std::string& filename,
                                         const std::string& id,
                                         bool /*is_main*/) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = JSC::ThrowScope(vm);

  JSC::JSObject* module =
      JSC::constructEmptyObject(global, global->objectPrototype());
  JSC::JSObject* exports =
      JSC::constructEmptyObject(global, global->objectPrototype());
  module->putDirect(vm, JSC::Identifier::fromString(vm, "exports"_s), exports);
  module->putDirect(vm, JSC::Identifier::fromString(vm, "id"_s),
                    JSC::jsString(vm, ToWtfStr(id)));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "filename"_s),
                    JSC::jsString(vm, ToWtfStr(filename)));
  module->putDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s),
                    JSC::jsBoolean(false));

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
    JSC::throwException(global, scope, ex->value());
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
  if (make_req.isCallable()) {
    JSC::MarkedArgumentBuffer mk_args;
    mk_args.append(JSC::jsString(vm, ToWtfStr(filename)));
    JSC::CallData make_call = JSC::getCallData(make_req);
    require = JSC::call(global, make_req, make_call, JSC::jsUndefined(),
                        JSC::ArgList(mk_args));
    if (scope.exception()) {
      scope.tryClearException();
      require = JSC::jsUndefined();
    }
  }
  if (!require.isCallable()) {
    require = global->getDirect(
        vm, JSC::Identifier::fromString(vm, "__corkRequire"_s));
  }

  JSC::MarkedArgumentBuffer argv;
  argv.append(exports);
  argv.append(require);
  argv.append(module);
  argv.append(JSC::jsString(vm, ToWtfStr(filename)));
  argv.append(JSC::jsString(vm, ToWtfStr(path_dirname(filename))));
  JSC::ArgList args(argv);
  JSC::call(global, fn_value, call_data, JSC::jsUndefined(), args);
  if (scope.exception()) return JSC::jsUndefined();

  // Module evaluation is one "turn" of the Node event loop: drain the
  // nextTick + microtask checkpoint now so a module that schedules
  // nextTicks has them run before the loader returns (Node semantics).
  if (drain_hook_) drain_hook_();

  module->putDirect(vm, JSC::Identifier::fromString(vm, "loaded"_s),
                    JSC::jsBoolean(true));
  JSC::JSValue final_exports =
      module->get(global, JSC::Identifier::fromString(vm, "exports"_s));
  if (scope.exception()) scope.tryClearException();
  if (final_exports.isUndefined() || final_exports.isEmpty()) return exports;
  return final_exports;
}

}  // namespace loader
}  // namespace cork

#endif  // CORK_HAS_JSC
