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

// ---------------------------------------------------------------------------
// WebAssembly Validator, Decoder & Interpreter FFI
// ---------------------------------------------------------------------------

int32_t cork_rust_wasm_validate(const uint8_t* bytes, size_t len,
                                char* err_buf, size_t err_buf_len);

typedef struct CorkRustWasmModule CorkRustWasmModule;
typedef struct CorkRustWasmInstance CorkRustWasmInstance;

typedef struct CorkRustWasmVal {
  uint8_t val_type;
  uint8_t _pad[7];
  uint64_t bits;
  uint64_t hi;
} CorkRustWasmVal;

typedef struct CorkRustWasmHostOps {
  void* ctx;
  uint8_t (*mem_data)(void* ctx, uint32_t mem_idx, uint8_t** out_ptr, size_t* out_len);
  uint32_t (*mem_pages)(void* ctx, uint32_t mem_idx);
  int32_t (*mem_grow)(void* ctx, uint32_t mem_idx, uint32_t delta);
  uint32_t (*table_size)(void* ctx, uint32_t tbl_idx);
  uint8_t (*table_get)(void* ctx, uint32_t tbl_idx, uint32_t elem_idx,
                       int32_t* out_ref, uint8_t* out_type);
  uint8_t (*table_set)(void* ctx, uint32_t tbl_idx, uint32_t elem_idx, int32_t val_ref);
  int32_t (*table_grow)(void* ctx, uint32_t tbl_idx, uint32_t delta, int32_t init_val);
  uint8_t (*global_get)(void* ctx, uint32_t glob_idx, CorkRustWasmVal* out_val);
  uint8_t (*global_set)(void* ctx, uint32_t glob_idx, CorkRustWasmVal val);
  uint8_t (*host_call)(void* ctx, uint32_t host_id,
                       const CorkRustWasmVal* args, size_t argc,
                       CorkRustWasmVal* out_results, size_t max_results,
                       size_t* out_resc, char* err_buf, size_t err_buf_len);
} CorkRustWasmHostOps;

typedef struct CorkRustWasmImportInfo {
  const char* module_ptr;
  size_t module_len;
  const char* name_ptr;
  size_t name_len;
  uint8_t kind;
  uint32_t type_idx;
  uint8_t elem_type;
  uint32_t limits_initial;
  uint32_t limits_maximum;
  uint8_t limits_has_max;
  uint8_t limits_shared;
  uint8_t global_type;
  uint8_t global_mutable;
} CorkRustWasmImportInfo;

typedef struct CorkRustWasmImportedFunc {
  uint8_t is_host;
  uint32_t type_idx;
  uint32_t body_idx;
  uint32_t host_id;
  const uint8_t* params;
  size_t num_params;
  const uint8_t* results;
  size_t num_results;
} CorkRustWasmImportedFunc;

typedef struct CorkRustWasmTrap {
  uint8_t trapped;
  char* message;
  uint32_t func_index;
  uint32_t bytecode_offset;
} CorkRustWasmTrap;

int32_t cork_rust_wasm_compile(const uint8_t* bytes, size_t len,
                               CorkRustWasmModule** out_mod,
                               char** out_err);
void cork_rust_wasm_module_free(CorkRustWasmModule* mod);

void cork_rust_wasm_module_counts(const CorkRustWasmModule* mod,
                                  uint32_t* out_types,
                                  uint32_t* out_imports,
                                  uint32_t* out_funcs,
                                  uint32_t* out_tables,
                                  uint32_t* out_memories,
                                  uint32_t* out_globals,
                                  uint32_t* out_exports,
                                  uint32_t* out_customs,
                                  int32_t* out_start_func,
                                  uint32_t* out_imp_funcs,
                                  uint32_t* out_imp_tables,
                                  uint32_t* out_imp_memories,
                                  uint32_t* out_imp_globals);

void cork_rust_wasm_module_get_type(const CorkRustWasmModule* mod, uint32_t idx,
                                    const uint8_t** out_params, size_t* out_nparams,
                                    const uint8_t** out_results, size_t* out_nresults);

void cork_rust_wasm_module_get_import(const CorkRustWasmModule* mod, uint32_t idx,
                                      CorkRustWasmImportInfo* out_imp);

uint32_t cork_rust_wasm_module_get_func_type_idx(const CorkRustWasmModule* mod, uint32_t idx);

void cork_rust_wasm_module_get_table(const CorkRustWasmModule* mod, uint32_t idx,
                                     uint8_t* out_elem_type,
                                     uint32_t* out_init, uint32_t* out_max,
                                     uint8_t* out_has_max, uint8_t* out_shared);

