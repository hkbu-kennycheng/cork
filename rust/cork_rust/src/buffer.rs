// Cork — Node.js Buffer codecs, bulk byte operations, and typed numeric
// readers/writers in safe Rust (replaces the pure byte-manipulation core of
// src/bindings/binding_buffer.cpp when CORK_ENABLE_RUST=ON).

use core::cmp::Ordering;

// ---------------------------------------------------------------------------
// 1. Codecs: hex, base64, base64url, utf8 (WHATWG lossy), ascii, latin1, ucs2/utf16le
// ---------------------------------------------------------------------------

pub fn hex_encode(data: &[u8]) -> Vec<u8> {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = Vec::with_capacity(data.len().saturating_mul(2));
    for &b in data {
        out.push(DIGITS[(b >> 4) as usize]);
        out.push(DIGITS[(b & 0x0f) as usize]);
    }
    out
}

#[inline]
fn hex_val(b: u8) -> i32 {
    match b {
        b'0'..=b'9' => i32::from(b - b'0'),
        b'a'..=b'f' => i32::from(b - b'a') + 10,
        b'A'..=b'F' => i32::from(b - b'A') + 10,
        _ => -1,
    }
}

pub fn hex_decode_into(s: &[u8], dst: &mut [u8]) -> usize {
    let n = (s.len() / 2).min(dst.len());
    for i in 0..n {
        let hi = hex_val(s[i * 2]);
        let lo = hex_val(s[i * 2 + 1]);
        let h = if hi < 0 { 0u8 } else { hi as u8 };
        let l = if lo < 0 { 0u8 } else { lo as u8 };
        dst[i] = (h << 4) | l;
    }
    n
}

pub fn base64_encode(data: &[u8], url_safe: bool) -> Vec<u8> {
    if data.is_empty() {
        return Vec::new();
    }
    const STD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let table = if url_safe { URL } else { STD };
    let full = data.len() / 3;
    let rem = data.len() % 3;
    let out_cap = if url_safe {
        full * 4 + match rem {
            1 => 2,
            2 => 3,
            _ => 0,
        }
    } else {
        (data.len() + 2) / 3 * 4
    };
    let mut out = Vec::with_capacity(out_cap);
    let mut i = 0usize;
    while i + 3 <= data.len() {
        let n = (u32::from(data[i]) << 16)
            | (u32::from(data[i + 1]) << 8)
            | u32::from(data[i + 2]);
        out.push(table[((n >> 18) & 0x3f) as usize]);
        out.push(table[((n >> 12) & 0x3f) as usize]);
        out.push(table[((n >> 6) & 0x3f) as usize]);
        out.push(table[(n & 0x3f) as usize]);
        i += 3;
    }
    if rem == 1 {
        let n = u32::from(data[i]) << 16;
        out.push(table[((n >> 18) & 0x3f) as usize]);
        out.push(table[((n >> 12) & 0x3f) as usize]);
        if !url_safe {
            out.push(b'=');
            out.push(b'=');
        }
    } else if rem == 2 {
        let n = (u32::from(data[i]) << 16) | (u32::from(data[i + 1]) << 8);
        out.push(table[((n >> 18) & 0x3f) as usize]);
        out.push(table[((n >> 12) & 0x3f) as usize]);
        out.push(table[((n >> 6) & 0x3f) as usize]);
        if !url_safe {
            out.push(b'=');
        }
    }
    out
}

#[inline]
fn base64_sextet(b: u8) -> i8 {
    match b {
        b'A'..=b'Z' => (b - b'A') as i8,
        b'a'..=b'z' => (b - b'a' + 26) as i8,
        b'0'..=b'9' => (b - b'0' + 52) as i8,
        b'+' | b'-' => 62,
        b'/' | b'_' => 63,
        _ => -1,
    }
}

/// Exact decoded byte length under Node.js forgiving base64/base64url semantics:
/// accepts hybrid std/url alphabets, skips non-base64 chars, stops at first '=',
/// and ignores a dangling single-character remainder.
pub fn base64_decoded_len(s: &[u8]) -> usize {
    let mut valid = 0usize;
    for &b in s {
        if b == b'=' {
            break;
        }
        if base64_sextet(b) >= 0 {
            valid += 1;
        }
    }
    (valid / 4) * 3
        + match valid % 4 {
            2 => 1,
            3 => 2,
            _ => 0,
        }
}

