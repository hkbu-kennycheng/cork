// Cork — Unified Node.js-compatible module resolver.
// See resolver.hpp for scope. No JSC / libuv dependencies on purpose.

#if defined(CORK_ENABLE_RUST)

#include "loader/resolver.hpp"
#include "cork_rust.h"

#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace cork {
namespace loader {

ResolverError::ResolverError(std::string code, std::string message)
    : std::runtime_error(message), code_(std::move(code)), message_(std::move(message)) {}

const char* module_format_name(ModuleFormat format) {
  switch (format) {
    case ModuleFormat::kCommonJS: return "commonjs";
    case ModuleFormat::kModule: return "module";
    case ModuleFormat::kJson: return "json";
    case ModuleFormat::kAddons: return "addons";
    case ModuleFormat::kBuiltins: return "builtin";
    case ModuleFormat::kWasm: return "wasm";
    case ModuleFormat::kData: return "data";
    case ModuleFormat::kRemote: return "remote";
    case ModuleFormat::kUnknown: break;
  }
  return "unknown";
}

struct JsonValue {};

namespace {

std::string take_rust_string(char* p) {
  if (!p) return {};
  std::string s(p);
  cork_rust_string_free(p);
  return s;
}

[[noreturn]] void throw_rust_error(CorkRustResolverError& err) {
  std::string code = take_rust_string(err.code);
  std::string msg = take_rust_string(err.message);
  std::string url = take_rust_string(err.url);
  ResolverError re(std::move(code), std::move(msg));
  if (!url.empty()) re.set_url(std::move(url));
  throw re;
}

}  // namespace

std::string path_normalize(std::string_view path) {
  return take_rust_string(cork_rust_path_normalize(path.data(), path.size()));
}

std::string path_join(std::string_view base, std::string_view segment) {
  return take_rust_string(
      cork_rust_path_join(base.data(), base.size(), segment.data(), segment.size()));
}

std::string path_dirname(std::string_view path) {
  return take_rust_string(cork_rust_path_dirname(path.data(), path.size()));
}

bool path_is_absolute(std::string_view path) {
  return cork_rust_path_is_absolute(path.data(), path.size()) != 0;
}

std::string path_to_file_url(std::string_view path) {
  return take_rust_string(cork_rust_path_to_file_url(path.data(), path.size()));
}

std::string file_url_to_path(std::string_view url) {
  char* out_path = nullptr;
  CorkRustResolverError err{nullptr, nullptr, nullptr};
  if (!cork_rust_file_url_to_path(url.data(), url.size(), &out_path, &err)) {
    throw_rust_error(err);
  }
  return take_rust_string(out_path);
}

bool url_has_scheme(std::string_view url) {
  return cork_rust_url_has_scheme(url.data(), url.size()) != 0;
}

std::string url_resolve(std::string_view base_url, std::string_view specifier) {
  char* out_url = nullptr;
  CorkRustResolverError err{nullptr, nullptr, nullptr};
  if (!cork_rust_url_resolve(base_url.data(), base_url.size(),
                             specifier.data(), specifier.size(),
                             &out_url, &err)) {
    throw_rust_error(err);
  }
  return take_rust_string(out_url);
}

void set_builtin_modules(std::vector<std::string> ids) {
  std::vector<const char*> ptrs;
  std::vector<size_t> lens;
  ptrs.reserve(ids.size());
  lens.reserve(ids.size());
  for (const auto& id : ids) {
    ptrs.push_back(id.data());
    lens.push_back(id.size());
  }
  cork_rust_set_builtin_modules(ptrs.data(), lens.data(), ids.size());
}

bool is_builtin_module(std::string_view specifier) {
  return cork_rust_is_builtin_module(specifier.data(), specifier.size()) != 0;
}

std::string normalize_builtin_specifier(std::string_view specifier) {
  return take_rust_string(
      cork_rust_normalize_builtin_specifier(specifier.data(), specifier.size()));
}

struct Resolver::Impl {
  CorkRustResolver* handle = nullptr;
  Impl() : handle(cork_rust_resolver_new()) {}
  ~Impl() {
    if (handle) cork_rust_resolver_free(handle);
  }
};

Resolver::Resolver() : impl_(std::make_unique<Impl>()) {}
Resolver::~Resolver() = default;

void Resolver::clear_cache() {
  cork_rust_resolver_clear_cache(impl_->handle);
}

void Resolver::set_package_map(const std::string& map_path) {
  CorkRustResolverError err{nullptr, nullptr, nullptr};
  if (!cork_rust_resolver_set_package_map(impl_->handle, map_path.data(),
                                          map_path.size(), &err)) {
    throw_rust_error(err);
  }
}

std::shared_ptr<const PackageJsonConfig> Resolver::get_package_json_config(
    const std::string& url) {
  CorkRustPackageJsonConfig out{nullptr, nullptr, nullptr, 0, 0};
  CorkRustResolverError err{nullptr, nullptr, nullptr};
  int32_t rc = cork_rust_resolver_get_package_json_config(
      impl_->handle, url.data(), url.size(), &out, &err);
  if (rc < 0) {
    throw_rust_error(err);
  }
  if (rc == 0) return nullptr;
  auto cfg = std::make_shared<PackageJsonConfig>();
  cfg->id = take_rust_string(out.id);
  cfg->main = take_rust_string(out.main);
  cfg->type = take_rust_string(out.pkg_type);
  cfg->has_exports = out.has_exports != 0;
  cfg->has_imports = out.has_imports != 0;
  return cfg;
}

ModuleFormat Resolver::detect_format_for_url(const std::string& url,
                                             std::string_view /*referrer_url*/) {
  return static_cast<ModuleFormat>(
      cork_rust_resolver_detect_format_for_url(impl_->handle, url.data(), url.size()));
}

ResolveResult Resolver::resolve(std::string_view specifier,
                                std::string_view referrer_url,
                                const ResolveOptions& options) {
  std::vector<const char*> c_ptrs;
  std::vector<size_t> c_lens;
  c_ptrs.reserve(options.conditions.size());
  c_lens.reserve(options.conditions.size());
  for (const auto& c : options.conditions) {
    c_ptrs.push_back(c.data());
    c_lens.push_back(c.size());
  }
  CorkRustResolveResult out{nullptr, nullptr, 0, nullptr, nullptr, 0, 0};
  CorkRustResolverError err{nullptr, nullptr, nullptr};
  if (!cork_rust_resolver_resolve(
          impl_->handle, specifier.data(), specifier.size(),
          referrer_url.data(), referrer_url.size(),
          c_ptrs.data(), c_lens.data(), options.conditions.size(),
          options.require_mode ? 1 : 0, &out, &err)) {
    throw_rust_error(err);
  }
  ResolveResult r;
  r.url = take_rust_string(out.url);
  r.filename = take_rust_string(out.filename);
  r.format = static_cast<ModuleFormat>(out.format);
  r.package_json_url = take_rust_string(out.package_json_url);
  r.package_type = take_rust_string(out.package_type);
  r.is_imports = out.is_imports != 0;
  r.is_external = out.is_external != 0;
  return r;
}

std::string Resolver::require_resolve(std::string_view request,
                                      const std::string& parent_dir,
                                      const ResolveOptions& options,
                                      std::string* out_dep0128_warning) {
  std::vector<const char*> c_ptrs;
  std::vector<size_t> c_lens;
  c_ptrs.reserve(options.conditions.size());
  c_lens.reserve(options.conditions.size());
  for (const auto& c : options.conditions) {
    c_ptrs.push_back(c.data());
    c_lens.push_back(c.size());
  }
  char* out_path = nullptr;
  char* out_dep = nullptr;
  CorkRustResolverError err{nullptr, nullptr, nullptr};
  if (!cork_rust_resolver_require_resolve(
          impl_->handle, request.data(), request.size(),
          parent_dir.data(), parent_dir.size(),
          c_ptrs.data(), c_lens.data(), options.conditions.size(),
          &out_path, &out_dep, &err)) {
    throw_rust_error(err);
  }
  std::string dep = take_rust_string(out_dep);
  if (out_dep0128_warning) *out_dep0128_warning = std::move(dep);
  return take_rust_string(out_path);
}

}  // namespace loader
}  // namespace cork

#else  // !CORK_ENABLE_RUST
// Cork — Unified Node.js-compatible module resolver.
// See resolver.hpp for scope. No JSC / libuv dependencies on purpose.

#include "loader/resolver.hpp"

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <optional>
#include <fstream>
#include <set>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>

