// CorkVM ESM glue. Compiled only when CORK_ENABLE_JSC=ON.
//
// The JSC-facing module-loader hooks live on CorkGlobalObject; they call these
// thin helpers which own the Resolver / EsmLoaderCore interaction without
// exposing JSC types to the CorkVM header.

#if CORK_ENABLE_JSC

#include <string>

#include "engine/cork_vm.hpp"
#include "loader/esm_loader.hpp"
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
    if (error) *error = err.what();
    return false;
  }
}

bool CorkVM::EsmFetch(const std::string& url, std::string* source,
                      std::string* error) {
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
                        : res->detect_format_for_url(url);
    loader::EsmSource fetched = esm->core().Fetch(result);
    *source = std::move(fetched.source);
    return true;
  } catch (const loader::ResolverError& err) {
    if (error) *error = err.what();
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