pub fn base64_decode_into(s: &[u8], dst: &mut [u8]) -> usize {
    if s.is_empty() || dst.is_empty() {
        return 0;
    }
    let mut out_pos = 0usize;
    let mut quartet = [0u32; 4];
    let mut qlen = 0usize;

    for &b in s {
        if b == b'=' {
            break;
        }
        let v = base64_sextet(b);
        if v < 0 {
            continue;
        }
        quartet[qlen] = v as u32;
        qlen += 1;
        if qlen == 4 {
            let n = (quartet[0] << 18)
                | (quartet[1] << 12)
                | (quartet[2] << 6)
                | quartet[3];
            if out_pos < dst.len() {
                dst[out_pos] = ((n >> 16) & 0xff) as u8;
                out_pos += 1;
            }
            if out_pos < dst.len() {
                dst[out_pos] = ((n >> 8) & 0xff) as u8;
                out_pos += 1;
            }
            if out_pos < dst.len() {
                dst[out_pos] = (n & 0xff) as u8;
                out_pos += 1;
            }
            qlen = 0;
            if out_pos == dst.len() {
                return out_pos;
            }
        }
    }

    if qlen == 2 && out_pos < dst.len() {
        let n = (quartet[0] << 18) | (quartet[1] << 12);
        dst[out_pos] = ((n >> 16) & 0xff) as u8;
        out_pos += 1;
    } else if qlen == 3 {
        let n = (quartet[0] << 18) | (quartet[1] << 12) | (quartet[2] << 6);
        if out_pos < dst.len() {
            dst[out_pos] = ((n >> 16) & 0xff) as u8;
            out_pos += 1;
        }
        if out_pos < dst.len() {
            dst[out_pos] = ((n >> 8) & 0xff) as u8;
            out_pos += 1;
        }
    }
    out_pos
}

#[inline]
fn append_utf8(out: &mut Vec<u8>, cp: u32) {
    if cp < 0x80 {
        out.push(cp as u8);
    } else if cp < 0x800 {
        out.push((0xc0 | (cp >> 6)) as u8);
        out.push((0x80 | (cp & 0x3f)) as u8);
    } else if cp < 0x10000 {
        out.push((0xe0 | (cp >> 12)) as u8);
        out.push((0x80 | ((cp >> 6) & 0x3f)) as u8);
        out.push((0x80 | (cp & 0x3f)) as u8);
    } else {
        out.push((0xf0 | (cp >> 18)) as u8);
        out.push((0x80 | ((cp >> 12) & 0x3f)) as u8);
        out.push((0x80 | ((cp >> 6) & 0x3f)) as u8);
        out.push((0x80 | (cp & 0x3f)) as u8);
    }
}

pub fn utf8_to_utf16le(utf8: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(utf8.len().saturating_mul(2));
    let mut i = 0usize;
    while i < utf8.len() {
        let c = utf8[i];
        i += 1;
        let mut cp: u32 = 0;
        let mut valid = true;
        if c < 0x80 {
            cp = u32::from(c);
        } else if (c & 0xe0) == 0xc0 {
            if i < utf8.len() {
                cp = (u32::from(c & 0x1f) << 6) | u32::from(utf8[i] & 0x3f);
                i += 1;
            } else {
                valid = false;
            }
        } else if (c & 0xf0) == 0xe0 {
            if i + 1 < utf8.len() {
                cp = (u32::from(c & 0x0f) << 12)
                    | (u32::from(utf8[i] & 0x3f) << 6)
                    | u32::from(utf8[i + 1] & 0x3f);
                i += 2;
            } else {
                valid = false;
            }
        } else if (c & 0xf8) == 0xf0 {
            if i + 2 < utf8.len() {
                cp = (u32::from(c & 0x07) << 18)
                    | (u32::from(utf8[i] & 0x3f) << 12)
                    | (u32::from(utf8[i + 1] & 0x3f) << 6)
                    | u32::from(utf8[i + 2] & 0x3f);
                i += 3;
            } else {
                valid = false;
            }
        } else {
            valid = false;
        }
        if !valid {
            cp = 0xfffd;
        }
        if cp <= 0xffff {
            out.push((cp & 0xff) as u8);
            out.push(((cp >> 8) & 0xff) as u8);
        } else {
            let v = cp - 0x10000;
            let hi = (0xd800 + (v >> 10)) as u16;
            let lo = (0xdc00 + (v & 0x3ff)) as u16;
            out.push((hi & 0xff) as u8);
            out.push(((hi >> 8) & 0xff) as u8);
            out.push((lo & 0xff) as u8);
            out.push(((lo >> 8) & 0xff) as u8);
        }
    }
    out
}

