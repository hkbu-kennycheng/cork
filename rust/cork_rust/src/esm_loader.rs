// Cork — ESM loader pure helpers in safe Rust:
// JSON top-level key lexer, JSON ESM wrapper synthesis, import.meta computation,
// data: URL decoder (percent + base64), and CJS re-export specifier extraction.

use crate::resolver::{file_url_to_path, path_dirname};

const RESERVED_WORDS: &[&str] = &[
    "default", "this", "null", "true", "false", "new", "typeof", "void",
    "delete", "in", "of", "if", "else", "for", "while", "do", "return",
    "var", "let", "const", "function", "class", "extends", "super",
    "import", "export", "await", "yield", "async", "break", "continue",
    "switch", "case", "try", "catch", "finally", "throw", "with",
    "debugger", "instanceof", "__proto__",
];

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$'
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn is_js_identifier(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || !is_ident_start(bytes[0]) {
        return false;
    }
    if !bytes.iter().all(|&b| is_ident_char(b)) {
        return false;
    }
    !RESERVED_WORDS.contains(&name)
}

fn strip_bom(s: &str) -> &str {
    s.strip_prefix('\u{FEFF}').unwrap_or(s)
}

fn skip_json_string(bytes: &[u8], start: usize) -> Option<usize> {
    let quote = bytes[start];
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

fn unescape_json_key(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 1;
            let nx = bytes[i];
            match nx {
                b'"' => out.push(b'"'),
                b'\\' => out.push(b'\\'),
                b'/' => out.push(b'/'),
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b't' => out.push(b'\t'),
                b'b' => out.push(0x08),
                b'f' => out.push(0x0C),
                b'u' => {
                    if i + 4 < bytes.len() {
                        let mut cp: u32 = 0;
                        let mut ok = true;
                        for k in 1..=4 {
                            let h = bytes[i + k];
                            cp <<= 4;
                            match h {
                                b'0'..=b'9' => cp |= u32::from(h - b'0'),
                                b'a'..=b'f' => cp |= u32::from(h - b'a' + 10),
                                b'A'..=b'F' => cp |= u32::from(h - b'A' + 10),
                                _ => {
                                    ok = false;
                                    break;
                                }
                            }
                        }
                        if ok {
                            i += 4;
                            if cp < 0x80 {
                                out.push(cp as u8);
                            } else if cp < 0x800 {
                                out.push((0xC0 | (cp >> 6)) as u8);
                                out.push((0x80 | (cp & 0x3F)) as u8);
                            } else {
                                out.push((0xE0 | (cp >> 12)) as u8);
                                out.push((0x80 | ((cp >> 6) & 0x3F)) as u8);
                                out.push((0x80 | (cp & 0x3F)) as u8);
                            }
                            i += 1;
                            continue;
                        }
                    }
                    out.push(nx);
                }
                _ => out.push(nx),
            }
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn lex_json_top_level_keys(json: &str) -> Vec<String> {
    let mut out = Vec::new();
    let body = strip_bom(json);
    let bytes = body.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    while i < n && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= n || bytes[i] != b'{' {
        return out;
    }

    let mut depth: i32 = 0;
    let mut at_key_position = true;
    let mut j = i;
    while j < n {
        let c = bytes[j];
        if c == b'"' {
            let Some(e) = skip_json_string(bytes, j) else {
                break;
            };
            if depth == 1 && at_key_position {
                let raw = std::str::from_utf8(&bytes[j + 1..e - 1]).unwrap_or("");
                let key = unescape_json_key(raw);
                if is_js_identifier(&key) && !out.iter().any(|s| s == &key) {
                    out.push(key);
                }
            }
            j = e;
            continue;
        }
        match c {
            b'{' | b'[' => depth += 1,
            b'}' | b']' => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            b',' => at_key_position = true,
            b':' => at_key_position = false,
            _ => {}
        }
        j += 1;
    }
    out
}

pub fn has_unterminated_json_string(body: &str) -> bool {
    let mut in_str = false;
    let mut esc = false;
    for &c in body.as_bytes() {
        if in_str {
            if esc {
                esc = false;
                continue;
            }
            if c == b'\\' {
                esc = true;
                continue;
            }
            if c == b'"' {
                in_str = false;
            }
        } else if c == b'"' {
            in_str = true;
        }
    }
    in_str
}

pub fn build_json_esm_source(json_source: &str) -> String {
    let body = strip_bom(json_source);
    if has_unterminated_json_string(body) {
        return format!(
            "throw new SyntaxError(\"Unterminated string in JSON at position {}\");\nexport default undefined;\n",
            body.len()
        );
    }
    let mut out = String::with_capacity(json_source.len() + 64);
    out.push_str("const __json = (");
    out.push_str(body);
    out.push_str(");\nexport default __json;\n");
    for key in lex_json_top_level_keys(json_source) {
        out.push_str(&format!("export const {} = __json[\"{}\"];\n", key, key));
    }
    out
}

pub fn compute_import_meta(url: &str) -> (String, String, String) {
    let mut filename = String::new();
    let mut dirname = String::new();
    if url.starts_with("file:") {
        if let Ok(p) = file_url_to_path(url) {
            dirname = path_dirname(&p);
            filename = p;
        }
    }
    (url.to_string(), filename, dirname)
}

pub fn decode_data_url(url: &str) -> (String, String) {
    let Some(comma) = url.find(',') else {
        return (String::new(), String::new());
    };
    if comma < 5 {
        return (String::new(), String::new());
    }
    let mut meta = &url[5..comma];
    let payload = &url[comma + 1..];
    let is_base64 = if let Some(stripped) = meta.strip_suffix(";base64") {
        meta = stripped;
        true
    } else {
        false
    };
    let mime = match meta.find(';') {
        Some(semi) => meta[..semi].to_string(),
        None => meta.to_string(),
    };

    if !is_base64 {
        let bytes = payload.as_bytes();
        let mut decoded = Vec::with_capacity(bytes.len());
        let mut i = 0;
        let hex = |b: u8| -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            }
        };
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    decoded.push((h << 4) | l);
                    i += 3;
                    continue;
                }
            }
            decoded.push(bytes[i]);
            i += 1;
        }
        return (mime, String::from_utf8_lossy(&decoded).into_owned());
    }

    const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut tbl = [-1i32; 256];
    for (idx, &ch) in B64.iter().enumerate() {
        tbl[ch as usize] = idx as i32;
    }
    let mut decoded = Vec::with_capacity((payload.len() * 3) / 4);
    let mut val: i32 = 0;
    let mut valb: i32 = -8;
    for &c in payload.as_bytes() {
        let v = tbl[c as usize];
        if v == -1 {
            continue;
        }
        val = (val << 6) + v;
        valb += 6;
        if valb >= 0 {
            decoded.push(((val >> valb) & 0xFF) as u8);
            valb -= 8;
        }
    }
    (mime, String::from_utf8_lossy(&decoded).into_owned())
}

