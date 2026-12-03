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
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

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

#if !defined(CORK_ENABLE_RUST)
// Identifiers in CJS named-export lexing must be valid JS identifiers.
bool IsIdentStart(char c) {
  unsigned char u = static_cast<unsigned char>(c);
  return std::isalpha(u) || u == '_' || u == '$' || u >= 0x80;
}
bool IsIdentChar(char c) {
  unsigned char u = static_cast<unsigned char>(c);
  return std::isalnum(u) || u == '_' || u == '$' || u >= 0x80;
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

#endif  // !CORK_ENABLE_RUST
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
#if defined(CORK_ENABLE_RUST)
  return TakeRustString(cork_rust_cjs_wrap_source(source.data(), source.size()));
#else
  static const char kPrefix[] =
      "(function (exports, require, module, __filename, __dirname) { ";
  static const char kSuffix[] = "\n})";
  std::string out;
  out.reserve(sizeof(kPrefix) - 1 + source.size() + sizeof(kSuffix) - 1);
  out.append(kPrefix, sizeof(kPrefix) - 1);
  out.append(source.data(), source.size());
  out.append(kSuffix, sizeof(kSuffix) - 1);
  return out;
#endif
}


bool ContainsEsmSyntax(std::string_view src) {
#if defined(CORK_ENABLE_RUST)
  return cork_rust_cjs_contains_esm_syntax(src.data(), src.size()) != 0;
#else
  auto is_ident = [](char c) {
    unsigned char u = static_cast<unsigned char>(c);
    return (u >= 'a' && u <= 'z') || (u >= 'A' && u <= 'Z') ||
           (u >= '0' && u <= '9') || u == '_' || u == '$';
  };
  auto is_ws = [](char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
  };
  auto is_regex_kw = [](std::string_view tok) {
    return tok == "return" || tok == "throw" || tok == "case" ||
           tok == "typeof" || tok == "void" || tok == "delete" ||
           tok == "await" || tok == "yield" || tok == "in" ||
           tok == "instanceof" || tok == "of" || tok == "else" ||
           tok == "do" || tok == "new";
  };
  size_t n = src.size();
  size_t i = 0;
  // Skip shebang
  if (n >= 2 && src[0] == '#' && src[1] == '!') {
    while (i < n && src[i] != '\n') ++i;
  }
  char prev_non_ws = 0;
  bool can_start_regex = true;
  std::vector<int> tmpl_depths;
  auto skip_template_rest = [&]() {
    while (i < n) {
      if (src[i] == '\\') { i += 2; continue; }
      if (src[i] == '`') { ++i; prev_non_ws = '`'; can_start_regex = false; return; }
      if (src[i] == '$' && i + 1 < n && src[i + 1] == '{') {
        i += 2;
        tmpl_depths.push_back(1);
        prev_non_ws = '{';
        can_start_regex = true;
        return;
      }
      ++i;
    }
    prev_non_ws = '`';
    can_start_regex = false;
  };
  while (i < n) {
    char c = src[i];
    if (is_ws(c)) { ++i; continue; }
    // Line comment
    if (c == '/' && i + 1 < n && src[i + 1] == '/') {
      i += 2;
      while (i < n && src[i] != '\n') ++i;
      continue;
    }
    // Block comment
    if (c == '/' && i + 1 < n && src[i + 1] == '*') {
      i += 2;
      while (i + 1 < n && !(src[i] == '*' && src[i + 1] == '/')) ++i;
      i = (i + 1 < n) ? i + 2 : n;
      continue;
    }
    // Regex literal
    if (c == '/' && can_start_regex) {
      ++i;
      bool in_class = false;
      while (i < n) {
        char rc = src[i];
        if (rc == '\\') { i += 2; continue; }
        if (rc == '[') { in_class = true; ++i; continue; }
        if (rc == ']') { in_class = false; ++i; continue; }
        if (rc == '/' && !in_class) { ++i; break; }
        if (rc == '\n' || rc == '\r') break;
        ++i;
      }
      while (i < n && is_ident(src[i])) ++i;
      prev_non_ws = '/';
      can_start_regex = false;
      continue;
    }
    // String literals
    if (c == '\'' || c == '"') {
      char q = c;
      ++i;
      while (i < n) {
        if (src[i] == '\\') { i += 2; continue; }
        if (src[i] == q) { ++i; break; }
        ++i;
      }
      prev_non_ws = q;
      can_start_regex = false;
      continue;
    }
    // Template literal
    if (c == '`') {
      ++i;
      skip_template_rest();
      continue;
    }
    // Template ${...} brace tracking
    if (c == '{' && !tmpl_depths.empty()) {
      ++tmpl_depths.back();
      prev_non_ws = '{';
      can_start_regex = true;
      ++i;
      continue;
    }
    if (c == '}' && !tmpl_depths.empty()) {
      if (--tmpl_depths.back() == 0) {
        tmpl_depths.pop_back();
        ++i;
        skip_template_rest();
        continue;
      }
      prev_non_ws = '}';
      can_start_regex = true;
      ++i;
      continue;
    }
    if (is_ident(c)) {
      size_t start = i;
      while (i < n && is_ident(src[i])) ++i;
      std::string_view tok = src.substr(start, i - start);
      if (prev_non_ws != '.') {
        size_t j = i;
        while (j < n && is_ws(src[j])) ++j;
        if (tok == "export" && j < n) {
          char nx = src[j];
          if (nx == '{' || nx == '*' || nx == ';' || is_ident(nx)) return true;
        }
        if (tok == "import" && j < n) {
          char nx = src[j];
          if (nx == '{' || nx == '*' || nx == '\'' || nx == '"' || is_ident(nx)) return true;
          if (nx == '.' && src.substr(j, 5) == ".meta") return true;
        }
      }
      prev_non_ws = src[i - 1];
      can_start_regex = is_regex_kw(tok);
      continue;
    }
    prev_non_ws = c;
    can_start_regex = (c != ')' && c != ']');
    ++i;
  }
  return false;
#endif
}