void cork_rust_wasm_module_get_memory(const CorkRustWasmModule* mod, uint32_t idx,
                                      uint32_t* out_init, uint32_t* out_max,
                                      uint8_t* out_has_max, uint8_t* out_shared);

void cork_rust_wasm_module_get_global_hdr(const CorkRustWasmModule* mod, uint32_t idx,
                                          uint8_t* out_val_type, uint8_t* out_mutable);

void cork_rust_wasm_module_get_export(const CorkRustWasmModule* mod, uint32_t idx,
                                      const char** out_name, size_t* out_name_len,
                                      uint8_t* out_kind, uint32_t* out_index);

void cork_rust_wasm_module_get_custom(const CorkRustWasmModule* mod, uint32_t idx,
                                      const char** out_name, size_t* out_name_len,
                                      const uint8_t** out_bytes, size_t* out_bytes_len);

CorkRustWasmInstance* cork_rust_wasm_instance_new(
    const CorkRustWasmModule* mod,
    const CorkRustWasmImportedFunc* imported_funcs,
    size_t num_imported_funcs);
void cork_rust_wasm_instance_free(CorkRustWasmInstance* inst);

int32_t cork_rust_wasm_eval_global_init(const CorkRustWasmModule* mod,
                                        uint32_t global_idx,
                                        const CorkRustWasmHostOps* ops,
                                        CorkRustWasmVal* out_val);

int32_t cork_rust_wasm_init_segments(CorkRustWasmInstance* inst,
                                     const CorkRustWasmHostOps* ops,
                                     char** out_err,
                                     uint8_t* out_is_link_error);

int32_t cork_rust_wasm_call(CorkRustWasmInstance* inst,
                            const CorkRustWasmHostOps* ops,
                            uint32_t func_idx,
                            const CorkRustWasmVal* args,
                            size_t argc,
                            CorkRustWasmVal* out_results,
                            size_t max_results,
                            size_t* out_resc,
                            uint32_t depth,
                            CorkRustWasmTrap* out_trap);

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


// ---------------------------------------------------------------------------
// ESM Loader Core Helpers FFI
// ---------------------------------------------------------------------------

void cork_rust_string_list_free(char** items, size_t count);

void cork_rust_esm_lex_json_top_level_keys(const char* json, size_t len,
                                           char*** out_keys, size_t* out_count);
char* cork_rust_esm_build_json_source(const char* json, size_t len);
void cork_rust_esm_compute_import_meta(const char* url, size_t len,
                                       char** out_url,
                                       char** out_filename,
                                       char** out_dirname);
void cork_rust_esm_decode_data_url(const char* url, size_t len,
                                   char** out_mime,
                                   char** out_payload);
void cork_rust_esm_extract_cjs_reexports(const char* src, size_t len,
                                         char*** out_specs, size_t* out_count);


// ---------------------------------------------------------------------------
// CJS Lexer & Wrapper Builder FFI
// ---------------------------------------------------------------------------

char* cork_rust_cjs_wrap_source(const char* src, size_t len);
uint32_t cork_rust_cjs_contains_esm_syntax(const char* src, size_t len);
void cork_rust_cjs_lex_named_exports(const char* src, size_t len,
                                     char*** out_names, size_t* out_count);
char* cork_rust_cjs_build_esm_wrapper(const char* cjs_id, size_t id_len,
                                      const char* const* names,
                                      const size_t* name_lens,
                                      size_t num_names);


typedef struct CorkRustTlaLoc {
  int32_t line;
  int32_t column;
  char* source_line;
} CorkRustTlaLoc;

void cork_rust_cjs_collect_static_imports(const char* src, size_t len,
                                          char*** out_specs, size_t* out_count);
void cork_rust_cjs_scan_tla(const char* src, size_t len,
                            CorkRustTlaLoc** out_locs, size_t* out_count);
void cork_rust_tla_list_free(CorkRustTlaLoc* locs, size_t count);


// ---------------------------------------------------------------------------
// CLI Argument Parser FFI
// ---------------------------------------------------------------------------

typedef struct CorkRustCliConfig {
  uint8_t action;  // 0=Run, 1=PrintHelp, 2=PrintVersion, 3=ErrorExit
  int32_t exit_code;
  char* error_message;
  uint8_t expose_gc;
  uint8_t allow_require_esm;
  uint8_t jitless;
  uint8_t eval_mode;
  uint8_t interactive_mode;
  uint8_t print_eval;
  uint8_t check_syntax;
  char* package_map_path;
  char* input_type;
  char* eval_code;
  char* process_title;
  char* script;
  char** preload_modules;
  size_t num_preload_modules;
  char** preload_esm;
  size_t num_preload_esm;
  char** script_args;
  size_t num_script_args;
  char** net_flags;
  size_t num_net_flags;
} CorkRustCliConfig;

