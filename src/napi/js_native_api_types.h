#ifndef SRC_NAPI_JS_NATIVE_API_TYPES_H_
#define SRC_NAPI_JS_NATIVE_API_TYPES_H_

// Cork — N-API v8 type definitions (x32 ABI).
//
// This is a standard-conforming rewrite of Node's js_native_api_types.h: the
// opaque handle types, enums, and struct layouts that compiled addons rely
// on. It is C99/C11 compatible and ABI-identical to Node's header for every
// field the N-API v8 surface touches, so `.node` addons compiled against
// upstream Node headers keep working (napi_* signatures use size_t/int32_t/
// int64_t — the only integer widths that differ from x86_64 LP64 are `long`,
// which N-API never uses).
//
// x32 rule: no `long`/`unsigned long` anywhere (see scripts/check-no-long.py).

#include <stddef.h>
#define NAPI_AUTO_LENGTH SIZE_MAX  /* size_t */
#include <stdint.h>  /* int32_t, int64_t, uint32_t, uint64_t */
#ifndef __cplusplus
#include <stdbool.h>
typedef uint16_t char16_t;
#endif

#if !defined(_WIN32) && !defined(__APPLE__)
#define NAPI_VERSION 8
#endif

#if defined(__APPLE__) && TARGET_OS_IPHONE
#define NAPI_VERSION 8
#endif

#ifdef __cplusplus
#include <cstddef>
#include <cstdint>
#define NAPI_EXTERN extern "C" __attribute__((visibility("default")))
#else
#include <stddef.h>
#define NAPI_AUTO_LENGTH SIZE_MAX
#include <stdint.h>
#define NAPI_EXTERN extern __attribute__((visibility("default")))
#endif

#if defined(__cplusplus)
#define NAPI_EXTERN_C_BEGIN extern "C" {
#define NAPI_EXTERN_C_END }
#else
#define NAPI_EXTERN_C_BEGIN
#define NAPI_EXTERN_C_END
#endif

// Calling convention: N-API is C ABI on Linux. NAPI_CDECL is a no-op there.
#define NAPI_CDECL

typedef struct napi_env__* napi_env;
typedef napi_env node_api_nogc_env;
typedef napi_env node_api_basic_env;
typedef struct napi_value__* napi_value;
typedef struct napi_ref__* napi_ref;
typedef struct napi_handle_scope__* napi_handle_scope;
typedef struct napi_escapable_handle_scope__* napi_escapable_handle_scope;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_deferred__* napi_deferred;

typedef enum {
  napi_default = 0,
  napi_writable = 1 << 0,
  napi_enumerable = 1 << 1,
  napi_configurable = 1 << 2,

  // Used with napi_define_class to distinguish static properties (attributes)
  // from instance (prototype) properties.
  napi_static = 1 << 10,

#if NAPI_VERSION >= 8
  // Marks a method-style property (writable + configurable, not enumerable).
  napi_default_method = napi_writable | napi_configurable,
#endif
} napi_property_attributes;

typedef enum {
  /* ES6 added symbols and ES2015 typed arrays */
  napi_undefined,
  napi_null,
  napi_boolean,
  napi_number,
  napi_string,
  napi_symbol,
  napi_object,
  napi_function,
  napi_external,
  napi_bigint,
} napi_valuetype;

typedef enum {
  napi_int8_array = 0,
  napi_uint8_array = 1,
  napi_uint8_clamped_array = 2,
  napi_int16_array = 3,
  napi_uint16_array = 4,
  napi_int32_array = 5,
  napi_uint32_array = 6,
  napi_float32_array = 7,
  napi_float64_array = 8,
  napi_bigint64_array = 9,
  napi_biguint64_array = 10,
  napi_float16_array = 11,
} napi_typedarray_type;

typedef enum {
  napi_ok = 0,
  napi_invalid_arg,
  napi_object_expected,
  napi_string_expected,
  napi_name_expected,
  napi_function_expected,
  napi_number_expected,
  napi_boolean_expected,
  napi_array_expected,
  napi_generic_failure,
  napi_pending_exception,
  napi_cancelled,
  napi_escape_called_twice,
  napi_handle_scope_mismatch,
  napi_callback_scope_mismatch,
  napi_queue_full,
  napi_closing,
  napi_bigint_expected,
  napi_date_expected,
  napi_arraybuffer_expected,
  napi_detachable_arraybuffer_expected,
  napi_would_deadlock, /* unused */
  napi_no_external_buffers_allowed,
  napi_cannot_run_js,
} napi_status;
/* Note: when adding new types to this enum, do NOT insert them in the middle
 * — existing addons rely on the numeric values of napi_status. */

typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef void (*napi_finalize)(napi_env env,
                              void* finalize_data,
                              void* finalize_hint);
typedef napi_finalize node_api_nogc_finalize;
typedef napi_finalize node_api_basic_finalize;

// ABI-identical to Node's napi_property_descriptor: the second field is a
// napi_value `name` (the JS value for the key), NOT a utf16 pointer.
typedef struct {
  // One of utf8name or name should be nullptr.
  const char* utf8name;
  napi_value name;

  napi_callback method;
  napi_callback getter;
  napi_callback setter;
  napi_value value;

  napi_property_attributes attributes;
  void* data;
} napi_property_descriptor;

typedef struct {
  const char* error_message;
  void* engine_reserved;
  uint32_t engine_error_code;
  napi_status error_code;
} napi_extended_error_info;

// Async work / threadsafe functions (N-API v3+). ------------------------------

typedef struct napi_callback_scope__* napi_callback_scope;
typedef struct napi_async_context__* napi_async_context;
typedef struct napi_async_work__* napi_async_work;

#if NAPI_VERSION >= 3
typedef void (*napi_async_execute_callback)(napi_env env, void* data);
typedef void (*napi_async_complete_callback)(napi_env env,
                                             napi_status status,
                                             void* data);

typedef enum {
  napi_key_include_prototypes = 0,
  napi_key_all_properties = 0,
  napi_key_own_only = 1,
} napi_key_collection_mode;

typedef enum {
  napi_key_all_keys = 0,
  napi_key_writable = 1,
  napi_key_enumerable = 1 << 1,
  napi_key_configurable = 1 << 2,
  napi_key_skip_strings = 1 << 3,
  napi_key_skip_symbols = 1 << 4,
} napi_key_filter;

typedef enum {
  napi_key_keep_numbers,
  napi_key_numbers_to_strings,
} napi_key_conversion;
#endif  // NAPI_VERSION >= 3

#if NAPI_VERSION >= 4
typedef void (*napi_threadsafe_function_call_js)(napi_env env,
                                                  napi_value js_callback,
                                                  void* context,
                                                  void* data);

typedef void (*napi_threadsafe_function_finalizer_callback)(napi_env env,
                                                             void* finalize_data,
                                                             void* finalize_hint);

typedef struct napi_threadsafe_function__* napi_threadsafe_function;

typedef enum {
  napi_tsfn_release,
  napi_tsfn_abort,
} napi_threadsafe_function_release_mode;

typedef enum {
  napi_tsfn_nonblocking,
  napi_tsfn_blocking,
} napi_threadsafe_function_call_mode;
#endif  // NAPI_VERSION >= 4

#if NAPI_VERSION >= 8
typedef struct {
  uint64_t lower;
  uint64_t upper;
} napi_type_tag;
#endif  // NAPI_VERSION >= 8

#endif  // SRC_NAPI_JS_NATIVE_API_TYPES_H_
