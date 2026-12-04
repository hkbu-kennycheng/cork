// Cork — Unified Node.js-compatible module resolver.
// See resolver.hpp for scope. No JSC / libuv dependencies on purpose.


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

