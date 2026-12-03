#ifndef CORK_RUST_H
#define CORK_RUST_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// ABI / smoke-test helpers
uint32_t cork_rust_abi_ptr_size(void);
uint32_t cork_rust_abi_is_x32(void);
uint64_t cork_rust_fnv1a64(const uint8_t* data, size_t len);

// Heap-allocated NUL-terminated string returned by Rust FFI; free with this.
void cork_rust_string_free(char* s);

// WebAssembly binary validator
int32_t cork_rust_wasm_validate(const uint8_t* bytes, size_t len,
                                char* err_buf, size_t err_buf_len);

// ---------------------------------------------------------------------------
// Module Resolver FFI
// ---------------------------------------------------------------------------

typedef struct CorkRustResolver CorkRustResolver;

typedef struct CorkRustResolverError {
  char* code;
  char* message;
  char* url;
} CorkRustResolverError;

typedef struct CorkRustResolveResult {
  char* url;
  char* filename;
  uint8_t format;
  char* package_json_url;
  char* package_type;
  uint8_t is_imports;
  uint8_t is_external;
} CorkRustResolveResult;

typedef struct CorkRustPackageJsonConfig {
  char* id;
  char* main;
  char* pkg_type;
  uint8_t has_exports;
  uint8_t has_imports;
} CorkRustPackageJsonConfig;

// Pure path / URL / builtin helpers
char* cork_rust_path_normalize(const char* path, size_t len);
char* cork_rust_path_join(const char* base, size_t base_len,
                          const char* seg, size_t seg_len);
char* cork_rust_path_dirname(const char* path, size_t len);
uint32_t cork_rust_path_is_absolute(const char* path, size_t len);

char* cork_rust_path_to_file_url(const char* path, size_t len);
int32_t cork_rust_file_url_to_path(const char* url, size_t len,
                                   char** out_path,
                                   CorkRustResolverError* out_err);
uint32_t cork_rust_url_has_scheme(const char* url, size_t len);
int32_t cork_rust_url_resolve(const char* base_url, size_t base_len,
                              const char* spec, size_t spec_len,
                              char** out_url,
                              CorkRustResolverError* out_err);

void cork_rust_set_builtin_modules(const char* const* ids,
                                   const size_t* lens,
                                   size_t count);
uint32_t cork_rust_is_builtin_module(const char* spec, size_t len);
char* cork_rust_normalize_builtin_specifier(const char* spec, size_t len);

// Resolver lifecycle & methods
CorkRustResolver* cork_rust_resolver_new(void);
void cork_rust_resolver_free(CorkRustResolver* r);
void cork_rust_resolver_clear_cache(CorkRustResolver* r);

int32_t cork_rust_resolver_set_package_map(CorkRustResolver* r,
                                           const char* map_path,
                                           size_t map_path_len,
                                           CorkRustResolverError* out_err);

// Returns: 1 = found (out_pkg populated), 0 = not found, -1 = error (out_err populated)
int32_t cork_rust_resolver_get_package_json_config(
    CorkRustResolver* r,
    const char* url,
    size_t url_len,
    CorkRustPackageJsonConfig* out_pkg,
    CorkRustResolverError* out_err);

uint8_t cork_rust_resolver_detect_format_for_url(CorkRustResolver* r,
                                                 const char* url,
                                                 size_t url_len);

int32_t cork_rust_resolver_resolve(CorkRustResolver* r,
                                   const char* spec,
                                   size_t spec_len,
                                   const char* referrer,
                                   size_t referrer_len,
                                   const char* const* conditions,
                                   const size_t* cond_lens,
                                   size_t num_conditions,
                                   uint8_t require_mode,
                                   CorkRustResolveResult* out_res,
                                   CorkRustResolverError* out_err);

int32_t cork_rust_resolver_require_resolve(CorkRustResolver* r,
                                           const char* req,
                                           size_t req_len,
                                           const char* parent_dir,
                                           size_t parent_dir_len,
                                           const char* const* conditions,
                                           const size_t* cond_lens,
                                           size_t num_conditions,
                                           char** out_path,
                                           char** out_dep0128,
                                           CorkRustResolverError* out_err);

#ifdef __cplusplus
}
#endif

#endif  // CORK_RUST_H
