#ifndef SRC_NAPI_NODE_API_H_
#define SRC_NAPI_NODE_API_H_

// Cork — Node-specific N-API extensions (x32 ABI).
//
// Standard-conforming replacement for node_api.h: the module registration
// macros (NAPI_MODULE / NAPI_MODULE_INIT), `napi_module_register`, the
// uv_event_loop accessor, and the node_* helpers. Addons compiled against
// upstream node_api.h load against this binary: NAPI_MODULE registers via a
// constructor that calls napi_module_register() during dlopen(); the cork
// dlopen path captures that registration and invokes the register function.

#include <js_native_api.h>
#include <node_api_types.h>

#include <uv.h>

NAPI_EXTERN_C_BEGIN

NAPI_EXTERN napi_status NAPI_CDECL napi_module_register(napi_module* mod);
NAPI_EXTERN napi_status NAPI_CDECL napi_get_uv_event_loop(
    napi_env env, uv_loop_t** loop);

// process.version / NODE_MODULE_VERSION for napi_get_node_version() users.
typedef struct {
  int major;
  int minor;
  int patch;
  const char* release;  // "22.11.0"
} napi_node_version;

NAPI_EXTERN napi_status NAPI_CDECL
napi_get_node_version(napi_env env, const napi_node_version** version);

NAPI_EXTERN napi_status NAPI_CDECL napi_add_async_cleanup_hook(
    napi_env env,
    napi_async_cleanup_hook hook,
    void* arg,
    napi_async_cleanup_hook_handle* remove_handle);
NAPI_EXTERN napi_status NAPI_CDECL napi_remove_async_cleanup_hook(
    napi_async_cleanup_hook_handle remove_handle);

NAPI_EXTERN napi_status NAPI_CDECL napi_async_init(
    napi_env env,
    napi_value async_resource,
    napi_value async_resource_name,
    napi_async_context* result);
NAPI_EXTERN napi_status NAPI_CDECL napi_async_destroy(
    napi_env env,
    napi_async_context async_context);
NAPI_EXTERN napi_status NAPI_CDECL node_api_get_module_file_name(
    node_api_basic_env env,
    const char** result);

// --- Module registration macros (ABI-identical to node_api.h) -------------

#if defined(__cplusplus)
#define NAPI_MODULE_EXPORT __attribute__((visibility("default")))
#else
#define NAPI_MODULE_EXPORT __attribute__((visibility("default")))
#endif

#define NAPI_MODULE_MODNAME_INIT()

// NAPI_MODULE_INIT() opens the N-API v1+ registration function.
#define NAPI_MODULE_INIT()                                                 \
  EXTERN_C_START                                                           \
  NAPI_MODULE_EXPORT int32_t node_api_module_get_api_version_v1(void) {    \
    return NAPI_VERSION;                                                   \
  }                                                                        \
  NAPI_MODULE_EXPORT napi_value                                            \
  napi_register_module_v1(napi_env env, napi_value exports);               \
  EXTERN_C_END                                                             \
  NAPI_MODULE_EXPORT napi_value                                            \
  napi_register_module_v1(napi_env env, napi_value exports)

#define NAPI_MODULE_END() EXTERN_C_END

// NAPI_MODULE(modname, regfunc) registers a legacy-style module via a
// constructor that runs during dlopen() and hands the napi_module to
// napi_module_register().
#define NAPI_MODULE(modname, regfunc)                                      \
  EXTERN_C_START                                                           \
  static napi_module _module = {                                           \
      NAPI_MODULE_VERSION,                                                 \
      0,                                                                   \
      __FILE__,                                                            \
      regfunc,                                                             \
      #modname,                                                            \
      NULL,                                                                \
      {0},                                                                 \
  };                                                                       \
  static void _register_##modname(void) __attribute__((constructor));      \
  static void _register_##modname(void) { napi_module_register(&_module); }\
  NAPI_MODULE_EXPORT napi_value                                            \
  napi_register_module_v1(napi_env env, napi_value exports) {              \
    return regfunc(env, exports);                                          \
  }                                                                        \
  EXTERN_C_END

// EXTERN_C wrappers used by NAPI_MODULE_INIT.
#ifdef __cplusplus
#define EXTERN_C_START extern "C" {
#define EXTERN_C_END }
#else
#define EXTERN_C_START
#define EXTERN_C_END
#endif

NAPI_EXTERN_C_END

#endif  // SRC_NAPI_NODE_API_H_
