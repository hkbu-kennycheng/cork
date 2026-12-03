use core::mem::size_of;
use core::ptr;
use core::slice;
use std::ffi::CString;
use std::os::raw::c_char;

mod resolver;
mod wasm_validator;

fn str_from_raw<'a>(data: *const c_char, len: usize) -> &'a str {
    if data.is_null() || len == 0 {
        return "";
    }
    let bytes = unsafe { slice::from_raw_parts(data as *const u8, len) };
    std::str::from_utf8(bytes).unwrap_or("")
}

fn to_c_string(s: String) -> *mut c_char {
    // Strip any embedded NUL bytes defensively so CString::new never fails.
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

/// Validates a WebAssembly binary buffer.
/// Returns 1 on valid binary, 0 on invalid binary (writing a NUL-terminated
/// error message into `err_buf` if non-null and `err_buf_len > 0`).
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