namespace cork {
namespace loader {

namespace fs = std::filesystem;

// ---------------------------------------------------------------------------
// ResolverError
// ---------------------------------------------------------------------------

ResolverError::ResolverError(std::string code, std::string message)
    : std::runtime_error(message), code_(std::move(code)), message_(std::move(message)) {}

const char* module_format_name(ModuleFormat format) {
  switch (format) {
    case ModuleFormat::kCommonJS: return "commonjs";
    case ModuleFormat::kModule: return "module";
    case ModuleFormat::kJson: return "json";
    case ModuleFormat::kAddons: return "addons";
    case ModuleFormat::kBuiltins: return "builtin";
    case ModuleFormat::kWasm: return "wasm";
    case ModuleFormat::kData: return "data";
    case ModuleFormat::kRemote: return "remote";
    case ModuleFormat::kUnknown: break;
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// Minimal JSON model + parser (package.json is trusted, local input; the
// parser is strict JSON — no comments, no trailing commas, per Node).
// ---------------------------------------------------------------------------

struct JsonValue {
  enum class Kind { kNull, kTrue, kFalse, kNumber, kString, kArray, kObject };
  Kind kind = Kind::kNull;
  double number = 0;
  std::string str;
  std::vector<std::shared_ptr<JsonValue>> arr;
  // Object members kept in insertion order (conditionals are order-sensitive).
  std::vector<std::pair<std::string, std::shared_ptr<JsonValue>>> members;

  bool is_object() const { return kind == Kind::kObject; }
  bool is_string() const { return kind == Kind::kString; }
  const JsonValue* find(std::string_view key) const {
    for (const auto& [k, v] : members) {
      if (k == key) return v.get();
    }
    return nullptr;
  }
};

using JsonPtr = std::shared_ptr<JsonValue>;

class JsonParser {
 public:
  explicit JsonParser(std::string_view text) : text_(text) {}

  JsonPtr parse() {
    skip_ws();
    auto value = parse_value();
    skip_ws();
    if (pos_ != text_.size()) fail("trailing characters");
    return value;
  }

 private:
  [[noreturn]] void fail(const char* msg) {
    throw std::runtime_error(std::string("JSON parse error: ") + msg +
                             " at offset " + std::to_string(pos_));
  }

  void skip_ws() {
    while (pos_ < text_.size()) {
      char c = text_[pos_];
      if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
        ++pos_;
      } else {
        break;
      }
    }
  }

  char peek() {
    if (pos_ >= text_.size()) fail("unexpected end of input");
    return text_[pos_];
  }

  void expect(char c) {
    if (pos_ >= text_.size() || text_[pos_] != c) {
      std::string m = std::string("expected '") + c + "'";
      fail(m.c_str());
    }
    ++pos_;
  }

  bool literal(std::string_view lit) {
    if (text_.compare(pos_, lit.size(), lit) == 0) {
      pos_ += lit.size();
      return true;
    }
    return false;
  }

  JsonPtr parse_value() {
    switch (peek()) {
      case '{': return parse_object();
      case '[': return parse_array();
      case '"': return parse_string_value();
      case 't':
        if (literal("true")) return make(JsonValue::Kind::kTrue);
        fail("invalid literal");
      case 'f':
        if (literal("false")) return make(JsonValue::Kind::kFalse);
        fail("invalid literal");
      case 'n':
        if (literal("null")) return make(JsonValue::Kind::kNull);
        fail("invalid literal");
      default: return parse_number();
    }
  }

  static JsonPtr make(JsonValue::Kind kind) {
    auto v = std::make_shared<JsonValue>();
    v->kind = kind;
    return v;
  }

  JsonPtr parse_number() {
    const char* start = text_.data() + pos_;
    char* end = nullptr;
    double d = std::strtod(start, &end);
    if (end == start) fail("invalid number");
    pos_ += static_cast<size_t>(end - start);
    auto v = make(JsonValue::Kind::kNumber);
    v->number = d;
    return v;
  }

  void parse_hex4(unsigned& cp) {
    cp = 0;
    for (int i = 0; i < 4; ++i) {
      if (pos_ >= text_.size()) fail("bad escape");
      char c = text_[pos_++];
      cp <<= 4;
      if (c >= '0' && c <= '9') cp |= static_cast<unsigned>(c - '0');
      else if (c >= 'a' && c <= 'f') cp |= static_cast<unsigned>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') cp |= static_cast<unsigned>(c - 'A' + 10);
      else fail("bad unicode escape");
    }
  }

  JsonPtr parse_string_value() {
    auto v = make(JsonValue::Kind::kString);
    v->str = parse_string();
    return v;
  }

  std::string parse_string() {
    expect('"');
    std::string out;
    while (true) {
      if (pos_ >= text_.size()) fail("unterminated string");
      char c = text_[pos_++];
      if (c == '"') break;
      if (c == '\\') {
        if (pos_ >= text_.size()) fail("bad escape");
        char e = text_[pos_++];
        switch (e) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            unsigned cp = 0;
            parse_hex4(cp);
            if (cp >= 0xD800 && cp <= 0xDBFF && pos_ + 1 < text_.size() &&
                text_[pos_] == '\\' && text_[pos_ + 1] == 'u') {
              size_t save = pos_;
              pos_ += 2;
              unsigned lo = 0;
              parse_hex4(lo);
              if (lo >= 0xDC00 && lo <= 0xDFFF) {
                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
              } else {
                pos_ = save;  // unpaired: re-parse
              }
            }
            // UTF-8 encode.
            if (cp < 0x80) {
              out += static_cast<char>(cp);
            } else if (cp < 0x800) {
              out += static_cast<char>(0xC0 | (cp >> 6));
              out += static_cast<char>(0x80 | (cp & 0x3F));
            } else if (cp < 0x10000) {
              out += static_cast<char>(0xE0 | (cp >> 12));
              out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
              out += static_cast<char>(0x80 | (cp & 0x3F));
            } else {
              out += static_cast<char>(0xF0 | (cp >> 18));
              out += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
              out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
              out += static_cast<char>(0x80 | (cp & 0x3F));
            }
            break;
          }
          default: fail("bad escape");
        }
      } else {
        out += c;
      }
    }
    return out;
  }

  JsonPtr parse_array() {
    expect('[');
    auto v = make(JsonValue::Kind::kArray);
    skip_ws();
    if (peek() == ']') { ++pos_; return v; }
    while (true) {
      skip_ws();
      v->arr.push_back(parse_value());
      skip_ws();
      if (pos_ < text_.size() && text_[pos_] == ',') { ++pos_; continue; }
      expect(']');
      break;
    }
    return v;
  }

  JsonPtr parse_object() {
    expect('{');
    auto v = make(JsonValue::Kind::kObject);
    skip_ws();
    if (peek() == '}') { ++pos_; return v; }
    while (true) {
      skip_ws();
      std::string key = parse_string();
      skip_ws();
      expect(':');
      skip_ws();
      v->members.emplace_back(std::move(key), parse_value());
      skip_ws();
      if (pos_ < text_.size() && text_[pos_] == ',') { ++pos_; continue; }
      expect('}');
      break;
    }
    return v;
  }