void cork_rust_cli_parse(const char* argv0, size_t argv0_len,
                         const char* const* argv, const size_t* argv_lens, size_t argc,
                         const char* node_options, size_t node_options_len,
                         CorkRustCliConfig* out_cfg);
void cork_rust_cli_config_free(CorkRustCliConfig* cfg);
char* cork_rust_cli_build_check_code(const char* script, size_t script_len);

// ---------------------------------------------------------------------------
// Event Loop Core FFI (MicrotaskQueue, TimerWheel, ImmediateQueue)
// ---------------------------------------------------------------------------

typedef struct CorkRustMicrotaskQueue CorkRustMicrotaskQueue;
typedef struct CorkRustTimerWheel CorkRustTimerWheel;
typedef struct CorkRustImmediateQueue CorkRustImmediateQueue;

typedef void (*CorkRustCbInvokeFn)(void* cb);
typedef void (*CorkRustCbDropFn)(void* cb);
typedef void* (*CorkRustCbCloneFn)(void* cb);
typedef uint8_t (*CorkRustTickCheckFn)(void* ctx);
typedef void (*CorkRustDrainHookFn)(void* ctx);

CorkRustMicrotaskQueue* cork_rust_microtask_new(void);
void cork_rust_microtask_free(CorkRustMicrotaskQueue* q, CorkRustCbDropFn drop_cb);
void cork_rust_microtask_enqueue_next_tick(CorkRustMicrotaskQueue* q, void* cb);
void cork_rust_microtask_enqueue_microtask(CorkRustMicrotaskQueue* q, void* cb);
size_t cork_rust_microtask_next_tick_size(const CorkRustMicrotaskQueue* q);
size_t cork_rust_microtask_microtask_size(const CorkRustMicrotaskQueue* q);
uint8_t cork_rust_microtask_drain(CorkRustMicrotaskQueue* q,
                                  CorkRustTickCheckFn tick_cb,
                                  void* tick_ctx,
                                  CorkRustDrainHookFn drain_hook,
                                  void* drain_ctx,
                                  CorkRustCbInvokeFn invoke_cb);
void cork_rust_microtask_drain_host_only(CorkRustMicrotaskQueue* q,
                                         CorkRustCbInvokeFn invoke_cb);

CorkRustTimerWheel* cork_rust_timer_wheel_new(void);
void cork_rust_timer_wheel_free(CorkRustTimerWheel* tw, CorkRustCbDropFn drop_cb);
uint64_t cork_rust_timer_wheel_schedule(CorkRustTimerWheel* tw,
                                        uint64_t now_ms,
                                        uint64_t delay_ms,
                                        uint8_t interval,
                                        void* cb,
                                        uint64_t* out_clamped_delay);
uint8_t cork_rust_timer_wheel_clear(CorkRustTimerWheel* tw,
                                    uint64_t id,
                                    CorkRustCbDropFn drop_cb);
void cork_rust_timer_wheel_clear_all(CorkRustTimerWheel* tw,
                                     CorkRustCbDropFn drop_cb);
size_t cork_rust_timer_wheel_size(const CorkRustTimerWheel* tw);
uint64_t cork_rust_timer_wheel_next_deadline_ms(const CorkRustTimerWheel* tw);
uint8_t cork_rust_timer_wheel_fire_due(CorkRustTimerWheel* tw,
                                       uint64_t now_ms,
                                       CorkRustCbInvokeFn invoke_cb,
                                       CorkRustCbCloneFn clone_cb,
                                       uint64_t* out_next_delay_ms);

CorkRustImmediateQueue* cork_rust_immediate_new(void);
void cork_rust_immediate_free(CorkRustImmediateQueue* iq, CorkRustCbDropFn drop_cb);
uint64_t cork_rust_immediate_enqueue(CorkRustImmediateQueue* iq, void* cb);
void cork_rust_immediate_clear(CorkRustImmediateQueue* iq,
                               uint64_t id,
                               CorkRustCbDropFn drop_cb);
