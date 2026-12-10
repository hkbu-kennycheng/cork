use core::mem::size_of;
use core::ptr;
use core::slice;
use std::ffi::CString;
use std::os::raw::c_char;
use std::sync::Arc;

mod buffer;
mod child_process;
mod cjs_lexer;
mod cli;
mod crypto_tls_zlib;
mod esm_loader;
mod event_loop;
mod fs;
mod napi;
mod net;
mod process_os;
mod resolver;
mod sqlite;
mod timers;
mod wasm_runtime;
mod wasm_x32_bridge;
mod wasm_validator;
mod worker;

fn str_from_raw<'a>(data: *const c_char, len: usize) -> &'a str {
    if data.is_null() || len == 0 {
        return "";
    }
    let bytes = unsafe { slice::from_raw_parts(data as *const u8, len) };
    std::str::from_utf8(bytes).unwrap_or("")
}

fn to_c_string(s: String) -> *mut c_char {
    let clean = if s.as_bytes().contains(&0) {
        s.replace('\0', "")
    } else {
        s
    };
    match CString::new(clean) {
        Ok(cs) => cs.into_raw(),
        Err(_) => ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_string_free(s: *mut c_char) {
    if !s.is_null() {
        unsafe {
            let _ = CString::from_raw(s);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_abi_ptr_size() -> u32 {
    size_of::<usize>() as u32
}

#[no_mangle]
pub extern "C" fn cork_rust_abi_is_x32() -> u32 {
    #[cfg(all(target_arch = "x86_64", target_pointer_width = "32"))]
    {
        1
    }
    #[cfg(not(all(target_arch = "x86_64", target_pointer_width = "32")))]
    {
        0
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_fnv1a64(data: *const u8, len: usize) -> u64 {
    let bytes = if data.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(data, len) }
    };
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

// ---------------------------------------------------------------------------
// WebAssembly Validator, Decoder & Interpreter FFI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn cork_rust_wasm_validate(
    bytes: *const u8,
    len: usize,
    err_buf: *mut u8,
    err_buf_len: usize,
) -> i32 {
    let input = if bytes.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(bytes, len) }
    };
    match wasm_validator::validate_wasm_binary(input) {
        Ok(()) => 1,
        Err(msg) => {
            if !err_buf.is_null() && err_buf_len > 0 {
                let dst = unsafe { slice::from_raw_parts_mut(err_buf, err_buf_len) };
                let src = msg.as_bytes();
                let n = src.len().min(err_buf_len - 1);
                dst[..n].copy_from_slice(&src[..n]);
                dst[n] = 0;
            }
            0
        }
    }
}

pub struct CorkRustWasmModule(Arc<wasm_runtime::WasmModule>);
pub struct CorkRustWasmInstance(wasm_runtime::WasmInstance);

#[repr(C)]
pub struct CorkRustWasmImportInfo {
    pub module_ptr: *const c_char,
    pub module_len: usize,
    pub name_ptr: *const c_char,
    pub name_len: usize,
    pub kind: u8,
    pub type_idx: u32,
    pub elem_type: u8,
    pub limits_initial: u32,
    pub limits_maximum: u32,
    pub limits_has_max: u8,
    pub limits_shared: u8,
    pub global_type: u8,
    pub global_mutable: u8,
}

#[repr(C)]
pub struct CorkRustWasmImportedFunc {
    pub is_host: u8,
    pub type_idx: u32,
    pub body_idx: u32,
    pub host_id: u32,
    pub params: *const u8,
    pub num_params: usize,
    pub results: *const u8,
    pub num_results: usize,
}

#[repr(C)]
pub struct CorkRustWasmTrap {
    pub trapped: u8,
    pub message: *mut c_char,
    pub func_index: u32,
    pub bytecode_offset: u32,
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_compile(
    bytes: *const u8,
    len: usize,
    out_mod: *mut *mut CorkRustWasmModule,
    out_err: *mut *mut c_char,
) -> i32 {
    let input = if bytes.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(bytes, len) }
    };
    match wasm_runtime::compile_module(input) {
        Ok(m) => {
            if !out_mod.is_null() {
                unsafe { *out_mod = Box::into_raw(Box::new(CorkRustWasmModule(m))); }
            }
            1
        }
        Err(msg) => {
            if !out_err.is_null() {
                unsafe { *out_err = to_c_string(msg); }
            }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_free(m: *mut CorkRustWasmModule) {
    if !m.is_null() {
        unsafe { let _ = Box::from_raw(m); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_counts(
    m: *const CorkRustWasmModule,
    out_types: *mut u32,
    out_imports: *mut u32,
    out_funcs: *mut u32,
    out_tables: *mut u32,
    out_memories: *mut u32,
    out_globals: *mut u32,
    out_exports: *mut u32,
    out_customs: *mut u32,
    out_start_func: *mut i32,
    out_imp_funcs: *mut u32,
    out_imp_tables: *mut u32,
    out_imp_memories: *mut u32,
    out_imp_globals: *mut u32,
) {
    if m.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    unsafe {
        if !out_types.is_null() { *out_types = wm.types.len() as u32; }
        if !out_imports.is_null() { *out_imports = wm.imports.len() as u32; }
        if !out_funcs.is_null() { *out_funcs = wm.func_type_indices.len() as u32; }
        if !out_tables.is_null() { *out_tables = wm.tables.len() as u32; }
        if !out_memories.is_null() { *out_memories = wm.memories.len() as u32; }
        if !out_globals.is_null() { *out_globals = wm.globals.len() as u32; }
        if !out_exports.is_null() { *out_exports = wm.exports.len() as u32; }
        if !out_customs.is_null() { *out_customs = wm.custom_sections.len() as u32; }
        if !out_start_func.is_null() { *out_start_func = wm.start_func; }
        if !out_imp_funcs.is_null() { *out_imp_funcs = wm.num_imported_funcs; }
        if !out_imp_tables.is_null() { *out_imp_tables = wm.num_imported_tables; }
        if !out_imp_memories.is_null() { *out_imp_memories = wm.num_imported_memories; }
        if !out_imp_globals.is_null() { *out_imp_globals = wm.num_imported_globals; }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_type(
    m: *const CorkRustWasmModule,
    idx: u32,
    out_params: *mut *const u8,
    out_nparams: *mut usize,
    out_results: *mut *const u8,
    out_nresults: *mut usize,
) {
    if m.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    if let Some(ft) = wm.types.get(idx as usize) {
        unsafe {
            if !out_params.is_null() { *out_params = ft.params.as_ptr() as *const u8; }
            if !out_nparams.is_null() { *out_nparams = ft.params.len(); }
            if !out_results.is_null() { *out_results = ft.results.as_ptr() as *const u8; }
            if !out_nresults.is_null() { *out_nresults = ft.results.len(); }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_import(
    m: *const CorkRustWasmModule,
    idx: u32,
    out_imp: *mut CorkRustWasmImportInfo,
) {
    if m.is_null() || out_imp.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    if let Some(imp) = wm.imports.get(idx as usize) {
        unsafe {
            (*out_imp).module_ptr = imp.module.as_ptr() as *const c_char;
            (*out_imp).module_len = imp.module.len();
            (*out_imp).name_ptr = imp.name.as_ptr() as *const c_char;
            (*out_imp).name_len = imp.name.len();
            (*out_imp).kind = imp.kind as u8;
            (*out_imp).type_idx = imp.type_idx;
            (*out_imp).elem_type = imp.elem_type as u8;
            (*out_imp).limits_initial = imp.limits.initial;
            (*out_imp).limits_maximum = imp.limits.maximum;
            (*out_imp).limits_has_max = u8::from(imp.limits.has_max);
            (*out_imp).limits_shared = u8::from(imp.limits.shared);
            (*out_imp).global_type = imp.global_type as u8;
            (*out_imp).global_mutable = u8::from(imp.global_mutable);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_func_type_idx(
    m: *const CorkRustWasmModule,
    idx: u32,
) -> u32 {
    if m.is_null() {
        return 0;
    }
    let wm = unsafe { &(*m).0 };
    wm.func_type_indices.get(idx as usize).copied().unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_table(
    m: *const CorkRustWasmModule,
    idx: u32,
    out_elem_type: *mut u8,
    out_init: *mut u32,
    out_max: *mut u32,
    out_has_max: *mut u8,
    out_shared: *mut u8,
) {
    if m.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    if let Some(t) = wm.tables.get(idx as usize) {
        unsafe {
            if !out_elem_type.is_null() { *out_elem_type = t.elem_type as u8; }
            if !out_init.is_null() { *out_init = t.limits.initial; }
            if !out_max.is_null() { *out_max = t.limits.maximum; }
            if !out_has_max.is_null() { *out_has_max = u8::from(t.limits.has_max); }
            if !out_shared.is_null() { *out_shared = u8::from(t.limits.shared); }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_memory(
    m: *const CorkRustWasmModule,
    idx: u32,
    out_init: *mut u32,
    out_max: *mut u32,
    out_has_max: *mut u8,
    out_shared: *mut u8,
) {
    if m.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    if let Some(mem) = wm.memories.get(idx as usize) {
        unsafe {
            if !out_init.is_null() { *out_init = mem.limits.initial; }
            if !out_max.is_null() { *out_max = mem.limits.maximum; }
            if !out_has_max.is_null() { *out_has_max = u8::from(mem.limits.has_max); }
            if !out_shared.is_null() { *out_shared = u8::from(mem.limits.shared); }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_global_hdr(
    m: *const CorkRustWasmModule,
    idx: u32,
    out_val_type: *mut u8,
    out_mutable: *mut u8,
) {
    if m.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    if let Some(g) = wm.globals.get(idx as usize) {
        unsafe {
            if !out_val_type.is_null() { *out_val_type = g.val_type as u8; }
            if !out_mutable.is_null() { *out_mutable = u8::from(g.mutable); }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_export(
    m: *const CorkRustWasmModule,
    idx: u32,
    out_name: *mut *const c_char,
    out_name_len: *mut usize,
    out_kind: *mut u8,
    out_index: *mut u32,
) {
    if m.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    if let Some(e) = wm.exports.get(idx as usize) {
        unsafe {
            if !out_name.is_null() { *out_name = e.name.as_ptr() as *const c_char; }
            if !out_name_len.is_null() { *out_name_len = e.name.len(); }
            if !out_kind.is_null() { *out_kind = e.kind as u8; }
            if !out_index.is_null() { *out_index = e.index; }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_module_get_custom(
    m: *const CorkRustWasmModule,
    idx: u32,
    out_name: *mut *const c_char,
    out_name_len: *mut usize,
    out_bytes: *mut *const u8,
    out_bytes_len: *mut usize,
) {
    if m.is_null() {
        return;
    }
    let wm = unsafe { &(*m).0 };
    if let Some(cs) = wm.custom_sections.get(idx as usize) {
        unsafe {
            if !out_name.is_null() { *out_name = cs.name.as_ptr() as *const c_char; }
            if !out_name_len.is_null() { *out_name_len = cs.name.len(); }
            if !out_bytes.is_null() { *out_bytes = cs.bytes.as_ptr(); }
            if !out_bytes_len.is_null() { *out_bytes_len = cs.bytes.len(); }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_instance_new(
    m: *const CorkRustWasmModule,
    imported_funcs: *const CorkRustWasmImportedFunc,
    num_imported_funcs: usize,
) -> *mut CorkRustWasmInstance {
    if m.is_null() {
        return ptr::null_mut();
    }
    let wm = unsafe { Arc::clone(&(*m).0) };
    let mut funcs = Vec::with_capacity(num_imported_funcs + wm.func_type_indices.len());
    if !imported_funcs.is_null() && num_imported_funcs > 0 {
        let slice_imp = unsafe { slice::from_raw_parts(imported_funcs, num_imported_funcs) };
        for f in slice_imp {
            let params = if f.params.is_null() || f.num_params == 0 {
                Vec::new()
            } else {
                unsafe { slice::from_raw_parts(f.params, f.num_params) }
                    .iter()
                    .filter_map(|&b| wasm_runtime::ValType::from_byte(b))
                    .collect()
            };
            let results = if f.results.is_null() || f.num_results == 0 {
                Vec::new()
            } else {
                unsafe { slice::from_raw_parts(f.results, f.num_results) }
                    .iter()
                    .filter_map(|&b| wasm_runtime::ValType::from_byte(b))
                    .collect()
            };
            funcs.push(wasm_runtime::FuncEntry {
                is_host: f.is_host != 0,
                body_idx: f.body_idx,
                host_id: f.host_id,
                sig: wasm_runtime::FuncType { params, results },
            });
        }
    }
    for (i, &ti) in wm.func_type_indices.iter().enumerate() {
        funcs.push(wasm_runtime::FuncEntry {
            is_host: false,
            body_idx: i as u32,
            host_id: 0,
            sig: wm.types[ti as usize].clone(),
        });
    }
    let data_dropped = vec![false; wm.datas.len()];
    let elem_dropped = vec![false; wm.elements.len()];
    Box::into_raw(Box::new(CorkRustWasmInstance(wasm_runtime::WasmInstance {
        module: wm,
        funcs,
        data_dropped,
        elem_dropped,
        jit: None,
    })))
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_instance_free(inst: *mut CorkRustWasmInstance) {
    if !inst.is_null() {
        unsafe { let _ = Box::from_raw(inst); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_eval_global_init(
    m: *const CorkRustWasmModule,
    global_idx: u32,
    ops: *const wasm_runtime::WasmHostOps,
    out_val: *mut wasm_runtime::WasmVal,
) -> i32 {
    if m.is_null() || ops.is_null() || out_val.is_null() {
        return 0;
    }
    let wm = unsafe { &(*m).0 };
    let ops_ref = unsafe { &*ops };
    if let Some(gd) = wm.globals.get(global_idx as usize) {
        let mut v = wasm_runtime::eval_const_expr(&gd.init_expr, ops_ref);
        v.val_type = gd.val_type as u8;
        unsafe { *out_val = v; }
        1
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_init_segments(
    inst: *mut CorkRustWasmInstance,
    ops: *const wasm_runtime::WasmHostOps,
    out_err: *mut *mut c_char,
    out_is_link_error: *mut u8,
) -> i32 {
    if inst.is_null() || ops.is_null() {
        return 0;
    }
    let wi = unsafe { &mut (*inst).0 };
    let ops_ref = unsafe { &*ops };
    let wm = Arc::clone(&wi.module);

    // Active element segments
    for (i, seg) in wm.elements.iter().enumerate() {
        if seg.mode == 0 || seg.mode == 2 {
            let tbl_sz = (ops_ref.table_size)(ops_ref.ctx, seg.table_idx);
            // Verify table exists via table_size or empty check: check if table_idx valid
            // Note: table_size returns u32::MAX if table_idx out of bounds
            if tbl_sz == u32::MAX {
                if !out_err.is_null() {
                    unsafe { *out_err = to_c_string("unknown table in element segment".to_string()); }
                }
                if !out_is_link_error.is_null() {
                    unsafe { *out_is_link_error = 1; }
                }
                return 0;
            }
            let offset = wasm_runtime::eval_const_expr(&seg.offset_expr, ops_ref).as_u32();
            if u64::from(offset) + (seg.func_indices.len() as u64) > u64::from(tbl_sz) {
                if !out_err.is_null() {
                    unsafe { *out_err = to_c_string("elements segment does not fit".to_string()); }
                }
                if !out_is_link_error.is_null() {
                    unsafe { *out_is_link_error = 1; }
                }
                return 0;
            }
            for (j, &fi) in seg.func_indices.iter().enumerate() {
                (ops_ref.table_set)(ops_ref.ctx, seg.table_idx, offset + (j as u32), fi);
            }
            wi.elem_dropped[i] = true;
        } else if seg.mode == 3 {
            wi.elem_dropped[i] = true;
        }
    }

    // Active data segments
    for (i, ds) in wm.datas.iter().enumerate() {
        if ds.mode == 0 || ds.mode == 2 {
            let mut ptr: *mut u8 = ptr::null_mut();
            let mut byte_len: usize = 0;
            if (ops_ref.mem_data)(ops_ref.ctx, ds.mem_idx, &mut ptr, &mut byte_len) == 0 {
                if !out_err.is_null() {
                    unsafe { *out_err = to_c_string("unknown memory in data segment".to_string()); }
                }
                if !out_is_link_error.is_null() {
                    unsafe { *out_is_link_error = 1; }
                }
                return 0;
            }
            let offset = wasm_runtime::eval_const_expr(&ds.offset_expr, ops_ref).as_u32();
            if u64::from(offset) + (ds.bytes.len() as u64) > (byte_len as u64) {
                if !out_err.is_null() {
                    unsafe { *out_err = to_c_string("data segment does not fit".to_string()); }
                }
                if !out_is_link_error.is_null() {
                    unsafe { *out_is_link_error = 1; }
                }
                return 0;
            }
            if !ds.bytes.is_empty() {
                let mem = unsafe { slice::from_raw_parts_mut(ptr, byte_len) };
                mem[offset as usize..(offset as usize + ds.bytes.len())].copy_from_slice(&ds.bytes);
            }
            wi.data_dropped[i] = true;
        }
    }

    1
}

#[no_mangle]
pub extern "C" fn cork_rust_wasm_call(
    inst: *mut CorkRustWasmInstance,
    ops: *const wasm_runtime::WasmHostOps,
    func_idx: u32,
    args: *const wasm_runtime::WasmVal,
    argc: usize,
    out_results: *mut wasm_runtime::WasmVal,
    max_results: usize,
    out_resc: *mut usize,
    depth: u32,
    out_trap: *mut CorkRustWasmTrap,
) -> i32 {
    if inst.is_null() || ops.is_null() {
        return 0;
    }
    let wi = unsafe { &mut (*inst).0 };
    let ops_ref = unsafe { &*ops };
    let arg_slice = if args.is_null() || argc == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(args, argc) }
    };
    match wasm_runtime::call_function(wi, ops_ref, func_idx, arg_slice, depth) {
        Ok(res) => {
            let n = res.len().min(max_results);
            if !out_results.is_null() && n > 0 {
                let dst = unsafe { slice::from_raw_parts_mut(out_results, n) };
                dst.copy_from_slice(&res[..n]);
            }
            if !out_resc.is_null() {
                unsafe { *out_resc = res.len(); }
            }
            1
        }
        Err(t) => {
            if !out_trap.is_null() {
                unsafe {
                    (*out_trap).trapped = 1;
                    (*out_trap).message = to_c_string(t.message);
                    (*out_trap).func_index = t.func_index;
                    (*out_trap).bytecode_offset = t.bytecode_offset;
                }
            }
            0
        }
    }
}

// ---------------------------------------------------------------------------
// Module Resolver FFI
// ---------------------------------------------------------------------------

pub struct CorkRustResolver(resolver::Resolver);

#[repr(C)]
pub struct CorkRustResolverError {
    pub code: *mut c_char,
    pub message: *mut c_char,
    pub url: *mut c_char,
}

#[repr(C)]
pub struct CorkRustResolveResult {
    pub url: *mut c_char,
    pub filename: *mut c_char,
    pub format: u8,
    pub package_json_url: *mut c_char,
    pub package_type: *mut c_char,
    pub is_imports: u8,
    pub is_external: u8,
}

#[repr(C)]
pub struct CorkRustPackageJsonConfig {
    pub id: *mut c_char,
    pub main: *mut c_char,
    pub pkg_type: *mut c_char,
    pub has_exports: u8,
    pub has_imports: u8,
}

fn write_err(out_err: *mut CorkRustResolverError, err: resolver::ResolverError) {
    if !out_err.is_null() {
        unsafe {
            (*out_err).code = to_c_string(err.code);
            (*out_err).message = to_c_string(err.message);
            (*out_err).url = to_c_string(err.url);
        }
    }
}

fn read_string_list(ptrs: *const *const c_char, lens: *const usize, count: usize) -> Vec<String> {
    if ptrs.is_null() || lens.is_null() || count == 0 {
        return Vec::new();
    }
    let p_slice = unsafe { slice::from_raw_parts(ptrs, count) };
    let l_slice = unsafe { slice::from_raw_parts(lens, count) };
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        out.push(str_from_raw(p_slice[i], l_slice[i]).to_string());
    }
    out
}

#[no_mangle]
pub extern "C" fn cork_rust_path_normalize(path: *const c_char, len: usize) -> *mut c_char {
    to_c_string(resolver::path_normalize(str_from_raw(path, len)))
}

#[no_mangle]
pub extern "C" fn cork_rust_path_join(
    base: *const c_char,
    base_len: usize,
    seg: *const c_char,
    seg_len: usize,
) -> *mut c_char {
    to_c_string(resolver::path_join(
        str_from_raw(base, base_len),
        str_from_raw(seg, seg_len),
    ))
}

#[no_mangle]
pub extern "C" fn cork_rust_path_dirname(path: *const c_char, len: usize) -> *mut c_char {
    to_c_string(resolver::path_dirname(str_from_raw(path, len)))
}

#[no_mangle]
pub extern "C" fn cork_rust_path_is_absolute(path: *const c_char, len: usize) -> u32 {
    if resolver::path_is_absolute(str_from_raw(path, len)) { 1 } else { 0 }
}

#[no_mangle]
pub extern "C" fn cork_rust_path_to_file_url(path: *const c_char, len: usize) -> *mut c_char {
    to_c_string(resolver::path_to_file_url(str_from_raw(path, len)))
}

#[no_mangle]
pub extern "C" fn cork_rust_file_url_to_path(
    url: *const c_char,
    len: usize,
    out_path: *mut *mut c_char,
    out_err: *mut CorkRustResolverError,
) -> i32 {
    match resolver::file_url_to_path(str_from_raw(url, len)) {
        Ok(p) => {
            if !out_path.is_null() {
                unsafe { *out_path = to_c_string(p); }
            }
            1
        }
        Err(e) => {
            write_err(out_err, e);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_url_has_scheme(url: *const c_char, len: usize) -> u32 {
    if resolver::url_has_scheme(str_from_raw(url, len)) { 1 } else { 0 }
}

#[no_mangle]
pub extern "C" fn cork_rust_url_resolve(
    base_url: *const c_char,
    base_len: usize,
    spec: *const c_char,
    spec_len: usize,
    out_url: *mut *mut c_char,
    out_err: *mut CorkRustResolverError,
) -> i32 {
    match resolver::url_resolve(str_from_raw(base_url, base_len), str_from_raw(spec, spec_len)) {
        Ok(u) => {
            if !out_url.is_null() {
                unsafe { *out_url = to_c_string(u); }
            }
            1
        }
        Err(e) => {
            write_err(out_err, e);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_set_builtin_modules(
    ids: *const *const c_char,
    lens: *const usize,
    count: usize,
) {
    resolver::set_builtin_modules(read_string_list(ids, lens, count));
}

#[no_mangle]
pub extern "C" fn cork_rust_is_builtin_module(spec: *const c_char, len: usize) -> u32 {
    if resolver::is_builtin_module(str_from_raw(spec, len)) { 1 } else { 0 }
}

#[no_mangle]
pub extern "C" fn cork_rust_normalize_builtin_specifier(
    spec: *const c_char,
    len: usize,
) -> *mut c_char {
    to_c_string(resolver::normalize_builtin_specifier(str_from_raw(spec, len)))
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_new() -> *mut CorkRustResolver {
    Box::into_raw(Box::new(CorkRustResolver(resolver::Resolver::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_free(r: *mut CorkRustResolver) {
    if !r.is_null() {
        unsafe {
            let _ = Box::from_raw(r);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_clear_cache(r: *mut CorkRustResolver) {
    if !r.is_null() {
        unsafe { (*r).0.clear_cache(); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_set_package_map(
    r: *mut CorkRustResolver,
    map_path: *const c_char,
    map_path_len: usize,
    out_err: *mut CorkRustResolverError,
) -> i32 {
    if r.is_null() {
        return 0;
    }
    match unsafe { (*r).0.set_package_map(str_from_raw(map_path, map_path_len)) } {
        Ok(()) => 1,
        Err(e) => {
            write_err(out_err, e);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_get_package_json_config(
    r: *mut CorkRustResolver,
    url: *const c_char,
    url_len: usize,
    out_pkg: *mut CorkRustPackageJsonConfig,
    out_err: *mut CorkRustResolverError,
) -> i32 {
    if r.is_null() {
        return 0;
    }
    match unsafe { (*r).0.get_package_json_config(str_from_raw(url, url_len)) } {
        Ok(Some(cfg)) => {
            if !out_pkg.is_null() {
                unsafe {
                    (*out_pkg).id = to_c_string(cfg.id.clone());
                    (*out_pkg).main = to_c_string(cfg.main.clone());
                    (*out_pkg).pkg_type = to_c_string(cfg.pkg_type.clone());
                    (*out_pkg).has_exports = if cfg.has_exports { 1 } else { 0 };
                    (*out_pkg).has_imports = if cfg.has_imports { 1 } else { 0 };
                }
            }
            1
        }
        Ok(None) => 0,
        Err(e) => {
            write_err(out_err, e);
            -1
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_detect_format_for_url(
    r: *mut CorkRustResolver,
    url: *const c_char,
    url_len: usize,
) -> u8 {
    if r.is_null() {
        return resolver::ModuleFormat::Unknown as u8;
    }
    unsafe { (*r).0.detect_format_for_url(str_from_raw(url, url_len)) as u8 }
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_resolve(
    r: *mut CorkRustResolver,
    spec: *const c_char,
    spec_len: usize,
    referrer: *const c_char,
    referrer_len: usize,
    conditions: *const *const c_char,
    cond_lens: *const usize,
    num_conditions: usize,
    require_mode: u8,
    out_res: *mut CorkRustResolveResult,
    out_err: *mut CorkRustResolverError,
) -> i32 {
    if r.is_null() {
        return 0;
    }
    let conds = read_string_list(conditions, cond_lens, num_conditions);
    match unsafe {
        (*r).0.resolve(
            str_from_raw(spec, spec_len),
            str_from_raw(referrer, referrer_len),
            conds,
            require_mode != 0,
        )
    } {
        Ok(res) => {
            if !out_res.is_null() {
                unsafe {
                    (*out_res).url = to_c_string(res.url);
                    (*out_res).filename = to_c_string(res.filename);
                    (*out_res).format = res.format as u8;
                    (*out_res).package_json_url = to_c_string(res.package_json_url);
                    (*out_res).package_type = to_c_string(res.package_type);
                    (*out_res).is_imports = if res.is_imports { 1 } else { 0 };
                    (*out_res).is_external = if res.is_external { 1 } else { 0 };
                }
            }
            1
        }
        Err(e) => {
            write_err(out_err, e);
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_resolver_require_resolve(
    r: *mut CorkRustResolver,
    req: *const c_char,
    req_len: usize,
    parent_dir: *const c_char,
    parent_dir_len: usize,
    conditions: *const *const c_char,
    cond_lens: *const usize,
    num_conditions: usize,
    out_path: *mut *mut c_char,
    out_dep0128: *mut *mut c_char,
    out_err: *mut CorkRustResolverError,
) -> i32 {
    if r.is_null() {
        return 0;
    }
    let conds = read_string_list(conditions, cond_lens, num_conditions);
    match unsafe {
        (*r).0.require_resolve(
            str_from_raw(req, req_len),
            str_from_raw(parent_dir, parent_dir_len),
            conds,
        )
    } {
        Ok((path, dep)) => {
            if !out_path.is_null() {
                unsafe { *out_path = to_c_string(path); }
            }
            if !out_dep0128.is_null() {
                unsafe { *out_dep0128 = to_c_string(dep); }
            }
            1
        }
        Err(e) => {
            write_err(out_err, e);
            0
        }
    }
}

// ---------------------------------------------------------------------------
// ESM Loader Core Helpers FFI
// ---------------------------------------------------------------------------

fn write_string_list(items: Vec<String>, out_items: *mut *mut *mut c_char, out_count: *mut usize) {
    let ptrs: Vec<*mut c_char> = items.into_iter().map(to_c_string).collect();
    let count = ptrs.len();
    let boxed = ptrs.into_boxed_slice();
    let raw = Box::into_raw(boxed) as *mut *mut c_char;
    if !out_items.is_null() {
        unsafe { *out_items = raw; }
    }
    if !out_count.is_null() {
        unsafe { *out_count = count; }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_string_list_free(items: *mut *mut c_char, count: usize) {
    if items.is_null() {
        return;
    }
    unsafe {
        let slice_ptr = core::ptr::slice_from_raw_parts_mut(items, count);
        let boxed = Box::from_raw(slice_ptr);
        for &p in boxed.iter() {
            cork_rust_string_free(p);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_esm_lex_json_top_level_keys(
    json: *const c_char,
    len: usize,
    out_keys: *mut *mut *mut c_char,
    out_count: *mut usize,
) {
    let keys = esm_loader::lex_json_top_level_keys(str_from_raw(json, len));
    write_string_list(keys, out_keys, out_count);
}

#[no_mangle]
pub extern "C" fn cork_rust_esm_build_json_source(
    json: *const c_char,
    len: usize,
) -> *mut c_char {
    to_c_string(esm_loader::build_json_esm_source(str_from_raw(json, len)))
}

#[no_mangle]
pub extern "C" fn cork_rust_esm_compute_import_meta(
    url: *const c_char,
    len: usize,
    out_url: *mut *mut c_char,
    out_filename: *mut *mut c_char,
    out_dirname: *mut *mut c_char,
) {
    let (u, f, d) = esm_loader::compute_import_meta(str_from_raw(url, len));
    if !out_url.is_null() { unsafe { *out_url = to_c_string(u); } }
    if !out_filename.is_null() { unsafe { *out_filename = to_c_string(f); } }
    if !out_dirname.is_null() { unsafe { *out_dirname = to_c_string(d); } }
}

#[no_mangle]
pub extern "C" fn cork_rust_esm_decode_data_url(
    url: *const c_char,
    len: usize,
    out_mime: *mut *mut c_char,
    out_payload: *mut *mut c_char,
) {
    let (mime, payload) = esm_loader::decode_data_url(str_from_raw(url, len));
    if !out_mime.is_null() { unsafe { *out_mime = to_c_string(mime); } }
    if !out_payload.is_null() { unsafe { *out_payload = to_c_string(payload); } }
}

#[no_mangle]
pub extern "C" fn cork_rust_esm_extract_cjs_reexports(
    src: *const c_char,
    len: usize,
    out_specs: *mut *mut *mut c_char,
    out_count: *mut usize,
) {
    let specs = esm_loader::extract_cjs_reexport_specifiers(str_from_raw(src, len));
    write_string_list(specs, out_specs, out_count);
}

// ---------------------------------------------------------------------------
// CJS Lexer & Wrapper Builder FFI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn cork_rust_cjs_wrap_source(src: *const c_char, len: usize) -> *mut c_char {
    to_c_string(cjs_lexer::wrap_cjs_source(str_from_raw(src, len)))
}

#[no_mangle]
pub extern "C" fn cork_rust_cjs_contains_esm_syntax(src: *const c_char, len: usize) -> u32 {
    if cjs_lexer::contains_esm_syntax(str_from_raw(src, len)) { 1 } else { 0 }
}

#[no_mangle]
pub extern "C" fn cork_rust_cjs_lex_named_exports(
    src: *const c_char,
    len: usize,
    out_names: *mut *mut *mut c_char,
    out_count: *mut usize,
) {
    let names = cjs_lexer::lex_cjs_named_exports(str_from_raw(src, len));
    write_string_list(names, out_names, out_count);
}

#[no_mangle]
pub extern "C" fn cork_rust_cjs_build_esm_wrapper(
    cjs_id: *const c_char,
    id_len: usize,
    names: *const *const c_char,
    name_lens: *const usize,
    num_names: usize,
) -> *mut c_char {
    let name_list = read_string_list(names, name_lens, num_names);
    to_c_string(cjs_lexer::build_cjs_esm_wrapper(
        str_from_raw(cjs_id, id_len),
        &name_list,
    ))
}

#[repr(C)]
pub struct CorkRustTlaLoc {
    pub line: i32,
    pub column: i32,
    pub source_line: *mut c_char,
}

#[no_mangle]
pub extern "C" fn cork_rust_cjs_collect_static_imports(
    src: *const c_char,
    len: usize,
    out_specs: *mut *mut *mut c_char,
    out_count: *mut usize,
) {
    let specs = cjs_lexer::collect_static_imports(str_from_raw(src, len));
    write_string_list(specs, out_specs, out_count);
}

#[no_mangle]
pub extern "C" fn cork_rust_cjs_scan_tla(
    src: *const c_char,
    len: usize,
    out_locs: *mut *mut CorkRustTlaLoc,
    out_count: *mut usize,
) {
    let locs: Vec<CorkRustTlaLoc> = cjs_lexer::scan_top_level_await(str_from_raw(src, len))
        .into_iter()
        .map(|l| CorkRustTlaLoc {
            line: l.line,
            column: l.column,
            source_line: to_c_string(l.source_line),
        })
        .collect();
    let count = locs.len();
    let boxed = locs.into_boxed_slice();
    let raw = Box::into_raw(boxed) as *mut CorkRustTlaLoc;
    if !out_locs.is_null() {
        unsafe { *out_locs = raw; }
    }
    if !out_count.is_null() {
        unsafe { *out_count = count; }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_tla_list_free(locs: *mut CorkRustTlaLoc, count: usize) {
    if locs.is_null() {
        return;
    }
    unsafe {
        let slice_ptr = core::ptr::slice_from_raw_parts_mut(locs, count);
        let boxed = Box::from_raw(slice_ptr);
        for item in boxed.iter() {
            cork_rust_string_free(item.source_line);
        }
    }
}

// ---------------------------------------------------------------------------
// CLI Argument Parser FFI
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct CorkRustCliConfig {
    pub action: u8,
    pub exit_code: i32,
    pub error_message: *mut c_char,
    pub expose_gc: u8,
    pub allow_require_esm: u8,
    pub jitless: u8,
    pub eval_mode: u8,
    pub interactive_mode: u8,
    pub print_eval: u8,
    pub check_syntax: u8,
    pub package_map_path: *mut c_char,
    pub input_type: *mut c_char,
    pub eval_code: *mut c_char,
    pub process_title: *mut c_char,
    pub script: *mut c_char,
    pub preload_modules: *mut *mut c_char,
    pub num_preload_modules: usize,
    pub preload_esm: *mut *mut c_char,
    pub num_preload_esm: usize,
    pub script_args: *mut *mut c_char,
    pub num_script_args: usize,
    pub net_flags: *mut *mut c_char,
    pub num_net_flags: usize,
}

#[no_mangle]
pub extern "C" fn cork_rust_cli_parse(
    argv0: *const c_char,
    argv0_len: usize,
    argv: *const *const c_char,
    argv_lens: *const usize,
    argc: usize,
    node_options: *const c_char,
    node_options_len: usize,
    out_cfg: *mut CorkRustCliConfig,
) {
    if out_cfg.is_null() {
        return;
    }
    let a0 = str_from_raw(argv0, argv0_len);
    let args = read_string_list(argv, argv_lens, argc);
    let nopts = if node_options.is_null() {
        None
    } else {
        Some(str_from_raw(node_options, node_options_len))
    };
    let cfg = cli::parse_cli(a0, &args, nopts);
    unsafe {
        (*out_cfg).action = cfg.action as u8;
        (*out_cfg).exit_code = cfg.exit_code;
        (*out_cfg).error_message = to_c_string(cfg.error_message);
        (*out_cfg).expose_gc = u8::from(cfg.expose_gc);
        (*out_cfg).allow_require_esm = u8::from(cfg.allow_require_esm);
        (*out_cfg).jitless = u8::from(cfg.jitless);
        (*out_cfg).eval_mode = u8::from(cfg.eval_mode);
        (*out_cfg).interactive_mode = u8::from(cfg.interactive_mode);
        (*out_cfg).print_eval = u8::from(cfg.print_eval);
        (*out_cfg).check_syntax = u8::from(cfg.check_syntax);
        (*out_cfg).package_map_path = to_c_string(cfg.package_map_path);
        (*out_cfg).input_type = to_c_string(cfg.input_type);
        (*out_cfg).eval_code = to_c_string(cfg.eval_code);
        (*out_cfg).process_title = to_c_string(cfg.process_title);
        (*out_cfg).script = to_c_string(cfg.script);
        write_string_list(cfg.preload_modules, &mut (*out_cfg).preload_modules, &mut (*out_cfg).num_preload_modules);
        write_string_list(cfg.preload_esm, &mut (*out_cfg).preload_esm, &mut (*out_cfg).num_preload_esm);
        write_string_list(cfg.script_args, &mut (*out_cfg).script_args, &mut (*out_cfg).num_script_args);
        write_string_list(cfg.net_flags, &mut (*out_cfg).net_flags, &mut (*out_cfg).num_net_flags);
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_cli_config_free(cfg: *mut CorkRustCliConfig) {
    if cfg.is_null() {
        return;
    }
    unsafe {
        cork_rust_string_free((*cfg).error_message);
        cork_rust_string_free((*cfg).package_map_path);
        cork_rust_string_free((*cfg).input_type);
        cork_rust_string_free((*cfg).eval_code);
        cork_rust_string_free((*cfg).process_title);
        cork_rust_string_free((*cfg).script);
        cork_rust_string_list_free((*cfg).preload_modules, (*cfg).num_preload_modules);
        cork_rust_string_list_free((*cfg).preload_esm, (*cfg).num_preload_esm);
        cork_rust_string_list_free((*cfg).script_args, (*cfg).num_script_args);
        cork_rust_string_list_free((*cfg).net_flags, (*cfg).num_net_flags);
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_cli_build_check_code(
    script: *const c_char,
    script_len: usize,
) -> *mut c_char {
    to_c_string(cli::build_check_syntax_code(str_from_raw(script, script_len)))
}

// ---------------------------------------------------------------------------
// Event Loop Core FFI (MicrotaskQueue, TimerWheel, ImmediateQueue)
// ---------------------------------------------------------------------------

pub struct CorkRustMicrotaskQueue(event_loop::MicrotaskQueue);
pub struct CorkRustTimerWheel(event_loop::TimerWheel);
pub struct CorkRustImmediateQueue(event_loop::ImmediateQueue);

#[no_mangle]
pub extern "C" fn cork_rust_microtask_new() -> *mut CorkRustMicrotaskQueue {
    Box::into_raw(Box::new(CorkRustMicrotaskQueue(event_loop::MicrotaskQueue::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_microtask_free(
    q: *mut CorkRustMicrotaskQueue,
    drop_cb: event_loop::CbDropFn,
) {
    if !q.is_null() {
        unsafe {
            let boxed = Box::from_raw(q);
            boxed.0.drop_all(drop_cb);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_microtask_enqueue_next_tick(
    q: *mut CorkRustMicrotaskQueue,
    cb: *mut core::ffi::c_void,
) {
    if !q.is_null() {
        unsafe { (*q).0.enqueue_next_tick(cb); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_microtask_enqueue_microtask(
    q: *mut CorkRustMicrotaskQueue,
    cb: *mut core::ffi::c_void,
) {
    if !q.is_null() {
        unsafe { (*q).0.enqueue_microtask(cb); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_microtask_next_tick_size(q: *const CorkRustMicrotaskQueue) -> usize {
    if q.is_null() {
        return 0;
    }
    unsafe { (*q).0.next_tick_size() }
}

#[no_mangle]
pub extern "C" fn cork_rust_microtask_microtask_size(q: *const CorkRustMicrotaskQueue) -> usize {
    if q.is_null() {
        return 0;
    }
    unsafe { (*q).0.microtask_size() }
}

#[no_mangle]
pub extern "C" fn cork_rust_microtask_drain(
    q: *mut CorkRustMicrotaskQueue,
    tick_cb: Option<event_loop::TickCheckFn>,
    tick_ctx: *mut core::ffi::c_void,
    drain_hook: Option<event_loop::DrainHookFn>,
    drain_ctx: *mut core::ffi::c_void,
    invoke_cb: event_loop::CbInvokeFn,
) -> u8 {
    if q.is_null() {
        return 0;
    }
    let ran = unsafe { (*q).0.drain(tick_cb, tick_ctx, drain_hook, drain_ctx, invoke_cb) };
    u8::from(ran)
}

#[no_mangle]
pub extern "C" fn cork_rust_microtask_drain_host_only(
    q: *mut CorkRustMicrotaskQueue,
    invoke_cb: event_loop::CbInvokeFn,
) {
    if !q.is_null() {
        unsafe { (*q).0.drain_host_only(invoke_cb); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_new() -> *mut CorkRustTimerWheel {
    Box::into_raw(Box::new(CorkRustTimerWheel(event_loop::TimerWheel::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_free(
    tw: *mut CorkRustTimerWheel,
    drop_cb: event_loop::CbDropFn,
) {
    if !tw.is_null() {
        unsafe {
            let boxed = Box::from_raw(tw);
            boxed.0.clear_all(drop_cb);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_schedule(
    tw: *mut CorkRustTimerWheel,
    now_ms: u64,
    delay_ms: u64,
    interval: u8,
    cb: *mut core::ffi::c_void,
    out_clamped_delay: *mut u64,
) -> u64 {
    if tw.is_null() {
        return 0;
    }
    let (id, clamped) = unsafe { (*tw).0.schedule(now_ms, delay_ms, interval != 0, cb) };
    if !out_clamped_delay.is_null() {
        unsafe { *out_clamped_delay = clamped; }
    }
    id
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_clear(
    tw: *mut CorkRustTimerWheel,
    id: u64,
    drop_cb: event_loop::CbDropFn,
) -> u8 {
    if tw.is_null() {
        return 0;
    }
    u8::from(unsafe { (*tw).0.clear(id, drop_cb) })
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_clear_all(
    tw: *mut CorkRustTimerWheel,
    drop_cb: event_loop::CbDropFn,
) {
    if !tw.is_null() {
        unsafe { (*tw).0.clear_all(drop_cb); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_size(tw: *const CorkRustTimerWheel) -> usize {
    if tw.is_null() {
        return 0;
    }
    unsafe { (*tw).0.size() }
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_next_deadline_ms(tw: *const CorkRustTimerWheel) -> u64 {
    if tw.is_null() {
        return 0;
    }
    unsafe { (*tw).0.next_deadline_ms() }
}

#[no_mangle]
pub extern "C" fn cork_rust_timer_wheel_fire_due(
    tw: *mut CorkRustTimerWheel,
    now_ms: u64,
    invoke_cb: event_loop::CbInvokeFn,
    clone_cb: event_loop::CbCloneFn,
    out_next_delay_ms: *mut u64,
) -> u8 {
    if tw.is_null() {
        return 0;
    }
    match unsafe { (*tw).0.fire_due(now_ms, invoke_cb, clone_cb) } {
        Some(delay) => {
            if !out_next_delay_ms.is_null() {
                unsafe { *out_next_delay_ms = delay; }
            }
            1
        }
        None => 0,
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_new() -> *mut CorkRustImmediateQueue {
    Box::into_raw(Box::new(CorkRustImmediateQueue(event_loop::ImmediateQueue::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_free(
    iq: *mut CorkRustImmediateQueue,
    drop_cb: event_loop::CbDropFn,
) {
    if !iq.is_null() {
        unsafe {
            let boxed = Box::from_raw(iq);
            boxed.0.drop_all(drop_cb);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_enqueue(
    iq: *mut CorkRustImmediateQueue,
    cb: *mut core::ffi::c_void,
) -> u64 {
    if iq.is_null() {
        return 0;
    }
    unsafe { (*iq).0.enqueue(cb) }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_clear(
    iq: *mut CorkRustImmediateQueue,
    id: u64,
    drop_cb: event_loop::CbDropFn,
) {
    if !iq.is_null() {
        unsafe { (*iq).0.clear(id, drop_cb); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_size(iq: *const CorkRustImmediateQueue) -> usize {
    if iq.is_null() {
        return 0;
    }
    unsafe { (*iq).0.size() }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_refed_count(iq: *const CorkRustImmediateQueue) -> usize {
    if iq.is_null() {
        return 0;
    }
    unsafe { (*iq).0.refed_size() }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_set_ref(
    iq: *mut CorkRustImmediateQueue,
    id: u64,
    refed: u8,
) {
    if !iq.is_null() {
        unsafe { (*iq).0.set_ref(id, refed != 0); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_defer_checkpoint_once(iq: *mut CorkRustImmediateQueue) {
    if !iq.is_null() {
        unsafe { (*iq).0.defer_checkpoint_once(); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_immediate_drain_turn(
    iq: *mut CorkRustImmediateQueue,
    invoke_cb: event_loop::CbInvokeFn,
    checkpoint_cb: event_loop::DrainHookFn,
    checkpoint_ctx: *mut core::ffi::c_void,
) {
    if !iq.is_null() {
        unsafe { (*iq).0.drain_turn(invoke_cb, checkpoint_cb, checkpoint_ctx); }
    }
}

// ---------------------------------------------------------------------------
// Buffer Codecs, Bulk Operations & Typed Readers/Writers FFI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn cork_rust_bytes_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe {
            let slice_ptr = core::ptr::slice_from_raw_parts_mut(ptr, len);
            let _ = Box::from_raw(slice_ptr);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_encoded_length(
    s: *const u8,
    s_len: usize,
    enc: *const c_char,
    enc_len: usize,
) -> usize {
    let input = if s.is_null() || s_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(s, s_len) }
    };
    buffer::encoded_length(input, str_from_raw(enc, enc_len))
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_encoded_write(
    s: *const u8,
    s_len: usize,
    dst: *mut u8,
    dst_len: usize,
    enc: *const c_char,
    enc_len: usize,
) -> usize {
    if dst.is_null() || dst_len == 0 {
        return 0;
    }
    let input = if s.is_null() || s_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(s, s_len) }
    };
    let out = unsafe { slice::from_raw_parts_mut(dst, dst_len) };
    buffer::encoded_write(input, out, str_from_raw(enc, enc_len))
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_to_string(
    data: *const u8,
    len: usize,
    enc: *const c_char,
    enc_len: usize,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) {
    let input = if data.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(data, len) }
    };
    let bytes = buffer::encoded_to_string(input, str_from_raw(enc, enc_len));
    let n = bytes.len();
    if n == 0 {
        if !out_ptr.is_null() {
            unsafe { *out_ptr = ptr::null_mut(); }
        }
        if !out_len.is_null() {
            unsafe { *out_len = 0; }
        }
        return;
    }
    let boxed = bytes.into_boxed_slice();
    let raw = Box::into_raw(boxed) as *mut u8;
    if !out_ptr.is_null() {
        unsafe { *out_ptr = raw; }
    }
    if !out_len.is_null() {
        unsafe { *out_len = n; }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_fill_pattern(
    dst: *mut u8,
    dst_len: usize,
    pat: *const u8,
    pat_len: usize,
    offset: usize,
    end: usize,
) {
    if dst.is_null() || dst_len == 0 || pat.is_null() || pat_len == 0 {
        return;
    }
    let out = unsafe { slice::from_raw_parts_mut(dst, dst_len) };
    let pattern = unsafe { slice::from_raw_parts(pat, pat_len) };
    buffer::fill_pattern(out, pattern, offset, end);
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_copy(
    src: *const u8,
    src_len: usize,
    dst: *mut u8,
    dst_len: usize,
    t0: usize,
    s0: usize,
    s1: usize,
) -> usize {
    if src.is_null() || dst.is_null() || t0 > dst_len || s0 > src_len || s1 > src_len {
        return 0;
    }
    let s_end = s1.max(s0);
    let mut n = s_end - s0;
    if n > dst_len - t0 {
        n = dst_len - t0;
    }
    if n > 0 {
        unsafe {
            ptr::copy(src.add(s0), dst.add(t0), n);
        }
    }
    n
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_compare(
    a: *const u8,
    a_len: usize,
    b: *const u8,
    b_len: usize,
) -> i32 {
    let sa = if a.is_null() || a_len == 0 { &[] } else { unsafe { slice::from_raw_parts(a, a_len) } };
    let sb = if b.is_null() || b_len == 0 { &[] } else { unsafe { slice::from_raw_parts(b, b_len) } };
    buffer::compare_slices(sa, sb)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_compare_ranges(
    a: *const u8,
    a_len: usize,
    s0: usize,
    s1: usize,
    b: *const u8,
    b_len: usize,
) -> i32 {
    let sa = if a.is_null() || a_len == 0 { &[] } else { unsafe { slice::from_raw_parts(a, a_len) } };
    let sb = if b.is_null() || b_len == 0 { &[] } else { unsafe { slice::from_raw_parts(b, b_len) } };
    buffer::compare_ranges(sa, s0, s1, sb)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_index_of_byte(
    data: *const u8,
    len: usize,
    val: u8,
    from: usize,
) -> i64 {
    let s = if data.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(data, len) } };
    buffer::index_of_byte(s, val, from)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_index_of_slice(
    data: *const u8,
    len: usize,
    needle: *const u8,
    nlen: usize,
    from: usize,
) -> i64 {
    let s = if data.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(data, len) } };
    let n = if needle.is_null() || nlen == 0 { &[] } else { unsafe { slice::from_raw_parts(needle, nlen) } };
    buffer::index_of_slice(s, n, from)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_last_index_of_byte(
    data: *const u8,
    len: usize,
    val: u8,
    off: f64,
) -> i64 {
    let s = if data.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(data, len) } };
    buffer::last_index_of_byte(s, val, off)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_last_index_of_slice(
    data: *const u8,
    len: usize,
    needle: *const u8,
    nlen: usize,
    off: f64,
) -> i64 {
    let s = if data.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(data, len) } };
    let n = if needle.is_null() || nlen == 0 { &[] } else { unsafe { slice::from_raw_parts(needle, nlen) } };
    buffer::last_index_of_slice(s, n, off)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_swap16(data: *mut u8, len: usize) {
    if !data.is_null() && len >= 2 {
        buffer::swap16(unsafe { slice::from_raw_parts_mut(data, len) });
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_swap32(data: *mut u8, len: usize) {
    if !data.is_null() && len >= 4 {
        buffer::swap32(unsafe { slice::from_raw_parts_mut(data, len) });
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_swap64(data: *mut u8, len: usize) {
    if !data.is_null() && len >= 8 {
        buffer::swap64(unsafe { slice::from_raw_parts_mut(data, len) });
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_read_uint(
    data: *const u8,
    len: usize,
    offset: usize,
    width: usize,
    be: u8,
) -> u32 {
    let s = if data.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(data, len) } };
    buffer::read_uint(s, offset, width, be != 0)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_write_uint(
    data: *mut u8,
    len: usize,
    value: u32,
    offset: usize,
    width: usize,
    be: u8,
) {
    if !data.is_null() && len > 0 {
        buffer::write_uint(unsafe { slice::from_raw_parts_mut(data, len) }, value, offset, width, be != 0);
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_read_bigint(
    data: *const u8,
    len: usize,
    offset: usize,
    width: usize,
    be: u8,
    is_signed: u8,
) -> i64 {
    let s = if data.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(data, len) } };
    buffer::read_bigint(s, offset, width, be != 0, is_signed != 0)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_write_bigint(
    data: *mut u8,
    len: usize,
    value: i64,
    offset: usize,
    width: usize,
    be: u8,
) {
    if !data.is_null() && len > 0 {
        buffer::write_bigint(unsafe { slice::from_raw_parts_mut(data, len) }, value, offset, width, be != 0);
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_read_float(
    data: *const u8,
    len: usize,
    offset: usize,
    be: u8,
    is_double: u8,
) -> f64 {
    let s = if data.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(data, len) } };
    buffer::read_float(s, offset, be != 0, is_double != 0)
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_write_float(
    data: *mut u8,
    len: usize,
    value: f64,
    offset: usize,
    be: u8,
    is_double: u8,
) {
    if !data.is_null() && len > 0 {
        buffer::write_float(unsafe { slice::from_raw_parts_mut(data, len) }, value, offset, be != 0, is_double != 0);
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_buf_parse_i64_decimal(s: *const u8, len: usize) -> i64 {
    let bytes = if s.is_null() || len == 0 { &[] } else { unsafe { slice::from_raw_parts(s, len) } };
    buffer::parse_i64_decimal(bytes)
}

// ---------------------------------------------------------------------------
// Worker Threads & MessagePort FFI
// ---------------------------------------------------------------------------

pub struct CorkRustWorkerEvents(worker::WorkerEvents);

#[repr(C)]
pub struct CorkRustWorkerStdioChunk {
    pub fd: i32,
    pub data: *mut u8,
    pub len: usize,
}

#[repr(C)]
pub struct CorkRustWorkerEventBatch {
    pub online: u8,
    pub exited: u8,
    pub exit_code: i32,
    pub error_message: *mut c_char,
    pub chunks: *mut CorkRustWorkerStdioChunk,
    pub num_chunks: usize,
}

#[no_mangle]
pub extern "C" fn cork_rust_ptr_list_free(items: *mut *mut core::ffi::c_void, count: usize) {
    if !items.is_null() && count > 0 {
        unsafe {
            let slice_ptr = core::ptr::slice_from_raw_parts_mut(items, count);
            let _ = Box::from_raw(slice_ptr);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_port_create_channel(out_id1: *mut i32, out_id2: *mut i32) {
    let (id1, id2) = worker::create_channel();
    if !out_id1.is_null() {
        unsafe { *out_id1 = id1; }
    }
    if !out_id2.is_null() {
        unsafe { *out_id2 = id2; }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_port_get_wake(id: i32) -> *mut core::ffi::c_void {
    worker::port_get_wake(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_port_attach(
    id: i32,
    new_wake: *mut core::ffi::c_void,
    out_installed: *mut u8,
    out_should_unref: *mut u8,
    out_should_wake: *mut u8,
) -> u8 {
    let (res, installed) = worker::attach_port(id, new_wake);
    if !out_installed.is_null() {
        unsafe { *out_installed = u8::from(installed); }
    }
    if !out_should_unref.is_null() {
        unsafe { *out_should_unref = u8::from(res.should_unref); }
    }
    if !out_should_wake.is_null() {
        unsafe { *out_should_wake = u8::from(res.should_wake); }
    }
    u8::from(res.ok)
}

#[no_mangle]
pub extern "C" fn cork_rust_port_start(
    id: i32,
    out_should_ref: *mut u8,
    out_should_wake: *mut u8,
) -> *mut core::ffi::c_void {
    let res = worker::start_port(id);
    if !out_should_ref.is_null() {
        unsafe { *out_should_ref = u8::from(res.should_ref); }
    }
    if !out_should_wake.is_null() {
        unsafe { *out_should_wake = u8::from(res.should_wake); }
    }
    res.wake
}

#[no_mangle]
pub extern "C" fn cork_rust_port_ref(
    id: i32,
    refed: u8,
    out_should_ref: *mut u8,
) -> *mut core::ffi::c_void {
    let res = worker::ref_port(id, refed != 0);
    if !out_should_ref.is_null() {
        unsafe { *out_should_ref = u8::from(res.should_ref); }
    }
    res.wake
}

#[no_mangle]
pub extern "C" fn cork_rust_port_detach(id: i32) -> *mut core::ffi::c_void {
    worker::detach_port(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_port_close(
    id: i32,
    out_self_wake: *mut *mut core::ffi::c_void,
    out_peer_wake: *mut *mut core::ffi::c_void,
) {
    let (sw, pw) = worker::close_port(id);
    if !out_self_wake.is_null() {
        unsafe { *out_self_wake = sw; }
    }
    if !out_peer_wake.is_null() {
        unsafe { *out_peer_wake = pw; }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_port_force_close(id: i32, take_wake: u8) -> *mut core::ffi::c_void {
    worker::force_close_port(id, take_wake != 0)
}

#[no_mangle]
pub extern "C" fn cork_rust_port_post_check(id: i32) -> i32 {
    worker::post_check_peer(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_port_enqueue(
    peer_id: i32,
    msg_ptr: *mut core::ffi::c_void,
    out_peer_wake: *mut *mut core::ffi::c_void,
) -> u8 {
    let (ok, wake) = worker::enqueue_on_port(peer_id, msg_ptr);
    if !out_peer_wake.is_null() {
        unsafe { *out_peer_wake = wake; }
    }
    u8::from(ok)
}

#[no_mangle]
pub extern "C" fn cork_rust_port_receive(id: i32) -> *mut core::ffi::c_void {
    worker::receive_message(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_port_drain(
    id: i32,
    out_msgs: *mut *mut *mut core::ffi::c_void,
    out_count: *mut usize,
    out_closed: *mut u8,
) {
    let (msgs, closed) = worker::drain_port(id);
    if !out_closed.is_null() {
        unsafe { *out_closed = u8::from(closed); }
    }
    let count = msgs.len();
    if count == 0 {
        if !out_msgs.is_null() {
            unsafe { *out_msgs = ptr::null_mut(); }
        }
        if !out_count.is_null() {
            unsafe { *out_count = 0; }
        }
        return;
    }
    let boxed = msgs.into_boxed_slice();
    let raw = Box::into_raw(boxed) as *mut *mut core::ffi::c_void;
    if !out_msgs.is_null() {
        unsafe { *out_msgs = raw; }
    }
    if !out_count.is_null() {
        unsafe { *out_count = count; }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_port_take_wake(id: i32) -> *mut core::ffi::c_void {
    worker::take_port_wake(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_new() -> *mut CorkRustWorkerEvents {
    Box::into_raw(Box::new(CorkRustWorkerEvents(worker::WorkerEvents::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_free(ev: *mut CorkRustWorkerEvents) {
    if !ev.is_null() {
        unsafe { let _ = Box::from_raw(ev); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_set_wake(
    ev: *mut CorkRustWorkerEvents,
    wake: *mut core::ffi::c_void,
) {
    if !ev.is_null() {
        unsafe { (*ev).0.set_parent_wake(wake); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_get_wake(
    ev: *const CorkRustWorkerEvents,
) -> *mut core::ffi::c_void {
    if ev.is_null() {
        return ptr::null_mut();
    }
    unsafe { (*ev).0.get_parent_wake() }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_take_wake(
    ev: *mut CorkRustWorkerEvents,
) -> *mut core::ffi::c_void {
    if ev.is_null() {
        return ptr::null_mut();
    }
    unsafe { (*ev).0.take_parent_wake() }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_push_stdio(
    ev: *mut CorkRustWorkerEvents,
    fd: i32,
    data: *const u8,
    len: usize,
) -> *mut core::ffi::c_void {
    if ev.is_null() {
        return ptr::null_mut();
    }
    let slice = if data.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(data, len) }
    };
    unsafe { (*ev).0.push_stdio(fd, slice) }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_mark_online(
    ev: *mut CorkRustWorkerEvents,
) -> *mut core::ffi::c_void {
    if ev.is_null() {
        return ptr::null_mut();
    }
    unsafe { (*ev).0.mark_online() }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_set_error_if_empty(
    ev: *mut CorkRustWorkerEvents,
    msg: *const c_char,
    len: usize,
) {
    if !ev.is_null() {
        unsafe { (*ev).0.set_error_if_empty(str_from_raw(msg, len)); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_mark_exit(
    ev: *mut CorkRustWorkerEvents,
    code: i32,
    err_msg: *const c_char,
    err_len: usize,
) -> *mut core::ffi::c_void {
    if ev.is_null() {
        return ptr::null_mut();
    }
    let err = if err_msg.is_null() || err_len == 0 {
        None
    } else {
        Some(str_from_raw(err_msg, err_len))
    };
    unsafe { (*ev).0.mark_exit(code, err) }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_events_drain(
    ev: *mut CorkRustWorkerEvents,
    out_batch: *mut CorkRustWorkerEventBatch,
) {
    if ev.is_null() || out_batch.is_null() {
        return;
    }
    let batch = unsafe { (*ev).0.drain() };
    let mut chunks_vec = Vec::with_capacity(batch.stdio_chunks.len());
    for (fd, bytes) in batch.stdio_chunks {
        let len = bytes.len();
        let data = if len == 0 {
            ptr::null_mut()
        } else {
            Box::into_raw(bytes.into_boxed_slice()) as *mut u8
        };
        chunks_vec.push(CorkRustWorkerStdioChunk { fd, data, len });
    }
    let num_chunks = chunks_vec.len();
    let chunks_ptr = if num_chunks == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(chunks_vec.into_boxed_slice()) as *mut CorkRustWorkerStdioChunk
    };
    unsafe {
        (*out_batch).online = u8::from(batch.online);
        (*out_batch).exited = u8::from(batch.exited);
        (*out_batch).exit_code = batch.exit_code;
        (*out_batch).error_message = to_c_string(batch.error_message);
        (*out_batch).chunks = chunks_ptr;
        (*out_batch).num_chunks = num_chunks;
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_worker_event_batch_free(batch: *mut CorkRustWorkerEventBatch) {
    if batch.is_null() {
        return;
    }
    unsafe {
        cork_rust_string_free((*batch).error_message);
        if !(*batch).chunks.is_null() && (*batch).num_chunks > 0 {
            let slice_ptr = core::ptr::slice_from_raw_parts_mut((*batch).chunks, (*batch).num_chunks);
            let boxed = Box::from_raw(slice_ptr);
            for c in boxed.iter() {
                cork_rust_bytes_free(c.data, c.len);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Timers Binding State Machine FFI
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct CorkRustTimerRearm {
    pub handle_ptr: *mut core::ffi::c_void,
    pub remaining_ms: u64,
}

#[repr(C)]
pub struct CorkRustTimerDrainPlan {
    pub entered: u8,
    pub ready_ids: *mut i64,
    pub num_ready: usize,
    pub rearms: *mut CorkRustTimerRearm,
    pub num_rearms: usize,
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_alloc_id() -> i64 {
    timers::alloc_id()
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_register(
    id: i64,
    handle_ptr: *mut core::ffi::c_void,
    repeat: u8,
) {
    timers::register_timer(id, handle_ptr, repeat != 0);
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_set_deadline(id: i64, deadline_ms: u64) {
    timers::set_deadline(id, deadline_ms);
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_mark_due(id: i64) -> u8 {
    u8::from(timers::mark_due(id))
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_stop(
    id: i64,
    out_was_active: *mut u8,
) -> *mut core::ffi::c_void {
    let (h, was_active) = timers::stop_timer(id);
    if !out_was_active.is_null() {
        unsafe { *out_was_active = u8::from(was_active); }
    }
    h
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_lookup(id: i64) -> *mut core::ffi::c_void {
    timers::lookup_handle(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_refresh(
    id: i64,
    now_ms: u64,
    delay_ms: u64,
    out_timeout_ms: *mut u64,
    out_repeat_ms: *mut u64,
) -> *mut core::ffi::c_void {
    let (h, t, r) = timers::refresh_timer(id, now_ms, delay_ms);
    if !out_timeout_ms.is_null() {
        unsafe { *out_timeout_ms = t; }
    }
    if !out_repeat_ms.is_null() {
        unsafe { *out_repeat_ms = r; }
    }
    h
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_active_count() -> usize {
    timers::active_count()
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_register_immediate(id: i64, loop_id: u64) {
    timers::register_immediate(id, loop_id);
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_take_immediate(id: i64, out_loop_id: *mut u64) -> u8 {
    match timers::take_immediate(id) {
        Some(lid) => {
            if !out_loop_id.is_null() {
                unsafe { *out_loop_id = lid; }
            }
            1
        }
        None => 0,
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_lookup_immediate(id: i64, out_loop_id: *mut u64) -> u8 {
    match timers::lookup_immediate(id) {
        Some(lid) => {
            if !out_loop_id.is_null() {
                unsafe { *out_loop_id = lid; }
            }
            1
        }
        None => 0,
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_begin_drain(
    iter_start_ms: u64,
    now_ms: u64,
    out_plan: *mut CorkRustTimerDrainPlan,
) {
    if out_plan.is_null() {
        return;
    }
    let plan = timers::begin_drain(iter_start_ms, now_ms);
    let num_ready = plan.ready_ids.len();
    let ready_ptr = if num_ready == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(plan.ready_ids.into_boxed_slice()) as *mut i64
    };
    let rearms_vec: Vec<CorkRustTimerRearm> = plan
        .rearm_handles
        .into_iter()
        .map(|(handle_ptr, remaining_ms)| CorkRustTimerRearm {
            handle_ptr,
            remaining_ms,
        })
        .collect();
    let num_rearms = rearms_vec.len();
    let rearms_ptr = if num_rearms == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(rearms_vec.into_boxed_slice()) as *mut CorkRustTimerRearm
    };
    unsafe {
        (*out_plan).entered = u8::from(plan.entered);
        (*out_plan).ready_ids = ready_ptr;
        (*out_plan).num_ready = num_ready;
        (*out_plan).rearms = rearms_ptr;
        (*out_plan).num_rearms = num_rearms;
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_drain_plan_free(plan: *mut CorkRustTimerDrainPlan) {
    if plan.is_null() {
        return;
    }
    unsafe {
        if !(*plan).ready_ids.is_null() && (*plan).num_ready > 0 {
            let sp = core::ptr::slice_from_raw_parts_mut((*plan).ready_ids, (*plan).num_ready);
            let _ = Box::from_raw(sp);
        }
        if !(*plan).rearms.is_null() && (*plan).num_rearms > 0 {
            let sp = core::ptr::slice_from_raw_parts_mut((*plan).rearms, (*plan).num_rearms);
            let _ = Box::from_raw(sp);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_prepare_fire(id: i64) -> *mut core::ffi::c_void {
    timers::prepare_fire(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_finish_fire(id: i64) -> *mut core::ffi::c_void {
    timers::finish_fire(id)
}

#[no_mangle]
pub extern "C" fn cork_rust_timers_end_drain(advance_turn: u8) {
    timers::end_drain(advance_turn != 0);
}

// ---------------------------------------------------------------------------
// Networking & DNS Event Queues FFI
// ---------------------------------------------------------------------------

pub struct CorkRustNetEventQueue(net::NetEventQueue);
pub struct CorkRustUdpEventQueue(net::UdpEventQueue);

#[repr(C)]
pub struct CorkRustNetEvent {
    pub r#type: i16,
    pub code: i32,
    pub extra: i32,
    pub data: *mut u8,
    pub len: usize,
}

#[repr(C)]
pub struct CorkRustUdpEvent {
    pub r#type: i16,
    pub code: i32,
    pub extra: i32,
    pub bytes: i32,
    pub address: *mut c_char,
    pub data: *mut u8,
    pub len: usize,
    pub req_ptr: *mut core::ffi::c_void,
}

#[repr(C)]
pub struct CorkRustCaresCompletion {
    pub req_ptr: *mut core::ffi::c_void,
    pub status: i32,
    pub addresses: *mut *mut c_char,
    pub num_addresses: usize,
    pub hostname: *mut c_char,
    pub service: *mut c_char,
}

#[no_mangle]
pub extern "C" fn cork_rust_net_next_socket_id() -> i32 {
    net::next_socket_id()
}

#[no_mangle]
pub extern "C" fn cork_rust_net_next_write_token() -> i32 {
    net::next_write_token()
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_next_id() -> i32 {
    net::next_udp_id()
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_next_send_token() -> i32 {
    net::next_send_token()
}

#[no_mangle]
pub extern "C" fn cork_rust_net_queue_new() -> *mut CorkRustNetEventQueue {
    Box::into_raw(Box::new(CorkRustNetEventQueue(net::NetEventQueue::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_net_queue_free(q: *mut CorkRustNetEventQueue) {
    if !q.is_null() {
        unsafe { let _ = Box::from_raw(q); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_net_queue_push(
    q: *mut CorkRustNetEventQueue,
    event_type: i16,
    code: i32,
    extra: i32,
    data: *const u8,
    len: usize,
) {
    if q.is_null() {
        return;
    }
    let slice = if data.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(data, len) }
    };
    unsafe { (*q).0.push(event_type, code, extra, slice); }
}

#[no_mangle]
pub extern "C" fn cork_rust_net_queue_is_empty(q: *const CorkRustNetEventQueue) -> u8 {
    if q.is_null() {
        return 1;
    }
    u8::from(unsafe { (*q).0.is_empty() })
}

#[no_mangle]
pub extern "C" fn cork_rust_net_queue_drain(
    q: *mut CorkRustNetEventQueue,
    out_events: *mut *mut CorkRustNetEvent,
    out_count: *mut usize,
) {
    if q.is_null() {
        if !out_events.is_null() { unsafe { *out_events = ptr::null_mut(); } }
        if !out_count.is_null() { unsafe { *out_count = 0; } }
        return;
    }
    let drained = unsafe { (*q).0.drain() };
    let mut vec = Vec::with_capacity(drained.len());
    for ev in drained {
        let len = ev.data.len();
        let data = if len == 0 {
            ptr::null_mut()
        } else {
            Box::into_raw(ev.data.into_boxed_slice()) as *mut u8
        };
        vec.push(CorkRustNetEvent {
            r#type: ev.event_type,
            code: ev.code,
            extra: ev.extra,
            data,
            len,
        });
    }
    let count = vec.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(vec.into_boxed_slice()) as *mut CorkRustNetEvent
    };
    if !out_events.is_null() { unsafe { *out_events = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_net_events_free(events: *mut CorkRustNetEvent, count: usize) {
    if !events.is_null() && count > 0 {
        unsafe {
            let sp = core::ptr::slice_from_raw_parts_mut(events, count);
            let boxed = Box::from_raw(sp);
            for ev in boxed.iter() {
                cork_rust_bytes_free(ev.data, ev.len);
            }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_dns_queue_push(ev_ptr: *mut core::ffi::c_void) {
    net::dns_queue_push(ev_ptr);
}

#[no_mangle]
pub extern "C" fn cork_rust_dns_queue_drain(
    out_ptrs: *mut *mut *mut core::ffi::c_void,
    out_count: *mut usize,
) {
    let drained = net::dns_queue_drain();
    let count = drained.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(drained.into_boxed_slice()) as *mut *mut core::ffi::c_void
    };
    if !out_ptrs.is_null() { unsafe { *out_ptrs = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_queue_new() -> *mut CorkRustUdpEventQueue {
    Box::into_raw(Box::new(CorkRustUdpEventQueue(net::UdpEventQueue::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_queue_free(
    q: *mut CorkRustUdpEventQueue,
    drop_req: net::DropPtrFn,
) {
    if !q.is_null() {
        unsafe {
            let boxed = Box::from_raw(q);
            boxed.0.drop_all(drop_req);
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_queue_push(
    q: *mut CorkRustUdpEventQueue,
    event_type: i16,
    code: i32,
    extra: i32,
    bytes: i32,
    address: *const c_char,
    address_len: usize,
    data: *const u8,
    len: usize,
    req_ptr: *mut core::ffi::c_void,
) {
    if q.is_null() {
        return;
    }
    let slice = if data.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(data, len) }
    };
    unsafe {
        (*q).0.push(
            event_type,
            code,
            extra,
            bytes,
            str_from_raw(address, address_len).to_string(),
            slice,
            req_ptr,
        );
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_queue_is_empty(q: *const CorkRustUdpEventQueue) -> u8 {
    if q.is_null() {
        return 1;
    }
    u8::from(unsafe { (*q).0.is_empty() })
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_queue_drain(
    q: *mut CorkRustUdpEventQueue,
    out_events: *mut *mut CorkRustUdpEvent,
    out_count: *mut usize,
) {
    if q.is_null() {
        if !out_events.is_null() { unsafe { *out_events = ptr::null_mut(); } }
        if !out_count.is_null() { unsafe { *out_count = 0; } }
        return;
    }
    let drained = unsafe { (*q).0.drain() };
    let mut vec = Vec::with_capacity(drained.len());
    for ev in drained {
        let len = ev.data.len();
        let data = if len == 0 {
            ptr::null_mut()
        } else {
            Box::into_raw(ev.data.into_boxed_slice()) as *mut u8
        };
        vec.push(CorkRustUdpEvent {
            r#type: ev.event_type,
            code: ev.code,
            extra: ev.extra,
            bytes: ev.bytes,
            address: to_c_string(ev.address),
            data,
            len,
            req_ptr: ev.req_ptr,
        });
    }
    let count = vec.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(vec.into_boxed_slice()) as *mut CorkRustUdpEvent
    };
    if !out_events.is_null() { unsafe { *out_events = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_udp_events_free(events: *mut CorkRustUdpEvent, count: usize) {
    if !events.is_null() && count > 0 {
        unsafe {
            let sp = core::ptr::slice_from_raw_parts_mut(events, count);
            let boxed = Box::from_raw(sp);
            for ev in boxed.iter() {
                cork_rust_string_free(ev.address);
                cork_rust_bytes_free(ev.data, ev.len);
            }
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_cares_push(
    req_ptr: *mut core::ffi::c_void,
    status: i32,
    order: i32,
    addrs: *const *const c_char,
    addr_lens: *const usize,
    num_addrs: usize,
    hostname: *const c_char,
    hostname_len: usize,
    service: *const c_char,
    service_len: usize,
) {
    let addr_vec = read_string_list(addrs, addr_lens, num_addrs);
    net::cares_push(
        req_ptr,
        status,
        order,
        addr_vec,
        str_from_raw(hostname, hostname_len).to_string(),
        str_from_raw(service, service_len).to_string(),
    );
}

#[no_mangle]
pub extern "C" fn cork_rust_cares_drain(
    out_items: *mut *mut CorkRustCaresCompletion,
    out_count: *mut usize,
) {
    let drained = net::cares_drain();
    let mut vec = Vec::with_capacity(drained.len());
    for item in drained {
        let mut addrs_ptr: *mut *mut c_char = ptr::null_mut();
        let mut num_addrs: usize = 0;
        write_string_list(item.addresses, &mut addrs_ptr, &mut num_addrs);
        vec.push(CorkRustCaresCompletion {
            req_ptr: item.req_ptr,
            status: item.status,
            addresses: addrs_ptr,
            num_addresses: num_addrs,
            hostname: to_c_string(item.hostname),
            service: to_c_string(item.service),
        });
    }
    let count = vec.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(vec.into_boxed_slice()) as *mut CorkRustCaresCompletion
    };
    if !out_items.is_null() { unsafe { *out_items = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_cares_list_free(items: *mut CorkRustCaresCompletion, count: usize) {
    if !items.is_null() && count > 0 {
        unsafe {
            let sp = core::ptr::slice_from_raw_parts_mut(items, count);
            let boxed = Box::from_raw(sp);
            for item in boxed.iter() {
                cork_rust_string_list_free(item.addresses, item.num_addresses);
                cork_rust_string_free(item.hostname);
                cork_rust_string_free(item.service);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Child Process FFI
// ---------------------------------------------------------------------------

pub struct CorkRustLineBuffer(child_process::LineBuffer);

#[repr(C)]
pub struct CorkRustStdioSlot {
    pub kind: i32,
    pub fd: i32,
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_parse_stdio_str(s: *const c_char, len: usize) -> CorkRustStdioSlot {
    let slot = child_process::parse_stdio_str(str_from_raw(s, len));
    CorkRustStdioSlot { kind: slot.kind, fd: slot.fd }
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_signal_number(name: *const c_char, len: usize) -> i32 {
    child_process::signal_number(str_from_raw(name, len))
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_signal_name(sig: i32) -> *const c_char {
    match child_process::signal_name_cstr(sig) {
        Some(bytes) => bytes.as_ptr() as *const c_char,
        None => ptr::null(),
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_linebuf_new() -> *mut CorkRustLineBuffer {
    Box::into_raw(Box::new(CorkRustLineBuffer(child_process::LineBuffer::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_linebuf_free(buf: *mut CorkRustLineBuffer) {
    if !buf.is_null() {
        unsafe { let _ = Box::from_raw(buf); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_linebuf_append(
    buf: *mut CorkRustLineBuffer,
    data: *const u8,
    len: usize,
) {
    if buf.is_null() || data.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { slice::from_raw_parts(data, len) };
    unsafe { (*buf).0.append(slice); }
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_linebuf_pop_line(
    buf: *mut CorkRustLineBuffer,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
) -> u8 {
    if buf.is_null() {
        if !out_ptr.is_null() { unsafe { *out_ptr = ptr::null_mut(); } }
        if !out_len.is_null() { unsafe { *out_len = 0; } }
        return 0;
    }
    match unsafe { (*buf).0.pop_line() } {
        Some(line) => {
            let len = line.len();
            let raw = if len == 0 {
                ptr::null_mut()
            } else {
                Box::into_raw(line.into_boxed_slice()) as *mut u8
            };
            if !out_ptr.is_null() { unsafe { *out_ptr = raw; } }
            if !out_len.is_null() { unsafe { *out_len = len; } }
            1
        }
        None => {
            if !out_ptr.is_null() { unsafe { *out_ptr = ptr::null_mut(); } }
            if !out_len.is_null() { unsafe { *out_len = 0; } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_child_register(pid: i32, child_ptr: *mut core::ffi::c_void) {
    child_process::child_register(pid, child_ptr);
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_child_get(pid: i32) -> *mut core::ffi::c_void {
    child_process::child_get(pid)
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_child_remove(pid: i32) {
    child_process::child_remove(pid);
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_child_schedule_drain(child_ptr: *mut core::ffi::c_void) {
    child_process::child_schedule_drain(child_ptr);
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_child_drain(
    out_ptrs: *mut *mut *mut core::ffi::c_void,
    out_count: *mut usize,
) {
    let drained = child_process::child_drain();
    let count = drained.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(drained.into_boxed_slice()) as *mut *mut core::ffi::c_void
    };
    if !out_ptrs.is_null() { unsafe { *out_ptrs = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_proc_ipc_register(fd: i32, ch_ptr: *mut core::ffi::c_void) {
    child_process::proc_ipc_register(fd, ch_ptr);
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_proc_ipc_get(fd: i32) -> *mut core::ffi::c_void {
    child_process::proc_ipc_get(fd)
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_proc_ipc_remove(fd: i32) {
    child_process::proc_ipc_remove(fd);
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_proc_ipc_schedule_drain(ch_ptr: *mut core::ffi::c_void) {
    child_process::proc_ipc_schedule_drain(ch_ptr);
}

#[no_mangle]
pub extern "C" fn cork_rust_cp_proc_ipc_drain(
    out_ptrs: *mut *mut *mut core::ffi::c_void,
    out_count: *mut usize,
) {
    let drained = child_process::proc_ipc_drain();
    let count = drained.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(drained.into_boxed_slice()) as *mut *mut core::ffi::c_void
    };
    if !out_ptrs.is_null() { unsafe { *out_ptrs = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
}

// ---------------------------------------------------------------------------
// Filesystem FFI
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct CorkRustStatTimes {
    pub atime_ms: f64,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub birthtime_ms: f64,
    pub atime_ns: i64,
    pub mtime_ns: i64,
    pub ctime_ns: i64,
    pub birthtime_ns: i64,
}

#[repr(C)]
pub struct CorkRustDirEntry {
    pub name: *mut c_char,
    pub parent_path: *mut c_char,
    pub encoding: *mut c_char,
    pub entry_type: i32,
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_parse_open_flags(flag: *const c_char, len: usize) -> u32 {
    fs::parse_open_flags(str_from_raw(flag, len))
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_seconds_to_timespec(
    sec: f64,
    out_sec: *mut i64,
    out_nsec: *mut i64,
) {
    let (s, ns) = fs::seconds_to_timespec(sec);
    if !out_sec.is_null() { unsafe { *out_sec = s; } }
    if !out_nsec.is_null() { unsafe { *out_nsec = ns; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_compute_stat_times(
    uv_atime_s: i64,
    uv_atime_ns: i64,
    uv_mtime_s: i64,
    uv_mtime_ns: i64,
    uv_ctime_s: i64,
    uv_ctime_ns: i64,
    uv_btime_s: i64,
    uv_btime_ns: i64,
    has_posix: u8,
    posix_atime_s: i64,
    posix_atime_ns: i64,
    posix_mtime_s: i64,
    posix_mtime_ns: i64,
    posix_ctime_s: i64,
    posix_ctime_ns: i64,
) -> CorkRustStatTimes {
    let st = fs::compute_stat_times(
        uv_atime_s, uv_atime_ns,
        uv_mtime_s, uv_mtime_ns,
        uv_ctime_s, uv_ctime_ns,
        uv_btime_s, uv_btime_ns,
        has_posix != 0,
        posix_atime_s, posix_atime_ns,
        posix_mtime_s, posix_mtime_ns,
        posix_ctime_s, posix_ctime_ns,
    );
    CorkRustStatTimes {
        atime_ms: st.atime_ms,
        mtime_ms: st.mtime_ms,
        ctime_ms: st.ctime_ms,
        birthtime_ms: st.birthtime_ms,
        atime_ns: st.atime_ns,
        mtime_ns: st.mtime_ns,
        ctime_ns: st.ctime_ns,
        birthtime_ns: st.birthtime_ns,
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_watch_stat_changed(
    has_prev: u8,
    prev_existed: u8,
    prev_mtime_s: i64,
    prev_mtime_ns: i64,
    prev_size: u64,
    prev_ino: u64,
    curr_mtime_s: i64,
    curr_mtime_ns: i64,
    curr_size: u64,
    curr_ino: u64,
) -> u8 {
    u8::from(fs::watch_stat_changed(
        has_prev != 0,
        prev_existed != 0,
        prev_mtime_s,
        prev_mtime_ns,
        prev_size,
        prev_ino,
        curr_mtime_s,
        curr_mtime_ns,
        curr_size,
        curr_ino,
    ))
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_req_track(
    uv_req_key: *mut core::ffi::c_void,
    fs_req_ptr: *mut core::ffi::c_void,
) {
    fs::req_track(uv_req_key, fs_req_ptr);
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_req_take(uv_req_key: *mut core::ffi::c_void) -> *mut core::ffi::c_void {
    fs::req_take(uv_req_key)
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_completed_push(fs_req_ptr: *mut core::ffi::c_void) {
    fs::completed_push(fs_req_ptr);
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_completed_drain(
    out_ptrs: *mut *mut *mut core::ffi::c_void,
    out_count: *mut usize,
) {
    let drained = fs::completed_drain();
    let count = drained.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(drained.into_boxed_slice()) as *mut *mut core::ffi::c_void
    };
    if !out_ptrs.is_null() { unsafe { *out_ptrs = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_dir_open(
    path: *const c_char,
    path_len: usize,
    encoding: *const c_char,
    encoding_len: usize,
) -> i32 {
    fs::dir_open(
        str_from_raw(path, path_len).to_string(),
        str_from_raw(encoding, encoding_len).to_string(),
    )
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_dir_push_entry(
    id: i32,
    name: *const c_char,
    name_len: usize,
    entry_type: i32,
) {
    fs::dir_push_entry(id, str_from_raw(name, name_len).to_string(), entry_type);
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_dir_read_next(id: i32, out_entry: *mut CorkRustDirEntry) -> i32 {
    match fs::dir_read_next(id) {
        Ok(Some(e)) => {
            if !out_entry.is_null() {
                unsafe {
                    (*out_entry).name = to_c_string(e.name);
                    (*out_entry).parent_path = to_c_string(e.parent_path);
                    (*out_entry).encoding = to_c_string(e.encoding);
                    (*out_entry).entry_type = e.entry_type;
                }
            }
            1
        }
        Ok(None) => 0,
        Err(()) => -1,
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_dir_entry_free(entry: *mut CorkRustDirEntry) {
    if !entry.is_null() {
        unsafe {
            cork_rust_string_free((*entry).name);
            cork_rust_string_free((*entry).parent_path);
            cork_rust_string_free((*entry).encoding);
            (*entry).name = ptr::null_mut();
            (*entry).parent_path = ptr::null_mut();
            (*entry).encoding = ptr::null_mut();
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_fs_dir_close(id: i32) -> i32 {
    if fs::dir_close(id) { 0 } else { -1 }
}

// ---------------------------------------------------------------------------
// Process & OS FFI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn cork_rust_proc_hrtime_split(ns: u64, out_sec: *mut u64, out_nsec: *mut u64) {
    let (s, rem) = process_os::hrtime_split(ns);
    if !out_sec.is_null() { unsafe { *out_sec = s; } }
    if !out_nsec.is_null() { unsafe { *out_nsec = rem; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_proc_cpu_usage_delta(
    user_sec: i64,
    user_usec: i64,
    sys_sec: i64,
    sys_usec: i64,
    has_prev: u8,
    prev_user: i64,
    prev_sys: i64,
    out_user: *mut i64,
    out_sys: *mut i64,
) {
    let (u, s) = process_os::cpu_usage_delta(
        user_sec, user_usec, sys_sec, sys_usec,
        has_prev != 0, prev_user, prev_sys,
    );
    if !out_user.is_null() { unsafe { *out_user = u; } }
    if !out_sys.is_null() { unsafe { *out_sys = s; } }
}

#[no_mangle]
pub extern "C" fn cork_rust_proc_parse_cred_int(
    s: *const c_char,
    len: usize,
    out_id: *mut u32,
) -> u8 {
    match process_os::parse_cred_int(str_from_raw(s, len)) {
        Some(id) => {
            if !out_id.is_null() { unsafe { *out_id = id; } }
            1
        }
        None => 0,
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_os_format_mac(mac: *const u8, out: *mut c_char) {
    if mac.is_null() || out.is_null() {
        return;
    }
    let slice = unsafe { slice::from_raw_parts(mac, 6) };
    let arr: [u8; 6] = [slice[0], slice[1], slice[2], slice[3], slice[4], slice[5]];
    let formatted = process_os::format_mac(&arr);
    unsafe {
        ptr::copy_nonoverlapping(formatted.as_ptr(), out as *mut u8, 18);
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_os_netmask_prefix(bytes: *const u8, len: usize) -> i32 {
    if bytes.is_null() || len == 0 {
        return 0;
    }
    let slice = unsafe { slice::from_raw_parts(bytes, len) };
    process_os::netmask_prefix(slice)
}

#[no_mangle]
pub extern "C" fn cork_rust_os_format_cidr(
    addr: *const c_char,
    addr_len: usize,
    mask_bytes: *const u8,
    mask_len: usize,
) -> *mut c_char {
    let mask = if mask_bytes.is_null() || mask_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(mask_bytes, mask_len) }
    };
    to_c_string(process_os::format_cidr(str_from_raw(addr, addr_len), mask))
}

// ---------------------------------------------------------------------------
// Crypto, TLS, & Zlib FFI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn cork_rust_crypto_format_uuid_v4(raw: *const u8, out: *mut c_char) {
    if raw.is_null() || out.is_null() {
        return;
    }
    let slice = unsafe { slice::from_raw_parts(raw, 16) };
    let mut arr = [0u8; 16];
    arr.copy_from_slice(slice);
    let formatted = crypto_tls_zlib::format_uuid_v4(&arr);
    unsafe {
        ptr::copy_nonoverlapping(formatted.as_ptr(), out as *mut u8, 37);
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_crypto_random_int_limit(span: u32) -> u32 {
    crypto_tls_zlib::random_int_limit(span)
}

#[no_mangle]
pub extern "C" fn cork_rust_crypto_timing_safe_equal(
    a: *const u8,
    b: *const u8,
    len: usize,
) -> u8 {
    if len == 0 {
        return 1;
    }
    if a.is_null() || b.is_null() {
        return 0;
    }
    let sa = unsafe { slice::from_raw_parts(a, len) };
    let sb = unsafe { slice::from_raw_parts(b, len) };
    u8::from(crypto_tls_zlib::timing_safe_equal(sa, sb))
}

#[no_mangle]
pub extern "C" fn cork_rust_tls_alpn_wire_match(
    wire: *const u8,
    wire_len: usize,
    name: *const u8,
    name_len: usize,
) -> u8 {
    let w = if wire.is_null() || wire_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(wire, wire_len) }
    };
    let n = if name.is_null() || name_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(name, name_len) }
    };
    u8::from(crypto_tls_zlib::alpn_wire_match(w, n))
}

#[no_mangle]
pub extern "C" fn cork_rust_handle_reg_insert(
    domain: u32,
    ptr_val: *mut core::ffi::c_void,
    drop_fn: Option<crypto_tls_zlib::HandleDropFn>,
) -> i32 {
    crypto_tls_zlib::handle_insert(domain, ptr_val, drop_fn)
}

#[no_mangle]
pub extern "C" fn cork_rust_handle_reg_get(domain: u32, id: i32) -> *mut core::ffi::c_void {
    crypto_tls_zlib::handle_get(domain, id)
}

#[no_mangle]
pub extern "C" fn cork_rust_handle_reg_destroy(domain: u32, id: i32) -> u8 {
    u8::from(crypto_tls_zlib::handle_destroy(domain, id))
}

// ---------------------------------------------------------------------------
// N-API FFI
// ---------------------------------------------------------------------------

pub struct CorkRustTsfnQueue(napi::TsfnQueue);
pub struct CorkRustCleanupHooks(napi::CleanupHooks);

#[no_mangle]
pub extern "C" fn cork_rust_napi_tsfn_new(
    max_queue_size: usize,
    initial_thread_count: usize,
) -> *mut CorkRustTsfnQueue {
    Box::into_raw(Box::new(CorkRustTsfnQueue(napi::TsfnQueue::new(
        max_queue_size,
        initial_thread_count,
    ))))
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_tsfn_free(q: *mut CorkRustTsfnQueue) {
    if !q.is_null() {
        unsafe { let _ = Box::from_raw(q); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_tsfn_call(
    q: *mut CorkRustTsfnQueue,
    data: *mut core::ffi::c_void,
) -> i32 {
    if q.is_null() {
        return napi::TSFN_CLOSING;
    }
    unsafe { (*q).0.call(data) }
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_tsfn_acquire(q: *mut CorkRustTsfnQueue) -> i32 {
    if q.is_null() {
        return napi::TSFN_CLOSING;
    }
    unsafe { (*q).0.acquire() }
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_tsfn_release(
    q: *mut CorkRustTsfnQueue,
    abort: u8,
    out_should_signal: *mut u8,
) -> i32 {
    if q.is_null() {
        if !out_should_signal.is_null() { unsafe { *out_should_signal = 0; } }
        return napi::TSFN_CLOSING;
    }
    let (status, should_signal) = unsafe { (*q).0.release(abort != 0) };
    if !out_should_signal.is_null() {
        unsafe { *out_should_signal = u8::from(should_signal); }
    }
    status
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_tsfn_drain(
    q: *mut CorkRustTsfnQueue,
    out_items: *mut *mut *mut core::ffi::c_void,
    out_count: *mut usize,
    out_should_finalize: *mut u8,
) {
    if q.is_null() {
        if !out_items.is_null() { unsafe { *out_items = ptr::null_mut(); } }
        if !out_count.is_null() { unsafe { *out_count = 0; } }
        if !out_should_finalize.is_null() { unsafe { *out_should_finalize = 0; } }
        return;
    }
    let (items, should_finalize) = unsafe { (*q).0.drain() };
    let count = items.len();
    let raw = if count == 0 {
        ptr::null_mut()
    } else {
        Box::into_raw(items.into_boxed_slice()) as *mut *mut core::ffi::c_void
    };
    if !out_items.is_null() { unsafe { *out_items = raw; } }
    if !out_count.is_null() { unsafe { *out_count = count; } }
    if !out_should_finalize.is_null() { unsafe { *out_should_finalize = u8::from(should_finalize); } }
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_cleanup_new() -> *mut CorkRustCleanupHooks {
    Box::into_raw(Box::new(CorkRustCleanupHooks(napi::CleanupHooks::new())))
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_cleanup_free(h: *mut CorkRustCleanupHooks) {
    if !h.is_null() {
        unsafe { let _ = Box::from_raw(h); }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_cleanup_add(
    h: *mut CorkRustCleanupHooks,
    fun: *mut core::ffi::c_void,
    arg: *mut core::ffi::c_void,
) -> u8 {
    if h.is_null() {
        return 0;
    }
    u8::from(unsafe { (*h).0.add(fun, arg) })
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_cleanup_remove(
    h: *mut CorkRustCleanupHooks,
    fun: *mut core::ffi::c_void,
    arg: *mut core::ffi::c_void,
) -> u8 {
    if h.is_null() {
        return 0;
    }
    u8::from(unsafe { (*h).0.remove(fun, arg) })
}

#[no_mangle]
pub extern "C" fn cork_rust_napi_cleanup_pop_lifo(
    h: *mut CorkRustCleanupHooks,
    out_fun: *mut *mut core::ffi::c_void,
    out_arg: *mut *mut core::ffi::c_void,
) -> u8 {
    if h.is_null() {
        return 0;
    }
    match unsafe { (*h).0.pop_lifo() } {
        Some((f, a)) => {
            if !out_fun.is_null() { unsafe { *out_fun = f; } }
            if !out_arg.is_null() { unsafe { *out_arg = a; } }
            1
        }
        None => 0,
    }
}

// ---------------------------------------------------------------------------
// SQLite Embedded Engine FFI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_open(
    path: *const c_char,
    path_len: usize,
    readonly: u8,
    out_db_id: *mut i32,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_open(str_from_raw(path, path_len), readonly != 0) {
        Ok(id) => {
            if !out_db_id.is_null() { unsafe { *out_db_id = id; } }
            1
        }
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_close(
    db_id: i32,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_close(db_id) {
        Ok(()) => 1,
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_reopen(
    db_id: i32,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_reopen(db_id) {
        Ok(()) => 1,
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_is_open(db_id: i32) -> u8 {
    u8::from(sqlite::api_is_open(db_id))
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_is_transaction(db_id: i32) -> u8 {
    u8::from(sqlite::api_is_transaction(db_id))
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_location(db_id: i32) -> *mut c_char {
    match sqlite::api_location(db_id) {
        Some(p) => to_c_string(p),
        None => ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_exec(
    db_id: i32,
    sql: *const c_char,
    sql_len: usize,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_exec(db_id, str_from_raw(sql, sql_len)) {
        Ok(()) => 1,
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_prepare(
    db_id: i32,
    sql: *const c_char,
    sql_len: usize,
    out_stmt_id: *mut i32,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_prepare(db_id, str_from_raw(sql, sql_len)) {
        Ok(sid) => {
            if !out_stmt_id.is_null() { unsafe { *out_stmt_id = sid; } }
            1
        }
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_stmt_close(stmt_id: i32) {
    sqlite::api_stmt_close(stmt_id);
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_stmt_source_sql(
    stmt_id: i32,
    out_sql: *mut *mut c_char,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_stmt_source_sql(stmt_id) {
        Ok(s) => {
            if !out_sql.is_null() { unsafe { *out_sql = to_c_string(s); } }
            1
        }
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_stmt_exec(
    stmt_id: i32,
    mode: i32,
    params_json: *const c_char,
    params_len: usize,
    allow_bare_named: u8,
    out_res_json: *mut *mut c_char,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_stmt_exec(
        stmt_id,
        mode,
        str_from_raw(params_json, params_len),
        allow_bare_named != 0,
    ) {
        Ok(json) => {
            if !out_res_json.is_null() { unsafe { *out_res_json = to_c_string(json); } }
            1
        }
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn cork_rust_sqlite_backup(
    db_id: i32,
    dest_path: *const c_char,
    dest_len: usize,
    out_pages: *mut i64,
    out_err_json: *mut *mut c_char,
) -> i32 {
    match sqlite::api_backup(db_id, str_from_raw(dest_path, dest_len)) {
        Ok(pages) => {
            if !out_pages.is_null() { unsafe { *out_pages = pages; } }
            1
        }
        Err(e) => {
            if !out_err_json.is_null() { unsafe { *out_err_json = to_c_string(e.to_json()); } }
            0
        }
    }
}
