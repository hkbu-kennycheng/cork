// Cork — CommonJS source wrapping, ESM syntax detection, static named-export
// lexing, and synthetic CJS->ESM wrapper generation in safe Rust.

use crate::resolver::file_url_to_path;

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_ascii_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

fn skip_string(bytes: &[u8], start: usize) -> Option<usize> {
    let quote = bytes[start];
    let mut i = start + 1;
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'\\' {
            i += 2;
            continue;
        }
        if c == quote {
            return Some(i + 1);
        }
        if c == b'\n' && quote != b'`' {
            return None;
        }
        i += 1;
    }
    None
}

fn skip_regex(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    let mut in_class = false;
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'\\' {
            i += 2;
            continue;
        }
        if c == b'\n' {
            return None;
        }
        if c == b'[' {
            in_class = true;
        } else if c == b']' {
            in_class = false;
        } else if c == b'/' && !in_class {
            return Some(i + 1);
        }
        i += 1;
    }
    None
}

fn regex_allowed(bytes: &[u8], i: usize) -> bool {
    let mut j = i;
    while j > 0 {
        j -= 1;
        let c = bytes[j];
        if c.is_ascii_whitespace() {
            continue;
        }
        if c.is_ascii_alphanumeric()
            || matches!(c, b'_' | b'$' | b')' | b']' | b'}' | b'"' | b'\'' | b'`')
        {
            return false;
        }
        return true;
    }
    true
}

fn is_assign_op(bytes: &[u8], pos: usize) -> bool {
    if pos >= bytes.len() {
        return false;
    }
    let c = bytes[pos];
    if c == b'=' {
        if pos + 1 < bytes.len() && (bytes[pos + 1] == b'=' || bytes[pos + 1] == b'>') {
            return false;
        }
        return true;
    }
    if !matches!(c, b'+' | b'-' | b'*' | b'/' | b'%' | b'&' | b'|' | b'^') {
        return false;
    }
    let mut j = pos + 1;
    if j < bytes.len() && bytes[j] == c {
        j += 1;
    }
    j < bytes.len() && bytes[j] == b'='
}

fn skip_balanced(bytes: &[u8], start: usize) -> Option<usize> {
    let open = bytes[start];
    let close = match open {
        b'(' => b')',
        b'[' => b']',
        _ => b'}',
    };
    let mut depth: i32 = 0;
    let mut i = start;
    while i < bytes.len() {
        let c = bytes[i];
        if matches!(c, b'"' | b'\'' | b'`') {
            i = skip_string(bytes, i)?;
            continue;
        }
        if c == b'/' && i + 1 < bytes.len() {
            let nx = bytes[i + 1];
            if nx == b'/' {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if nx == b'*' {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                if i + 1 >= bytes.len() {
                    return None;
                }
                i += 2;
                continue;
            }
        }
        if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return Some(i + 1);
            }
        }
        i += 1;
    }
    None
}

fn collect_object_literal_keys(s: &str, start: usize, out: &mut Vec<String>) {
    let bytes = s.as_bytes();
    let n = bytes.len();
    let mut depth: i32 = 0;
    let mut j = start;
    let mut at_key_position = true;
    while j < n {
        let c = bytes[j];
        if matches!(c, b'"' | b'\'' | b'`') {
            let Some(e) = skip_string(bytes, j) else {
                return;
            };
            if depth == 1 && at_key_position {
                out.push(String::from_utf8_lossy(&bytes[j + 1..e - 1]).into_owned());
            }
            j = e;
            continue;
        }
        if c == b'/' && j + 1 < n {
            let nx = bytes[j + 1];
            if nx == b'/' {
                j += 2;
                while j < n && bytes[j] != b'\n' {
                    j += 1;
                }
                continue;
            }
            if nx == b'*' {
                j += 2;
                while j + 1 < n && !(bytes[j] == b'*' && bytes[j + 1] == b'/') {
                    j += 1;
                }
                if j + 1 >= n {
                    return;
                }
                j += 2;
                continue;
            }
        }
        if matches!(c, b'{' | b'[' | b'(') {
            depth += 1;
            j += 1;
            continue;
        }
        if matches!(c, b'}' | b']' | b')') {
            depth -= 1;
            j += 1;
            if depth == 0 {
                return;
            }
            continue;
        }
        if depth == 1 && is_ident_start(c) {
            let st = j;
            while j < n && is_ident_char(bytes[j]) {
                j += 1;
            }
            let name = String::from_utf8_lossy(&bytes[st..j]).into_owned();
            let mut k = j;
            while k < n && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if at_key_position && k < n && bytes[k] == b':' {
                out.push(name);
                j = k + 1;
                at_key_position = false;
                continue;
            }
            if at_key_position && k < n && (bytes[k] == b',' || bytes[k] == b'}') {
                out.push(name);
                j = k;
                continue;
            }
            at_key_position = false;
            continue;
        }
        if c == b',' {
            at_key_position = true;
            j += 1;
            continue;
        }
        if c == b':' {
            at_key_position = false;
            j += 1;
            continue;
        }
        j += 1;
    }
}