size_t cork_rust_immediate_size(const CorkRustImmediateQueue* iq);
size_t cork_rust_immediate_refed_count(const CorkRustImmediateQueue* iq);
void cork_rust_immediate_set_ref(CorkRustImmediateQueue* iq, uint64_t id, uint8_t refed);
void cork_rust_immediate_defer_checkpoint_once(CorkRustImmediateQueue* iq);
void cork_rust_immediate_drain_turn(CorkRustImmediateQueue* iq,
                                    CorkRustCbInvokeFn invoke_cb,
                                    CorkRustDrainHookFn checkpoint_cb,
                                    void* checkpoint_ctx);

// ---------------------------------------------------------------------------
// Buffer Codecs, Bulk Operations & Typed Readers/Writers FFI
// ---------------------------------------------------------------------------

void cork_rust_bytes_free(uint8_t* ptr, size_t len);

size_t cork_rust_buf_encoded_length(const uint8_t* s, size_t s_len,
                                    const char* enc, size_t enc_len);
size_t cork_rust_buf_encoded_write(const uint8_t* s, size_t s_len,
                                   uint8_t* dst, size_t dst_len,
                                   const char* enc, size_t enc_len);
void cork_rust_buf_to_string(const uint8_t* data, size_t len,
                             const char* enc, size_t enc_len,
                             uint8_t** out_ptr, size_t* out_len);

void cork_rust_buf_fill_pattern(uint8_t* dst, size_t dst_len,
                                const uint8_t* pat, size_t pat_len,
                                size_t offset, size_t end);
size_t cork_rust_buf_copy(const uint8_t* src, size_t src_len,
                          uint8_t* dst, size_t dst_len,
                          size_t t0, size_t s0, size_t s1);
int32_t cork_rust_buf_compare(const uint8_t* a, size_t a_len,
                              const uint8_t* b, size_t b_len);
int32_t cork_rust_buf_compare_ranges(const uint8_t* a, size_t a_len,
                                     size_t s0, size_t s1,
                                     const uint8_t* b, size_t b_len);
int64_t cork_rust_buf_index_of_byte(const uint8_t* data, size_t len,
                                    uint8_t val, size_t from);
int64_t cork_rust_buf_index_of_slice(const uint8_t* data, size_t len,
                                     const uint8_t* needle, size_t nlen,
                                     size_t from);
int64_t cork_rust_buf_last_index_of_byte(const uint8_t* data, size_t len,
                                         uint8_t val, double off);
int64_t cork_rust_buf_last_index_of_slice(const uint8_t* data, size_t len,
                                          const uint8_t* needle, size_t nlen,
                                          double off);
void cork_rust_buf_swap16(uint8_t* data, size_t len);
void cork_rust_buf_swap32(uint8_t* data, size_t len);
void cork_rust_buf_swap64(uint8_t* data, size_t len);

uint32_t cork_rust_buf_read_uint(const uint8_t* data, size_t len,
                                 size_t offset, size_t width, uint8_t be);
void cork_rust_buf_write_uint(uint8_t* data, size_t len, uint32_t value,
                              size_t offset, size_t width, uint8_t be);
int64_t cork_rust_buf_read_bigint(const uint8_t* data, size_t len,
                                  size_t offset, size_t width,
                                  uint8_t be, uint8_t is_signed);
void cork_rust_buf_write_bigint(uint8_t* data, size_t len, int64_t value,
                                size_t offset, size_t width, uint8_t be);
double cork_rust_buf_read_float(const uint8_t* data, size_t len,
                                size_t offset, uint8_t be, uint8_t is_double);
void cork_rust_buf_write_float(uint8_t* data, size_t len, double value,
                               size_t offset, uint8_t be, uint8_t is_double);
int64_t cork_rust_buf_parse_i64_decimal(const uint8_t* s, size_t len);

// ---------------------------------------------------------------------------
// Worker Threads & MessagePort FFI
// ---------------------------------------------------------------------------

typedef struct CorkRustWorkerEvents CorkRustWorkerEvents;

typedef struct CorkRustWorkerStdioChunk {
  int32_t fd;
  uint8_t* data;
  size_t len;
} CorkRustWorkerStdioChunk;

typedef struct CorkRustWorkerEventBatch {
  uint8_t online;
  uint8_t exited;
  int32_t exit_code;
  char* error_message;
  CorkRustWorkerStdioChunk* chunks;
  size_t num_chunks;
} CorkRustWorkerEventBatch;

void cork_rust_ptr_list_free(void** items, size_t count);

void cork_rust_port_create_channel(int32_t* out_id1, int32_t* out_id2);
void* cork_rust_port_get_wake(int32_t id);
uint8_t cork_rust_port_attach(int32_t id,
                              void* new_wake,
                              uint8_t* out_installed,
                              uint8_t* out_should_unref,
                              uint8_t* out_should_wake);
