//! Process and OS helper routines for Cork (`binding_process.cpp` & `binding_os.cpp`).
//!
//! 100% `std` (zero external crates), x32 ABI safe (fixed-width integers only).

/// Splits monotonic nanoseconds into `(seconds, remaining_nanoseconds)`.
pub fn hrtime_split(ns: u64) -> (u64, u64) {
    (ns / 1_000_000_000, ns % 1_000_000_000)
}

/// Converts `(user_sec, user_usec, sys_sec, sys_usec)` into microseconds and
/// subtracts optional previous usage `(prev_user, prev_sys)`.
#[allow(clippy::too_many_arguments)]
pub fn cpu_usage_delta(
    user_sec: i64,
    user_usec: i64,
    sys_sec: i64,
    sys_usec: i64,
    has_prev: bool,
    prev_user: i64,
    prev_sys: i64,
) -> (i64, i64) {
    let mut user = user_sec.wrapping_mul(1_000_000).wrapping_add(user_usec);
    let mut sys = sys_sec.wrapping_mul(1_000_000).wrapping_add(sys_usec);
    if has_prev {
        user = user.wrapping_sub(prev_user);
        sys = sys.wrapping_sub(prev_sys);
    }
    (user, sys)
}

/// Parses a base-10 POSIX uid/gid numeric string (matching `strtol(s, &end, 10)`
/// with full-string consumption and uint32 cast, without using C `long`).
pub fn parse_cred_int(s: &str) -> Option<u32> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    let mut neg = false;
    if bytes[i] == b'-' {
        neg = true;
        i += 1;
    } else if bytes[i] == b'+' {
        i += 1;
    }
    if i >= bytes.len() || !bytes[i].is_ascii_digit() {
        return None;
    }
    let mut val: i64 = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            return None;
        }
        val = val.saturating_mul(10).saturating_add((bytes[i] - b'0') as i64);
        i += 1;
    }
    let signed = if neg { val.wrapping_neg() } else { val };
    Some(signed as u32)
}

/// Formats a 6-byte MAC address as `"xx:xx:xx:xx:xx:xx\0"`.
pub fn format_mac(mac: &[u8; 6]) -> [u8; 18] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 18];
    let mut o = 0;
    for (idx, &b) in mac.iter().enumerate() {
        if idx > 0 {
            out[o] = b':';
            o += 1;
        }
        out[o] = HEX[(b >> 4) as usize];
        out[o + 1] = HEX[(b & 0x0f) as usize];
        o += 2;
    }
    out[17] = 0;
    out
}

/// Counts the number of set bits across a netmask byte slice (IPv4 4 bytes or IPv6 16 bytes).
pub fn netmask_prefix(bytes: &[u8]) -> i32 {
    bytes.iter().map(|b| b.count_ones() as i32).sum()
}

/// Formats a CIDR string `"<addr>/<prefix>"`.
pub fn format_cidr(addr: &str, mask_bytes: &[u8]) -> String {
    format!("{}/{}", addr, netmask_prefix(mask_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_helpers_work() {
        assert_eq!(hrtime_split(2_500_000_123), (2, 500_000_123));
        assert_eq!(cpu_usage_delta(1, 250_000, 0, 50_000, false, 0, 0), (1_250_000, 50_000));
        assert_eq!(
            cpu_usage_delta(1, 250_000, 0, 50_000, true, 1_000_000, 20_000),
            (250_000, 30_000)
        );
        assert_eq!(parse_cred_int("1000"), Some(1000));
        assert_eq!(parse_cred_int(" 0"), Some(0));
        assert_eq!(parse_cred_int("root"), None);
        assert_eq!(parse_cred_int("12abc"), None);
        assert_eq!(parse_cred_int(""), None);
    }

    #[test]
    fn os_network_helpers_work() {
        let mac = format_mac(&[0x00, 0x1a, 0x2b, 0x3c, 0x4d, 0xfe]);
        assert_eq!(&mac[..17], b"00:1a:2b:3c:4d:fe");
        assert_eq!(mac[17], 0);
        assert_eq!(netmask_prefix(&[255, 255, 255, 0]), 24);
        assert_eq!(format_cidr("127.0.0.1", &[255, 0, 0, 0]), "127.0.0.1/8");
        assert_eq!(
            format_cidr("::1", &[0xff; 16]),
            "::1/128"
        );
    }
}