  std::string_view text_;
  size_t pos_ = 0;
};

JsonPtr parse_json(std::string_view text) {
  // Strip UTF-8 BOM (Node's package.json reader tolerates it).
  if (text.size() >= 3 && static_cast<unsigned char>(text[0]) == 0xEF &&
      static_cast<unsigned char>(text[1]) == 0xBB &&
      static_cast<unsigned char>(text[2]) == 0xBF) {
    text = text.substr(3);
  }
  return JsonParser(text).parse();
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

bool file_exists(const std::string& path) {
  std::error_code ec;
  return fs::is_regular_file(path, ec);
}

bool dir_exists(const std::string& path) {
  std::error_code ec;
  return fs::is_directory(path, ec);
}

std::optional<std::string> read_file(const std::string& path) {
  if (!file_exists(path)) return std::nullopt;
  std::ifstream in(path, std::ios::binary);
  if (!in) return std::nullopt;
  std::ostringstream ss;
  ss << in.rdbuf();
  return ss.str();
}

std::optional<std::string> read_package_json_or_throw(const std::string& path) {
  if (!file_exists(path)) return std::nullopt;
  std::ifstream in(path, std::ios::binary);
  if (!in) {
    throw ResolverError("ERR_INVALID_PACKAGE_CONFIG",
                        "Cannot read package config " + path);
  }
  std::ostringstream ss;
  ss << in.rdbuf();
  return ss.str();
}

// ---------------------------------------------------------------------------
// Built-in module registry
// ---------------------------------------------------------------------------

std::set<std::string>& builtin_set() {
  static std::set<std::string> set = {
      // Tier 1
      "assert", "assert/strict", "buffer", "console", "constants",
      "events", "module", "os", "path", "path/posix", "path/win32",
      "process", "string_decoder", "timers", "url", "util", "util/types",
      // Tier 2
      "fs", "fs/promises", "stream", "stream/iter", "stream/promises", "stream/web",
      "diagnostics_channel", "querystring", "v8", "zlib", "zlib/iter",
      // internal/* (hidden from user code; registered with the prefix)
      "internal/errors", "internal/buffer", "internal/process",
      "internal/validators", "internal/util", "internal/modules/cjs/loader",
      "internal/modules/esm/utils", "internal/source_map",
  };
  return set;
}

void set_builtin_modules(std::vector<std::string> ids) {
  auto& set = builtin_set();
  set.clear();
  for (auto& id : ids) set.insert(std::move(id));
}

bool is_builtin_module(std::string_view specifier) {
  const auto& set = builtin_set();
  const bool has_prefix = specifier.rfind("node:", 0) == 0;
  std::string name(has_prefix ? specifier.substr(5) : specifier);
  if (!has_prefix && (name == "test" || name == "test/reporters")) {
    return false;
  }
  return set.count(name) != 0;
}

std::string normalize_builtin_specifier(std::string_view specifier) {
  if (!is_builtin_module(specifier)) return {};
  std::string name(specifier);
  if (name.rfind("node:", 0) == 0) {
    return name;
  }
  return "node:" + name;
}

// ---------------------------------------------------------------------------
// URL helpers (WHATWG-flavored, file: focused).
// ---------------------------------------------------------------------------

bool starts_with(std::string_view s, std::string_view prefix) {
  return s.size() >= prefix.size() && s.compare(0, prefix.size(), prefix) == 0;
}

bool is_hex2(const char* p) {
  auto hex = [](char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
           (c >= 'A' && c <= 'F');
  };
  return hex(p[0]) && hex(p[1]);
}

int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return c - 'A' + 10;
}

std::string percent_decode(std::string_view in) {
  std::string out;
  out.reserve(in.size());
  for (size_t i = 0; i < in.size(); ++i) {
    if (in[i] == '%' && i + 2 < in.size() && is_hex2(in.data() + i + 1)) {
      out += static_cast<char>(hex_val(in[i + 1]) * 16 + hex_val(in[i + 2]));
      i += 2;
    } else {
      out += in[i];
    }
  }
  return out;
}

std::string percent_encode_path(std::string_view in) {
  static const char* kHex = "0123456789ABCDEF";
  std::string out;
  out.reserve(in.size());
  for (unsigned char c : in) {
    bool safe = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                (c >= '0' && c <= '9') || c == '-' || c == '.' || c == '_' ||
                c == '~' || c == '/' || c == '@' || c == '!' || c == '$' ||
                c == '&' || c == '\'' || c == '(' || c == ')' || c == '*' ||
                c == '+' || c == ',' || c == ';' || c == '=';
    if (safe) {
      out += static_cast<char>(c);
    } else {
      out += '%';
      out += kHex[c >> 4];
      out += kHex[c & 0xF];
    }
  }
  return out;
}

bool url_has_scheme(std::string_view url) {
  size_t i = 0;
  if (i >= url.size() ||
      !((url[i] >= 'a' && url[i] <= 'z') || (url[i] >= 'A' && url[i] <= 'Z'))) {
    return false;
  }
  ++i;
  while (i < url.size()) {
    char c = url[i];
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
        (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.') {
      ++i;
      continue;
    }
    return c == ':';
  }
  return false;
}

std::string to_lower_ascii(std::string_view s) {
  std::string out;
  out.reserve(s.size());
  for (char c : s) {
    out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  }
  return out;
}

std::string path_to_file_url(std::string_view path) {
  std::string abs(path);
  if (!path_is_absolute(abs)) abs = "/" + abs;
  return "file://" + percent_encode_path(abs);
}

std::string file_url_to_path(std::string_view url) {
  if (url.size() < 7) {
    throw ResolverError("ERR_INVALID_URL",
                        "Invalid URL: " + std::string(url));
  }
  std::string lower = to_lower_ascii(url);
  if (!starts_with(lower, "file://")) {
    throw ResolverError("ERR_INVALID_URL",
                        "Only file: URLs are supported, got: " + std::string(url));
  }
  std::string rest(url.substr(7));
  size_t slash = rest.find('/');
  std::string host = slash == std::string::npos ? rest : rest.substr(0, slash);
  std::string path = slash == std::string::npos ? "/" : rest.substr(slash);
  if (!host.empty() && to_lower_ascii(host) != "localhost") {
    throw ResolverError("ERR_INVALID_FILE_URL_HOST",
                        "File URL host must be \"localhost\" or empty, got " +
                            host);
  }
  // Strip query/hash for filesystem mapping.
  size_t q = path.find_first_of("?#");
  if (q != std::string::npos) path = path.substr(0, q);
  return percent_decode(path);
}

std::string url_resolve(std::string_view base_url, std::string_view specifier) {
  if (url_has_scheme(specifier)) return std::string(specifier);
  std::string base = to_lower_ascii(base_url).substr(0, 7);
  if (base != "file://") {
    throw ResolverError("ERR_UNSUPPORTED_ESM_URL_SCHEME",
                        "Only file and data URLs are supported by the default "
                        "ESM resolver; received " +
                            std::string(base_url));
  }
  std::string base_path = file_url_to_path(base_url);
  std::string spec(specifier);
  std::string result;
  if (starts_with(spec, "/")) {
    result = spec;
  } else if (starts_with(spec, "./") || spec == "." ) {
    result = path_join(path_dirname(base_path), spec.substr(2));
  } else if (starts_with(spec, "../") || spec == "..") {
    result = path_join(path_dirname(base_path), spec);
  } else {
    // Bare specifier against a file: base — treat as relative subpath.
    result = path_join(path_dirname(base_path), spec);
  }
  return path_to_file_url(path_normalize(result));
}

// ---------------------------------------------------------------------------
// POSIX path helpers
// ---------------------------------------------------------------------------

bool path_is_absolute(std::string_view path) {
  return !path.empty() && path[0] == '/';
}

std::string path_normalize(std::string_view path) {
  bool absolute = path_is_absolute(path);
  bool trailing = !path.empty() &&
      (path.back() == '/' || path == "." || path == ".." ||
       (path.size() >= 2 && path.compare(path.size() - 2, 2, "/.") == 0) ||
       (path.size() >= 3 && path.compare(path.size() - 3, 3, "/..") == 0));
  std::vector<std::string> stack;
  size_t i = 0;
  while (i < path.size()) {
    // Skip leading slashes.
    if (path[i] == '/') { ++i; continue; }
    size_t j = path.find('/', i);
    if (j == std::string_view::npos) j = path.size();
    std::string_view seg = path.substr(i, j - i);
    if (seg == "." || seg.empty()) {
      // drop
    } else if (seg == "..") {
      if (!stack.empty() && stack.back() != "..") stack.pop_back();
      else if (!absolute) stack.emplace_back("..");
    } else {
      stack.emplace_back(seg);
    }
    i = j;
  }
  std::string out;
  for (size_t k = 0; k < stack.size(); ++k) {
    if (k) out += '/';
    out += stack[k];
  }
  if (absolute) {
    if (out.empty()) out = "/";
    if (out[0] != '/') out = "/" + out;
  }
  if (trailing && out != "/" && !out.empty()) out += '/';
  return out.empty() ? (absolute ? "/" : ".") : out;
}

std::string path_join(std::string_view base, std::string_view segment) {
  if (path_is_absolute(segment)) return std::string(segment);
  std::string out(base);
  if (!out.empty() && out.back() != '/') out += '/';
  out += segment;
  return out;
}

std::string path_dirname(std::string_view path) {
  size_t slash = path.find_last_of('/');
  if (slash == std::string_view::npos) return ".";
  if (slash == 0) return "/";
  return std::string(path.substr(0, slash));
}

// ---------------------------------------------------------------------------
// package.json parsing / caching
// ---------------------------------------------------------------------------

std::shared_ptr<const PackageJsonConfig> parse_package_json(
    const std::string& file_url, std::string_view text) {
  auto config = std::make_shared<PackageJsonConfig>();
  config->id = file_url;
  JsonPtr root;
  try {
    root = parse_json(text);
  } catch (const std::exception& e) {
    throw ResolverError(
        "ERR_INVALID_PACKAGE_CONFIG",
        std::string("Invalid package config ") + file_url +
            " (while applying " + file_url + "): " + e.what());
  }
  if (!root->is_object()) {
    throw ResolverError("ERR_INVALID_PACKAGE_CONFIG",
                        "Invalid package config " + file_url +
                            ", expecting JSON object");
  }
  if (const JsonValue* main = root->find("main"); main && main->is_string()) {
    config->main = main->str;
  }
  if (const JsonValue* type = root->find("type"); type && type->is_string()) {
    if (type->str == "commonjs" || type->str == "module") {
      config->type = type->str;
    } else {
      throw ResolverError(
          "ERR_INVALID_PACKAGE_CONFIG",
          "\"type\" in " + file_url +
              " must be a valid module type (\"module\" or \"commonjs\")");
    }
  }
  if (const JsonValue* exports = root->find("exports"); exports) {
    config->has_exports = true;
    config->exports = std::shared_ptr<JsonValue>(std::shared_ptr<JsonValue>{},
                                                 const_cast<JsonValue*>(exports));
    // Keep the tree alive via the root.
    auto keep = root;
    config->exports = std::shared_ptr<JsonValue>(keep, const_cast<JsonValue*>(exports));
  }
  if (const JsonValue* imports = root->find("imports"); imports) {
    config->has_imports = true;
    config->imports = std::shared_ptr<JsonValue>(root, const_cast<JsonValue*>(imports));
  }
  return config;
}

// ---------------------------------------------------------------------------
// Resolver::Impl
// ---------------------------------------------------------------------------

struct Resolver::Impl {
  // file:// URL of package.json -> parsed config (nullptr value = "none").
  std::unordered_map<std::string, std::shared_ptr<const PackageJsonConfig>>
      pkg_cache;
  // Directory path -> its package.json config (nullptr = none) to avoid
  // re-walking on every resolution.
  std::unordered_map<std::string, std::shared_ptr<const PackageJsonConfig>>
      dir_pkg_cache;

  struct PackageMapEntry {
    std::string key;
    std::string dir;
    std::unordered_map<std::string, std::string> deps;
  };
  bool has_package_map = false;
  std::vector<PackageMapEntry> package_map_entries;
  std::unordered_map<std::string, size_t> package_map_by_key;

  std::shared_ptr<const PackageJsonConfig> package_json_for_dir(
      const std::string& dir) {
    auto it = dir_pkg_cache.find(dir);
    if (it != dir_pkg_cache.end()) return it->second;
    std::string pj = dir + "/package.json";
    auto text = read_package_json_or_throw(pj);
    std::shared_ptr<const PackageJsonConfig> config;
    if (text) {
      config = parse_package_json(path_to_file_url(pj), *text);
    }
    dir_pkg_cache.emplace(dir, config);
    return config;
  }