pub fn extract_cjs_reexport_specifiers(src: &str) -> Vec<String> {
    let bytes = src.as_bytes();
    let mut specs = Vec::new();

    // 1. Find `module.exports = require('...')`
    let mut search_from = 0;
    while let Some(rel) = src[search_from..].find("module.exports") {
        let pos = search_from + rel;
        let mut q = pos + 14;
        while q < bytes.len() && (bytes[q] == b' ' || bytes[q] == b'\t') {
            q += 1;
        }
        if q < bytes.len() && bytes[q] == b'=' && (q + 1 >= bytes.len() || bytes[q + 1] != b'=') {
            q += 1;
            while q < bytes.len() && (bytes[q] == b' ' || bytes[q] == b'\t') {
                q += 1;
            }
            if src[q..].starts_with("require") {
                q += 7;
                while q < bytes.len() && (bytes[q] == b' ' || bytes[q] == b'\t') {
                    q += 1;
                }
                if q < bytes.len() && bytes[q] == b'(' {
                    q += 1;
                    while q < bytes.len() && (bytes[q] == b' ' || bytes[q] == b'\t') {
                        q += 1;
                    }
                    if q < bytes.len() && (bytes[q] == b'\'' || bytes[q] == b'"') {
                        let quote = bytes[q] as char;
                        q += 1;
                        if let Some(end_rel) = src[q..].find(quote) {
                            specs.push(src[q..q + end_rel].to_string());
                        }
                    }
                }
            }
        }
        search_from = pos + 14;
    }

    // 2. Babel/TS `__exportStar`: `Object.keys(...).forEach(...)` + `require('...')`
    if src.contains("Object.keys(") && src.contains(".forEach(") {
        let mut pos_from = 0;
        while let Some(rel) = src[pos_from..].find("require(") {
            let pos = pos_from + rel;
            let mut q = pos + 8;
            while q < bytes.len() && (bytes[q] == b' ' || bytes[q] == b'\t') {
                q += 1;
            }
            if q < bytes.len() && (bytes[q] == b'\'' || bytes[q] == b'"') {
                let quote = bytes[q] as char;
                q += 1;
                if let Some(end_rel) = src[q..].find(quote) {
                    specs.push(src[q..q + end_rel].to_string());
                }
            }
            pos_from = pos + 8;
        }
    }

    specs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_keys_and_esm_source() {
        let j = r#"{"foo": 1, "default": 2, "bad-key": 3, "bar": {"nested": 4}, "foo": 5}"#;
        assert_eq!(lex_json_top_level_keys(j), vec!["foo", "bar"]);
        let esm = build_json_esm_source(j);
        assert!(esm.contains("export default __json;"));
        assert!(esm.contains("export const foo = __json[\"foo\"];"));
        assert!(esm.contains("export const bar = __json[\"bar\"];"));
        assert!(!esm.contains("export const default"));
    }

    #[test]
    fn data_url_percent_and_base64() {
        let (m1, p1) = decode_data_url("data:text/javascript,export%20default%2042;");
        assert_eq!(m1, "text/javascript");
        assert_eq!(p1, "export default 42;");

        let (m2, p2) = decode_data_url("data:application/json;base64,eyJhIjoxfQ==");
        assert_eq!(m2, "application/json");
        assert_eq!(p2, "{\"a\":1}");
    }

    #[test]
    fn import_meta_file_and_builtin() {
        let (u, f, d) = compute_import_meta("file:///a/b/mod.mjs");
        assert_eq!(u, "file:///a/b/mod.mjs");
        assert_eq!(f, "/a/b/mod.mjs");
        assert_eq!(d, "/a/b");

        let (u2, f2, d2) = compute_import_meta("node:fs");
        assert_eq!(u2, "node:fs");
        assert!(f2.is_empty() && d2.is_empty());
    }
}