#if !defined(CORK_ENABLE_RUST)
static void AppendUtf8(std::string& out, uint32_t cp) {
  if (cp <= 0x7F) {
    out.push_back(static_cast<char>(cp));
  } else if (cp <= 0x7FF) {
    out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0xFFFF) {
    out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0x10FFFF) {
    out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  }
}

static bool ParseJsStringLiteral(std::string_view s, size_t quote_pos,
                                 std::string& out_val, size_t& end_pos) {
  char q = s[quote_pos];
  size_t i = quote_pos + 1;
  std::vector<uint32_t> cps;
  auto hex_val = [](char c) -> int {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
  };
  while (i < s.size()) {
    char c = s[i];
    if (c == q) {
      end_pos = i + 1;
      out_val.clear();
      for (size_t k = 0; k < cps.size(); ++k) {
        uint32_t cp = cps[k];
        if (cp >= 0xD800 && cp <= 0xDBFF && k + 1 < cps.size() &&
            cps[k + 1] >= 0xDC00 && cps[k + 1] <= 0xDFFF) {
          uint32_t hi = cp - 0xD800;
          uint32_t lo = cps[k + 1] - 0xDC00;
          AppendUtf8(out_val, 0x10000 + ((hi << 10) | lo));
          ++k;
        } else if (cp >= 0xD800 && cp <= 0xDFFF) {
          return false;  // lone surrogate
        } else {
          AppendUtf8(out_val, cp);
        }
      }
      return true;
    }
    if (c == '\n' || c == '\r') return false;
    if (c == '\\') {
      ++i;
      if (i >= s.size()) return false;
      char e = s[i++];
      if (e == 'u') {
        if (i < s.size() && s[i] == '{') {
          ++i;
          uint32_t v = 0;
          int digits = 0;
          while (i < s.size() && s[i] != '}') {
            int h = hex_val(s[i++]);
            if (h < 0) return false;
            v = (v << 4) | h;
            ++digits;
          }
          if (i >= s.size() || s[i] != '}' || digits == 0 || v > 0x10FFFF) return false;
          ++i;
          cps.push_back(v);
        } else {
          if (i + 4 > s.size()) return false;
          uint32_t v = 0;
          for (int k = 0; k < 4; ++k) {
            int h = hex_val(s[i++]);
            if (h < 0) return false;
            v = (v << 4) | h;
          }
          cps.push_back(v);
        }
      } else if (e == 'x') {
        if (i + 2 > s.size()) return false;
        int h1 = hex_val(s[i++]), h2 = hex_val(s[i++]);
        if (h1 < 0 || h2 < 0) return false;
        cps.push_back(static_cast<uint32_t>((h1 << 4) | h2));
      } else if (e == 'n') cps.push_back('\n');
      else if (e == 'r') cps.push_back('\r');
      else if (e == 't') cps.push_back('\t');
      else cps.push_back(static_cast<unsigned char>(e));
    } else {
      unsigned char uc = static_cast<unsigned char>(c);
      if (uc < 0x80) {
        cps.push_back(uc);
        ++i;
      } else {
        // Already UTF-8 in source: decode or copy raw byte via placeholder?
        // Decode UTF-8 codepoint
        uint32_t cp = 0;
        size_t len = 0;
        if ((uc & 0xE0) == 0xC0) { cp = uc & 0x1F; len = 2; }
        else if ((uc & 0xF0) == 0xE0) { cp = uc & 0x0F; len = 3; }
        else if ((uc & 0xF8) == 0xF0) { cp = uc & 0x07; len = 4; }
        else return false;
        if (i + len > s.size()) return false;
        for (size_t k = 1; k < len; ++k) {
          cp = (cp << 6) | (static_cast<unsigned char>(s[i + k]) & 0x3F);
        }
        i += len;
        cps.push_back(cp);
      }
    }
  }
  return false;
}

