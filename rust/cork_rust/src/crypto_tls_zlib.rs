//! Crypto, TLS, and Zlib pure-logic helpers and RAII thread-local handle
//! registries for Cork (`binding_crypto.cpp`, `binding_tls.cpp`, `binding_zlib.cpp`).
//!
//! 100% `std` (zero external crates), x32 ABI safe (fixed-width integers only).

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;

/// Formats 16 random bytes as an RFC 4122 version-4 UUID string with NUL terminator.
pub fn format_uuid_v4(raw: &[u8; 16]) -> [u8; 37] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut b = *raw;
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant 10

    let mut out = [0u8; 37];
    let mut o = 0;
    for (i, &byte) in b.iter().enumerate() {
        if i == 4 || i == 6 || i == 8 || i == 10 {
            out[o] = b'-';
            o += 1;
        }
        out[o] = HEX[(byte >> 4) as usize];
        out[o + 1] = HEX[(byte & 0x0f) as usize];
        o += 2;
    }
    out[36] = 0;
    out
}

/// Computes the uniform rejection-sampling upper bound for `randomInt` over `span`.
pub fn random_int_limit(span: u32) -> u32 {
    if span == 0 {
        return 0;
    }
    u32::MAX - (u32::MAX % span)
}

/// Constant-time byte-slice equality check (returns `true` if equal).
pub fn timing_safe_equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

/// Matches a protocol name against an RFC 7301 length-prefixed ALPN wire buffer.
pub fn alpn_wire_match(wire: &[u8], name: &[u8]) -> bool {
    let mut offset = 0;
    while offset < wire.len() {
        let len = wire[offset] as usize;
        if offset + 1 + len > wire.len() {
            break;
        }
        if len == name.len() && &wire[offset + 1..offset + 1 + len] == name {
            return true;
        }
        offset += 1 + len;
    }
    false
}

// ---------------------------------------------------------------------------
// Thread-local RAII handle registry shared across crypto/tls/zlib domains
// ---------------------------------------------------------------------------
// Domains:
//   0 = crypto HashCtx
//   1 = crypto HmacCtx
//   2 = crypto CipherCtx
//   3 = tls JsCallback
//   4 = zlib ZlibContext

pub type HandleDropFn = extern "C" fn(*mut c_void);

struct HandleEntry {
    ptr: *mut c_void,
    drop_fn: Option<HandleDropFn>,
}

struct DomainRegistry {
    next_id: i32,
    entries: HashMap<i32, HandleEntry>,
}

impl DomainRegistry {
    fn new() -> Self {
        Self {
            next_id: 1,
            entries: HashMap::new(),
        }
    }
}

impl Drop for DomainRegistry {
    fn drop(&mut self) {
        for (_, entry) in self.entries.drain() {
            if let Some(f) = entry.drop_fn {
                if !entry.ptr.is_null() {
                    f(entry.ptr);
                }
            }
        }
    }
}

struct AllHandleRegistries {
    domains: HashMap<u32, DomainRegistry>,
}

impl AllHandleRegistries {
    fn new() -> Self {
        Self {
            domains: HashMap::new(),
        }
    }
}

thread_local! {
    static HANDLE_REGS: RefCell<AllHandleRegistries> = RefCell::new(AllHandleRegistries::new());
}

pub fn handle_insert(domain: u32, ptr: *mut c_void, drop_fn: Option<HandleDropFn>) -> i32 {
    HANDLE_REGS.with(|regs| {
        let mut regs = regs.borrow_mut();
        let dom = regs.domains.entry(domain).or_insert_with(DomainRegistry::new);
        let id = dom.next_id;
        dom.next_id = dom.next_id.wrapping_add(1);
        if dom.next_id <= 0 {
            dom.next_id = 1;
        }
        dom.entries.insert(id, HandleEntry { ptr, drop_fn });
        id
    })
}

pub fn handle_get(domain: u32, id: i32) -> *mut c_void {
    HANDLE_REGS.with(|regs| {
        regs.borrow()
            .domains
            .get(&domain)
            .and_then(|dom| dom.entries.get(&id))
            .map(|e| e.ptr)
            .unwrap_or(core::ptr::null_mut())
    })
}

/// Removes the handle and invokes its registered `drop_fn` (if any).
pub fn handle_destroy(domain: u32, id: i32) -> bool {
    let removed = HANDLE_REGS.with(|regs| {
        regs.borrow_mut()
            .domains
            .get_mut(&domain)
            .and_then(|dom| dom.entries.remove(&id))
    });
    if let Some(entry) = removed {
        if let Some(f) = entry.drop_fn {
            if !entry.ptr.is_null() {
                f(entry.ptr);
            }
        }
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static DROPPED: AtomicUsize = AtomicUsize::new(0);
    extern "C" fn test_drop(_p: *mut c_void) {
        DROPPED.fetch_add(1, Ordering::SeqCst);
    }

    #[test]
    fn uuid_timing_safe_and_alpn() {
        let uuid = format_uuid_v4(&[0xab; 16]);
        let s = std::str::from_utf8(&uuid[..36]).unwrap();
        assert_eq!(s.len(), 36);
        assert_eq!(&s[14..15], "4");
        assert!(matches!(&s[19..20], "8" | "9" | "a" | "b"));
        assert_eq!(uuid[36], 0);

        assert_eq!(random_int_limit(10), u32::MAX - (u32::MAX % 10));
        assert!(timing_safe_equal(b"secret-token", b"secret-token"));
        assert!(!timing_safe_equal(b"secret-token", b"secret-tokeN"));
        assert!(!timing_safe_equal(b"short", b"longer"));

        let wire = b"\x02h2\x08http/1.1";
        assert!(alpn_wire_match(wire, b"h2"));
        assert!(alpn_wire_match(wire, b"http/1.1"));
        assert!(!alpn_wire_match(wire, b"http/2"));
    }

    #[test]
    fn handle_registry_insert_get_destroy() {
        let before = DROPPED.load(Ordering::SeqCst);
        let p = 0x1234usize as *mut c_void;
        let id = handle_insert(99, p, Some(test_drop));
        assert!(id >= 1);
        assert_eq!(handle_get(99, id), p);
        assert!(handle_destroy(99, id));
        assert!(!handle_destroy(99, id));
        assert!(handle_get(99, id).is_null());
        assert_eq!(DROPPED.load(Ordering::SeqCst), before + 1);
    }
}