pub fn utf16le_to_utf8(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut i = 0usize;
    while i + 1 < data.len() {
        let mut cp = u32::from(data[i]) | (u32::from(data[i + 1]) << 8);
        i += 2;
        if (0xd800..=0xdbff).contains(&cp) && i + 1 < data.len() {
            let lo = u32::from(data[i]) | (u32::from(data[i + 1]) << 8);
            if (0xdc00..=0xdfff).contains(&lo) {
                cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
                i += 2;
            }
        }
        append_utf8(&mut out, cp);
    }
    out
}

pub fn ascii_to_string(data: &[u8]) -> Vec<u8> {
    data.iter().map(|&b| b & 0x7f).collect()
}

/// WHATWG "utf-8 decode" (lossy) — byte-wise state machine matching V8/Node.js:
/// U+FFFD per error, invalid continuation bytes re-processed as fresh leads,
/// overlong/surrogate/out-of-range rejection via second-byte ranges.
pub fn utf8_to_utf8_lossy(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut cp: u32 = 0;
    let mut need: u8 = 0;
    let mut lower: u8 = 0x80;
    let mut upper: u8 = 0xbf;
    let mut first = false;
    let mut i = 0usize;
    while i < data.len() {
        let b = data[i];
        if need == 0 {
            if b < 0x80 {
                append_utf8(&mut out, u32::from(b));
                i += 1;
            } else if b < 0xc2 {
                // Stray continuation (0x80..0xBF) or overlong 2-byte lead (0xC0..0xC1)
                append_utf8(&mut out, 0xfffd);
                i += 1;
            } else if b < 0xe0 {
                cp = u32::from(b & 0x1f);
                need = 1;
                lower = 0x80;
                upper = 0xbf;
                first = true;
                i += 1;
            } else if b < 0xf0 {
                cp = u32::from(b & 0x0f);
                need = 2;
                if b == 0xe0 {
                    lower = 0xa0;
                    upper = 0xbf;
                } else if b == 0xed {
                    lower = 0x80;
                    upper = 0x9f;
                } else {
                    lower = 0x80;
                    upper = 0xbf;
                }
                first = true;
                i += 1;
            } else if b < 0xf5 {
                cp = u32::from(b & 0x07);
                need = 3;
                if b == 0xf0 {
                    lower = 0x90;
                    upper = 0xbf;
                } else if b == 0xf4 {
                    lower = 0x80;
                    upper = 0x8f;
                } else {
                    lower = 0x80;
                    upper = 0xbf;
                }
                first = true;
                i += 1;
            } else {
                append_utf8(&mut out, 0xfffd);
                i += 1;
            }
        } else {
            let cont = (b & 0xc0) == 0x80 && (!first || (b >= lower && b <= upper));
            if cont {
                cp = (cp << 6) | u32::from(b & 0x3f);
                first = false;
                i += 1;
                need -= 1;
                if need == 0 {
                    append_utf8(&mut out, cp);
                }
            } else {
                append_utf8(&mut out, 0xfffd);
                need = 0;
            }
        }
    }
    if need > 0 {
        append_utf8(&mut out, 0xfffd);
    }
    out
}

pub fn latin1_to_utf8(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len().saturating_mul(2));
    for &b in data {
        if b < 0x80 {
            out.push(b);
        } else {
            out.push(0xc0 | (b >> 6));
            out.push(0x80 | (b & 0x3f));
        }
    }
    out
}

