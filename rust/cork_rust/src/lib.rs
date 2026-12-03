use core::mem::size_of;
use core::slice;

mod wasm_validator;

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