void* cork_rust_port_start(int32_t id,
                           uint8_t* out_should_ref,
                           uint8_t* out_should_wake);
void* cork_rust_port_ref(int32_t id, uint8_t refed, uint8_t* out_should_ref);
void* cork_rust_port_detach(int32_t id);
void cork_rust_port_close(int32_t id,
                          void** out_self_wake,
                          void** out_peer_wake);
void* cork_rust_port_force_close(int32_t id, uint8_t take_wake);
int32_t cork_rust_port_post_check(int32_t id);
uint8_t cork_rust_port_enqueue(int32_t peer_id,
                               void* msg_ptr,
                               void** out_peer_wake);
void* cork_rust_port_receive(int32_t id);
void cork_rust_port_drain(int32_t id,
                          void*** out_msgs,
                          size_t* out_count,
                          uint8_t* out_closed);
void* cork_rust_port_take_wake(int32_t id);

CorkRustWorkerEvents* cork_rust_worker_events_new(void);
void cork_rust_worker_events_free(CorkRustWorkerEvents* ev);
void cork_rust_worker_events_set_wake(CorkRustWorkerEvents* ev, void* wake);
void* cork_rust_worker_events_get_wake(const CorkRustWorkerEvents* ev);
void* cork_rust_worker_events_take_wake(CorkRustWorkerEvents* ev);
void* cork_rust_worker_events_push_stdio(CorkRustWorkerEvents* ev,
                                         int32_t fd,
                                         const uint8_t* data,
                                         size_t len);
void* cork_rust_worker_events_mark_online(CorkRustWorkerEvents* ev);
void cork_rust_worker_events_set_error_if_empty(CorkRustWorkerEvents* ev,
                                                const char* msg,
                                                size_t len);
void* cork_rust_worker_events_mark_exit(CorkRustWorkerEvents* ev,
                                        int32_t code,
                                        const char* err_msg,
                                        size_t err_len);
void cork_rust_worker_events_drain(CorkRustWorkerEvents* ev,
                                   CorkRustWorkerEventBatch* out_batch);
void cork_rust_worker_event_batch_free(CorkRustWorkerEventBatch* batch);

// ---------------------------------------------------------------------------
// Timers Binding State Machine FFI
// ---------------------------------------------------------------------------

typedef struct CorkRustTimerRearm {
  void* handle_ptr;
  uint64_t remaining_ms;
} CorkRustTimerRearm;

typedef struct CorkRustTimerDrainPlan {
  uint8_t entered;
  int64_t* ready_ids;
  size_t num_ready;
  CorkRustTimerRearm* rearms;
  size_t num_rearms;
} CorkRustTimerDrainPlan;

int64_t cork_rust_timers_alloc_id(void);
void cork_rust_timers_register(int64_t id, void* handle_ptr, uint8_t repeat);
void cork_rust_timers_set_deadline(int64_t id, uint64_t deadline_ms);
uint8_t cork_rust_timers_mark_due(int64_t id);
void* cork_rust_timers_stop(int64_t id, uint8_t* out_was_active);
void* cork_rust_timers_lookup(int64_t id);
void* cork_rust_timers_refresh(int64_t id, uint64_t now_ms, uint64_t delay_ms,
                               uint64_t* out_timeout_ms, uint64_t* out_repeat_ms);
size_t cork_rust_timers_active_count(void);
void cork_rust_timers_register_immediate(int64_t id, uint64_t loop_id);
uint8_t cork_rust_timers_take_immediate(int64_t id, uint64_t* out_loop_id);
uint8_t cork_rust_timers_lookup_immediate(int64_t id, uint64_t* out_loop_id);
void cork_rust_timers_begin_drain(uint64_t iter_start_ms, uint64_t now_ms,
                                  CorkRustTimerDrainPlan* out_plan);
void cork_rust_timers_drain_plan_free(CorkRustTimerDrainPlan* plan);
void* cork_rust_timers_prepare_fire(int64_t id);
void* cork_rust_timers_finish_fire(int64_t id);
void cork_rust_timers_end_drain(uint8_t advance_turn);

// ---------------------------------------------------------------------------
// Networking & DNS Event Queues FFI (binding_net, binding_udp, binding_cares)
// ---------------------------------------------------------------------------

typedef struct CorkRustNetEventQueue CorkRustNetEventQueue;
typedef struct CorkRustUdpEventQueue CorkRustUdpEventQueue;