pub fn encoded_length(utf8: &[u8], encoding: &str) -> usize {
    match encoding {
        "utf8" | "ascii" => utf8.len(),
        "latin1" => utf8.iter().filter(|&&b| (b & 0xc0) != 0x80).count(),
        "ucs2" | "utf16le" => utf8_to_utf16le(utf8).len(),
        "base64" | "base64url" => base64_decoded_len(utf8),
        "hex" => utf8.len() / 2,
        _ => utf8.len(),
    }
}

pub fn encoded_write(s: &[u8], dst: &mut [u8], encoding: &str) -> usize {
    match encoding {
        "utf8" | "ascii" => {
            let n = s.len().min(dst.len());
            dst[..n].copy_from_slice(&s[..n]);
            n
        }
        "latin1" => {
            let mut out_pos = 0usize;
            let mut i = 0usize;
            while i < s.len() && out_pos < dst.len() {
                let c = s[i];
                let (cp, adv) = if (c & 0x80) == 0 {
                    (u32::from(c), 1)
                } else if (c & 0xe0) == 0xc0 && i + 1 < s.len() {
                    (
                        (u32::from(c & 0x1f) << 6) | u32::from(s[i + 1] & 0x3f),
                        2,
                    )
                } else if (c & 0xf0) == 0xe0 && i + 2 < s.len() {
                    (
                        (u32::from(c & 0x0f) << 12)
                            | (u32::from(s[i + 1] & 0x3f) << 6)
                            | u32::from(s[i + 2] & 0x3f),
                        3,
                    )
                } else {
                    (u32::from(c), 1)
                };
                dst[out_pos] = (cp & 0xff) as u8;
                out_pos += 1;
                i += adv;
            }
            out_pos
        }
        "ucs2" | "utf16le" => {
            let bytes = utf8_to_utf16le(s);
            let n = bytes.len().min(dst.len());
            dst[..n].copy_from_slice(&bytes[..n]);
            n
        }
        "hex" => hex_decode_into(s, dst),
        _ => base64_decode_into(s, dst),
    }
}

pub fn encoded_to_string(data: &[u8], encoding: &str) -> Vec<u8> {
    match encoding {
        "ascii" => ascii_to_string(data),
        "utf8" => utf8_to_utf8_lossy(data),
        "latin1" => latin1_to_utf8(data),
        "ucs2" | "utf16le" => utf16le_to_utf8(data),
        "hex" => hex_encode(data),
        "base64url" => base64_encode(data, true),
        _ => base64_encode(data, false),
    }
}

// ---------------------------------------------------------------------------
// 2. Bulk byte operations: fill, copy, compare, search, swap
// ---------------------------------------------------------------------------

pub fn fill_pattern(dst: &mut [u8], pattern: &[u8], offset: usize, end: usize) {
    let start = offset.min(dst.len());
    let stop = end.min(dst.len());
    if start >= stop || pattern.is_empty() {
        return;
    }
    let plen = pattern.len();
    if plen == 1 {
        dst[start..stop].fill(pattern[0]);
        return;
    }
    let mut pos = start;
    while pos < stop {
        let chunk = (stop - pos).min(plen);
        dst[pos..pos + chunk].copy_from_slice(&pattern[..chunk]);
        pos += chunk;
    }
}

pub fn compare_slices(a: &[u8], b: &[u8]) -> i32 {
    match a.cmp(b) {
        Ordering::Less => -1,
        Ordering::Equal => 0,
        Ordering::Greater => 1,
    }
}

pub fn compare_ranges(a: &[u8], s0: usize, s1: usize, b: &[u8]) -> i32 {
    if s0 > a.len() || s1 > a.len() || s1 < s0 {
        return 0;
    }
    compare_slices(&a[s0..s1], b)
}

pub fn index_of_byte(data: &[u8], value: u8, from: usize) -> i64 {
    if from >= data.len() {
        return -1;
    }
    for (i, &b) in data[from..].iter().enumerate() {
        if b == value {
            return (from + i) as i64;
        }
    }
    -1
}