#endif  // !CORK_ENABLE_RUST

std::vector<std::string> LexCjsNamedExports(std::string_view source) {
#if defined(CORK_ENABLE_RUST)
  char** names = nullptr;
  size_t count = 0;
  cork_rust_cjs_lex_named_exports(source.data(), source.size(), &names, &count);
  return TakeRustStringList(names, count);
#else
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
        if (j2 < n && source[j2] == '[') {
          size_t k = j2 + 1;
          while (k < n && std::isspace(static_cast<unsigned char>(source[k]))) ++k;
          if (k < n && (source[k] == '\'' || source[k] == '"')) {
            std::string name;
            size_t end_str = 0;
            if (ParseJsStringLiteral(source, k, name, end_str)) {
              size_t rb = end_str;
              while (rb < n && std::isspace(static_cast<unsigned char>(source[rb]))) ++rb;
              if (rb < n && source[rb] == ']') {
                size_t e = rb + 1;
                while (e < n && std::isspace(static_cast<unsigned char>(source[e]))) ++e;
                if (IsAssignOp(source, e) && !name.empty() && name != "default" && name != "prototype") {
                  AddUnique(out, name);
                }
              }
            }
          }
        }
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
      if (e < n && source[e] == '[') {
        size_t k = e + 1;
        while (k < n && std::isspace(static_cast<unsigned char>(source[k]))) ++k;
        if (k < n && (source[k] == '\'' || source[k] == '"')) {
          std::string name;
          size_t end_str = 0;
          if (ParseJsStringLiteral(source, k, name, end_str)) {
            size_t rb = end_str;
            while (rb < n && std::isspace(static_cast<unsigned char>(source[rb]))) ++rb;
            if (rb < n && source[rb] == ']') {
              size_t q = rb + 1;
              while (q < n && std::isspace(static_cast<unsigned char>(source[q]))) ++q;
              if (IsAssignOp(source, q) && !name.empty() && name != "default" && name != "prototype") {
                AddUnique(out, name);
              }
            }
          }
        }
        i = e;
        continue;
      }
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
                if (name != "default" &&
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
#endif
}

std::string BuildCjsEsmWrapper(const std::string& cjs_id,
                                const std::vector<std::string>& named_exports) {
#if defined(CORK_ENABLE_RUST)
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
#else
  std::string out;
  out.reserve(64 + named_exports.size() * 32);
  std::string req_id = (cjs_id.rfind("file://", 0) == 0) ? file_url_to_path(cjs_id) : cjs_id;
  out += "const __cork_m = __corkRequire(\"";
  out += EscapeJsString(req_id);
  out += "\");\n";
  out += "export { __cork_m as \"module.exports\" };\n";
  auto is_reserved = [](std::string_view s) {
    return s == "await" || s == "break" || s == "case" || s == "catch" ||
           s == "class" || s == "const" || s == "continue" ||
           s == "debugger" || s == "default" || s == "delete" || s == "do" ||
           s == "else" || s == "enum" || s == "export" || s == "extends" ||
           s == "false" || s == "finally" || s == "for" ||
           s == "function" || s == "if" || s == "implements" ||
           s == "import" || s == "in" || s == "instanceof" ||
           s == "interface" || s == "let" || s == "new" || s == "null" ||
           s == "package" || s == "private" || s == "protected" ||
           s == "public" || s == "return" || s == "static" ||
           s == "super" || s == "switch" || s == "this" || s == "throw" ||
           s == "true" || s == "try" || s == "typeof" || s == "var" ||
           s == "void" || s == "while" || s == "with" || s == "yield";
  };
  auto is_simple_ident = [&](std::string_view s) {
    if (s.empty() || is_reserved(s)) return false;
    unsigned char c0 = static_cast<unsigned char>(s[0]);
    if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_' || c0 == '$')) return false;
    for (size_t idx = 1; idx < s.size(); ++idx) {
      unsigned char c = static_cast<unsigned char>(s[idx]);
      if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$')) return false;
    }
    return true;
  };
  size_t exp_idx = 0;
  for (const std::string& name : named_exports) {
    if (name == "module.exports") continue;
    if (!is_simple_ident(name)) {
      std::string var = "__cork_exp_" + std::to_string(exp_idx++);
      out += "const ";
      out += var;
      out += " = __cork_m[\"";
      out += EscapeJsString(name);
      out += "\"];\nexport { ";
      out += var;
      out += " as \"";
      out += EscapeJsString(name);
      out += "\" };\n";
    } else {
      out += "export const ";
      out += name;  // lexed names are valid identifiers by construction
      out += " = __cork_m[\"";
      out += EscapeJsString(name);
      out += "\"];\n";
    }
  }
  out += "export default __cork_m;\n";
  return out;
#endif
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
#if defined(CORK_ENABLE_RUST)
  char** items = nullptr;
  size_t count = 0;
  cork_rust_cjs_collect_static_imports(src.data(), src.size(), &items, &count);
  auto vec = TakeRustStringList(items, count);
  specs.insert(specs.end(), std::make_move_iterator(vec.begin()),
               std::make_move_iterator(vec.end()));
  return;
#else
  auto is_ws = [](char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r'; };
  size_t n = src.size();
  size_t i = 0;
  if (n >= 2 && src[0] == '#' && src[1] == '!') {
    while (i < n && src[i] != '\n') ++i;
  }
  while (i < n) {
    char c = src[i];
    if (is_ws(c)) { ++i; continue; }
    if (c == '/' && i + 1 < n && src[i + 1] == '/') {
      i += 2; while (i < n && src[i] != '\n') ++i; continue;
    }
    if (c == '/' && i + 1 < n && src[i + 1] == '*') {
      i += 2; while (i + 1 < n && !(src[i] == '*' && src[i + 1] == '/')) ++i;
      i = (i + 1 < n) ? i + 2 : n; continue;
    }
    if (c == '\'' || c == '"' || c == '`') {
      char q = c; ++i;
      while (i < n) {
        if (src[i] == '\\') { i += 2; continue; }
        if (src[i] == q) { ++i; break; }
        ++i;
      }
      continue;
    }
    if ((c == 'i' && src.compare(i, 6, "import") == 0 &&
         (i == 0 || (!std::isalnum(static_cast<unsigned char>(src[i-1])) && src[i-1] != '_' && src[i-1] != '$')) &&
         (i + 6 < n && (is_ws(src[i+6]) || src[i+6] == '{' || src[i+6] == '*' || src[i+6] == '\'' || src[i+6] == '"'))) ||
        (c == 'e' && src.compare(i, 6, "export") == 0 &&
         (i == 0 || (!std::isalnum(static_cast<unsigned char>(src[i-1])) && src[i-1] != '_' && src[i-1] != '$')) &&
         (i + 6 < n && (is_ws(src[i+6]) || src[i+6] == '{' || src[i+6] == '*')))) {
      size_t j = i + 6;
      bool is_import = (c == 'i');
      while (j < n && src[j] != ';' && src[j] != '\n') {
        if (src[j] == '\'' || src[j] == '"') {
          char q = src[j++];
          size_t s0 = j;
          while (j < n && src[j] != q) { if (src[j] == '\\') ++j; ++j; }
          if (j < n) {
            if (is_import || (s0 >= 6 && src.substr(s0 - 6, 4) == "from")) {
              specs.emplace_back(src.substr(s0, j - s0));
            }
            ++j;
            break;
          }
        }
        if (src[j] == '(') break;
        ++j;
      }
      i = j;
      continue;
    }
    ++i;
  }
#endif
}

void ScanTopLevelAwait(const std::string& url, std::string_view src, std::vector<TlaLoc>& out) {
#if defined(CORK_ENABLE_RUST)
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
#else
  auto is_ident = [](char c) {
    unsigned char u = static_cast<unsigned char>(c);
    return std::isalnum(u) || u == '_' || u == '$';
  };
  auto is_ws = [](char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r'; };
  size_t n = src.size();
  size_t i = 0;
  int line = 1;
  size_t line_start = 0;
  auto get_line_str = [&](size_t pos) -> std::string {
    size_t ls = pos;
    while (ls > 0 && src[ls - 1] != '\n') --ls;
    size_t le = pos;
    while (le < n && src[le] != '\n' && src[le] != '\r') ++le;
    return std::string(src.substr(ls, le - ls));
  };
  if (n >= 2 && src[0] == '#' && src[1] == '!') {
    while (i < n && src[i] != '\n') ++i;
  }
  bool can_start_regex = true;
  int brace_depth = 0;
  std::vector<int> fn_brace_depths;
  bool pending_fn = false;
  std::vector<int> tmpl_depths;
  auto skip_template_rest = [&]() {
    while (i < n) {
      if (src[i] == '\\') { i += 2; continue; }
      if (src[i] == '\n') { ++line; ++i; line_start = i; continue; }
      if (src[i] == '`') { ++i; can_start_regex = false; return; }
      if (src[i] == '$' && i + 1 < n && src[i + 1] == '{') {
        i += 2; tmpl_depths.push_back(1); can_start_regex = true; return;
      }
      ++i;
    }
    can_start_regex = false;
  };
  std::string prev_tok;
  char prev_ch = 0;
  while (i < n) {
    char c = src[i];
    if (c == '\n') { ++line; ++i; line_start = i; continue; }
    if (is_ws(c)) { ++i; continue; }
    if (c == '/' && i + 1 < n && src[i + 1] == '/') {
      i += 2; while (i < n && src[i] != '\n') ++i; continue;
    }
    if (c == '/' && i + 1 < n && src[i + 1] == '*') {
      i += 2;
      while (i + 1 < n && !(src[i] == '*' && src[i + 1] == '/')) {
        if (src[i] == '\n') { ++line; line_start = i + 1; }
        ++i;
      }
      i = (i + 1 < n) ? i + 2 : n;
      continue;
    }
    if (c == '/' && can_start_regex) {
      ++i; bool in_class = false;
      while (i < n) {
        char rc = src[i];
        if (rc == '\\') { i += 2; continue; }
        if (rc == '[') { in_class = true; ++i; continue; }
        if (rc == ']') { in_class = false; ++i; continue; }
        if (rc == '/' && !in_class) { ++i; break; }
        if (rc == '\n' || rc == '\r') break;
        ++i;
      }
      while (i < n && is_ident(src[i])) ++i;
      can_start_regex = false; prev_ch = '/'; prev_tok.clear(); continue;
    }
    if (c == '\'' || c == '"') {
      char q = c; ++i;
      while (i < n) {
        if (src[i] == '\\') { if (i + 1 < n && src[i+1] == '\n') { ++line; line_start = i + 2; } i += 2; continue; }
        if (src[i] == q) { ++i; break; }
        if (src[i] == '\n') { ++line; line_start = i + 1; }
        ++i;
      }
      can_start_regex = false; prev_ch = q; prev_tok.clear(); continue;
    }
    if (c == '`') { ++i; skip_template_rest(); prev_ch = '`'; prev_tok.clear(); continue; }
    if (c == '=' && i + 1 < n && src[i + 1] == '>') {
      pending_fn = true;
      i += 2; can_start_regex = true; prev_ch = '>'; prev_tok.clear(); continue;
    }
    if (c == '{') {
      if (!tmpl_depths.empty()) {
        ++tmpl_depths.back();
      } else {
        ++brace_depth;
        if (pending_fn) {
          fn_brace_depths.push_back(brace_depth);
          pending_fn = false;
        }
      }
      ++i; can_start_regex = true; prev_ch = '{'; prev_tok.clear(); continue;
    }
    if (c == '}') {
      if (!tmpl_depths.empty()) {
        if (--tmpl_depths.back() == 0) {
          tmpl_depths.pop_back(); ++i; skip_template_rest(); prev_ch = '`'; prev_tok.clear(); continue;
        }
      } else {
        if (!fn_brace_depths.empty() && fn_brace_depths.back() == brace_depth) {
          fn_brace_depths.pop_back();
        }
        if (brace_depth > 0) --brace_depth;
      }
      ++i; can_start_regex = true; prev_ch = '}'; prev_tok.clear(); continue;
    }
    if (is_ident(c)) {
      size_t start = i;
      int tok_line = line;
      int tok_col = static_cast<int>(start - line_start) + 1;
      while (i < n && is_ident(src[i])) ++i;
      std::string_view tok = src.substr(start, i - start);
      if (tok == "function" || tok == "class") {
        pending_fn = true;
      } else if (tok == "await" && fn_brace_depths.empty() && prev_ch != '.') {
        if (prev_tok == "for") {
          size_t fpos = start;
          while (fpos > 0 && is_ws(src[fpos - 1])) --fpos;
          if (fpos >= 3) fpos -= 3;
          size_t fls = fpos;
          while (fls > 0 && src[fls - 1] != '\n') --fls;
          out.push_back({url, tok_line, static_cast<int>(fpos - fls) + 1, get_line_str(start)});
        } else {
          out.push_back({url, tok_line, tok_col, get_line_str(start)});
        }
      }
      prev_tok = std::string(tok);
      prev_ch = src[i - 1];
      can_start_regex = (tok == "return" || tok == "throw" || tok == "await" || tok == "case" || tok == "typeof" || tok == "void" || tok == "delete");
      continue;
    }
    prev_tok.clear();
    prev_ch = c;
    can_start_regex = (c != ')' && c != ']');
    ++i;
  }
#endif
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
    scope.throwException(global, promise->result());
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
    if (is_syntax_err && ContainsEsmSyntax(source->source) && !is_main && allow_require_esm_ &&
        (resolved_fmt == ModuleFormat::kCommonJS || resolved_fmt == ModuleFormat::kUnknown) &&
        is_js_or_noext(id)) {
      auto pkg = resolver_.get_package_json_config(file_url);
      if (!pkg || pkg->type.empty()) {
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