typedef struct CorkRustNetEvent {
  int16_t type;
  int32_t code;
  int32_t extra;
  uint8_t* data;
  size_t len;
} CorkRustNetEvent;

typedef struct CorkRustUdpEvent {
  int16_t type;
  int32_t code;
  int32_t extra;
  int32_t bytes;
  char* address;
  uint8_t* data;
  size_t len;
  void* req_ptr;
} CorkRustUdpEvent;

typedef struct CorkRustCaresCompletion {
  void* req_ptr;
  int32_t status;
  char** addresses;
  size_t num_addresses;
  char* hostname;
  char* service;
} CorkRustCaresCompletion;

int32_t cork_rust_net_next_socket_id(void);
int32_t cork_rust_net_next_write_token(void);
int32_t cork_rust_udp_next_id(void);
int32_t cork_rust_udp_next_send_token(void);

CorkRustNetEventQueue* cork_rust_net_queue_new(void);
void cork_rust_net_queue_free(CorkRustNetEventQueue* q);
void cork_rust_net_queue_push(CorkRustNetEventQueue* q,
                              int16_t type, int32_t code, int32_t extra,
                              const uint8_t* data, size_t len);
uint8_t cork_rust_net_queue_is_empty(const CorkRustNetEventQueue* q);
void cork_rust_net_queue_drain(CorkRustNetEventQueue* q,
                               CorkRustNetEvent** out_events,
                               size_t* out_count);
void cork_rust_net_events_free(CorkRustNetEvent* events, size_t count);

void cork_rust_dns_queue_push(void* ev_ptr);
void cork_rust_dns_queue_drain(void*** out_ptrs, size_t* out_count);

CorkRustUdpEventQueue* cork_rust_udp_queue_new(void);
void cork_rust_udp_queue_free(CorkRustUdpEventQueue* q, CorkRustCbDropFn drop_req);
void cork_rust_udp_queue_push(CorkRustUdpEventQueue* q,
                              int16_t type, int32_t code, int32_t extra, int32_t bytes,
                              const char* address, size_t address_len,
                              const uint8_t* data, size_t len,
                              void* req_ptr);
uint8_t cork_rust_udp_queue_is_empty(const CorkRustUdpEventQueue* q);
void cork_rust_udp_queue_drain(CorkRustUdpEventQueue* q,
                               CorkRustUdpEvent** out_events,
                               size_t* out_count);
void cork_rust_udp_events_free(CorkRustUdpEvent* events, size_t count);

void cork_rust_cares_push(void* req_ptr,
                          int32_t status,
                          int32_t order,
                          const char* const* addrs,
                          const size_t* addr_lens,
                          size_t num_addrs,
                          const char* hostname,
                          size_t hostname_len,
                          const char* service,
                          size_t service_len);
void cork_rust_cares_drain(CorkRustCaresCompletion** out_items, size_t* out_count);
void cork_rust_cares_list_free(CorkRustCaresCompletion* items, size_t count);


// ---------------------------------------------------------------------------
// Child Process stdio parsing, signals, IPC line framing, & drain queues
// ---------------------------------------------------------------------------

typedef struct CorkRustLineBuffer CorkRustLineBuffer;

typedef struct CorkRustStdioSlot {
  int32_t kind;
  int32_t fd;
} CorkRustStdioSlot;

CorkRustStdioSlot cork_rust_cp_parse_stdio_str(const char* s, size_t len);
int32_t cork_rust_cp_signal_number(const char* name, size_t len);
const char* cork_rust_cp_signal_name(int32_t sig);

CorkRustLineBuffer* cork_rust_cp_linebuf_new(void);
void cork_rust_cp_linebuf_free(CorkRustLineBuffer* buf);
void cork_rust_cp_linebuf_append(CorkRustLineBuffer* buf, const uint8_t* data, size_t len);
uint8_t cork_rust_cp_linebuf_pop_line(CorkRustLineBuffer* buf, uint8_t** out_ptr, size_t* out_len);

void cork_rust_cp_child_register(int32_t pid, void* child_ptr);
void* cork_rust_cp_child_get(int32_t pid);
void cork_rust_cp_child_remove(int32_t pid);
void cork_rust_cp_child_schedule_drain(void* child_ptr);
void cork_rust_cp_child_drain(void*** out_ptrs, size_t* out_count);

void cork_rust_cp_proc_ipc_register(int32_t fd, void* ch_ptr);
void* cork_rust_cp_proc_ipc_get(int32_t fd);
void cork_rust_cp_proc_ipc_remove(int32_t fd);
void cork_rust_cp_proc_ipc_schedule_drain(void* ch_ptr);
void cork_rust_cp_proc_ipc_drain(void*** out_ptrs, size_t* out_count);