  // Walks up the directory tree from a filesystem path to find the nearest
  // package.json.
  std::shared_ptr<const PackageJsonConfig> package_json_for_path(
      const std::string& path) {
    std::string dir = path_dirname(path);
    while (true) {
      if (dir == "node_modules" ||
          (dir.size() >= 13 && dir.compare(dir.size() - 13, 13, "/node_modules") == 0)) {
        break;
      }
      auto config = package_json_for_dir(dir);
      if (config) return config;
      std::string parent = path_dirname(dir);
      if (parent == dir) break;
      dir = parent;
    }
    return nullptr;
  }
};

Resolver::Resolver() : impl_(std::make_unique<Impl>()) {}
Resolver::~Resolver() = default;

std::shared_ptr<const PackageJsonConfig> Resolver::get_package_json_config(
    const std::string& url) {
  auto it = impl_->pkg_cache.find(url);
  if (it != impl_->pkg_cache.end()) return it->second;
  std::string path;
  try {
    path = file_url_to_path(url);
  } catch (const ResolverError&) {
    return nullptr;
  }
  auto config = impl_->package_json_for_path(path);
  impl_->pkg_cache.emplace(url, config);
  return config;
}

void Resolver::clear_cache() {
  impl_->pkg_cache.clear();
  impl_->dir_pkg_cache.clear();
}

void Resolver::set_package_map(const std::string& map_path) {
  std::error_code ec;
  fs::path abs_map = fs::weakly_canonical(fs::absolute(fs::path(map_path), ec), ec);
  std::string resolved_map = ec ? map_path : abs_map.string();
  std::ifstream ifs(resolved_map, std::ios::binary);
  if (!ifs) {
    throw ResolverError("ERR_PACKAGE_MAP_INVALID", "Cannot read package map file: " + map_path);
  }
  std::ostringstream ss;
  ss << ifs.rdbuf();
  std::string content = ss.str();

  JsonPtr root;
  try {
    root = parse_json(content);
  } catch (const ResolverError& e) {
    throw ResolverError("ERR_PACKAGE_MAP_INVALID", std::string("Invalid package map JSON: ") + e.what());
  }
  if (!root || !root->is_object()) {
    throw ResolverError("ERR_PACKAGE_MAP_INVALID", "Package map root must be an object");
  }
  const JsonValue* packages = root->find("packages");
  if (!packages || !packages->is_object()) {
    throw ResolverError("ERR_PACKAGE_MAP_INVALID", "Package map missing 'packages' object");
  }

  std::string map_dir = path_dirname(resolved_map);
  impl_->package_map_entries.clear();
  impl_->package_map_by_key.clear();
  std::unordered_map<std::string, std::string> seen_dirs;

  for (const auto& [pkg_key, pkg_val] : packages->members) {
    if (!pkg_val || !pkg_val->is_object()) {
      throw ResolverError("ERR_PACKAGE_MAP_INVALID", "Package map entry '" + pkg_key + "' must be an object");
    }
    const JsonValue* url_val = pkg_val->find("url");
    if (!url_val || !url_val->is_string()) {
      throw ResolverError("ERR_PACKAGE_MAP_INVALID", "Package map entry '" + pkg_key + "' missing string 'url'");
    }
    const std::string& url_str = url_val->str;
    std::string raw_dir;
    size_t scheme_pos = url_str.find("://");
    if (scheme_pos != std::string::npos) {
      if (url_str.rfind("file://", 0) != 0) {
        throw ResolverError("ERR_PACKAGE_MAP_INVALID",
                            "Package map entry '" + pkg_key + "' has unsupported URL scheme: " + url_str);
      }
      raw_dir = file_url_to_path(url_str);
    } else {
      raw_dir = path_normalize(path_join(map_dir, url_str));
    }
    fs::path cp = fs::weakly_canonical(fs::path(raw_dir), ec);
    std::string canon_dir = ec ? path_normalize(raw_dir) : cp.string();
    if (canon_dir.size() > 1 && canon_dir.back() == '/') canon_dir.pop_back();

    auto dup_it = seen_dirs.find(canon_dir);
    if (dup_it != seen_dirs.end()) {
      throw ResolverError("ERR_PACKAGE_MAP_INVALID",
                          "Duplicate package URL '" + canon_dir + "' for '" + dup_it->second + "' and '" + pkg_key + "'");
    }
    seen_dirs.emplace(canon_dir, pkg_key);

    Resolver::Impl::PackageMapEntry entry;
    entry.key = pkg_key;
    entry.dir = std::move(canon_dir);
    const JsonValue* deps_val = pkg_val->find("dependencies");
    if (deps_val) {
      if (!deps_val->is_object()) {
        throw ResolverError("ERR_PACKAGE_MAP_INVALID", "Package map dependencies for '" + pkg_key + "' must be an object");
      }
      for (const auto& [dk, dv] : deps_val->members) {
        if (!dv || !dv->is_string()) {
          throw ResolverError("ERR_PACKAGE_MAP_INVALID", "Package map dependency '" + dk + "' must be a string");
        }
        entry.deps.emplace(dk, dv->str);
      }
    }
    size_t idx = impl_->package_map_entries.size();
    impl_->package_map_by_key.emplace(pkg_key, idx);
    impl_->package_map_entries.push_back(std::move(entry));
  }
  impl_->has_package_map = true;
}

// ---------------------------------------------------------------------------
// Condition matching for exports/imports conditional objects.
// ---------------------------------------------------------------------------

bool conditions_match(const JsonValue& target,
                      const std::vector<std::string>& conditions) {
  // Node's default conditions are checked in priority order: earlier entries
  // in the object's key order win. "default" is added implicitly last.
  for (const auto& [key, value] : target.members) {
    bool hit = key == "default";
    if (!hit) {
      for (const auto& c : conditions) {
        if (key == c) { hit = true; break; }
      }
    }
    if (hit) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// PACKAGE_EXPORTS_RESOLVE / PACKAGE_TARGET_RESOLVE / PACKAGE_IMPORTS_RESOLVE
// ---------------------------------------------------------------------------

namespace {

// Validates that a "./x" style target contains no '..' segments (when
// disallowing parent traversal) and no malformed percent encodings
// (Node: ERR_INVALID_MODULE_SPECIFIER). Imports pass allow_parent=true.
void validate_target(std::string_view target, bool allow_parent = false) {
  size_t start = 0;
  bool first_segment = true;
  while (start < target.size()) {
    size_t slash = target.find('/', start);
    if (slash == std::string_view::npos) slash = target.size();
    std::string_view seg = target.substr(start, slash - start);
    if (seg == ".." && !allow_parent) {
      throw ResolverError(
          "ERR_INVALID_MODULE_SPECIFIER",
          "Invalid module \"" + std::string(target) +
              "\" is outside the package. Requested by the package's \"exports\" "
              "field");
    }
    // Reject raw percent signs that form invalid escapes.
    for (size_t i = 0; i < seg.size(); ++i) {
      if (seg[i] == '%' && !(i + 2 < seg.size() && is_hex2(seg.data() + i + 1))) {
        throw ResolverError("ERR_INVALID_MODULE_SPECIFIER",
                            "Invalid module \"" + std::string(target) +
                                "\" request is invalid module specifier "
                                "generated by subpath of the package");
      }
    }
    (void)first_segment;
    first_segment = false;
    start = slash + 1;
  }
}

// Substitution of '*' patterns (exports keys/targets) with the captured
// subpath segment.
std::string interpolate_pattern(std::string_view target, std::string_view sub) {
  std::string out;
  size_t star = target.find('*');
  if (star == std::string_view::npos) {
    out = target;
    out += sub;
    return out;
  }
  out.append(target.substr(0, star));
  out.append(sub);
  out.append(target.substr(star + 1));
  return out;
}

static const char* kCjsExtensions[] = {".js", ".json", ".node"};

class ResolverCore {
 public:
  ResolverCore(Resolver::Impl& impl, std::vector<std::string> conditions,
                bool require_mode)
      : impl_(impl), conditions_(std::move(conditions)),
        require_mode_(require_mode) {}

  // Entry: PACKAGE_RESOLVE(specifier, parent_url). Returns ResolveResult.
  ResolveResult package_resolve(std::string_view specifier,
                                const std::string& parent_url) {
    std::string parent_path;
    bool parent_is_file = true;
    try {
      parent_path = file_url_to_path(parent_url);
    } catch (const ResolverError&) {
      parent_is_file = false;
    }

    // "#imports"
    if (starts_with(specifier, "#")) {
      if (!parent_is_file) {
        throw ResolverError("ERR_UNSUPPORTED_DIR_IMPORT",
                            "Imports are not supported for non-file parent URLs");
      }
      return imports_resolve(std::string(specifier), parent_url);
    }

    // Relative / absolute-path specifiers -> file URL.
    std::string url;
    if (specifier == "." || specifier == "..") {
      url = url_resolve(parent_url, std::string(specifier) + "/");
    } else if (specifier == "./" || specifier == "../") {
      url = url_resolve(parent_url, std::string(specifier));
    } else if (starts_with(specifier, "./") || starts_with(specifier, "../") ||
               starts_with(specifier, "/")) {
      url = url_resolve(parent_url, specifier);
    } else if (url_has_scheme(specifier)) {
      return url_to_result(std::string(specifier));
    } else {
      // Bare specifier: LOAD_NODE_MODULES (ESM PACKAGE_RESOLVE).
      return bare_resolve(specifier, parent_path, parent_url, parent_is_file);
    }

    // file: URL exists?
    ResolveResult result = url_to_result(url);
    if (result.is_external) return result;
    std::string path = file_url_to_path(url);
    if (file_exists(path)) return result;
    if (dir_exists(path)) {
      // ESM: directory imports require an "exports" map.
      std::string pj = path + "/package.json";
      if (!file_exists(pj)) {
        throw ResolverError(
            "ERR_UNSUPPORTED_DIR_IMPORT",
            "Directory import '" + std::string(specifier) +
                "' is not supported resolving ES modules imported from " +
                parent_url);
      }
      auto config = parse_package_json(path_to_file_url(pj), *read_file(pj));
      if (!config->has_exports) {
        throw ResolverError(
            "ERR_UNSUPPORTED_DIR_IMPORT",
            "Directory import '" + std::string(specifier) +
                "' is not supported resolving ES modules imported from " +
                parent_url);
      }
      return exports_resolve(*config, ".", path);
    }
    ResolverError err("ERR_MODULE_NOT_FOUND",
                      "Cannot find module '" + std::string(specifier) +
                          "' imported from " + parent_url);
    err.set_url(url);
    throw err;
  }

  // CommonJS: resolve a request from a directory, returning an absolute path.
  std::string require_resolve(std::string_view request,
                              const std::string& parent_dir) {
    std::string req(request);

    // Builtins win in require() (Module._load checks builtinModules first).
    std::string builtin = normalize_builtin_specifier(req);
    if (!builtin.empty()) return builtin;

    if (starts_with(req, "#")) {
      auto parent_config = impl_.package_json_for_dir(parent_dir);
      if (!parent_config) {
        throw ResolverError("ERR_PACKAGE_IMPORT_NOT_DEFINED",
                            "Package import specifier \"" + req +
                                "\" is not defined importing from " + parent_dir);
      }
      std::string base_url = path_to_file_url(
          path_join(parent_dir, "noop.js"));
      ResolveResult r = imports_resolve(req, base_url);
      if (!r.filename.empty()) return r.filename;
      throw ResolverError("ERR_UNSUPPORTED_DIR_IMPORT",
                          "Imports target is not a file: " + req);
    }

    const bool dir_only =
        req == "." || req == ".." || (!req.empty() && req.back() == '/') ||
        (req.size() >= 2 && req.compare(req.size() - 2, 2, "/.") == 0) ||
        (req.size() >= 3 && req.compare(req.size() - 3, 3, "/..") == 0);
    std::string target;
    if (req == "." || req == ".." || starts_with(req, "./") ||
        starts_with(req, "../")) {
      target = path_normalize(path_join(parent_dir, req));
    } else if (starts_with(req, "/")) {
      target = path_normalize(req);
    } else {
      if (impl_.has_package_map) {
        std::error_code pm_ec;
        fs::path cp = fs::weakly_canonical(fs::path(parent_dir), pm_ec);
        std::string canon_parent = pm_ec ? path_normalize(parent_dir) : cp.string();
        if (canon_parent.size() > 1 && canon_parent.back() == '/') canon_parent.pop_back();

        const Resolver::Impl::PackageMapEntry* best = nullptr;
        size_t best_len = 0;
        for (const auto& entry : impl_.package_map_entries) {
          bool match = (canon_parent == entry.dir) ||
                       (canon_parent.size() > entry.dir.size() &&
                        canon_parent.compare(0, entry.dir.size(), entry.dir) == 0 &&
                        (entry.dir == "/" || canon_parent[entry.dir.size()] == '/'));
          if (match && entry.dir.size() >= best_len) {
            best = &entry;
            best_len = entry.dir.size();
          }
        }
        if (!best) {
          throw ResolverError(
              "ERR_PACKAGE_MAP_EXTERNAL_FILE",
              "Cannot resolve '" + req + "' from external file outside package map: " + parent_dir);
        }
        std::string name, subpath;
        split_package_spec(req, name, subpath);
        auto dep_it = best->deps.find(name);
        if (dep_it != best->deps.end()) {
          auto tgt_it = impl_.package_map_by_key.find(dep_it->second);
          if (tgt_it == impl_.package_map_by_key.end()) {
            throw ResolverError("ERR_MODULE_NOT_FOUND", "Cannot find module '" + req + "'");
          }
          const std::string& target_dir = impl_.package_map_entries[tgt_it->second].dir;
          if (subpath == ".") {
            if (file_exists(target_dir)) return target_dir;
          }
          ResolveResult r = resolve_from_package(
              *make_minimal_config(target_dir), subpath, target_dir,
              path_to_file_url(path_join(parent_dir, "noop.js")));
          return r.filename;
        }
      }
      return node_modules_resolve(req, parent_dir);
    }
    if (target.size() > 1 && target.back() == '/') {
      target.pop_back();
    }
    return load_node(target, dir_only, req);
  }

  ModuleFormat detect_format(const std::string& url, std::string_view referrer) {
    if (starts_with(to_lower_ascii(url), "node:")) return ModuleFormat::kBuiltins;
    std::string path;
    try {
      path = file_url_to_path(url);
    } catch (const ResolverError&) {
      return ModuleFormat::kUnknown;
    }
    return format_for_path(path,
                           impl_.package_json_for_path(path),
                           referrer);
  }

 private:
  static bool is_ext(std::string_view path, std::string_view ext) {
    return path.size() >= ext.size() &&
           path.compare(path.size() - ext.size(), ext.size(), ext) == 0;
  }

  ModuleFormat format_for_path(const std::string& path,
                               const std::shared_ptr<const PackageJsonConfig>&
                                   config,
                               std::string_view /*referrer*/) {
    if (is_ext(path, ".mjs")) return ModuleFormat::kModule;
    if (is_ext(path, ".cjs")) return ModuleFormat::kCommonJS;
    if (is_ext(path, ".json")) return ModuleFormat::kJson;
    if (is_ext(path, ".node")) return ModuleFormat::kAddons;
    if (is_ext(path, ".js")) {
      if (config && config->type == "module") return ModuleFormat::kModule;
      return ModuleFormat::kCommonJS;
    }
    return ModuleFormat::kUnknown;
  }

  ResolveResult url_to_result(const std::string& url) {
    ResolveResult result;
    result.url = url;
    std::string lower = to_lower_ascii(url);
    if (starts_with(lower, "file://")) {
      result.filename = file_url_to_path(url);
      std::string path = result.filename;
      std::string ext = path.substr(path.find_last_of('.') + 1);
      if (is_ext(path, ".mjs")) result.format = ModuleFormat::kModule;
      else if (is_ext(path, ".cjs")) result.format = ModuleFormat::kCommonJS;
      else if (is_ext(path, ".json")) result.format = ModuleFormat::kJson;
      else if (is_ext(path, ".node")) result.format = ModuleFormat::kAddons;
      else if (is_ext(path, ".js")) result.format = ModuleFormat::kCommonJS;
      else result.format = ModuleFormat::kUnknown;
    } else if (starts_with(lower, "node:")) {
      result.format = ModuleFormat::kBuiltins;
    } else if (starts_with(lower, "data:") || starts_with(lower, "http:") ||
               starts_with(lower, "https:")) {
      result.format = ModuleFormat::kRemote;
    } else {
      result.format = ModuleFormat::kUnknown;
    }
    return result;
  }

  // Splits "pkg/sub" (incl. scoped "@scope/pkg/sub") into name + "./sub".
  static void split_package_spec(std::string_view specifier,
                                 std::string& name, std::string& subpath) {
    size_t slash;
    if (starts_with(specifier, "@")) {
      size_t first = specifier.find('/');
      if (first == std::string_view::npos) {
        name = std::string(specifier);
        subpath = ".";
        return;
      }
      size_t second = specifier.find('/', first + 1);
      if (second == std::string_view::npos) {
        name = std::string(specifier);
        subpath = ".";
        return;
      }
      name = std::string(specifier.substr(0, second));
      subpath = std::string("./") + std::string(specifier.substr(second + 1));
    } else {
      slash = specifier.find('/');
      if (slash == std::string_view::npos) {
        name = std::string(specifier);
        subpath = ".";
        return;
      }
      name = std::string(specifier.substr(0, slash));
      subpath = std::string("./") + std::string(specifier.substr(slash + 1));
    }
  }

  // ------------------------------------------------------------------
  // Bare specifier resolution: walk node_modules directories upward.
  // ------------------------------------------------------------------
  ResolveResult bare_resolve(std::string_view specifier,
                             const std::string& parent_path,
                             const std::string& parent_url,
                             bool parent_is_file) {
    if (impl_.has_package_map && parent_is_file) {
      std::string parent_dir = path_dirname(parent_path);
      std::error_code pm_ec;
      fs::path cp = fs::weakly_canonical(fs::path(parent_dir), pm_ec);
      std::string canon_parent = pm_ec ? path_normalize(parent_dir) : cp.string();
      if (canon_parent.size() > 1 && canon_parent.back() == '/') canon_parent.pop_back();

      const Resolver::Impl::PackageMapEntry* best = nullptr;
      size_t best_len = 0;
      for (const auto& entry : impl_.package_map_entries) {
        bool match = (canon_parent == entry.dir) ||
                     (canon_parent.size() > entry.dir.size() &&
                      canon_parent.compare(0, entry.dir.size(), entry.dir) == 0 &&
                      (entry.dir == "/" || canon_parent[entry.dir.size()] == '/'));
        if (match && entry.dir.size() >= best_len) {
          best = &entry;
          best_len = entry.dir.size();
        }
      }
      if (!best) {
        throw ResolverError(
            "ERR_PACKAGE_MAP_EXTERNAL_FILE",
            "Cannot resolve '" + std::string(specifier) + "' from external file outside package map: " + parent_dir);
      }
      std::string name, subpath;
      split_package_spec(std::string(specifier), name, subpath);
      auto dep_it = best->deps.find(name);
      if (dep_it != best->deps.end()) {
        auto tgt_it = impl_.package_map_by_key.find(dep_it->second);
        if (tgt_it == impl_.package_map_by_key.end()) {
          throw ResolverError("ERR_MODULE_NOT_FOUND", "Cannot find package '" + name + "' imported from " + parent_url);
        }
        const std::string& target_dir = impl_.package_map_entries[tgt_it->second].dir;
        return resolve_from_package(
            *make_minimal_config(target_dir), subpath, target_dir, parent_url);
      }
    }
    std::string name, subpath;
    split_package_spec(specifier, name, subpath);

    // Self-reference: parent lives inside a package whose "name" matches the
    // requested specifier and which has an "exports" map.
    if (parent_is_file) {
      auto config = impl_.package_json_for_path(parent_path);
      if (config && !config->id.empty()) {
        std::string pkg_dir = path_dirname(file_url_to_path(config->id));
        std::string pkg_name = package_name_for_dir(pkg_dir);
        if (pkg_name == name) {
          // Node.js ERR_PACKAGE_PATH_NOT_EXPORTED semantics via exports.
          try {
            return exports_resolve(*config, subpath, pkg_dir);
          } catch (const ResolverError& e) {
            if (e.code() == "ERR_PACKAGE_PATH_NOT_EXPORTED") {
              throw ResolverError(
                  "ERR_PACKAGE_PATH_NOT_EXPORTED",
                  "Package subpath '" + subpath + "' is not defined by "
                  "\"exports\" in " + config->id);
            }
            throw;
          }
        }
      }
    }

    std::string dir = parent_is_file ? path_dirname(parent_path) : parent_path;
    while (true) {
      std::string pkg_dir = path_join(dir, "node_modules") + "/" + name;
      std::string pj_path = pkg_dir + "/package.json";
      auto text = read_package_json_or_throw(pj_path);
      // Node's PACKAGE_RESOLVE: the FIRST package directory found wins. Any
      // resolution failure inside it propagates (it does not fall through to
      // outer node_modules directories).
      if (text) {
        std::shared_ptr<const PackageJsonConfig> config;
        try {
          config = parse_package_json(path_to_file_url(pj_path), *text);
        } catch (const ResolverError& e) {
          if (e.code() == "ERR_INVALID_PACKAGE_CONFIG") {
            std::string ref_path = parent_is_file ? parent_path : dir;
            throw ResolverError(
                "ERR_INVALID_PACKAGE_CONFIG",
                "Invalid package config " + pj_path + " while importing \"" +
                    name + "\" from " + ref_path + ".");
          }
          throw;
        }
        std::string base_url = path_to_file_url(pkg_dir + "/noop.js");
        ResolveResult r =
            resolve_from_package(*config, subpath, pkg_dir, base_url);
        r.is_external = true;
        return r;
      }
      if (dir_exists(pkg_dir)) {
        // Directory in node_modules with no package.json: Node treats it as a
        // package whose implicit main is "index" (ESM: exact "index.js").
        std::string base_url = path_to_file_url(pkg_dir + "/noop.js");
        auto config = std::make_shared<PackageJsonConfig>();
        config->id = path_to_file_url(pj_path);
        ResolveResult r =
            resolve_from_package(*config, subpath, pkg_dir, base_url);
        r.is_external = true;
        return r;
      }
      std::string parent = path_dirname(dir);
      if (parent == dir) break;
      dir = parent;
    }

    ResolverError err("ERR_MODULE_NOT_FOUND",
                      "Cannot find package '" + name + "' imported from " +
                          parent_url);
    err.set_url("file://" + path_join(dir, "node_modules") + "/" + name + "/");
    throw err;
  }

  static std::string package_name_for_dir(const std::string& pkg_dir) {
    std::string pj = pkg_dir + "/package.json";
    auto text = read_package_json_or_throw(pj);
    if (!text) return {};
    // Lightweight: parse and read "name".
    try {
      JsonPtr root = parse_json(*text);
      if (const JsonValue* n = root->find("name"); n && n->is_string()) {
        return n->str;
      }
    } catch (...) {
    }
    return {};
  }

  // Resolves `subpath` ("." | "./x") inside a found package, honoring
  // "exports" (with require conditions when require_mode_) and falling back
  // to legacy main/extension probing for CJS.
  ResolveResult resolve_from_package(const PackageJsonConfig& config,
                                     const std::string& subpath,
                                     const std::string& pkg_dir,
                                     const std::string& base_url) {
    if (config.has_exports) {
      return exports_resolve(config, subpath, pkg_dir, base_url);
    }
    if (subpath == ".") {
      // Legacy main resolution.
      std::string main = config.main.empty() ? "index" : config.main;
      std::string main_path = path_normalize(path_join(pkg_dir, main));
      if (require_mode_) {
        std::string found = load_as_file(main_path);
        if (!found.empty()) {
          ResolveResult r = url_to_result(path_to_file_url(found));
          r.package_json_url = config.id;
          r.package_type = config.type;
          apply_format(r, found);
          return r;
        }
        std::string idx = load_as_directory(pkg_dir);
        if (!idx.empty()) {
          ResolveResult r = url_to_result(path_to_file_url(idx));
          r.package_json_url = config.id;
          r.package_type = config.type;
          apply_format(r, idx);
          return r;
        }
        ResolverError err("ERR_MODULE_NOT_FOUND",
                          "Cannot find " + config.main + " " + config.id +
                              ", imported from " + base_url);
        err.set_url(path_to_file_url(main_path));
        throw err;
      }
      // ESM legacy main: probe the exact path, then "main" + ".js", then
      // "index.js" (covers packages shipped without a package.json, whose
      // main field is implicitly "index").
      if (file_exists(main_path)) {
        ResolveResult r = url_to_result(path_to_file_url(main_path));
        r.package_json_url = config.id;
        r.package_type = config.type;
        apply_format(r, main_path);
        return r;
      }
      std::string with_js = main_path + ".js";
      if (file_exists(with_js)) {
        ResolveResult r = url_to_result(path_to_file_url(with_js));
        r.package_json_url = config.id;
        r.package_type = config.type;
        apply_format(r, with_js);
        return r;
      }
      if (config.main.empty()) {
        std::string index_js = path_normalize(path_join(pkg_dir, "index.js"));
        if (file_exists(index_js)) {
          ResolveResult r = url_to_result(path_to_file_url(index_js));
          r.package_json_url = config.id;
          r.package_type = config.type;
          apply_format(r, index_js);
          return r;
        }
      }
      ResolverError err("ERR_MODULE_NOT_FOUND",
                        "Cannot find " + (config.main.empty()
                                              ? std::string("./index.js")
                                              : config.main) +
                            " " + config.id + ", imported from " + base_url);
      err.set_url(path_to_file_url(main_path));
      throw err;
    }
    // Subpath (no "exports"): CJS probes extensions; ESM requires exact file.
    std::string target = path_normalize(path_join(pkg_dir, subpath.substr(2)));
    if (require_mode_) {
      std::string found = load_as_file(target);
      if (found.empty()) found = load_as_directory(target);
      if (!found.empty()) {
        ResolveResult r = url_to_result(path_to_file_url(found));
        r.package_json_url = config.id;
        r.package_type = config.type;
        apply_format(r, found);
        return r;
      }
    } else {
      if (file_exists(target)) {
        ResolveResult r = url_to_result(path_to_file_url(target));
        r.package_json_url = config.id;
        r.package_type = config.type;
        apply_format(r, target);
        return r;
      }
    }
    ResolverError err("ERR_MODULE_NOT_FOUND",
                      "Cannot find module " + target + " imported from " +
                          base_url);
    err.set_url(path_to_file_url(target));
    throw err;
  }

  static void apply_format(ResolveResult& r, const std::string& path) {
    if (is_ext(path, ".mjs")) r.format = ModuleFormat::kModule;
    else if (is_ext(path, ".cjs")) r.format = ModuleFormat::kCommonJS;
    else if (is_ext(path, ".json")) r.format = ModuleFormat::kJson;
    else if (is_ext(path, ".node")) r.format = ModuleFormat::kAddons;
    else if (is_ext(path, ".js")) r.format = ModuleFormat::kCommonJS;
  }

  // ------------------------------------------------------------------
  // exports
  // ------------------------------------------------------------------
  ResolveResult exports_resolve(const PackageJsonConfig& config,
                                const std::string& subpath,
                                const std::string& pkg_dir,
                                const std::string& base_url = {}) {
    std::string base = base_url.empty() ? path_to_file_url(pkg_dir + "/noop.js")
                                        : base_url;
    if (!config.exports) {
      ResolverError err("ERR_PACKAGE_PATH_NOT_EXPORTED",
                        "No \"exports\" is defined for " + config.id);
      err.set_url(base);
      throw err;
    }
    // Look up the subpath key: exact first, then longest-pattern match.
    // (lookup_subpath_key records the matching pattern key in match_key_.)
    const JsonValue* target = lookup_subpath_key(*config.exports, subpath);
    if (!target) {
      ResolverError err("ERR_PACKAGE_PATH_NOT_EXPORTED",
                        "Package subpath '" + subpath +
                            "' is not defined by \"exports\" in " + config.id);
      err.set_url(base);
      throw err;
    }
    bool pattern = !match_key_.empty();
    return target_resolve(config.id, pkg_dir, base, *target, subpath, pattern);
  }

  const JsonValue* lookup_subpath_key(const JsonValue& exports,
                                       const std::string& subpath) {
    // exports can be a string/array (shorthand for ".") at the top level.
    if (!exports.is_object()) return &exports;
    if (subpath == ".") {
      bool has_dot_key = false;
      for (const auto& [k, _] : exports.members) {
        if (!k.empty() && k[0] == '.') { has_dot_key = true; break; }
      }
      if (!has_dot_key) {
        match_key_.clear();
        return &exports;
      }
    }
    // "." key for subpath "."; "./x" exact key.
    if (const JsonValue* exact = exports.find(subpath)) {
      match_key_.clear();
      return exact;
    }
    return lookup_pattern_match(exports, subpath);
  }

  // Returns the value of the longest matching key pattern, recording the
  // matched key in match_key_ (used for '*' substitution in targets).
  const JsonValue* lookup_pattern_match(const JsonValue& exports,
                                        const std::string& subpath) {
    if (subpath == ".") return nullptr;
    const JsonValue* best = nullptr;
    size_t best_prefix = 0;
    for (const auto& [key, value] : exports.members) {
      size_t star = key.find('*');
      if (star == std::string::npos) continue;
      std::string prefix = key.substr(0, star);
      std::string suffix = key.substr(star + 1);
      if (subpath.size() < prefix.size() + suffix.size()) continue;
      if (!starts_with(subpath, prefix)) continue;
      if (!suffix.empty() &&
          subpath.compare(subpath.size() - suffix.size(), suffix.size(),
                         suffix) != 0) {
        continue;
      }
      if (prefix.size() >= best_prefix) {
        best_prefix = prefix.size();
        best = value.get();
        match_key_ = key;
      }
    }
    return best;
  }

  static std::string pattern_capture(const std::string& key,
                                     const std::string& subpath) {
    size_t star = key.find('*');
    std::string prefix = key.substr(0, star);
    std::string suffix = key.substr(star + 1);
    return subpath.substr(prefix.size(),
                          subpath.size() - prefix.size() - suffix.size());
  }

  // PACKAGE_TARGET_RESOLVE: returns a ResolveResult; throws
  // ERR_INVALID_PACKAGE_TARGET for structurally invalid targets; returns
  // nullopt-like via throwing "not found" when a condition simply misses.
  ResolveResult target_resolve(const std::string& pkg_json_url,
                               const std::string& pkg_dir,
                               const std::string& base_url,
                               const JsonValue& target,
                               const std::string& subpath,
                               bool pattern, bool allow_relative_up = false) {
    switch (target.kind) {
      case JsonValue::Kind::kNull:
      case JsonValue::Kind::kTrue:
      case JsonValue::Kind::kFalse:
      case JsonValue::Kind::kNumber: {
        ResolverError err("ERR_INVALID_PACKAGE_TARGET",
                          "Invalid \"exports\" target for '" +
                              (subpath == "." ? std::string(".") : subpath) +
                              "' defined in " + pkg_json_url +
                              " is not a valid target");
        err.set_url(base_url);
        throw err;
      }
      case JsonValue::Kind::kString: {
        std::string t = target.str;
        std::string resolved =
            pattern ? interpolate_pattern(t, pattern_capture(match_key_, subpath))
                    : t;
        // Node: targets must start with "./" (imports additionally allow
        // "../"). Anything else is ERR_INVALID_PACKAGE_TARGET.
        bool rel_ok = starts_with(resolved, "./") || resolved == "." ||
                      (allow_relative_up && starts_with(resolved, "../"));
        if (!rel_ok) {
          validate_resolved(resolved, pkg_json_url, base_url);
        }

        if (starts_with(resolved, "#")) {
          // Nested "#imports" from within exports (ESM-only interop).
          ResolveResult r = imports_resolve(resolved, base_url);
          r.package_json_url = pkg_json_url;
          return r;
        }
        if (rel_ok) {
          validate_target(resolved);
          std::string path = path_normalize(path_join(pkg_dir, resolved));
          if (require_mode_) {
            std::string found = load_as_file(path);
            if (found.empty()) found = load_as_directory(path);
            if (found.empty()) {
              ResolverError err("ERR_MODULE_NOT_FOUND",
                                "Cannot find module " + resolved + " in " +
                                    pkg_json_url + " imported from " + base_url);
              err.set_url(path_to_file_url(path));
              throw err;
            }
            ResolveResult r = url_to_result(path_to_file_url(found));
            r.package_json_url = pkg_json_url;
            apply_format(r, found);
            return r;
          }
          // ESM: target must be an existing file.
          if (file_exists(path)) {
            ResolveResult r = url_to_result(path_to_file_url(path));
            r.package_json_url = pkg_json_url;
            apply_format(r, path);
            return r;
          }
          ResolverError err("ERR_MODULE_NOT_FOUND",
                            "Cannot find module " + resolved + " in " +
                                pkg_json_url + " imported from " + base_url);
          err.set_url(path_to_file_url(path));
          throw err;
        }
        if (url_has_scheme(resolved)) {
          ResolveResult r = url_to_result(resolved);
          r.package_json_url = pkg_json_url;
          return r;
        }
        // Bare target: resolve through node_modules from the package dir.
        ResolveResult r = bare_resolve(resolved,
                                       path_join(pkg_dir, "noop.js"),
                                       base_url, true);
        r.package_json_url = pkg_json_url;
        return r;
      }
      case JsonValue::Kind::kArray: {
        // First valid target wins; remember the last error to rethrow.
        std::exception_ptr last;
        for (const auto& item : target.arr) {
          try {
            ResolveResult r = target_resolve(pkg_json_url, pkg_dir, base_url,
                                             *item, subpath, pattern,
                                             allow_relative_up);
            r.package_json_url = pkg_json_url;
            return r;
          } catch (const ResolverError& e) {
            if (e.code() == "ERR_INVALID_PACKAGE_TARGET") {
              last = std::current_exception();
              continue;
            }
            throw;  // Module-not-found / structural errors propagate.
          }
        }
        if (last) {
          try { std::rethrow_exception(last); }
          catch (const ResolverError&) {
            ResolverError err(
                "ERR_INVALID_PACKAGE_TARGET",
                "Invalid \"exports\" target for '" + subpath + "' in " +
                    pkg_json_url + ": no valid target in array");
            err.set_url(base_url);
            throw err;
          }
        }
        break;
      }
      case JsonValue::Kind::kObject: {
        // Condition keys are evaluated in declaration order; the first
        // matching condition's target wins.
        for (const auto& [key, value] : target.members) {
          bool hit = key == "default";
          if (!hit) {
            for (const auto& c : conditions_) {
              if (key == c) { hit = true; break; }
            }
          }
          if (!hit) continue;
          try {
            ResolveResult r = target_resolve(pkg_json_url, pkg_dir, base_url,
                                             *value, subpath, pattern,
                                             allow_relative_up);
            r.package_json_url = pkg_json_url;
            return r;
          } catch (const ResolverError& e) {
            // Condition present but target resolution failed structurally:
            // keep trying sibling conditions.
            if (e.code() == "ERR_MODULE_NOT_FOUND" ||
                e.code() == "ERR_INVALID_PACKAGE_TARGET") {
              continue;
            }
            throw;
          }
        }
        ResolverError err("ERR_PACKAGE_PATH_NOT_EXPORTED",
                          "Package subpath '" + subpath + "' is not defined by "
                          "\"exports\" in " + pkg_json_url);
        err.set_url(base_url);
        throw err;
      }
    }
    ResolverError err("ERR_INVALID_PACKAGE_TARGET",
                      "Invalid \"exports\" target in " + pkg_json_url);
    err.set_url(base_url);
    throw err;
  }

  void validate_resolved(const std::string& resolved,
                         const std::string& pkg_json_url,
                         const std::string& base_url) {
    // Node: an exports/imports string target that is not "./"-relative, not a
    // URL, not "#import", and not a bare specifier is ERR_INVALID_MODULE_SPECIFIER.
    if (!starts_with(resolved, "./")) {
      ResolverError err("ERR_INVALID_MODULE_SPECIFIER",
                        "Invalid module \"" + resolved + "\" is not exported "
                        "from " + pkg_json_url);
      err.set_url(base_url);
      throw err;
    }
  }

  // ------------------------------------------------------------------
  // imports ("#" specifiers)
  // ------------------------------------------------------------------
  ResolveResult imports_resolve(const std::string& specifier,
                                const std::string& parent_url) {
    std::string parent_path = file_url_to_path(parent_url);
    auto config = impl_.package_json_for_path(parent_path);
    if (!config || !config->has_imports) {
      ResolverError err("ERR_PACKAGE_IMPORT_NOT_DEFINED",
                        "Package import specifier \"" + specifier +
                            "\" is not defined importing from " + parent_url);
      err.set_url(path_to_file_url(parent_path));
      throw err;
    }
    std::string pkg_dir = path_dirname(file_url_to_path(config->id));
    std::string base_url = path_to_file_url(parent_path);

    const JsonValue* target = lookup_imports_key(*config->imports, specifier);
    if (!target) {
      ResolverError err("ERR_PACKAGE_IMPORT_NOT_DEFINED",
                        "Package import specifier \"" + specifier +
                            "\" is not defined importing from " + parent_url);
      err.set_url(base_url);
      throw err;
    }
    // lookup_imports_key records the matched pattern key (if any) in
    // match_key_; use it to capture the "*" substitution value.
    std::string capture;
    bool pattern = !match_key_.empty();
    if (pattern) capture = pattern_capture(match_key_, specifier);
    return imports_target_resolve(config->id, pkg_dir, base_url, *target,
                                  capture, pattern);
  }

  ResolveResult imports_target_resolve(const std::string& pkg_json_url,
                                       const std::string& pkg_dir,
                                       const std::string& base_url,
                                       const JsonValue& target,
                                       const std::string& capture,
                                       bool pattern) {
    switch (target.kind) {
      case JsonValue::Kind::kNull:
      case JsonValue::Kind::kTrue:
      case JsonValue::Kind::kFalse:
      case JsonValue::Kind::kNumber: {
        ResolverError err("ERR_INVALID_PACKAGE_TARGET",
                          "Invalid \"imports\" target in " + pkg_json_url);
        err.set_url(base_url);
        throw err;
      }
      case JsonValue::Kind::kString: {
        std::string resolved =
            pattern ? interpolate_pattern(target.str, capture) : target.str;
        if (starts_with(resolved, "#")) {
          // Recurse (cycle-safe via JS engine's module map; here depth-limited).
          if (++imports_depth_ > 32) {
            ResolverError err("ERR_INVALID_PACKAGE_TARGET",
                              "Maximum \"imports\" recursion depth exceeded");
            err.set_url(base_url);
            throw err;
          }
          ResolveResult r = imports_resolve(resolved, base_url);
          r.is_imports = true;
          return r;
        }
        // imports allow parent-relative ("../") targets.
        if (!(starts_with(resolved, "./") || resolved == "." ||
              starts_with(resolved, "../"))) {
          validate_resolved(resolved, pkg_json_url, base_url);
        }
        if (starts_with(resolved, "./") || resolved == "." ||
            starts_with(resolved, "../")) {
          validate_target(resolved, /*allow_parent=*/true);
          std::string path = path_normalize(path_join(pkg_dir, resolved));
          if (require_mode_) {
            std::string found = load_as_file(path);
            if (found.empty()) found = load_as_directory(path);
            if (found.empty()) {
              ResolverError err("ERR_MODULE_NOT_FOUND",
                                "Cannot find module " + resolved + " in " +
                                    pkg_json_url + " imported from " + base_url);
              err.set_url(path_to_file_url(path));
              throw err;
            }
            ResolveResult r = url_to_result(path_to_file_url(found));
            r.is_imports = true;
            r.package_json_url = pkg_json_url;
            apply_format(r, found);
            return r;
          }
          if (file_exists(path)) {
            ResolveResult r = url_to_result(path_to_file_url(path));
            r.is_imports = true;
            r.package_json_url = pkg_json_url;
            apply_format(r, path);
            return r;
          }
          ResolverError err("ERR_MODULE_NOT_FOUND",
                            "Cannot find module " + resolved + " in " +
                                pkg_json_url + " imported from " + base_url);
          err.set_url(path_to_file_url(path));
          throw err;
        }
        if (url_has_scheme(resolved)) {
          ResolveResult r = url_to_result(resolved);
          r.is_imports = true;
          r.package_json_url = pkg_json_url;
          return r;
        }
        ResolveResult r = bare_resolve(resolved,
                                       path_join(pkg_dir, "noop.js"),
                                       base_url, true);
        r.is_imports = true;
        r.package_json_url = pkg_json_url;
        return r;
      }
      case JsonValue::Kind::kArray: {
        std::exception_ptr last;
        for (const auto& item : target.arr) {
          try {
            ResolveResult r = imports_target_resolve(
                pkg_json_url, pkg_dir, base_url, *item, capture, pattern);
            r.is_imports = true;
            return r;
          } catch (const ResolverError& e) {
            if (e.code() == "ERR_INVALID_PACKAGE_TARGET") {
              last = std::current_exception();
              continue;
            }
            throw;
          }
        }
        if (last) std::rethrow_exception(last);
        break;
      }
      case JsonValue::Kind::kObject: {
        for (const auto& [key, value] : target.members) {
          bool hit = key == "default";
          if (!hit) {
            for (const auto& c : conditions_) {
              if (key == c) { hit = true; break; }
            }
          }
          if (!hit) continue;
          try {
            ResolveResult r = imports_target_resolve(
                pkg_json_url, pkg_dir, base_url, *value, capture, pattern);
            r.is_imports = true;
            r.package_json_url = pkg_json_url;
            return r;
          } catch (const ResolverError& e) {
            if (e.code() == "ERR_MODULE_NOT_FOUND" ||
                e.code() == "ERR_INVALID_PACKAGE_TARGET") {
              continue;
            }
            throw;
          }
        }
        ResolverError err("ERR_PACKAGE_IMPORT_NOT_DEFINED",
                          "Package import specifier is not defined by "
                          "\"imports\" in " + pkg_json_url);
        err.set_url(base_url);
        throw err;
      }
    }
    ResolverError err("ERR_INVALID_PACKAGE_TARGET",
                      "Invalid \"imports\" target in " + pkg_json_url);
    err.set_url(base_url);
    throw err;
  }

  const JsonValue* lookup_imports_key(const JsonValue& imports,
                                       const std::string& specifier) {
    // Exact key first, then longest "*"-pattern match (records match_key_).
    if (const JsonValue* exact = imports.find(specifier)) {
      match_key_.clear();
      return exact;
    }
    return lookup_pattern_match(imports, specifier);
  }

  // ------------------------------------------------------------------
  // CJS LOAD_AS_FILE / LOAD_AS_DIRECTORY / LOAD_NODE_MODULES
  // ------------------------------------------------------------------
  std::string load_as_file(const std::string& path) {
    if (const char* addon_root = std::getenv("CORK_NAPI_ADDON_ROOT");
        addon_root && *addon_root && path.find("/build/") != std::string::npos) {
      for (const char* suite : {"/test/js-native-api/", "/test/node-api/"}) {
        auto pos = path.find(suite);
        if (pos != std::string::npos) {
          std::string rem = path.substr(pos + 6);  // "js-native-api/..." or "node-api/..."
          std::string alt = std::string(addon_root) + "/" + rem;
          if (file_exists(alt)) return alt;
          for (const char* ext : kCjsExtensions) {
            std::string cand = alt + ext;
            if (file_exists(cand)) return cand;
          }
        }
      }
    }
    if (file_exists(path)) return path;
    for (const char* ext : kCjsExtensions) {
      std::string candidate = path + ext;
      if (file_exists(candidate)) return candidate;
    }
    return {};
  }

  std::string load_as_directory(const std::string& dir) {
    std::string clean_dir = (dir.size() > 1 && dir.back() == '/')
                                ? dir.substr(0, dir.size() - 1)
                                : dir;
    std::string dir_prefix = (clean_dir == "/") ? std::string() : clean_dir;
    std::string pj = dir_prefix + "/package.json";
    auto text = read_package_json_or_throw(pj);
    std::string invalid_main;
    if (text) {
      auto config = parse_package_json(path_to_file_url(pj), *text);
      if (config->has_exports) {
        // CJS require() honors "exports" too.
        try {
          ResolveResult r = resolve_from_package(*config, ".", dir,
                                                 path_to_file_url(dir + "/noop.js"));
          return r.filename;
        } catch (const ResolverError& e) {
          if (e.code() == "ERR_PACKAGE_PATH_NOT_EXPORTED") throw;
        }
      }
      std::string main = config->main.empty() ? "index" : config->main;
      std::string main_path = path_normalize(path_join(dir, main));
      std::string found = load_as_file(main_path);
      if (!found.empty()) return found;
      if (dir_exists(main_path)) {
        std::string idx = load_as_directory(main_path);
        if (!idx.empty()) return idx;
      }
      if (!config->main.empty()) {
        invalid_main = config->main;
      }
    }
    for (const char* ext : kCjsExtensions) {
      std::string candidate = dir_prefix + "/index" + ext;
      if (file_exists(candidate)) {
        if (!invalid_main.empty()) {
          dep0128_warning_ = "Invalid 'main' field in '" + pj + "' of '" + invalid_main +
                             "'. Please either fix that or report it to the module author";
        }
        return candidate;
      }
    }
    if (!invalid_main.empty()) {
      std::string main_target = path_normalize(path_join(dir, invalid_main));
      ResolverError err("ERR_MODULE_NOT_FOUND",
                        "Cannot find module '" + main_target +
                            "'. Please verify that the package.json has a valid \"main\" entry");
      err.set_url(path_to_file_url(pj));
      throw err;
    }
    return {};
  }

  std::string load_node(const std::string& path, bool dir_only = false,
                        std::string_view orig_req = {}) {
    std::string clean = (path.size() > 1 && path.back() == '/')
                            ? path.substr(0, path.size() - 1)
                            : path;
    std::string found;
    if (!dir_only) {
      found = load_as_file(clean);
      if (!found.empty()) return found;
    }
    if (dir_exists(clean)) {
      found = load_as_directory(clean);
      if (!found.empty()) return found;
    }
    std::string disp = orig_req.empty() ? clean : std::string(orig_req);
    ResolverError err("ERR_MODULE_NOT_FOUND",
                      "Cannot find module '" + disp + "'");
    err.set_url(path_to_file_url(clean));
    throw err;
  }

  std::string node_modules_resolve(const std::string& request,
                                   const std::string& parent_dir) {
    std::string name, subpath;
    split_package_spec(request, name, subpath);

    std::string dir = parent_dir;
    std::string first_not_found;
    while (true) {
      bool is_nm_dir = (dir == "/node_modules") ||
                       (dir.size() > 13 &&
                        dir.compare(dir.size() - 13, 13, "/node_modules") == 0);
      if (!is_nm_dir) {
        std::string pkg_dir = path_join(dir, "node_modules") + "/" + name;
        if (subpath == ".") {
          if (file_exists(pkg_dir)) return pkg_dir;
          for (const char* ext : {".js", ".json", ".node"}) {
            std::string candidate = pkg_dir + ext;
            if (file_exists(candidate)) return candidate;
          }
        }
        if (dir_exists(pkg_dir) || file_exists(pkg_dir)) {
          try {
            ResolveResult r = resolve_from_package(
                *make_minimal_config(pkg_dir), subpath, pkg_dir,
                path_to_file_url(path_join(parent_dir, "noop.js")));
            return r.filename;
          } catch (const ResolverError& e) {
            if (first_not_found.empty()) first_not_found = e.what();
            if (e.code() == "ERR_PACKAGE_PATH_NOT_EXPORTED") throw;
            throw;  // CJS: first package dir found wins; deeper lookup continues
                    // below.
          }
        }
      }
      std::string parent = path_dirname(dir);
      if (parent == dir) break;
      dir = parent;
    }
    std::string msg = "Cannot find module '" + request + "'";
    if (!first_not_found.empty()) msg += " (from " + first_not_found + ")";
    ResolverError err("ERR_MODULE_NOT_FOUND", msg);
    err.set_url("file://" + path_join(parent_dir, "node_modules") + "/" + name);
    throw err;
  }

  static std::shared_ptr<const PackageJsonConfig> make_minimal_config(
      const std::string& pkg_dir) {
    std::string pj = pkg_dir + "/package.json";
    auto text = read_package_json_or_throw(pj);
    if (!text) {
      auto config = std::make_shared<PackageJsonConfig>();
      config->id = path_to_file_url(pj);
      return config;
    }
    return parse_package_json(path_to_file_url(pj), *text);
  }

  Resolver::Impl& impl_;
  std::vector<std::string> conditions_;
  bool require_mode_ = false;
  std::string dep0128_warning_;
 public:
  const std::string& dep0128_warning() const { return dep0128_warning_; }
 private:
  std::string match_key_;  // last matching exports/imports pattern key
  int imports_depth_ = 0;
};

}  // namespace

// ---------------------------------------------------------------------------
// Resolver public API
// ---------------------------------------------------------------------------

ResolveResult Resolver::resolve(std::string_view specifier,
                                std::string_view referrer_url,
                                const ResolveOptions& options) {
  if (starts_with(specifier, "node:")) {
    std::string normalized = normalize_builtin_specifier(specifier);
    if (normalized.empty()) {
      ResolverError err("ERR_UNKNOWN_BUILTIN_MODULE",
                        "No such built-in module: " + std::string(specifier));
      err.set_url(std::string(specifier));
      throw err;
    }
    ResolveResult result;
    result.url = normalized;
    result.format = ModuleFormat::kBuiltins;
    return result;
  }
  // Bare builtin specifier (e.g. "fs"): ESM checks the builtin list before
  // filesystem lookup, exactly like Node's ESM loader.
  if (!url_has_scheme(specifier) && !starts_with(specifier, ".") &&
      !starts_with(specifier, "/") && !starts_with(specifier, "#")) {
    std::string builtin = normalize_builtin_specifier(specifier);
    if (!builtin.empty()) {
      ResolveResult result;
      result.url = builtin;
      result.format = ModuleFormat::kBuiltins;
      return result;
    }
  }
  ResolverCore core(*impl_, options.conditions, options.require_mode);
  ResolveResult result = core.package_resolve(specifier, std::string(referrer_url));
  if (!result.filename.empty()) {
    auto config = get_package_json_config(result.url);
    if (config) {
      result.package_json_url = config->id;
      result.package_type = config->type;
      // ".cjs"/".mjs"/".json" formats are fixed by extension; only ".js" is
      // governed by the nearest package.json "type".
      if (result.format == ModuleFormat::kCommonJS &&
          (result.filename.size() >= 3 &&
           result.filename.compare(result.filename.size() - 3, 3, ".js") == 0) &&
          config->type == "module") {
        result.format = ModuleFormat::kModule;
      }
    }
  }
  return result;
}

std::string Resolver::require_resolve(std::string_view request,
                                      const std::string& parent_dir,
                                      const ResolveOptions& options,
                                      std::string* out_dep0128_warning) {
  std::vector<std::string> conditions =
      options.conditions.empty()
          ? std::vector<std::string>{"node", "require", "default"}
          : options.conditions;
  ResolverCore core(*impl_, conditions, true);
  std::string out = core.require_resolve(request, parent_dir);
  if (out_dep0128_warning) *out_dep0128_warning = core.dep0128_warning();
  return out;
}

ModuleFormat Resolver::detect_format_for_url(const std::string& url,
                                             std::string_view referrer_url) {
  ResolverCore core(*impl_, {}, false);
  ModuleFormat format = core.detect_format(url, referrer_url);
  // Only ".js" files are governed by the package.json "type" field; ".cjs"
  // is always CommonJS and ".mjs" is always ES module.
  if (format == ModuleFormat::kCommonJS) {
    std::string path;
    try {
      path = file_url_to_path(url);
    } catch (const ResolverError&) {
      return format;
    }
    if (path.size() >= 3 &&
        path.compare(path.size() - 3, 3, ".js") == 0) {
      auto config = get_package_json_config(url);
      if (config && config->type == "module") format = ModuleFormat::kModule;
    }
  }
  return format;
}

}  // namespace loader
}  // namespace cork

#endif  // CORK_ENABLE_RUST