pub fn index_of_slice(data: &[u8], needle: &[u8], from: usize) -> i64 {
    if needle.is_empty() {
        return if from > data.len() { -1 } else { from as i64 };
    }
    if needle.len() > data.len() || from > data.len() - needle.len() {
        return -1;
    }
    let last = data.len() - needle.len();
    for i in from..=last {
        if &data[i..i + needle.len()] == needle {
            return i as i64;
        }
    }
    -1
}

pub fn last_index_of_byte(data: &[u8], value: u8, off: f64) -> i64 {
    if data.is_empty() {
        return -1;
    }
    let start = if off.is_nan() || off < 0.0 || off >= data.len() as f64 {
        data.len() - 1
    } else {
        off as usize
    };
    for i in (0..=start).rev() {
        if data[i] == value {
            return i as i64;
        }
    }
    -1
}

pub fn last_index_of_slice(data: &[u8], needle: &[u8], off: f64) -> i64 {
    if needle.len() > data.len() {
        return -1;
    }
    if data.is_empty() {
        return 0;
    }
    let pos = if off.is_nan() || off < 0.0 || off >= data.len() as f64 {
        data.len() - 1
    } else {
        off as usize
    };
    if needle.is_empty() {
        return pos as i64;
    }
    let start = pos.min(data.len() - needle.len());
    for i in (0..=start).rev() {
        if &data[i..i + needle.len()] == needle {
            return i as i64;
        }
    }
    -1
}

pub fn swap16(data: &mut [u8]) {
    for chunk in data.chunks_exact_mut(2) {
        chunk.swap(0, 1);
    }
}

pub fn swap32(data: &mut [u8]) {
    for chunk in data.chunks_exact_mut(4) {
        chunk.reverse();
    }
}

pub fn swap64(data: &mut [u8]) {
    for chunk in data.chunks_exact_mut(8) {
        chunk.reverse();
    }
}

// ---------------------------------------------------------------------------
// 3. Typed numeric readers / writers + decimal i64 parser
// ---------------------------------------------------------------------------

pub fn read_uint(data: &[u8], offset: usize, width: usize, be: bool) -> u32 {
    if width == 0 || width > 4 || offset.saturating_add(width) > data.len() {
        return 0;
    }
    let slice = &data[offset..offset + width];
    let mut v = 0u32;
    if be {
        for &b in slice {
            v = (v << 8) | u32::from(b);
        }
    } else {
        for (i, &b) in slice.iter().enumerate() {
            v |= u32::from(b) << (8 * i);
        }
    }
    v
}

pub fn write_uint(data: &mut [u8], value: u32, offset: usize, width: usize, be: bool) {
    if width == 0 || width > 4 || offset.saturating_add(width) > data.len() {
        return;
    }
    let slice = &mut data[offset..offset + width];
    if be {
        for (i, slot) in slice.iter_mut().enumerate() {
            *slot = (value >> (8 * (width - 1 - i))) as u8;
        }
    } else {
        for (i, slot) in slice.iter_mut().enumerate() {
            *slot = (value >> (8 * i)) as u8;
        }
    }
}

pub fn read_bigint(data: &[u8], offset: usize, width: usize, be: bool, is_signed: bool) -> i64 {
    if width == 0 || width > 8 || offset.saturating_add(width) > data.len() {
        return 0;
    }
    let slice = &data[offset..offset + width];
    let mut v = 0u64;
    if be {
        for &b in slice {
            v = (v << 8) | u64::from(b);
        }
    } else {
        for (i, &b) in slice.iter().enumerate() {
            v |= u64::from(b) << (8 * i);
        }
    }
    if is_signed && width < 8 && (v & (1u64 << (width * 8 - 1))) != 0 {
        v |= !((1u64 << (width * 8)) - 1);
    }
    v as i64
}

pub fn write_bigint(data: &mut [u8], value: i64, offset: usize, width: usize, be: bool) {
    if width == 0 || width > 8 || offset.saturating_add(width) > data.len() {
        return;
    }
    let v = value as u64;
    let slice = &mut data[offset..offset + width];
    if be {
        for (i, slot) in slice.iter_mut().enumerate() {
            *slot = (v >> (8 * (width - 1 - i))) as u8;
        }
    } else {
        for (i, slot) in slice.iter_mut().enumerate() {
            *slot = (v >> (8 * i)) as u8;
        }
    }
}