// ---------------------------------------------------------------------------
// Filesystem open flags, async request/completion queue, stat & dir helpers
// ---------------------------------------------------------------------------

enum {
  CORK_RUST_FS_O_RDONLY = 1 << 0,
  CORK_RUST_FS_O_WRONLY = 1 << 1,
  CORK_RUST_FS_O_RDWR   = 1 << 2,
  CORK_RUST_FS_O_CREAT  = 1 << 3,
  CORK_RUST_FS_O_TRUNC  = 1 << 4,
  CORK_RUST_FS_O_EXCL   = 1 << 5,
  CORK_RUST_FS_O_APPEND = 1 << 6,
  CORK_RUST_FS_O_SYNC   = 1 << 7
};

typedef struct CorkRustStatTimes {
  double atime_ms;
  double mtime_ms;
  double ctime_ms;
  double birthtime_ms;
  int64_t atime_ns;
  int64_t mtime_ns;
  int64_t ctime_ns;
  int64_t birthtime_ns;
} CorkRustStatTimes;

typedef struct CorkRustDirEntry {
  char* name;
  char* parent_path;
  char* encoding;
  int32_t entry_type;
} CorkRustDirEntry;

uint32_t cork_rust_fs_parse_open_flags(const char* flag, size_t len);
void cork_rust_fs_seconds_to_timespec(double sec, int64_t* out_sec, int64_t* out_nsec);
CorkRustStatTimes cork_rust_fs_compute_stat_times(
    int64_t uv_atime_s, int64_t uv_atime_ns,
    int64_t uv_mtime_s, int64_t uv_mtime_ns,
    int64_t uv_ctime_s, int64_t uv_ctime_ns,
    int64_t uv_btime_s, int64_t uv_btime_ns,
    uint8_t has_posix,
    int64_t posix_atime_s, int64_t posix_atime_ns,
    int64_t posix_mtime_s, int64_t posix_mtime_ns,
    int64_t posix_ctime_s, int64_t posix_ctime_ns);
uint8_t cork_rust_fs_watch_stat_changed(
    uint8_t has_prev, uint8_t prev_existed,
    int64_t prev_mtime_s, int64_t prev_mtime_ns, uint64_t prev_size, uint64_t prev_ino,
    int64_t curr_mtime_s, int64_t curr_mtime_ns, uint64_t curr_size, uint64_t curr_ino);

void cork_rust_fs_req_track(void* uv_req_key, void* fs_req_ptr);
void* cork_rust_fs_req_take(void* uv_req_key);
void cork_rust_fs_completed_push(void* fs_req_ptr);
void cork_rust_fs_completed_drain(void*** out_ptrs, size_t* out_count);

int32_t cork_rust_fs_dir_open(const char* path, size_t path_len,
                              const char* encoding, size_t encoding_len);
void cork_rust_fs_dir_push_entry(int32_t id, const char* name, size_t name_len, int32_t entry_type);
int32_t cork_rust_fs_dir_read_next(int32_t id, CorkRustDirEntry* out_entry);
void cork_rust_fs_dir_entry_free(CorkRustDirEntry* entry);
int32_t cork_rust_fs_dir_close(int32_t id);


// ---------------------------------------------------------------------------
// Process & OS helpers
// ---------------------------------------------------------------------------

void cork_rust_proc_hrtime_split(uint64_t ns, uint64_t* out_sec, uint64_t* out_nsec);
void cork_rust_proc_cpu_usage_delta(int64_t user_sec, int64_t user_usec,
                                    int64_t sys_sec, int64_t sys_usec,
                                    uint8_t has_prev, int64_t prev_user, int64_t prev_sys,
                                    int64_t* out_user, int64_t* out_sys);
uint8_t cork_rust_proc_parse_cred_int(const char* s, size_t len, uint32_t* out_id);

void cork_rust_os_format_mac(const uint8_t mac[6], char out[18]);
int32_t cork_rust_os_netmask_prefix(const uint8_t* bytes, size_t len);
char* cork_rust_os_format_cidr(const char* addr, size_t addr_len,
                               const uint8_t* mask_bytes, size_t mask_len);

// ---------------------------------------------------------------------------
// Crypto, TLS, & Zlib helpers and RAII thread-local handle registry
// ---------------------------------------------------------------------------

