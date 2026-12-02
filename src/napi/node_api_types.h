#ifndef SRC_NAPI_NODE_API_TYPES_H_
#define SRC_NAPI_NODE_API_TYPES_H_

// Cork — Node-specific N-API extensions, type definitions (x32 ABI).
// ABI-compatible with node_api_types.h from Node 18–24.

#include <js_native_api.h>

#define NAPI_MODULE_VERSION 109  // Node 20/22 NODE_MODULE_VERSION family

typedef struct napi_module {
  int nm_version;
  unsigned int nm_flags;
  const char* nm_filename;
  napi_value (*nm_register_func)(napi_env env, napi_value exports);
  const char* nm_modname;
  void* nm_priv;
  void* reserved[4];
} napi_module;

typedef struct napi_async_cleanup_hook_handle__* napi_async_cleanup_hook_handle;
typedef void (*napi_async_cleanup_hook)(napi_async_cleanup_hook_handle handle,
                                        void* data);

#endif  // SRC_NAPI_NODE_API_TYPES_H_
