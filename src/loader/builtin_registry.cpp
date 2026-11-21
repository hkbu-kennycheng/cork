// Cork — Built-in module registry implementation.
// See builtin_registry.hpp for scope.

#include "loader/builtin_registry.hpp"

#include <algorithm>
#include <mutex>

#include "loader/resolver.hpp"

#if __has_include("loader/generated/stdlib_data.hpp")
#include "loader/generated/stdlib_data.hpp"
#define CORK_HAS_STDLIB_TABLE 1
#endif

namespace cork {
namespace loader {

BuiltinRegistry& BuiltinRegistry::instance() {
  static BuiltinRegistry registry;
  return registry;
}

void BuiltinRegistry::RegisterEmbeddedModule(std::string id,
                                             std::string_view source,
                                             int32_t length) {
  embedded_[std::move(id)] = EmbeddedSource{source, length};
}

void BuiltinRegistry::LoadEmbeddedSources() {
  static std::once_flag once;
  std::call_once(once, [this]() {
    embedded_.clear();
#if defined(CORK_HAS_STDLIB_TABLE)
    std::vector<std::string> ids;
    ids.reserve(static_cast<size_t>(kEmbeddedStdlibCount));
    for (int32_t i = 0; i < kEmbeddedStdlibCount; ++i) {
      const EmbeddedModule& m = kEmbeddedStdlib[i];
      std::string id(m.id);
      embedded_.emplace(
          id, EmbeddedSource{
                  std::string_view(m.source, static_cast<size_t>(m.length)),
                  m.length});
      ids.push_back(std::move(id));
    }
    set_builtin_modules(std::move(ids));
#endif
  });
}

bool BuiltinRegistry::Lookup(const std::string& id,
                             EmbeddedSource* out) const {
  auto it = embedded_.find(id);
  if (it == embedded_.end()) return false;
  if (out) *out = it->second;
  return true;
}

bool BuiltinRegistry::Has(const std::string& id) const {
  return embedded_.count(id) != 0;
}

bool BuiltinRegistry::IsPublic(const std::string& id) const {
  return Has(id) && id.rfind("internal/", 0) != 0;
}

std::vector<std::string> BuiltinRegistry::PublicModuleIds() const {
  std::vector<std::string> ids;
  ids.reserve(embedded_.size());
  for (const auto& [id, source] : embedded_) {
    (void)source;
    if (id.rfind("internal/", 0) != 0) ids.push_back(id);
  }
  std::sort(ids.begin(), ids.end());
  return ids;
}

#if defined(CORK_HAS_JSC)
JSC::EncodedJSValue BuiltinRegistry::InternalBinding(JSC::JSGlobalObject* global,
                                                     std::string_view name) {
  auto it = bindings_.find(std::string(name));
  if (it == bindings_.end() || !it->second) {
    // Mirror Node's user-land internalBinding() behavior:
    //   throw new ERR_UNKNOWN_BUILTIN_MODULE(name)
    // The JSC build wires this to internal/errors.js via a JS-side shim.
    return JSC::JSValue::encode(JSC::jsUndefined());
  }
  return it->second(global, std::string(name));
}

void BuiltinRegistry::RegisterBinding(const std::string& name,
                                      BindingProvider provider) {
  bindings_[name] = std::move(provider);
}

void RegisterBuiltinBinding(const std::string& name,
                            BindingProvider provider) {
  BuiltinRegistry::instance().RegisterBinding(name, std::move(provider));
}
#endif  // CORK_HAS_JSC

bool BuiltinRegistry::HasBinding(const std::string& name) const {
#if defined(CORK_HAS_JSC)
  return bindings_.count(name) != 0;
#else
  (void)name;
  return false;
#endif
}

void BuiltinRegistry::ClearForTesting() {
  embedded_.clear();
#if defined(CORK_HAS_JSC)
  bindings_.clear();
#endif
}

}  // namespace loader
}  // namespace cork
