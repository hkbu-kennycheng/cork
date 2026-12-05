// CorkVM ESM glue. Compiled only when CORK_ENABLE_JSC=ON.
//
// The JSC-facing module-loader hooks live on CorkGlobalObject; they call these
// thin helpers which own the Resolver / EsmLoaderCore interaction without
// exposing JSC types to the CorkVM header.

#if CORK_ENABLE_JSC

#include <string>

#include "engine/cork_vm.hpp"
#include "loader/esm_loader.hpp"
#include "loader/cjs_loader.hpp"
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/PropertyNameArray.h>
#include <algorithm>
#include <cctype>
#include <unordered_set>
#include "loader/resolver.hpp"

namespace cork {

bool CorkVM::EsmResolve(const std::string& specifier,
                        const std::string& referrer, std::string* url,
                        std::string* error) {
  loader::EsmLoader* esm = esm_loader();
  if (!esm) {
    if (error) *error = "ESM loader not initialised";
    return false;
  }
  try {
    loader::ResolveResult result = esm->core().Resolve(specifier, referrer);
    *url = result.url;
    return true;
  } catch (const loader::ResolverError& err) {
    if (error) {
      if (!err.code().empty()) *error = "[" + err.code() + "]\n" + err.what();
      else *error = err.what();
    }
    return false;
  }
}

bool CorkVM::EsmFetch(const std::string& url, std::string* source,
                      std::string* error, bool expect_json) {
  loader::EsmLoader* esm = esm_loader();
  loader::Resolver* res = resolver();
  if (!esm || !res) {
    if (error) *error = "ESM loader not initialised";
    return false;
  }
  try {
    loader::ResolveResult result;
    result.url = url;
    result.format = (url.rfind("node:", 0) == 0)
                        ? loader::ModuleFormat::kBuiltins
                        : (cjs_loader() && cjs_loader()->IsForcedEsm(url)
                               ? loader::ModuleFormat::kModule
                               : res->detect_format_for_url(url));
    loader::EsmSource fetched = esm->core().Fetch(result);
    if (fetched.format == loader::ModuleFormat::kJson && !expect_json) {
      if (error) *error = "[ERR_IMPORT_ATTRIBUTE_MISSING]\nModule \"" + url + "\" needs an import attribute of \"type: json\"";
      return false;
    }
    if (fetched.format != loader::ModuleFormat::kJson && expect_json) {
      if (error) *error = "[ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE]\nModule \"" + url + "\" is not of type \"json\"";
      return false;
    }
    if (result.format == loader::ModuleFormat::kBuiltins && cjs_loader() && global()) {
      JSC::JSGlobalObject* g = global();
      JSC::VM& v = g->vm();
      JSC::CatchScope scope = DECLARE_CATCH_SCOPE(v);
      JSC::JSValue exports = cjs_loader()->Require(g, url, "");
      if (scope.exception()) {
        (void)scope.tryClearException();
      } else if (exports.isObject()) {
        static const std::unordered_set<std::string> kReserved = {
          "default", "__esModule", "break", "case", "catch", "class", "const",
          "continue", "debugger", "delete", "do", "else", "enum", "export",
          "extends", "false", "finally", "for", "function", "if", "import",
          "in", "instanceof", "let", "new", "null", "return", "super", "switch",
          "this", "throw", "true", "try", "typeof", "var", "void", "while",
          "with", "yield", "await", "implements", "interface", "package",
          "private", "protected", "public", "static"
        };
        auto is_ident = [](const std::string& n) {
          if (n.empty() || kReserved.count(n)) return false;
          unsigned char c0 = static_cast<unsigned char>(n[0]);
          if (!(std::isalpha(c0) || c0 == '_' || c0 == '$')) return false;
          for (size_t i = 1; i < n.size(); ++i) {
            unsigned char c = static_cast<unsigned char>(n[i]);
            if (!(std::isalnum(c) || c == '_' || c == '$')) return false;
          }
          return true;
        };
        JSC::JSObject* obj = JSC::asObject(exports);
        JSC::PropertyNameArrayBuilder builder(v, JSC::PropertyNameMode::Strings, JSC::PrivateSymbolMode::Exclude);
        obj->getOwnPropertyNames(obj, g, builder, JSC::DontEnumPropertiesMode::Exclude);
        if (scope.exception()) {
          (void)scope.tryClearException();
        } else {
          std::vector<std::string> names;
          names.reserve(builder.size());
          for (const auto& id : builder) {
            std::string n = id.string().string().utf8().data();
            if (url == "node:fs" && (n == "F_OK" || n == "R_OK" || n == "W_OK" || n == "X_OK")) {
              continue;
            }
            if (is_ident(n)) names.push_back(std::move(n));
          }
          std::sort(names.begin(), names.end());
          names.erase(std::unique(names.begin(), names.end()), names.end());
          fetched.source = loader::BuildCjsEsmWrapper(url, names);
        }
      }
    }
    *source = std::move(fetched.source);
    return true;
  } catch (const loader::ResolverError& err) {
    if (error) {
      if (!err.code().empty()) *error = "[" + err.code() + "]\n" + err.what();
      else *error = err.what();
    }
    return false;
  }
}

void CorkVM::EsmImportMeta(const std::string& url, std::string* filename,
                           std::string* dirname) {
  loader::ImportMetaInfo info = loader::ComputeImportMeta(url);
  *filename = info.filename;
  *dirname = info.dirname;
}

}  // namespace cork

#endif  // CORK_ENABLE_JSC
