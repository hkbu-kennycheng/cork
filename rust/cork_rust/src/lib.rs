use core::mem::size_of;
use core::slice;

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