fn add_unique(out: &mut Vec<String>, name: &str) {
    if name.is_empty() {
        return;
    }
    if !out.iter().any(|e| e == name) {
        out.push(name.to_string());
    }
}

fn escape_js_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out
}

pub fn wrap_cjs_source(source: &str) -> String {
    let mut out = String::with_capacity(64 + source.len() + 4);
    out.push_str("(function (exports, require, module, __filename, __dirname) { ");
    out.push_str(source);
    out.push_str("\n})");
    out
}

pub fn contains_esm_syntax(src: &str) -> bool {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut i = 0;

    // Skip shebang
    if n >= 2 && bytes[0] == b'#' && bytes[1] == b'!' {
        while i < n && bytes[i] != b'\n' {
            i += 1;
        }
    }

    let is_regex_kw = |tok: &[u8]| -> bool {
        matches!(
            tok,
            b"return"
                | b"throw"
                | b"case"
                | b"typeof"
                | b"void"
                | b"delete"
                | b"await"
                | b"yield"
                | b"in"
                | b"instanceof"
                | b"of"
                | b"else"
                | b"do"
                | b"new"
        )
    };

    let mut prev_non_ws: u8 = 0;
    let mut can_start_regex = true;
    let mut tmpl_depths: Vec<i32> = Vec::new();

    let skip_template_rest = |i: &mut usize,
                              prev_non_ws: &mut u8,
                              can_start_regex: &mut bool,
                              tmpl_depths: &mut Vec<i32>| {
        while *i < n {
            if bytes[*i] == b'\\' {
                *i += 2;
                continue;
            }
            if bytes[*i] == b'`' {
                *i += 1;
                *prev_non_ws = b'`';
                *can_start_regex = false;
                return;
            }
            if bytes[*i] == b'$' && *i + 1 < n && bytes[*i + 1] == b'{' {
                *i += 2;
                tmpl_depths.push(1);
                *prev_non_ws = b'{';
                *can_start_regex = true;
                return;
            }
            *i += 1;
        }
        *prev_non_ws = b'`';
        *can_start_regex = false;
    };

    while i < n {
        let c = bytes[i];
        if is_ws(c) {
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            i += 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < n && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = if i + 1 < n { i + 2 } else { n };
            continue;
        }
        if c == b'/' && can_start_regex {
            i += 1;
            let mut in_class = false;
            while i < n {
                let rc = bytes[i];
                if rc == b'\\' {
                    i += 2;
                    continue;
                }
                if rc == b'[' {
                    in_class = true;
                    i += 1;
                    continue;
                }
                if rc == b']' {
                    in_class = false;
                    i += 1;
                    continue;
                }
                if rc == b'/' && !in_class {
                    i += 1;
                    break;
                }
                if rc == b'\n' || rc == b'\r' {
                    break;
                }
                i += 1;
            }
            while i < n && is_ascii_ident(bytes[i]) {
                i += 1;
            }
            prev_non_ws = b'/';
            can_start_regex = false;
            continue;
        }
        if c == b'\'' || c == b'"' {
            let q = c;
            i += 1;
            while i < n {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            prev_non_ws = q;
            can_start_regex = false;
            continue;
        }
        if c == b'`' {
            i += 1;
            skip_template_rest(&mut i, &mut prev_non_ws, &mut can_start_regex, &mut tmpl_depths);
            continue;
        }
        if c == b'{' && !tmpl_depths.is_empty() {
            *tmpl_depths.last_mut().unwrap() += 1;
            prev_non_ws = b'{';
            can_start_regex = true;
            i += 1;
            continue;
        }
        if c == b'}' && !tmpl_depths.is_empty() {
            let top = tmpl_depths.last_mut().unwrap();
            *top -= 1;
            if *top == 0 {
                tmpl_depths.pop();
                i += 1;
                skip_template_rest(&mut i, &mut prev_non_ws, &mut can_start_regex, &mut tmpl_depths);
                continue;
            }
            prev_non_ws = b'}';
            can_start_regex = true;
            i += 1;
            continue;
        }
        if is_ascii_ident(c) {
            let start = i;
            while i < n && is_ascii_ident(bytes[i]) {
                i += 1;
            }
            let tok = &bytes[start..i];
            if prev_non_ws != b'.' {
                let mut j = i;
                while j < n && is_ws(bytes[j]) {
                    j += 1;
                }
                if tok == b"export" && j < n {
                    let nx = bytes[j];
                    if nx == b'{' || nx == b'*' || nx == b';' || is_ascii_ident(nx) {
                        return true;
                    }
                }
                if tok == b"import" && j < n {
                    let nx = bytes[j];
                    if nx == b'{'
                        || nx == b'*'
                        || nx == b'\''
                        || nx == b'"'
                        || is_ascii_ident(nx)
                    {
                        return true;
                    }
                    if nx == b'.' && bytes[j..].starts_with(b".meta") {
                        return true;
                    }
                }
            }
            prev_non_ws = bytes[i - 1];
            can_start_regex = is_regex_kw(tok);
            continue;
        }
        prev_non_ws = c;
        can_start_regex = c != b')' && c != b']';
        i += 1;
    }
    false
}

fn append_utf8(out: &mut Vec<u8>, cp: u32) {
    if cp <= 0x7F {
        out.push(cp as u8);
    } else if cp <= 0x7FF {
        out.push((0xC0 | (cp >> 6)) as u8);
        out.push((0x80 | (cp & 0x3F)) as u8);
    } else if cp <= 0xFFFF {
        out.push((0xE0 | (cp >> 12)) as u8);
        out.push((0x80 | ((cp >> 6) & 0x3F)) as u8);
        out.push((0x80 | (cp & 0x3F)) as u8);
    } else if cp <= 0x10FFFF {
        out.push((0xF0 | (cp >> 18)) as u8);
        out.push((0x80 | ((cp >> 12) & 0x3F)) as u8);
        out.push((0x80 | ((cp >> 6) & 0x3F)) as u8);
        out.push((0x80 | (cp & 0x3F)) as u8);
    }
}

fn parse_js_string_literal(bytes: &[u8], quote_pos: usize) -> Option<(String, usize)> {
    let q = bytes[quote_pos];
    let mut i = quote_pos + 1;
    let mut cps: Vec<u32> = Vec::new();
    let hex_val = |c: u8| -> Option<u32> {
        match c {
            b'0'..=b'9' => Some(u32::from(c - b'0')),
            b'a'..=b'f' => Some(u32::from(c - b'a' + 10)),
            b'A'..=b'F' => Some(u32::from(c - b'A' + 10)),
            _ => None,
        }
    };
    while i < bytes.len() {
        let c = bytes[i];
        if c == q {
            let end_pos = i + 1;
            let mut out = Vec::new();
            let mut k = 0;
            while k < cps.len() {
                let cp = cps[k];
                if (0xD800..=0xDBFF).contains(&cp)
                    && k + 1 < cps.len()
                    && (0xDC00..=0xDFFF).contains(&cps[k + 1])
                {
                    let hi = cp - 0xD800;
                    let lo = cps[k + 1] - 0xDC00;
                    append_utf8(&mut out, 0x10000 + ((hi << 10) | lo));
                    k += 2;
                } else if (0xD800..=0xDFFF).contains(&cp) {
                    return None;
                } else {
                    append_utf8(&mut out, cp);
                    k += 1;
                }
            }
            return Some((String::from_utf8_lossy(&out).into_owned(), end_pos));
        }
        if c == b'\n' || c == b'\r' {
            return None;
        }
        if c == b'\\' {
            i += 1;
            if i >= bytes.len() {
                return None;
            }
            let e = bytes[i];
            i += 1;
            if e == b'u' {
                if i < bytes.len() && bytes[i] == b'{' {
                    i += 1;
                    let mut v: u32 = 0;
                    let mut digits = 0;
                    while i < bytes.len() && bytes[i] != b'}' {
                        let h = hex_val(bytes[i])?;
                        i += 1;
                        v = (v << 4) | h;
                        digits += 1;
                    }
                    if i >= bytes.len() || bytes[i] != b'}' || digits == 0 || v > 0x10FFFF {
                        return None;
                    }
                    i += 1;
                    cps.push(v);
                } else {
                    if i + 4 > bytes.len() {
                        return None;
                    }
                    let mut v: u32 = 0;
                    for _ in 0..4 {
                        let h = hex_val(bytes[i])?;
                        i += 1;
                        v = (v << 4) | h;
                    }
                    cps.push(v);
                }
            } else if e == b'x' {
                if i + 2 > bytes.len() {
                    return None;
                }
                let h1 = hex_val(bytes[i])?;
                let h2 = hex_val(bytes[i + 1])?;
                i += 2;
                cps.push((h1 << 4) | h2);
            } else if e == b'n' {
                cps.push(u32::from(b'\n'));
            } else if e == b'r' {
                cps.push(u32::from(b'\r'));
            } else if e == b't' {
                cps.push(u32::from(b'\t'));
            } else {
                cps.push(u32::from(e));
            }
        } else if c < 0x80 {
            cps.push(u32::from(c));
            i += 1;
        } else {
            let (mut cp, len): (u32, usize) = if (c & 0xE0) == 0xC0 {
                (u32::from(c & 0x1F), 2)
            } else if (c & 0xF0) == 0xE0 {
                (u32::from(c & 0x0F), 3)
            } else if (c & 0xF8) == 0xF0 {
                (u32::from(c & 0x07), 4)
            } else {
                return None;
            };
            if i + len > bytes.len() {
                return None;
            }
            for k in 1..len {
                cp = (cp << 6) | u32::from(bytes[i + k] & 0x3F);
            }
            i += len;
            cps.push(cp);
        }
    }
    None
}

pub fn lex_cjs_named_exports(source: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let bytes = source.as_bytes();
    let n = bytes.len();
    let mut i = 0;

    while i < n {
        let c = bytes[i];
        if matches!(c, b'"' | b'\'' | b'`') {
            let Some(e) = skip_string(bytes, i) else {
                break;
            };
            i = e;
            continue;
        }
        if c == b'/' && i + 1 < n {
            let nx = bytes[i + 1];
            if nx == b'/' {
                i += 2;
                while i < n && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if nx == b'*' {
                i += 2;
                while i + 1 < n && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                if i + 1 >= n {
                    break;
                }
                i += 2;
                continue;
            }
            if regex_allowed(bytes, i) {
                if let Some(e) = skip_regex(bytes, i) {
                    i = e;
                    continue;
                }
            }
        }

        if bytes[i..].starts_with(b"exports")
            && (i == 0 || !is_ident_char(bytes[i - 1]))
            && (i + 7 >= n || !is_ident_char(bytes[i + 7]))
        {
            let j = i + 7;
            let mut is_module_exports = false;
            {
                let mut k = i;
                while k > 0 && bytes[k - 1].is_ascii_whitespace() {
                    k -= 1;
                }
                if k > 0 && bytes[k - 1] == b'.' {
                    let mut d = k - 1;
                    while d > 0 && bytes[d - 1].is_ascii_whitespace() {
                        d -= 1;
                    }
                    if d >= 6
                        && &bytes[d - 6..d] == b"module"
                        && (d - 6 == 0 || !is_ident_char(bytes[d - 7]))
                    {
                        is_module_exports = true;
                    }
                }
            }

            if !is_module_exports {
                let mut j2 = j;
                while j2 < n && bytes[j2].is_ascii_whitespace() {
                    j2 += 1;
                }
                if j2 < n && bytes[j2] == b'[' {
                    let mut k = j2 + 1;
                    while k < n && bytes[k].is_ascii_whitespace() {
                        k += 1;
                    }
                    if k < n && (bytes[k] == b'\'' || bytes[k] == b'"') {
                        if let Some((name, end_str)) = parse_js_string_literal(bytes, k) {
                            let mut rb = end_str;
                            while rb < n && bytes[rb].is_ascii_whitespace() {
                                rb += 1;
                            }
                            if rb < n && bytes[rb] == b']' {
                                let mut e = rb + 1;
                                while e < n && bytes[e].is_ascii_whitespace() {
                                    e += 1;
                                }
                                if is_assign_op(bytes, e)
                                    && !name.is_empty()
                                    && name != "default"
                                    && name != "prototype"
                                {
                                    add_unique(&mut out, &name);
                                }
                            }
                        }
                    }
                }
                if j2 < n && bytes[j2] == b'.' {
                    let mut k = j2 + 1;
                    while k < n && bytes[k].is_ascii_whitespace() {
                        k += 1;
                    }
                    if k < n && is_ident_start(bytes[k]) {
                        let s0 = k;
                        while k < n && is_ident_char(bytes[k]) {
                            k += 1;
                        }
                        let name = String::from_utf8_lossy(&bytes[s0..k]).into_owned();
                        let mut e = k;
                        while e < n && bytes[e].is_ascii_whitespace() {
                            e += 1;
                        }
                        if is_assign_op(bytes, e) && name != "default" && name != "prototype" {
                            add_unique(&mut out, &name);
                        }
                    }
                }
                i = j2;
                continue;
            }

            let mut e = j;
            while e < n && bytes[e].is_ascii_whitespace() {
                e += 1;
            }
            if e < n && bytes[e] == b'[' {
                let mut k = e + 1;
                while k < n && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < n && (bytes[k] == b'\'' || bytes[k] == b'"') {
                    if let Some((name, end_str)) = parse_js_string_literal(bytes, k) {
                        let mut rb = end_str;
                        while rb < n && bytes[rb].is_ascii_whitespace() {
                            rb += 1;
                        }
                        if rb < n && bytes[rb] == b']' {
                            let mut q = rb + 1;
                            while q < n && bytes[q].is_ascii_whitespace() {
                                q += 1;
                            }
                            if is_assign_op(bytes, q)
                                && !name.is_empty()
                                && name != "default"
                                && name != "prototype"
                            {
                                add_unique(&mut out, &name);
                            }
                        }
                    }
                }
                i = e;
                continue;
            }
            if e < n && bytes[e] == b'.' && e + 1 < n {
                let mut k = e + 1;
                while k < n && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < n && is_ident_start(bytes[k]) {
                    let s0 = k;
                    while k < n && is_ident_char(bytes[k]) {
                        k += 1;
                    }
                    let name = String::from_utf8_lossy(&bytes[s0..k]).into_owned();
                    let mut q = k;
                    while q < n && bytes[q].is_ascii_whitespace() {
                        q += 1;
                    }
                    if is_assign_op(bytes, q) && name != "default" && name != "prototype" {
                        add_unique(&mut out, &name);
                    }
                }
                i = e;
                continue;
            }
            if is_assign_op(bytes, e) {
                let mut v = e + 1;
                while v < n && bytes[v].is_ascii_whitespace() {
                    v += 1;
                }
                if v < n && bytes[v] == b'{' {
                    collect_object_literal_keys(source, v, &mut out);
                    if let Some(end) = skip_balanced(bytes, v) {
                        i = end;
                        continue;
                    }
                }
                i = v;
                continue;
            }
            i = j;
            continue;
        }

        if bytes[i..].starts_with(b"Object.defineProperty")
            && (i == 0 || !is_ident_char(bytes[i - 1]))
        {
            let j = i + 21;
            let mut k = j;
            while k < n && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < n && bytes[k] == b'(' {
                let mut a = k + 1;
                while a < n && bytes[a].is_ascii_whitespace() {
                    a += 1;
                }
                if bytes[a..].starts_with(b"exports")
                    && (a + 7 >= n || !is_ident_char(bytes[a + 7]))
                {
                    let mut b = a + 7;
                    while b < n && bytes[b].is_ascii_whitespace() {
                        b += 1;
                    }
                    if b < n && bytes[b] == b',' {
                        b += 1;
                        while b < n && bytes[b].is_ascii_whitespace() {
                            b += 1;
                        }
                        if b < n && (bytes[b] == b'"' || bytes[b] == b'\'') {
                            if let Some(str_end) = skip_string(bytes, b) {
                                let name =
                                    String::from_utf8_lossy(&bytes[b + 1..str_end - 1]).into_owned();
                                if name != "default" && name != "prototype" {
                                    add_unique(&mut out, &name);
                                }
                                i = str_end;
                                continue;
                            }
                        }
                    }
                }
            }
            i = j;
            continue;
        }

        i += 1;
    }

    out.sort();
    out.dedup();
    out
}

const JS_RESERVED: &[&str] = &[
    "await", "break", "case", "catch", "class", "const", "continue",
    "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
    "false", "finally", "for", "function", "if", "implements", "import", "in",
    "instanceof", "interface", "let", "new", "null", "package", "private",
    "protected", "public", "return", "static", "super", "switch", "this",
    "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
];

fn is_simple_ident(s: &str) -> bool {
    if s.is_empty() || JS_RESERVED.contains(&s) {
        return false;
    }
    let b = s.as_bytes();
    if !(b[0].is_ascii_alphabetic() || b[0] == b'_' || b[0] == b'$') {
        return false;
    }
    b[1..]
        .iter()
        .all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'$')
}

pub fn build_cjs_esm_wrapper(cjs_id: &str, named_exports: &[String]) -> String {
    let mut out = String::with_capacity(64 + named_exports.len() * 32);
    let req_id = if cjs_id.starts_with("file://") {
        file_url_to_path(cjs_id).unwrap_or_else(|_| cjs_id.to_string())
    } else {
        cjs_id.to_string()
    };
    out.push_str("const __cork_m = __corkRequire(\"");
    out.push_str(&escape_js_string(&req_id));
    out.push_str("\");\n");
    out.push_str("export { __cork_m as \"module.exports\" };\n");

    let mut exp_idx: usize = 0;
    for name in named_exports {
        if name == "module.exports" {
            continue;
        }
        if !is_simple_ident(name) {
            let var = format!("__cork_exp_{}", exp_idx);
            exp_idx += 1;
            let esc = escape_js_string(name);
            out.push_str(&format!(
                "const {} = __cork_m[\"{}\"];\nexport {{ {} as \"{}\" }};\n",
                var, esc, var, esc
            ));
        } else {
            let esc = escape_js_string(name);
            out.push_str(&format!(
                "export const {} = __cork_m[\"{}\"];\n",
                name, esc
            ));
        }
    }
    out.push_str("export default __cork_m;\n");
    out
}


pub struct TlaLoc {
    pub line: i32,
    pub column: i32,
    pub source_line: String,
}

pub fn collect_static_imports(src: &str) -> Vec<String> {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut specs = Vec::new();
    let mut i = 0;
    if n >= 2 && bytes[0] == b'#' && bytes[1] == b'!' {
        while i < n && bytes[i] != b'\n' {
            i += 1;
        }
    }
    while i < n {
        let c = bytes[i];
        if is_ws(c) {
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            i += 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < n && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = if i + 1 < n { i + 2 } else { n };
            continue;
        }
        if matches!(c, b'\'' | b'"' | b'`') {
            let q = c;
            i += 1;
            while i < n {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        let prev_ok = i == 0 || !is_ascii_ident(bytes[i - 1]);
        let is_imp = prev_ok
            && bytes[i..].starts_with(b"import")
            && i + 6 < n
            && (is_ws(bytes[i + 6])
                || matches!(bytes[i + 6], b'{' | b'*' | b'\'' | b'"'));
        let is_exp = prev_ok
            && bytes[i..].starts_with(b"export")
            && i + 6 < n
            && (is_ws(bytes[i + 6]) || matches!(bytes[i + 6], b'{' | b'*'));
        if is_imp || is_exp {
            let mut j = i + 6;
            while j < n && bytes[j] != b';' && bytes[j] != b'\n' {
                if bytes[j] == b'\'' || bytes[j] == b'"' {
                    let q = bytes[j];
                    j += 1;
                    let s0 = j;
                    while j < n && bytes[j] != q {
                        if bytes[j] == b'\\' {
                            j += 1;
                        }
                        j += 1;
                    }
                    if j < n {
                        if is_imp || (s0 >= 6 && &bytes[s0 - 6..s0 - 2] == b"from") {
                            specs.push(String::from_utf8_lossy(&bytes[s0..j]).into_owned());
                        }
                        j += 1;
                        break;
                    }
                }
                if bytes[j] == b'(' {
                    break;
                }
                j += 1;
            }
            i = j;
            continue;
        }
        i += 1;
    }
    specs
}

pub fn scan_top_level_await(src: &str) -> Vec<TlaLoc> {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut out = Vec::new();
    let mut i = 0;
    let mut line: i32 = 1;
    let mut line_start: usize = 0;

    let get_line_str = |pos: usize| -> String {
        let mut ls = pos;
        while ls > 0 && bytes[ls - 1] != b'\n' {
            ls -= 1;
        }
        let mut le = pos;
        while le < n && bytes[le] != b'\n' && bytes[le] != b'\r' {
            le += 1;
        }
        String::from_utf8_lossy(&bytes[ls..le]).into_owned()
    };

    if n >= 2 && bytes[0] == b'#' && bytes[1] == b'!' {
        while i < n && bytes[i] != b'\n' {
            i += 1;
        }
    }

    let mut can_start_regex = true;
    let mut brace_depth: i32 = 0;
    let mut fn_brace_depths: Vec<i32> = Vec::new();
    let mut pending_fn = false;
    let mut tmpl_depths: Vec<i32> = Vec::new();

    let skip_template_rest = |i: &mut usize,
                              line: &mut i32,
                              line_start: &mut usize,
                              can_start_regex: &mut bool,
                              tmpl_depths: &mut Vec<i32>| {
        while *i < n {
            if bytes[*i] == b'\\' {
                *i += 2;
                continue;
            }
            if bytes[*i] == b'\n' {
                *line += 1;
                *i += 1;
                *line_start = *i;
                continue;
            }
            if bytes[*i] == b'`' {
                *i += 1;
                *can_start_regex = false;
                return;
            }
            if bytes[*i] == b'$' && *i + 1 < n && bytes[*i + 1] == b'{' {
                *i += 2;
                tmpl_depths.push(1);
                *can_start_regex = true;
                return;
            }
            *i += 1;
        }
        *can_start_regex = false;
    };

    let mut prev_tok = String::new();
    let mut prev_ch: u8 = 0;

    while i < n {
        let c = bytes[i];
        if c == b'\n' {
            line += 1;
            i += 1;
            line_start = i;
            continue;
        }
        if is_ws(c) {
            i += 1;
            continue;
        }
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            i += 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < n && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' {
                    line += 1;
                    line_start = i + 1;
                }
                i += 1;
            }
            i = if i + 1 < n { i + 2 } else { n };
            continue;
        }
        if c == b'/' && can_start_regex {
            i += 1;
            let mut in_class = false;
            while i < n {
                let rc = bytes[i];
                if rc == b'\\' {
                    i += 2;
                    continue;
                }
                if rc == b'[' {
                    in_class = true;
                    i += 1;
                    continue;
                }
                if rc == b']' {
                    in_class = false;
                    i += 1;
                    continue;
                }
                if rc == b'/' && !in_class {
                    i += 1;
                    break;
                }
                if rc == b'\n' || rc == b'\r' {
                    break;
                }
                i += 1;
            }
            while i < n && is_ascii_ident(bytes[i]) {
                i += 1;
            }
            can_start_regex = false;
            prev_ch = b'/';
            prev_tok.clear();
            continue;
        }
        if c == b'\'' || c == b'"' {
            let q = c;
            i += 1;
            while i < n {
                if bytes[i] == b'\\' {
                    if i + 1 < n && bytes[i + 1] == b'\n' {
                        line += 1;
                        line_start = i + 2;
                    }
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    line += 1;
                    line_start = i + 1;
                }
                i += 1;
            }
            can_start_regex = false;
            prev_ch = q;
            prev_tok.clear();
            continue;
        }
        if c == b'`' {
            i += 1;
            skip_template_rest(&mut i, &mut line, &mut line_start, &mut can_start_regex, &mut tmpl_depths);
            prev_ch = b'`';
            prev_tok.clear();
            continue;
        }
        if c == b'=' && i + 1 < n && bytes[i + 1] == b'>' {
            pending_fn = true;
            i += 2;
            can_start_regex = true;
            prev_ch = b'>';
            prev_tok.clear();
            continue;
        }
        if c == b'{' {
            if let Some(top) = tmpl_depths.last_mut() {
                *top += 1;
            } else {
                brace_depth += 1;
                if pending_fn {
                    fn_brace_depths.push(brace_depth);
                    pending_fn = false;
                }
            }
            i += 1;
            can_start_regex = true;
            prev_ch = b'{';
            prev_tok.clear();
            continue;
        }
        if c == b'}' {
            if let Some(top) = tmpl_depths.last_mut() {
                *top -= 1;
                if *top == 0 {
                    tmpl_depths.pop();
                    i += 1;
                    skip_template_rest(&mut i, &mut line, &mut line_start, &mut can_start_regex, &mut tmpl_depths);
                    prev_ch = b'`';
                    prev_tok.clear();
                    continue;
                }
            } else {
                if fn_brace_depths.last().copied() == Some(brace_depth) {
                    fn_brace_depths.pop();
                }
                if brace_depth > 0 {
                    brace_depth -= 1;
                }
            }
            i += 1;
            can_start_regex = true;
            prev_ch = b'}';
            prev_tok.clear();
            continue;
        }
        if is_ascii_ident(c) {
            let start = i;
            let tok_line = line;
            let tok_col = (start - line_start) as i32 + 1;
            while i < n && is_ascii_ident(bytes[i]) {
                i += 1;
            }
            let tok = std::str::from_utf8(&bytes[start..i]).unwrap_or("");
            if tok == "function" || tok == "class" {
                pending_fn = true;
            } else if tok == "await" && fn_brace_depths.is_empty() && prev_ch != b'.' {
                if prev_tok == "for" {
                    let mut fpos = start;
                    while fpos > 0 && is_ws(bytes[fpos - 1]) {
                        fpos -= 1;
                    }
                    fpos = fpos.saturating_sub(3);
                    let mut fls = fpos;
                    while fls > 0 && bytes[fls - 1] != b'\n' {
                        fls -= 1;
                    }
                    out.push(TlaLoc {
                        line: tok_line,
                        column: (fpos - fls) as i32 + 1,
                        source_line: get_line_str(start),
                    });
                } else {
                    out.push(TlaLoc {
                        line: tok_line,
                        column: tok_col,
                        source_line: get_line_str(start),
                    });
                }
            }
            prev_tok.clear();
            prev_tok.push_str(tok);
            prev_ch = bytes[i - 1];
            can_start_regex = matches!(
                tok,
                "return" | "throw" | "await" | "case" | "typeof" | "void" | "delete"
            );
            continue;
        }
        prev_tok.clear();
        prev_ch = c;
        can_start_regex = c != b')' && c != b']';
        i += 1;
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn esm_syntax_detection() {
        assert!(contains_esm_syntax("export const x = 1;"));
        assert!(contains_esm_syntax("import fs from 'node:fs';"));
        assert!(contains_esm_syntax("console.log(import.meta.url);"));
        assert!(!contains_esm_syntax("// export default 1\nconst s = 'import x from \"y\"';"));
        assert!(!contains_esm_syntax("obj.export = 1; obj.import();"));
    }

    #[test]
    fn cjs_named_export_lexing() {
        let src = r#"
          exports.alpha = 1;
          module.exports.beta = 2;
          exports["gamma-x"] = 3;
          Object.defineProperty(exports, 'delta', { value: 4 });
        "#;
        assert_eq!(
            lex_cjs_named_exports(src),
            vec!["alpha", "beta", "delta", "gamma-x"]
        );
    }

    #[test]
    fn cjs_wrapper_handles_non_ident_exports() {
        let w = build_cjs_esm_wrapper(
            "file:///a/b.cjs",
            &["foo".to_string(), "bar-baz".to_string(), "default".to_string()],
        );
        assert!(w.contains("__corkRequire(\"/a/b.cjs\")"));
        assert!(w.contains("export const foo = __cork_m[\"foo\"];"));
        assert!(w.contains("as \"bar-baz\""));
        assert!(w.contains("as \"default\""));
        assert!(w.contains("export default __cork_m;"));
    }

    #[test]
    fn static_imports_and_tla_scanning() {
        let s = "import a from './a.mjs';\nexport { b } from './b.mjs';\nconst x = import('./dyn.mjs');\n";
        assert_eq!(collect_static_imports(s), vec!["./a.mjs", "./b.mjs"]);

        let tla_src = "async function f() { await foo(); }\nconst x = await bar();\nfor await (const y of z) {}\n";
        let locs = scan_top_level_await(tla_src);
        assert_eq!(locs.len(), 2);
        assert_eq!(locs[0].line, 2);
        assert_eq!(locs[0].column, 11);
        assert_eq!(locs[1].line, 3);
        assert_eq!(locs[1].column, 1);
    }
}