pub fn read_float(data: &[u8], offset: usize, be: bool, is_double: bool) -> f64 {
    let width = if is_double { 8 } else { 4 };
    if offset.saturating_add(width) > data.len() {
        return 0.0;
    }
    if is_double {
        let arr: [u8; 8] = data[offset..offset + 8].try_into().unwrap();
        if be {
            f64::from_be_bytes(arr)
        } else {
            f64::from_le_bytes(arr)
        }
    } else {
        let arr: [u8; 4] = data[offset..offset + 4].try_into().unwrap();
        let f = if be {
            f32::from_be_bytes(arr)
        } else {
            f32::from_le_bytes(arr)
        };
        f64::from(f)
    }
}

pub fn write_float(data: &mut [u8], value: f64, offset: usize, be: bool, is_double: bool) {
    let width = if is_double { 8 } else { 4 };
    if offset.saturating_add(width) > data.len() {
        return;
    }
    if is_double {
        let bytes = if be {
            value.to_be_bytes()
        } else {
            value.to_le_bytes()
        };
        data[offset..offset + 8].copy_from_slice(&bytes);
    } else {
        let f = value as f32;
        let bytes = if be {
            f.to_be_bytes()
        } else {
            f.to_le_bytes()
        };
        data[offset..offset + 4].copy_from_slice(&bytes);
    }
}

pub fn parse_i64_decimal(s: &[u8]) -> i64 {
    let mut i = 0usize;
    let mut neg = false;
    if i < s.len() && (s[i] == b'-' || s[i] == b'+') {
        neg = s[i] == b'-';
        i += 1;
    }
    let mut acc: u64 = 0;
    while i < s.len() {
        let c = s[i];
        if !c.is_ascii_digit() {
            break;
        }
        acc = acc.wrapping_mul(10).wrapping_add(u64::from(c - b'0'));
        i += 1;
    }
    if neg {
        (0u64.wrapping_sub(acc)) as i64
    } else {
        acc as i64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codecs_roundtrip_and_edge_cases() {
        assert_eq!(hex_encode(b"\xde\xad\xbe\xef"), b"deadbeef");
        let mut out = [0u8; 4];
        assert_eq!(hex_decode_into(b"DEadBEef", &mut out), 4);
        assert_eq!(out, [0xde, 0xad, 0xbe, 0xef]);

        assert_eq!(base64_encode(b"hello", false), b"aGVsbG8=");
        assert_eq!(base64_encode(b"hello", true), b"aGVsbG8");
        assert_eq!(base64_decoded_len(b"aGVs bG8="), 5);
        assert_eq!(base64_decoded_len(b"Y"), 0);
        let mut b64 = [0u8; 4];
        // Mid-triplet truncation: 4 bytes out of 5 ("hell")
        assert_eq!(base64_decode_into(b"aGVsbG8=", &mut b64), 4);
        assert_eq!(&b64, b"hell");

        // WHATWG lossy UTF-8: invalid lead 0xFF and overlong 0xC0 0xAF
        assert_eq!(
            utf8_to_utf8_lossy(&[b'A', 0xff, b'B']),
            "A\u{FFFD}B".as_bytes()
        );
        assert_eq!(
            utf8_to_utf8_lossy(&[0xc0, 0xaf]),
            "\u{FFFD}\u{FFFD}".as_bytes()
        );
        // Embedded NUL preserved
        assert_eq!(utf8_to_utf8_lossy(b"a\0b"), b"a\0b");
    }

    #[test]
    fn bulk_ops_and_endian_floats() {
        let mut buf = [0u8; 8];
        write_float(&mut buf, 1.0, 0, true, true);
        assert_eq!(buf, [0x3f, 0xf0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(read_float(&buf, 0, true, true), 1.0);

        swap64(&mut buf);
        assert_eq!(read_float(&buf, 0, false, true), 1.0);

        assert_eq!(index_of_slice(b"hello world", b"world", 0), 6);
        assert_eq!(last_index_of_slice(b"ababa", b"aba", 10.0), 2);
        assert_eq!(parse_i64_decimal(b"-9223372036854775808"), i64::MIN);
    }
}