enum {
  CORK_RUST_HANDLE_CRYPTO_HASH   = 0,
  CORK_RUST_HANDLE_CRYPTO_HMAC   = 1,
  CORK_RUST_HANDLE_CRYPTO_CIPHER = 2,
  CORK_RUST_HANDLE_TLS_CALLBACK  = 3,
  CORK_RUST_HANDLE_ZLIB_CTX      = 4
};

void cork_rust_crypto_format_uuid_v4(const uint8_t raw[16], char out[37]);
uint32_t cork_rust_crypto_random_int_limit(uint32_t span);
uint8_t cork_rust_crypto_timing_safe_equal(const uint8_t* a, const uint8_t* b, size_t len);
uint8_t cork_rust_tls_alpn_wire_match(const uint8_t* wire, size_t wire_len,
                                      const uint8_t* name, size_t name_len);

int32_t cork_rust_handle_reg_insert(uint32_t domain, void* ptr, CorkRustCbDropFn drop_fn);
void* cork_rust_handle_reg_get(uint32_t domain, int32_t id);
uint8_t cork_rust_handle_reg_destroy(uint32_t domain, int32_t id);

// ---------------------------------------------------------------------------
// N-API TSFN bounded queue & env cleanup-hook LIFO registry
// ---------------------------------------------------------------------------

typedef struct CorkRustTsfnQueue CorkRustTsfnQueue;
typedef struct CorkRustCleanupHooks CorkRustCleanupHooks;

enum {
  CORK_RUST_TSFN_OK         = 0,
  CORK_RUST_TSFN_CLOSING    = 1,
  CORK_RUST_TSFN_QUEUE_FULL = 2
};

CorkRustTsfnQueue* cork_rust_napi_tsfn_new(size_t max_queue_size, size_t initial_thread_count);
void cork_rust_napi_tsfn_free(CorkRustTsfnQueue* q);
int32_t cork_rust_napi_tsfn_call(CorkRustTsfnQueue* q, void* data);
int32_t cork_rust_napi_tsfn_acquire(CorkRustTsfnQueue* q);
int32_t cork_rust_napi_tsfn_release(CorkRustTsfnQueue* q, uint8_t abort, uint8_t* out_should_signal);
void cork_rust_napi_tsfn_drain(CorkRustTsfnQueue* q,
                               void*** out_items,
                               size_t* out_count,
                               uint8_t* out_should_finalize);

CorkRustCleanupHooks* cork_rust_napi_cleanup_new(void);
void cork_rust_napi_cleanup_free(CorkRustCleanupHooks* h);
uint8_t cork_rust_napi_cleanup_add(CorkRustCleanupHooks* h, void* fun, void* arg);
uint8_t cork_rust_napi_cleanup_remove(CorkRustCleanupHooks* h, void* fun, void* arg);
uint8_t cork_rust_napi_cleanup_pop_lifo(CorkRustCleanupHooks* h, void** out_fun, void** out_arg);


/* -------------------------------------------------------------------------
 * SQLite Embedded Engine FFI
 * ------------------------------------------------------------------------- */
int32_t cork_rust_sqlite_open(const char* path, size_t path_len, uint8_t readonly,
                              int32_t* out_db_id, char** out_err_json);
int32_t cork_rust_sqlite_close(int32_t db_id, char** out_err_json);
int32_t cork_rust_sqlite_reopen(int32_t db_id, char** out_err_json);
uint8_t cork_rust_sqlite_is_open(int32_t db_id);
uint8_t cork_rust_sqlite_is_transaction(int32_t db_id);
char* cork_rust_sqlite_location(int32_t db_id);
int32_t cork_rust_sqlite_exec(int32_t db_id, const char* sql, size_t sql_len,
                              char** out_err_json);
int32_t cork_rust_sqlite_prepare(int32_t db_id, const char* sql, size_t sql_len,
                                 int32_t* out_stmt_id, char** out_err_json);
void cork_rust_sqlite_stmt_close(int32_t stmt_id);
int32_t cork_rust_sqlite_stmt_source_sql(int32_t stmt_id, char** out_sql,
                                         char** out_err_json);
int32_t cork_rust_sqlite_stmt_exec(int32_t stmt_id, int32_t mode,
                                   const char* params_json, size_t params_len,
                                   uint8_t allow_bare_named,
                                   char** out_res_json, char** out_err_json);
int32_t cork_rust_sqlite_backup(int32_t db_id, const char* dest_path, size_t dest_len,
                                int64_t* out_pages, char** out_err_json);

#ifdef __cplusplus
}
#endif

#endif  // CORK_RUST_H
