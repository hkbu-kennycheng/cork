// Cork — Unified Node.js-compatible module resolver in safe Rust.
// Zero external crate dependencies; works identically on x86_64 LP64 and linux-x32 ILP32.

use std::collections::{BTreeSet, HashMap};
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(dead_code)]
pub enum ModuleFormat {
    Unknown = 0,
    CommonJS = 1,
    Module = 2,
    Json = 3,
    Addons = 4,
    Builtins = 5,
    Wasm = 6,
    Data = 7,
    Remote = 8,
}

#[derive(Clone, Debug)]
pub struct ResolverError {
    pub code: String,
    pub message: String,
    pub url: String,
}

impl ResolverError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            url: String::new(),
        }
    }

    pub fn with_url(mut self, url: impl Into<String>) -> Self {
        self.url = url.into();
        self
    }
}

pub type Res<T> = Result<T, ResolverError>;

// ---------------------------------------------------------------------------
// Minimal strict JSON model + parser (insertion-order object members)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub enum JsonValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

impl JsonValue {
    fn is_object(&self) -> bool {
        matches!(self, JsonValue::Object(_))
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            JsonValue::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn find(&self, key: &str) -> Option<&JsonValue> {
        if let JsonValue::Object(members) = self {
            for (k, v) in members {
                if k == key {
                    return Some(v);
                }
            }
        }
        None
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            bytes: text.as_bytes(),
            pos: 0,
        }
    }

    fn fail(&self, msg: &str) -> String {
        format!("JSON parse error: {} at offset {}", msg, self.pos)
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\n' | b'\r' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn peek(&self) -> Result<u8, String> {
        if self.pos >= self.bytes.len() {
            return Err(self.fail("unexpected end of input"));
        }
        Ok(self.bytes[self.pos])
    }

    fn expect(&mut self, c: u8) -> Result<(), String> {
        if self.pos >= self.bytes.len() || self.bytes[self.pos] != c {
            return Err(self.fail(&format!("expected '{}'", c as char)));
        }
        self.pos += 1;
        Ok(())
    }

    fn literal(&mut self, lit: &[u8]) -> bool {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            true
        } else {
            false
        }
    }

    fn parse(&mut self) -> Result<JsonValue, String> {
        self.skip_ws();
        let val = self.parse_value()?;
        self.skip_ws();
        if self.pos != self.bytes.len() {
            return Err(self.fail("trailing characters"));
        }
        Ok(val)
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        match self.peek()? {
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b'"' => Ok(JsonValue::String(self.parse_string()?)),
            b't' => {
                if self.literal(b"true") {
                    Ok(JsonValue::Bool(true))
                } else {
                    Err(self.fail("invalid literal"))
                }
            }
            b'f' => {
                if self.literal(b"false") {
                    Ok(JsonValue::Bool(false))
                } else {
                    Err(self.fail("invalid literal"))
                }
            }
            b'n' => {
                if self.literal(b"null") {
                    Ok(JsonValue::Null)
                } else {
                    Err(self.fail("invalid literal"))
                }
            }
            _ => self.parse_number(),
        }
    }

    fn parse_number(&mut self) -> Result<JsonValue, String> {
        let start = self.pos;
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'-' {
            self.pos += 1;
        }
        let int_start = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
            self.pos += 1;
        }
        if self.pos == int_start {
            return Err(self.fail("invalid number"));
        }
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'.' {
            self.pos += 1;
            let frac_start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
            if self.pos == frac_start {
                return Err(self.fail("invalid number"));
            }
        }
        if self.pos < self.bytes.len() && (self.bytes[self.pos] == b'e' || self.bytes[self.pos] == b'E') {
            self.pos += 1;
            if self.pos < self.bytes.len() && (self.bytes[self.pos] == b'+' || self.bytes[self.pos] == b'-') {
                self.pos += 1;
            }
            let exp_start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
            if self.pos == exp_start {
                return Err(self.fail("invalid number"));
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| self.fail("invalid number"))?;
        let d = s.parse::<f64>().map_err(|_| self.fail("invalid number"))?;
        Ok(JsonValue::Number(d))
    }

    fn parse_hex4(&mut self) -> Result<u32, String> {
        let mut cp: u32 = 0;
        for _ in 0..4 {
            if self.pos >= self.bytes.len() {
                return Err(self.fail("bad escape"));
            }
            let c = self.bytes[self.pos];
            self.pos += 1;
            cp <<= 4;
            match c {
                b'0'..=b'9' => cp |= (c - b'0') as u32,
                b'a'..=b'f' => cp |= (c - b'a' + 10) as u32,
                b'A'..=b'F' => cp |= (c - b'A' + 10) as u32,
                _ => return Err(self.fail("bad unicode escape")),
            }
        }
        Ok(cp)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.expect(b'"')?;
        let mut out = Vec::new();
        loop {
            if self.pos >= self.bytes.len() {
                return Err(self.fail("unterminated string"));
            }
            let c = self.bytes[self.pos];
            self.pos += 1;
            if c == b'"' {
                break;
            }
            if c == b'\\' {
                if self.pos >= self.bytes.len() {
                    return Err(self.fail("bad escape"));
                }
                let e = self.bytes[self.pos];
                self.pos += 1;
                match e {
                    b'"' => out.push(b'"'),
                    b'\\' => out.push(b'\\'),
                    b'/' => out.push(b'/'),
                    b'b' => out.push(0x08),
                    b'f' => out.push(0x0C),
                    b'n' => out.push(b'\n'),
                    b'r' => out.push(b'\r'),
                    b't' => out.push(b'\t'),
                    b'u' => {
                        let mut cp = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&cp)
                            && self.pos + 1 < self.bytes.len()
                            && self.bytes[self.pos] == b'\\'
                            && self.bytes[self.pos + 1] == b'u'
                        {
                            let save = self.pos;
                            self.pos += 2;
                            let lo = self.parse_hex4()?;
                            if (0xDC00..=0xDFFF).contains(&lo) {
                                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                            } else {
                                self.pos = save;
                            }
                        }
                        if cp < 0x80 {
                            out.push(cp as u8);
                        } else if cp < 0x800 {
                            out.push((0xC0 | (cp >> 6)) as u8);
                            out.push((0x80 | (cp & 0x3F)) as u8);
                        } else if cp < 0x10000 {
                            out.push((0xE0 | (cp >> 12)) as u8);
                            out.push((0x80 | ((cp >> 6) & 0x3F)) as u8);
                            out.push((0x80 | (cp & 0x3F)) as u8);
                        } else {
                            out.push((0xF0 | (cp >> 18)) as u8);
                            out.push((0x80 | ((cp >> 12) & 0x3F)) as u8);
                            out.push((0x80 | ((cp >> 6) & 0x3F)) as u8);
                            out.push((0x80 | (cp & 0x3F)) as u8);
                        }
                    }
                    _ => return Err(self.fail("bad escape")),
                }
            } else {
                out.push(c);
            }
        }
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    fn parse_array(&mut self) -> Result<JsonValue, String> {
        self.expect(b'[')?;
        let mut arr = Vec::new();
        self.skip_ws();
        if self.peek()? == b']' {
            self.pos += 1;
            return Ok(JsonValue::Array(arr));
        }
        loop {
            self.skip_ws();
            arr.push(self.parse_value()?);
            self.skip_ws();
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b',' {
                self.pos += 1;
                continue;
            }
            self.expect(b']')?;
            break;
        }
        Ok(JsonValue::Array(arr))
    }

    fn parse_object(&mut self) -> Result<JsonValue, String> {
        self.expect(b'{')?;
        let mut members = Vec::new();
        self.skip_ws();
        if self.peek()? == b'}' {
            self.pos += 1;
            return Ok(JsonValue::Object(members));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            self.expect(b':')?;
            self.skip_ws();
            let val = self.parse_value()?;
            members.push((key, val));
            self.skip_ws();
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b',' {
                self.pos += 1;
                continue;
            }
            self.expect(b'}')?;
            break;
        }
        Ok(JsonValue::Object(members))
    }
}

fn parse_json(text: &str) -> Result<JsonValue, String> {
    let trimmed = text.strip_prefix('\u{FEFF}').unwrap_or(text);
    JsonParser::new(trimmed).parse()
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

fn file_exists(path: &str) -> bool {
    fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

fn dir_exists(path: &str) -> bool {
    fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false)
}

fn read_file(path: &str) -> Option<String> {
    if !file_exists(path) {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn read_package_json_or_throw(path: &str) -> Res<Option<String>> {
    if !file_exists(path) {
        return Ok(None);
    }
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(_) => Err(ResolverError::new(
            "ERR_INVALID_PACKAGE_CONFIG",
            format!("Cannot read package config {}", path),
        )),
    }
}

fn weakly_canonical_string(path_str: &str) -> String {
    let p = Path::new(path_str);
    let abs: PathBuf = if p.is_absolute() {
        p.to_path_buf()
    } else {
        env::current_dir().unwrap_or_else(|_| PathBuf::from("/")).join(p)
    };
    // Walk up until an existing prefix can be canonicalized, then append remainder.
    let mut cur = abs.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let base = loop {
        if let Ok(canon) = fs::canonicalize(cur) {
            break canon;
        }
        match cur.file_name() {
            Some(name) => {
                tail.push(name.to_os_string());
                match cur.parent() {
                    Some(par) if par != cur => cur = par,
                    _ => break PathBuf::from(path_normalize(&abs.to_string_lossy())),
                }
            }
            None => break PathBuf::from(path_normalize(&abs.to_string_lossy())),
        }
    };
    let mut out = base;
    for part in tail.into_iter().rev() {
        out.push(part);
    }
    // Normalize any remaining `.` or `..` components cleanly.
    let mut norm = PathBuf::new();
    for comp in out.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                norm.pop();
            }
            other => norm.push(other.as_os_str()),
        }
    }
    let mut s = norm.to_string_lossy().into_owned();
    if s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s
}

// ---------------------------------------------------------------------------
// Built-in module registry
// ---------------------------------------------------------------------------

fn builtin_set() -> &'static Mutex<BTreeSet<String>> {
    static SET: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
    SET.get_or_init(|| {
        let defaults = [
            // Tier 1
            "assert", "assert/strict", "buffer", "console", "constants",
            "events", "module", "os", "path", "path/posix", "path/win32",
            "process", "string_decoder", "timers", "url", "util", "util/types",
            // Tier 2
            "fs", "fs/promises", "stream", "stream/iter", "stream/promises", "stream/web",
            "diagnostics_channel", "querystring", "v8", "zlib", "zlib/iter",
            // internal/*
            "internal/errors", "internal/buffer", "internal/process",
            "internal/validators", "internal/util", "internal/modules/cjs/loader",
            "internal/modules/esm/utils", "internal/source_map",
        ];
        Mutex::new(defaults.iter().map(|s| (*s).to_string()).collect())
    })
}

pub fn set_builtin_modules(ids: Vec<String>) {
    let mut set = builtin_set().lock().unwrap();
    set.clear();
    for id in ids {
        set.insert(id);
    }
}

pub fn is_builtin_module(specifier: &str) -> bool {
    let set = builtin_set().lock().unwrap();
    let (has_prefix, name) = match specifier.strip_prefix("node:") {
        Some(rest) => (true, rest),
        None => (false, specifier),
    };
    if !has_prefix && (name == "test" || name == "test/reporters" || name == "sqlite" || name == "quic") {
        return false;
    }
    set.contains(name)
}

pub fn normalize_builtin_specifier(specifier: &str) -> String {
    if !is_builtin_module(specifier) {
        return String::new();
    }
    if specifier.starts_with("node:") {
        specifier.to_string()
    } else {
        format!("node:{}", specifier)
    }
}

// ---------------------------------------------------------------------------
// POSIX path helpers
// ---------------------------------------------------------------------------

pub fn path_is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

pub fn path_normalize(path: &str) -> String {
    let absolute = path_is_absolute(path);
    let trailing = !path.is_empty()
        && (path.ends_with('/')
            || path == "."
            || path == ".."
            || path.ends_with("/.")
            || path.ends_with("/.."));
    let mut stack: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        } else if seg == ".." {
            if let Some(&last) = stack.last() {
                if last != ".." {
                    stack.pop();
                    continue;
                }
            }
            if !absolute {
                stack.push("..");
            }
        } else {
            stack.push(seg);
        }
    }
    let mut out = stack.join("/");
    if absolute {
        if out.is_empty() {
            out = "/".to_string();
        } else if !out.starts_with('/') {
            out.insert(0, '/');
        }
    }
    if trailing && out != "/" && !out.is_empty() {
        out.push('/');
    }
    if out.is_empty() {
        if absolute { "/".to_string() } else { ".".to_string() }
    } else {
        out
    }
}

pub fn path_join(base: &str, segment: &str) -> String {
    if path_is_absolute(segment) {
        return segment.to_string();
    }
    let mut out = base.to_string();
    if !out.is_empty() && !out.ends_with('/') {
        out.push('/');
    }
    out.push_str(segment);
    out
}

pub fn path_dirname(path: &str) -> String {
    match path.rfind('/') {
        None => ".".to_string(),
        Some(0) => "/".to_string(),
        Some(idx) => path[..idx].to_string(),
    }
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

fn is_hex(b: u8) -> bool {
    b.is_ascii_hexdigit()
}

fn hex_val(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        b'A'..=b'F' => b - b'A' + 10,
        _ => 0,
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() && is_hex(bytes[i + 1]) && is_hex(bytes[i + 2]) {
            out.push((hex_val(bytes[i + 1]) << 4) | hex_val(bytes[i + 2]));
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode_path(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &c in input.as_bytes() {
        let safe = c.is_ascii_alphanumeric()
            || matches!(
                c,
                b'-' | b'.' | b'_' | b'~' | b'/' | b'@' | b'!' | b'$' | b'&' | b'\'' | b'('
                    | b')' | b'*' | b'+' | b',' | b';' | b'='
            );
        if safe {
            out.push(c as char);
        } else {
            out.push('%');
            out.push(HEX[(c >> 4) as usize] as char);
            out.push(HEX[(c & 0x0F) as usize] as char);
        }
    }
    out
}

pub fn url_has_scheme(url: &str) -> bool {
    let bytes = url.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    for &b in &bytes[1..] {
        if b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.') {
            continue;
        }
        return b == b':';
    }
    false
}

pub fn path_to_file_url(path: &str) -> String {
    let abs = if path_is_absolute(path) {
        path.to_string()
    } else {
        format!("/{}", path)
    };
    format!("file://{}", percent_encode_path(&abs))
}

pub fn file_url_to_path(url: &str) -> Res<String> {
    if url.len() < 7 {
        return Err(ResolverError::new(
            "ERR_INVALID_URL",
            format!("Invalid URL: {}", url),
        ));
    }
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("file://") {
        return Err(ResolverError::new(
            "ERR_INVALID_URL",
            format!("Only file: URLs are supported, got: {}", url),
        ));
    }
    let rest = &url[7..];
    let (host, mut path) = match rest.find('/') {
        Some(slash) => (&rest[..slash], &rest[slash..]),
        None => (rest, "/"),
    };
    if !host.is_empty() && host.to_ascii_lowercase() != "localhost" {
        return Err(ResolverError::new(
            "ERR_INVALID_FILE_URL_HOST",
            format!("File URL host must be \"localhost\" or empty, got {}", host),
        ));
    }
    if let Some(q) = path.find(|c| c == '?' || c == '#') {
        path = &path[..q];
    }
    Ok(percent_decode(path))
}

pub fn url_resolve(base_url: &str, specifier: &str) -> Res<String> {
    if url_has_scheme(specifier) {
        return Ok(specifier.to_string());
    }
    let base_prefix = base_url.get(..7).unwrap_or(base_url).to_ascii_lowercase();
    if base_prefix != "file://" {
        return Err(ResolverError::new(
            "ERR_UNSUPPORTED_ESM_URL_SCHEME",
            format!(
                "Only file and data URLs are supported by the default ESM resolver; received {}",
                base_url
            ),
        ));
    }
    let base_path = file_url_to_path(base_url)?;
    let result = if specifier.starts_with('/') {
        specifier.to_string()
    } else if specifier == "." {
        path_join(&path_dirname(&base_path), "")
    } else if let Some(rest) = specifier.strip_prefix("./") {
        path_join(&path_dirname(&base_path), rest)
    } else if specifier.starts_with("../") || specifier == ".." {
        path_join(&path_dirname(&base_path), specifier)
    } else {
        path_join(&path_dirname(&base_path), specifier)
    };
    Ok(path_to_file_url(&path_normalize(&result)))
}

// ---------------------------------------------------------------------------
// package.json configuration
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct PackageJsonConfig {
    pub id: String,
    pub main: String,
    pub pkg_type: String,
    pub has_exports: bool,
    pub has_imports: bool,
    pub exports: Option<JsonValue>,
    pub imports: Option<JsonValue>,
}

fn parse_package_json(file_url: &str, text: &str) -> Res<Arc<PackageJsonConfig>> {
    let root = parse_json(text).map_err(|e| {
        ResolverError::new(
            "ERR_INVALID_PACKAGE_CONFIG",
            format!(
                "Invalid package config {} (while applying {}): {}",
                file_url, file_url, e
            ),
        )
    })?;
    if !root.is_object() {
        return Err(ResolverError::new(
            "ERR_INVALID_PACKAGE_CONFIG",
            format!("Invalid package config {}, expecting JSON object", file_url),
        ));
    }
    let main = root
        .find("main")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let pkg_type = if let Some(tv) = root.find("type").and_then(|v| v.as_str()) {
        if tv == "commonjs" || tv == "module" {
            tv.to_string()
        } else {
            return Err(ResolverError::new(
                "ERR_INVALID_PACKAGE_CONFIG",
                format!(
                    "\"type\" in {} must be a valid module type (\"module\" or \"commonjs\")",
                    file_url
                ),
            ));
        }
    } else {
        String::new()
    };
    let exports = root.find("exports").cloned();
    let imports = root.find("imports").cloned();
    Ok(Arc::new(PackageJsonConfig {
        id: file_url.to_string(),
        main,
        pkg_type,
        has_exports: exports.is_some(),
        has_imports: imports.is_some(),
        exports,
        imports,
    }))
}

// ---------------------------------------------------------------------------
// Resolver + ResolverResult
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct ResolveResult {
    pub url: String,
    pub filename: String,
    pub format: ModuleFormat,
    pub package_json_url: String,
    pub package_type: String,
    pub is_imports: bool,
    pub is_external: bool,
}

impl Default for ResolveResult {
    fn default() -> Self {
        Self {
            url: String::new(),
            filename: String::new(),
            format: ModuleFormat::Unknown,
            package_json_url: String::new(),
            package_type: String::new(),
            is_imports: false,
            is_external: false,
        }
    }
}

struct PackageMapEntry {
    dir: String,
    deps: HashMap<String, String>,
}

pub struct Resolver {
    pkg_cache: HashMap<String, Option<Arc<PackageJsonConfig>>>,
    dir_pkg_cache: HashMap<String, Option<Arc<PackageJsonConfig>>>,
    has_package_map: bool,
    package_map_entries: Vec<PackageMapEntry>,
    package_map_by_key: HashMap<String, usize>,
}

impl Resolver {
    pub fn new() -> Self {
        Self {
            pkg_cache: HashMap::new(),
            dir_pkg_cache: HashMap::new(),
            has_package_map: false,
            package_map_entries: Vec::new(),
            package_map_by_key: HashMap::new(),
        }
    }

    pub fn clear_cache(&mut self) {
        self.pkg_cache.clear();
        self.dir_pkg_cache.clear();
    }

    fn package_json_for_dir(&mut self, dir: &str) -> Res<Option<Arc<PackageJsonConfig>>> {
        if let Some(cached) = self.dir_pkg_cache.get(dir) {
            return Ok(cached.clone());
        }
        let pj = format!("{}/package.json", dir);
        let text = read_package_json_or_throw(&pj)?;
        let config = match text {
            Some(t) => Some(parse_package_json(&path_to_file_url(&pj), &t)?),
            None => None,
        };
        self.dir_pkg_cache.insert(dir.to_string(), config.clone());
        Ok(config)
    }

    fn package_json_for_path(&mut self, path: &str) -> Res<Option<Arc<PackageJsonConfig>>> {
        let mut dir = path_dirname(path);
        loop {
            if dir == "node_modules" || dir.ends_with("/node_modules") {
                break;
            }
            if let Some(cfg) = self.package_json_for_dir(&dir)? {
                return Ok(Some(cfg));
            }
            let parent = path_dirname(&dir);
            if parent == dir {
                break;
            }
            dir = parent;
        }
        Ok(None)
    }

    pub fn get_package_json_config(&mut self, url: &str) -> Res<Option<Arc<PackageJsonConfig>>> {
        if let Some(cached) = self.pkg_cache.get(url) {
            return Ok(cached.clone());
        }
        let path = match file_url_to_path(url) {
            Ok(p) => p,
            Err(_) => return Ok(None),
        };
        let config = self.package_json_for_path(&path)?;
        self.pkg_cache.insert(url.to_string(), config.clone());
        Ok(config)
    }

    pub fn set_package_map(&mut self, map_path: &str) -> Res<()> {
        let resolved_map = weakly_canonical_string(map_path);
        let content = fs::read_to_string(&resolved_map).map_err(|_| {
            ResolverError::new(
                "ERR_PACKAGE_MAP_INVALID",
                format!("Cannot read package map file: {}", map_path),
            )
        })?;
        let root = parse_json(&content).map_err(|e| {
            ResolverError::new(
                "ERR_PACKAGE_MAP_INVALID",
                format!("Invalid package map JSON: {}", e),
            )
        })?;
        let packages = match root.find("packages") {
            Some(JsonValue::Object(m)) => m,
            _ if !root.is_object() => {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_MAP_INVALID",
                    "Package map root must be an object",
                ));
            }
            _ => {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_MAP_INVALID",
                    "Package map missing 'packages' object",
                ));
            }
        };

        let map_dir = path_dirname(&resolved_map);
        self.package_map_entries.clear();
        self.package_map_by_key.clear();
        let mut seen_dirs: HashMap<String, String> = HashMap::new();

        for (pkg_key, pkg_val) in packages {
            if !pkg_val.is_object() {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_MAP_INVALID",
                    format!("Package map entry '{}' must be an object", pkg_key),
                ));
            }
            let url_str = match pkg_val.find("url").and_then(|v| v.as_str()) {
                Some(s) => s,
                None => {
                    return Err(ResolverError::new(
                        "ERR_PACKAGE_MAP_INVALID",
                        format!("Package map entry '{}' missing string 'url'", pkg_key),
                    ));
                }
            };
            let raw_dir = if url_str.contains("://") {
                if !url_str.starts_with("file://") {
                    return Err(ResolverError::new(
                        "ERR_PACKAGE_MAP_INVALID",
                        format!(
                            "Package map entry '{}' has unsupported URL scheme: {}",
                            pkg_key, url_str
                        ),
                    ));
                }
                file_url_to_path(url_str)?
            } else {
                path_normalize(&path_join(&map_dir, url_str))
            };
            let canon_dir = weakly_canonical_string(&raw_dir);
            if let Some(prev_key) = seen_dirs.get(&canon_dir) {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_MAP_INVALID",
                    format!(
                        "Duplicate package URL '{}' for '{}' and '{}'",
                        canon_dir, prev_key, pkg_key
                    ),
                ));
            }
            seen_dirs.insert(canon_dir.clone(), pkg_key.clone());

            let mut deps = HashMap::new();
            if let Some(deps_val) = pkg_val.find("dependencies") {
                match deps_val {
                    JsonValue::Object(dm) => {
                        for (dk, dv) in dm {
                            match dv.as_str() {
                                Some(s) => {
                                    deps.insert(dk.clone(), s.to_string());
                                }
                                None => {
                                    return Err(ResolverError::new(
                                        "ERR_PACKAGE_MAP_INVALID",
                                        format!("Package map dependency '{}' must be a string", dk),
                                    ));
                                }
                            }
                        }
                    }
                    _ => {
                        return Err(ResolverError::new(
                            "ERR_PACKAGE_MAP_INVALID",
                            format!("Package map dependencies for '{}' must be an object", pkg_key),
                        ));
                    }
                }
            }
            let idx = self.package_map_entries.len();
            self.package_map_by_key.insert(pkg_key.clone(), idx);
            self.package_map_entries.push(PackageMapEntry { dir: canon_dir, deps });
        }
        self.has_package_map = true;
        Ok(())
    }

    pub fn resolve(
        &mut self,
        specifier: &str,
        referrer_url: &str,
        conditions: Vec<String>,
        require_mode: bool,
    ) -> Res<ResolveResult> {
        if specifier.starts_with("node:") {
            let normalized = normalize_builtin_specifier(specifier);
            if normalized.is_empty() {
                return Err(ResolverError::new(
                    "ERR_UNKNOWN_BUILTIN_MODULE",
                    format!("No such built-in module: {}", specifier),
                )
                .with_url(specifier));
            }
            return Ok(ResolveResult {
                url: normalized,
                format: ModuleFormat::Builtins,
                ..Default::default()
            });
        }
        if !url_has_scheme(specifier)
            && !specifier.starts_with('.')
            && !specifier.starts_with('/')
            && !specifier.starts_with('#')
        {
            let builtin = normalize_builtin_specifier(specifier);
            if !builtin.is_empty() {
                return Ok(ResolveResult {
                    url: builtin,
                    format: ModuleFormat::Builtins,
                    ..Default::default()
                });
            }
        }
        let mut core = ResolverCore::new(self, conditions, require_mode);
        let mut result = core.package_resolve(specifier, referrer_url)?;
        if !result.filename.is_empty() {
            if let Some(config) = self.get_package_json_config(&result.url)? {
                result.package_json_url = config.id.clone();
                result.package_type = config.pkg_type.clone();
                if result.format == ModuleFormat::CommonJS
                    && result.filename.ends_with(".js")
                    && config.pkg_type == "module"
                {
                    result.format = ModuleFormat::Module;
                }
            }
        }
        Ok(result)
    }

    pub fn require_resolve(
        &mut self,
        request: &str,
        parent_dir: &str,
        conditions: Vec<String>,
    ) -> Res<(String, String)> {
        let conds = if conditions.is_empty() {
            vec![
                "node".to_string(),
                "require".to_string(),
                "default".to_string(),
            ]
        } else {
            conditions
        };
        let mut core = ResolverCore::new(self, conds, true);
        let out = core.require_resolve(request, parent_dir)?;
        Ok((out, core.dep0128_warning))
    }

    pub fn detect_format_for_url(&mut self, url: &str) -> ModuleFormat {
        if url.to_ascii_lowercase().starts_with("node:") {
            return ModuleFormat::Builtins;
        }
        let path = match file_url_to_path(url) {
            Ok(p) => p,
            Err(_) => return ModuleFormat::Unknown,
        };
        let config = self.package_json_for_path(&path).ok().flatten();
        let mut format = format_for_path(&path, config.as_deref());
        if format == ModuleFormat::CommonJS && path.ends_with(".js") {
            if let Ok(Some(cfg)) = self.get_package_json_config(url) {
                if cfg.pkg_type == "module" {
                    format = ModuleFormat::Module;
                }
            }
        }
        format
    }
}

fn format_for_path(path: &str, config: Option<&PackageJsonConfig>) -> ModuleFormat {
    if path.ends_with(".mjs") {
        ModuleFormat::Module
    } else if path.ends_with(".cjs") {
        ModuleFormat::CommonJS
    } else if path.ends_with(".json") {
        ModuleFormat::Json
    } else if path.ends_with(".node") {
        ModuleFormat::Addons
    } else if path.ends_with(".js") {
        if let Some(cfg) = config {
            if cfg.pkg_type == "module" {
                return ModuleFormat::Module;
            }
        }
        ModuleFormat::CommonJS
    } else {
        ModuleFormat::Unknown
    }
}

fn apply_format(r: &mut ResolveResult, path: &str) {
    if path.ends_with(".mjs") {
        r.format = ModuleFormat::Module;
    } else if path.ends_with(".cjs") {
        r.format = ModuleFormat::CommonJS;
    } else if path.ends_with(".json") {
        r.format = ModuleFormat::Json;
    } else if path.ends_with(".node") {
        r.format = ModuleFormat::Addons;
    } else if path.ends_with(".js") {
        r.format = ModuleFormat::CommonJS;
    }
}

fn url_to_result(url: &str) -> Res<ResolveResult> {
    let mut r = ResolveResult {
        url: url.to_string(),
        ..Default::default()
    };
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("file://") {
        r.filename = file_url_to_path(url)?;
        let p = r.filename.clone();
        r.format = if p.ends_with(".mjs") {
            ModuleFormat::Module
        } else if p.ends_with(".cjs") {
            ModuleFormat::CommonJS
        } else if p.ends_with(".json") {
            ModuleFormat::Json
        } else if p.ends_with(".node") {
            ModuleFormat::Addons
        } else if p.ends_with(".js") {
            ModuleFormat::CommonJS
        } else {
            ModuleFormat::Unknown
        };
    } else if lower.starts_with("node:") {
        r.format = ModuleFormat::Builtins;
    } else if lower.starts_with("data:") || lower.starts_with("http:") || lower.starts_with("https:") {
        r.format = ModuleFormat::Remote;
    } else {
        r.format = ModuleFormat::Unknown;
    }
    Ok(r)
}

fn split_package_spec(specifier: &str) -> (String, String) {
    if specifier.starts_with('@') {
        if let Some(first) = specifier.find('/') {
            if let Some(rel_second) = specifier[first + 1..].find('/') {
                let second = first + 1 + rel_second;
                return (
                    specifier[..second].to_string(),
                    format!("./{}", &specifier[second + 1..]),
                );
            }
        }
        (specifier.to_string(), ".".to_string())
    } else if let Some(slash) = specifier.find('/') {
        (
            specifier[..slash].to_string(),
            format!("./{}", &specifier[slash + 1..]),
        )
    } else {
        (specifier.to_string(), ".".to_string())
    }
}

fn validate_target(target: &str, allow_parent: bool) -> Res<()> {
    for seg in target.split('/') {
        if seg == ".." && !allow_parent {
            return Err(ResolverError::new(
                "ERR_INVALID_MODULE_SPECIFIER",
                format!(
                    "Invalid module \"{}\" is outside the package. Requested by the package's \"exports\" field",
                    target
                ),
            ));
        }
        let b = seg.as_bytes();
        for i in 0..b.len() {
            if b[i] == b'%' && !(i + 2 < b.len() && is_hex(b[i + 1]) && is_hex(b[i + 2])) {
                return Err(ResolverError::new(
                    "ERR_INVALID_MODULE_SPECIFIER",
                    format!(
                        "Invalid module \"{}\" request is invalid module specifier generated by subpath of the package",
                        target
                    ),
                ));
            }
        }
    }
    Ok(())
}

fn interpolate_pattern(target: &str, sub: &str) -> String {
    match target.find('*') {
        None => format!("{}{}", target, sub),
        Some(star) => format!("{}{}{}", &target[..star], sub, &target[star + 1..]),
    }
}

fn pattern_capture(key: &str, subpath: &str) -> String {
    let star = key.find('*').unwrap_or(0);
    let prefix = &key[..star];
    let suffix = &key[star + 1..];
    let end = subpath.len().saturating_sub(suffix.len());
    subpath[prefix.len()..end].to_string()
}

fn package_name_for_dir(pkg_dir: &str) -> Res<String> {
    let pj = format!("{}/package.json", pkg_dir);
    let text = read_package_json_or_throw(&pj)?;
    if let Some(t) = text {
        if let Ok(root) = parse_json(&t) {
            if let Some(n) = root.find("name").and_then(|v| v.as_str()) {
                return Ok(n.to_string());
            }
        }
    }
    Ok(String::new())
}

fn make_minimal_config(pkg_dir: &str) -> Res<Arc<PackageJsonConfig>> {
    let pj = format!("{}/package.json", pkg_dir);
    let text = read_package_json_or_throw(&pj)?;
    match text {
        None => Ok(Arc::new(PackageJsonConfig {
            id: path_to_file_url(&pj),
            main: String::new(),
            pkg_type: String::new(),
            has_exports: false,
            has_imports: false,
            exports: None,
            imports: None,
        })),
        Some(t) => parse_package_json(&path_to_file_url(&pj), &t),
    }
}

const CJS_EXTENSIONS: &[&str] = &[".js", ".json", ".node"];

struct ResolverCore<'a> {
    resolver: &'a mut Resolver,
    conditions: Vec<String>,
    require_mode: bool,
    dep0128_warning: String,
    match_key: String,
    imports_depth: usize,
}

impl<'a> ResolverCore<'a> {
    fn new(resolver: &'a mut Resolver, conditions: Vec<String>, require_mode: bool) -> Self {
        Self {
            resolver,
            conditions,
            require_mode,
            dep0128_warning: String::new(),
            match_key: String::new(),
            imports_depth: 0,
        }
    }

    fn package_resolve(&mut self, specifier: &str, parent_url: &str) -> Res<ResolveResult> {
        let (parent_path, parent_is_file) = match file_url_to_path(parent_url) {
            Ok(p) => (p, true),
            Err(_) => (String::new(), false),
        };

        if specifier.starts_with('#') {
            if !parent_is_file {
                return Err(ResolverError::new(
                    "ERR_UNSUPPORTED_DIR_IMPORT",
                    "Imports are not supported for non-file parent URLs",
                ));
            }
            return self.imports_resolve(specifier, parent_url);
        }

        let url = if specifier == "." || specifier == ".." {
            url_resolve(parent_url, &format!("{}/", specifier))?
        } else if specifier == "./" || specifier == "../" {
            url_resolve(parent_url, specifier)?
        } else if specifier.starts_with("./")
            || specifier.starts_with("../")
            || specifier.starts_with('/')
        {
            url_resolve(parent_url, specifier)?
        } else if url_has_scheme(specifier) {
            return url_to_result(specifier);
        } else {
            return self.bare_resolve(specifier, &parent_path, parent_url, parent_is_file);
        };

        let result = url_to_result(&url)?;
        if result.is_external {
            return Ok(result);
        }
        let path = file_url_to_path(&url)?;
        if file_exists(&path) {
            return Ok(result);
        }
        if dir_exists(&path) {
            let pj = format!("{}/package.json", path);
            if !file_exists(&pj) {
                return Err(ResolverError::new(
                    "ERR_UNSUPPORTED_DIR_IMPORT",
                    format!(
                        "Directory import '{}' is not supported resolving ES modules imported from {}",
                        specifier, parent_url
                    ),
                ));
            }
            let text = read_file(&pj).unwrap_or_default();
            let config = parse_package_json(&path_to_file_url(&pj), &text)?;
            if !config.has_exports {
                return Err(ResolverError::new(
                    "ERR_UNSUPPORTED_DIR_IMPORT",
                    format!(
                        "Directory import '{}' is not supported resolving ES modules imported from {}",
                        specifier, parent_url
                    ),
                ));
            }
            return self.exports_resolve(&config, ".", &path, "");
        }
        Err(ResolverError::new(
            "ERR_MODULE_NOT_FOUND",
            format!("Cannot find module '{}' imported from {}", specifier, parent_url),
        )
        .with_url(url))
    }

    fn require_resolve(&mut self, request: &str, parent_dir: &str) -> Res<String> {
        let builtin = normalize_builtin_specifier(request);
        if !builtin.is_empty() {
            return Ok(builtin);
        }

        if request.starts_with('#') {
            let parent_config = self.resolver.package_json_for_dir(parent_dir)?;
            if parent_config.is_none() {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_IMPORT_NOT_DEFINED",
                    format!(
                        "Package import specifier \"{}\" is not defined importing from {}",
                        request, parent_dir
                    ),
                ));
            }
            let base_url = path_to_file_url(&path_join(parent_dir, "noop.js"));
            let r = self.imports_resolve(request, &base_url)?;
            if !r.filename.is_empty() {
                return Ok(r.filename);
            }
            return Err(ResolverError::new(
                "ERR_UNSUPPORTED_DIR_IMPORT",
                format!("Imports target is not a file: {}", request),
            ));
        }

        let dir_only = request == "."
            || request == ".."
            || request.ends_with('/')
            || request.ends_with("/.")
            || request.ends_with("/..");

        let mut target = if request == "."
            || request == ".."
            || request.starts_with("./")
            || request.starts_with("../")
        {
            path_normalize(&path_join(parent_dir, request))
        } else if request.starts_with('/') {
            path_normalize(request)
        } else {
            if self.resolver.has_package_map {
                let canon_parent = weakly_canonical_string(parent_dir);
                let best_idx = self.find_best_package_map_entry(&canon_parent);
                let best_idx = match best_idx {
                    Some(i) => i,
                    None => {
                        return Err(ResolverError::new(
                            "ERR_PACKAGE_MAP_EXTERNAL_FILE",
                            format!(
                                "Cannot resolve '{}' from external file outside package map: {}",
                                request, parent_dir
                            ),
                        ));
                    }
                };
                let (name, subpath) = split_package_spec(request);
                let dep_target_key = self.resolver.package_map_entries[best_idx]
                    .deps
                    .get(&name)
                    .cloned();
                if let Some(dep_key) = dep_target_key {
                    let tgt_idx = match self.resolver.package_map_by_key.get(&dep_key).copied() {
                        Some(i) => i,
                        None => {
                            return Err(ResolverError::new(
                                "ERR_MODULE_NOT_FOUND",
                                format!("Cannot find module '{}'", request),
                            ));
                        }
                    };
                    let target_dir = self.resolver.package_map_entries[tgt_idx].dir.clone();
                    if subpath == "." && file_exists(&target_dir) {
                        return Ok(target_dir);
                    }
                    let cfg = make_minimal_config(&target_dir)?;
                    let base_url = path_to_file_url(&path_join(parent_dir, "noop.js"));
                    let r = self.resolve_from_package(&cfg, &subpath, &target_dir, &base_url)?;
                    return Ok(r.filename);
                }
            }
            return self.node_modules_resolve(request, parent_dir);
        };

        if target.len() > 1 && target.ends_with('/') {
            target.pop();
        }
        self.load_node(&target, dir_only, request)
    }

    fn find_best_package_map_entry(&self, canon_parent: &str) -> Option<usize> {
        let mut best: Option<usize> = None;
        let mut best_len: usize = 0;
        for (idx, entry) in self.resolver.package_map_entries.iter().enumerate() {
            let matched = canon_parent == entry.dir
                || (canon_parent.len() > entry.dir.len()
                    && canon_parent.starts_with(&entry.dir)
                    && (entry.dir == "/" || canon_parent.as_bytes()[entry.dir.len()] == b'/'));
            if matched && entry.dir.len() >= best_len {
                best = Some(idx);
                best_len = entry.dir.len();
            }
        }
        best
    }

    fn bare_resolve(
        &mut self,
        specifier: &str,
        parent_path: &str,
        parent_url: &str,
        parent_is_file: bool,
    ) -> Res<ResolveResult> {
        if self.resolver.has_package_map && parent_is_file {
            let parent_dir = path_dirname(parent_path);
            let canon_parent = weakly_canonical_string(&parent_dir);
            let best_idx = match self.find_best_package_map_entry(&canon_parent) {
                Some(i) => i,
                None => {
                    return Err(ResolverError::new(
                        "ERR_PACKAGE_MAP_EXTERNAL_FILE",
                        format!(
                            "Cannot resolve '{}' from external file outside package map: {}",
                            specifier, parent_dir
                        ),
                    ));
                }
            };
            let (name, subpath) = split_package_spec(specifier);
            let dep_target_key = self.resolver.package_map_entries[best_idx]
                .deps
                .get(&name)
                .cloned();
            if let Some(dep_key) = dep_target_key {
                let tgt_idx = match self.resolver.package_map_by_key.get(&dep_key).copied() {
                    Some(i) => i,
                    None => {
                        return Err(ResolverError::new(
                            "ERR_MODULE_NOT_FOUND",
                            format!("Cannot find package '{}' imported from {}", name, parent_url),
                        ));
                    }
                };
                let target_dir = self.resolver.package_map_entries[tgt_idx].dir.clone();
                let cfg = make_minimal_config(&target_dir)?;
                return self.resolve_from_package(&cfg, &subpath, &target_dir, parent_url);
            }
        }

        let (name, subpath) = split_package_spec(specifier);

        // Self-reference
        if parent_is_file {
            if let Some(config) = self.resolver.package_json_for_path(parent_path)? {
                if !config.id.is_empty() {
                    let pkg_dir = path_dirname(&file_url_to_path(&config.id)?);
                    let pkg_name = package_name_for_dir(&pkg_dir)?;
                    if pkg_name == name {
                        return match self.exports_resolve(&config, &subpath, &pkg_dir, "") {
                            Ok(r) => Ok(r),
                            Err(e) if e.code == "ERR_PACKAGE_PATH_NOT_EXPORTED" => {
                                Err(ResolverError::new(
                                    "ERR_PACKAGE_PATH_NOT_EXPORTED",
                                    format!(
                                        "Package subpath '{}' is not defined by \"exports\" in {}",
                                        subpath, config.id
                                    ),
                                ))
                            }
                            Err(e) => Err(e),
                        };
                    }
                }
            }
        }

        let mut dir = if parent_is_file {
            path_dirname(parent_path)
        } else {
            parent_path.to_string()
        };
        loop {
            let pkg_dir = format!("{}/{}", path_join(&dir, "node_modules"), name);
            let pj_path = format!("{}/package.json", pkg_dir);
            let text = read_package_json_or_throw(&pj_path)?;
            if let Some(t) = text {
                let config = match parse_package_json(&path_to_file_url(&pj_path), &t) {
                    Ok(c) => c,
                    Err(e) if e.code == "ERR_INVALID_PACKAGE_CONFIG" => {
                        let ref_path = if parent_is_file { parent_path } else { &dir };
                        return Err(ResolverError::new(
                            "ERR_INVALID_PACKAGE_CONFIG",
                            format!(
                                "Invalid package config {} while importing \"{}\" from {}.",
                                pj_path, name, ref_path
                            ),
                        ));
                    }
                    Err(e) => return Err(e),
                };
                let base_url = path_to_file_url(&format!("{}/noop.js", pkg_dir));
                let mut r = self.resolve_from_package(&config, &subpath, &pkg_dir, &base_url)?;
                r.is_external = true;
                return Ok(r);
            }
            if dir_exists(&pkg_dir) {
                let base_url = path_to_file_url(&format!("{}/noop.js", pkg_dir));
                let config = PackageJsonConfig {
                    id: path_to_file_url(&pj_path),
                    main: String::new(),
                    pkg_type: String::new(),
                    has_exports: false,
                    has_imports: false,
                    exports: None,
                    imports: None,
                };
                let mut r = self.resolve_from_package(&config, &subpath, &pkg_dir, &base_url)?;
                r.is_external = true;
                return Ok(r);
            }
            let parent = path_dirname(&dir);
            if parent == dir {
                break;
            }
            dir = parent;
        }

        Err(ResolverError::new(
            "ERR_MODULE_NOT_FOUND",
            format!("Cannot find package '{}' imported from {}", name, parent_url),
        )
        .with_url(format!("file://{}/{}/", path_join(&dir, "node_modules"), name)))
    }

    fn resolve_from_package(
        &mut self,
        config: &PackageJsonConfig,
        subpath: &str,
        pkg_dir: &str,
        base_url: &str,
    ) -> Res<ResolveResult> {
        if config.has_exports {
            return self.exports_resolve(config, subpath, pkg_dir, base_url);
        }
        if subpath == "." {
            let main = if config.main.is_empty() {
                "index"
            } else {
                config.main.as_str()
            };
            let main_path = path_normalize(&path_join(pkg_dir, main));
            if self.require_mode {
                let found = self.load_as_file(&main_path);
                if !found.is_empty() {
                    let mut r = url_to_result(&path_to_file_url(&found))?;
                    r.package_json_url = config.id.clone();
                    r.package_type = config.pkg_type.clone();
                    apply_format(&mut r, &found);
                    return Ok(r);
                }
                let idx = self.load_as_directory(pkg_dir)?;
                if !idx.is_empty() {
                    let mut r = url_to_result(&path_to_file_url(&idx))?;
                    r.package_json_url = config.id.clone();
                    r.package_type = config.pkg_type.clone();
                    apply_format(&mut r, &idx);
                    return Ok(r);
                }
                return Err(ResolverError::new(
                    "ERR_MODULE_NOT_FOUND",
                    format!(
                        "Cannot find {} {}, imported from {}",
                        config.main, config.id, base_url
                    ),
                )
                .with_url(path_to_file_url(&main_path)));
            }
            if file_exists(&main_path) {
                let mut r = url_to_result(&path_to_file_url(&main_path))?;
                r.package_json_url = config.id.clone();
                r.package_type = config.pkg_type.clone();
                apply_format(&mut r, &main_path);
                return Ok(r);
            }
            let with_js = format!("{}.js", main_path);
            if file_exists(&with_js) {
                let mut r = url_to_result(&path_to_file_url(&with_js))?;
                r.package_json_url = config.id.clone();
                r.package_type = config.pkg_type.clone();
                apply_format(&mut r, &with_js);
                return Ok(r);
            }
            if config.main.is_empty() {
                let index_js = path_normalize(&path_join(pkg_dir, "index.js"));
                if file_exists(&index_js) {
                    let mut r = url_to_result(&path_to_file_url(&index_js))?;
                    r.package_json_url = config.id.clone();
                    r.package_type = config.pkg_type.clone();
                    apply_format(&mut r, &index_js);
                    return Ok(r);
                }
            }
            let main_disp = if config.main.is_empty() {
                "./index.js"
            } else {
                config.main.as_str()
            };
            return Err(ResolverError::new(
                "ERR_MODULE_NOT_FOUND",
                format!("Cannot find {} {}, imported from {}", main_disp, config.id, base_url),
            )
            .with_url(path_to_file_url(&main_path)));
        }

        let target = path_normalize(&path_join(pkg_dir, &subpath[2..]));
        if self.require_mode {
            let mut found = self.load_as_file(&target);
            if found.is_empty() {
                found = self.load_as_directory(&target)?;
            }
            if !found.is_empty() {
                let mut r = url_to_result(&path_to_file_url(&found))?;
                r.package_json_url = config.id.clone();
                r.package_type = config.pkg_type.clone();
                apply_format(&mut r, &found);
                return Ok(r);
            }
        } else if file_exists(&target) {
            let mut r = url_to_result(&path_to_file_url(&target))?;
            r.package_json_url = config.id.clone();
            r.package_type = config.pkg_type.clone();
            apply_format(&mut r, &target);
            return Ok(r);
        }
        Err(ResolverError::new(
            "ERR_MODULE_NOT_FOUND",
            format!("Cannot find module {} imported from {}", target, base_url),
        )
        .with_url(path_to_file_url(&target)))
    }

    fn exports_resolve(
        &mut self,
        config: &PackageJsonConfig,
        subpath: &str,
        pkg_dir: &str,
        base_url: &str,
    ) -> Res<ResolveResult> {
        let base = if base_url.is_empty() {
            path_to_file_url(&format!("{}/noop.js", pkg_dir))
        } else {
            base_url.to_string()
        };
        let exports = match config.exports.as_ref() {
            Some(e) => e,
            None => {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_PATH_NOT_EXPORTED",
                    format!("No \"exports\" is defined for {}", config.id),
                )
                .with_url(base));
            }
        };
        let target = match self.lookup_subpath_key(exports, subpath) {
            Some(t) => t.clone(),
            None => {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_PATH_NOT_EXPORTED",
                    format!(
                        "Package subpath '{}' is not defined by \"exports\" in {}",
                        subpath, config.id
                    ),
                )
                .with_url(base));
            }
        };
        let pattern = !self.match_key.is_empty();
        self.target_resolve(&config.id, pkg_dir, &base, &target, subpath, pattern, false)
    }

    fn lookup_subpath_key<'b>(
        &mut self,
        exports: &'b JsonValue,
        subpath: &str,
    ) -> Option<&'b JsonValue> {
        if !exports.is_object() {
            return Some(exports);
        }
        if subpath == "." {
            if let JsonValue::Object(members) = exports {
                let has_dot_key = members.iter().any(|(k, _)| k.starts_with('.'));
                if !has_dot_key {
                    self.match_key.clear();
                    return Some(exports);
                }
            }
        }
        if let Some(exact) = exports.find(subpath) {
            self.match_key.clear();
            return Some(exact);
        }
        self.lookup_pattern_match(exports, subpath)
    }

    fn lookup_pattern_match<'b>(
        &mut self,
        exports: &'b JsonValue,
        subpath: &str,
    ) -> Option<&'b JsonValue> {
        if subpath == "." {
            return None;
        }
        let members = match exports {
            JsonValue::Object(m) => m,
            _ => return None,
        };
        let mut best: Option<&'b JsonValue> = None;
        let mut best_prefix: usize = 0;
        for (key, value) in members {
            let star = match key.find('*') {
                Some(s) => s,
                None => continue,
            };
            let prefix = &key[..star];
            let suffix = &key[star + 1..];
            if subpath.len() < prefix.len() + suffix.len() {
                continue;
            }
            if !subpath.starts_with(prefix) {
                continue;
            }
            if !suffix.is_empty() && !subpath.ends_with(suffix) {
                continue;
            }
            if prefix.len() >= best_prefix {
                best_prefix = prefix.len();
                best = Some(value);
                self.match_key = key.clone();
            }
        }
        best
    }

    #[allow(clippy::too_many_arguments)]
    fn target_resolve(
        &mut self,
        pkg_json_url: &str,
        pkg_dir: &str,
        base_url: &str,
        target: &JsonValue,
        subpath: &str,
        pattern: bool,
        allow_relative_up: bool,
    ) -> Res<ResolveResult> {
        match target {
            JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {
                Err(ResolverError::new(
                    "ERR_INVALID_PACKAGE_TARGET",
                    format!(
                        "Invalid \"exports\" target for '{}' defined in {} is not a valid target",
                        subpath, pkg_json_url
                    ),
                )
                .with_url(base_url))
            }
            JsonValue::String(t) => {
                let resolved = if pattern {
                    interpolate_pattern(t, &pattern_capture(&self.match_key, subpath))
                } else {
                    t.clone()
                };
                let rel_ok = resolved.starts_with("./")
                    || resolved == "."
                    || (allow_relative_up && resolved.starts_with("../"));
                if !rel_ok {
                    validate_resolved(&resolved, pkg_json_url, base_url)?;
                }
                if resolved.starts_with('#') {
                    let mut r = self.imports_resolve(&resolved, base_url)?;
                    r.package_json_url = pkg_json_url.to_string();
                    return Ok(r);
                }
                if rel_ok {
                    validate_target(&resolved, false)?;
                    let path = path_normalize(&path_join(pkg_dir, &resolved));
                    if self.require_mode {
                        let mut found = self.load_as_file(&path);
                        if found.is_empty() {
                            found = self.load_as_directory(&path)?;
                        }
                        if found.is_empty() {
                            return Err(ResolverError::new(
                                "ERR_MODULE_NOT_FOUND",
                                format!(
                                    "Cannot find module {} in {} imported from {}",
                                    resolved, pkg_json_url, base_url
                                ),
                            )
                            .with_url(path_to_file_url(&path)));
                        }
                        let mut r = url_to_result(&path_to_file_url(&found))?;
                        r.package_json_url = pkg_json_url.to_string();
                        apply_format(&mut r, &found);
                        return Ok(r);
                    }
                    if file_exists(&path) {
                        let mut r = url_to_result(&path_to_file_url(&path))?;
                        r.package_json_url = pkg_json_url.to_string();
                        apply_format(&mut r, &path);
                        return Ok(r);
                    }
                    return Err(ResolverError::new(
                        "ERR_MODULE_NOT_FOUND",
                        format!(
                            "Cannot find module {} in {} imported from {}",
                            resolved, pkg_json_url, base_url
                        ),
                    )
                    .with_url(path_to_file_url(&path)));
                }
                if url_has_scheme(&resolved) {
                    let mut r = url_to_result(&resolved)?;
                    r.package_json_url = pkg_json_url.to_string();
                    return Ok(r);
                }
                let mut r = self.bare_resolve(
                    &resolved,
                    &path_join(pkg_dir, "noop.js"),
                    base_url,
                    true,
                )?;
                r.package_json_url = pkg_json_url.to_string();
                Ok(r)
            }
            JsonValue::Array(items) => {
                let mut last_err: Option<ResolverError> = None;
                for item in items {
                    match self.target_resolve(
                        pkg_json_url,
                        pkg_dir,
                        base_url,
                        item,
                        subpath,
                        pattern,
                        allow_relative_up,
                    ) {
                        Ok(mut r) => {
                            r.package_json_url = pkg_json_url.to_string();
                            return Ok(r);
                        }
                        Err(e) if e.code == "ERR_INVALID_PACKAGE_TARGET" => {
                            last_err = Some(e);
                        }
                        Err(e) => return Err(e),
                    }
                }
                if last_err.is_some() {
                    return Err(ResolverError::new(
                        "ERR_INVALID_PACKAGE_TARGET",
                        format!(
                            "Invalid \"exports\" target for '{}' in {}: no valid target in array",
                            subpath, pkg_json_url
                        ),
                    )
                    .with_url(base_url));
                }
                Err(ResolverError::new(
                    "ERR_INVALID_PACKAGE_TARGET",
                    format!("Invalid \"exports\" target in {}", pkg_json_url),
                )
                .with_url(base_url))
            }
            JsonValue::Object(members) => {
                for (key, value) in members {
                    let hit = key == "default" || self.conditions.iter().any(|c| c == key);
                    if !hit {
                        continue;
                    }
                    match self.target_resolve(
                        pkg_json_url,
                        pkg_dir,
                        base_url,
                        value,
                        subpath,
                        pattern,
                        allow_relative_up,
                    ) {
                        Ok(mut r) => {
                            r.package_json_url = pkg_json_url.to_string();
                            return Ok(r);
                        }
                        Err(e)
                            if e.code == "ERR_MODULE_NOT_FOUND"
                                || e.code == "ERR_INVALID_PACKAGE_TARGET" =>
                        {
                            continue;
                        }
                        Err(e) => return Err(e),
                    }
                }
                Err(ResolverError::new(
                    "ERR_PACKAGE_PATH_NOT_EXPORTED",
                    format!(
                        "Package subpath '{}' is not defined by \"exports\" in {}",
                        subpath, pkg_json_url
                    ),
                )
                .with_url(base_url))
            }
        }
    }

    fn imports_resolve(&mut self, specifier: &str, parent_url: &str) -> Res<ResolveResult> {
        let parent_path = file_url_to_path(parent_url)?;
        let config = self.resolver.package_json_for_path(&parent_path)?;
        let config = match config {
            Some(c) if c.has_imports => c,
            _ => {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_IMPORT_NOT_DEFINED",
                    format!(
                        "Package import specifier \"{}\" is not defined importing from {}",
                        specifier, parent_url
                    ),
                )
                .with_url(path_to_file_url(&parent_path)));
            }
        };
        let pkg_dir = path_dirname(&file_url_to_path(&config.id)?);
        let base_url = path_to_file_url(&parent_path);
        let imports = config.imports.as_ref().unwrap();
        let target = match self.lookup_imports_key(imports, specifier) {
            Some(t) => t.clone(),
            None => {
                return Err(ResolverError::new(
                    "ERR_PACKAGE_IMPORT_NOT_DEFINED",
                    format!(
                        "Package import specifier \"{}\" is not defined importing from {}",
                        specifier, parent_url
                    ),
                )
                .with_url(base_url));
            }
        };
        let pattern = !self.match_key.is_empty();
        let capture = if pattern {
            pattern_capture(&self.match_key, specifier)
        } else {
            String::new()
        };
        self.imports_target_resolve(&config.id, &pkg_dir, &base_url, &target, &capture, pattern)
    }

    fn lookup_imports_key<'b>(
        &mut self,
        imports: &'b JsonValue,
        specifier: &str,
    ) -> Option<&'b JsonValue> {
        if let Some(exact) = imports.find(specifier) {
            self.match_key.clear();
            return Some(exact);
        }
        self.lookup_pattern_match(imports, specifier)
    }

    fn imports_target_resolve(
        &mut self,
        pkg_json_url: &str,
        pkg_dir: &str,
        base_url: &str,
        target: &JsonValue,
        capture: &str,
        pattern: bool,
    ) -> Res<ResolveResult> {
        match target {
            JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {
                Err(ResolverError::new(
                    "ERR_INVALID_PACKAGE_TARGET",
                    format!("Invalid \"imports\" target in {}", pkg_json_url),
                )
                .with_url(base_url))
            }
            JsonValue::String(s) => {
                let resolved = if pattern {
                    interpolate_pattern(s, capture)
                } else {
                    s.clone()
                };
                if resolved.starts_with('#') {
                    self.imports_depth += 1;
                    if self.imports_depth > 32 {
                        return Err(ResolverError::new(
                            "ERR_INVALID_PACKAGE_TARGET",
                            "Maximum \"imports\" recursion depth exceeded",
                        )
                        .with_url(base_url));
                    }
                    let mut r = self.imports_resolve(&resolved, base_url)?;
                    r.is_imports = true;
                    return Ok(r);
                }
                let rel_ok =
                    resolved.starts_with("./") || resolved == "." || resolved.starts_with("../");
                if !rel_ok {
                    validate_resolved(&resolved, pkg_json_url, base_url)?;
                }
                if rel_ok {
                    validate_target(&resolved, true)?;
                    let path = path_normalize(&path_join(pkg_dir, &resolved));
                    if self.require_mode {
                        let mut found = self.load_as_file(&path);
                        if found.is_empty() {
                            found = self.load_as_directory(&path)?;
                        }
                        if found.is_empty() {
                            return Err(ResolverError::new(
                                "ERR_MODULE_NOT_FOUND",
                                format!(
                                    "Cannot find module {} in {} imported from {}",
                                    resolved, pkg_json_url, base_url
                                ),
                            )
                            .with_url(path_to_file_url(&path)));
                        }
                        let mut r = url_to_result(&path_to_file_url(&found))?;
                        r.is_imports = true;
                        r.package_json_url = pkg_json_url.to_string();
                        apply_format(&mut r, &found);
                        return Ok(r);
                    }
                    if file_exists(&path) {
                        let mut r = url_to_result(&path_to_file_url(&path))?;
                        r.is_imports = true;
                        r.package_json_url = pkg_json_url.to_string();
                        apply_format(&mut r, &path);
                        return Ok(r);
                    }
                    return Err(ResolverError::new(
                        "ERR_MODULE_NOT_FOUND",
                        format!(
                            "Cannot find module {} in {} imported from {}",
                            resolved, pkg_json_url, base_url
                        ),
                    )
                    .with_url(path_to_file_url(&path)));
                }
                if url_has_scheme(&resolved) {
                    let mut r = url_to_result(&resolved)?;
                    r.is_imports = true;
                    r.package_json_url = pkg_json_url.to_string();
                    return Ok(r);
                }
                let mut r = self.bare_resolve(
                    &resolved,
                    &path_join(pkg_dir, "noop.js"),
                    base_url,
                    true,
                )?;
                r.is_imports = true;
                r.package_json_url = pkg_json_url.to_string();
                Ok(r)
            }
            JsonValue::Array(items) => {
                let mut last_err: Option<ResolverError> = None;
                for item in items {
                    match self.imports_target_resolve(
                        pkg_json_url,
                        pkg_dir,
                        base_url,
                        item,
                        capture,
                        pattern,
                    ) {
                        Ok(mut r) => {
                            r.is_imports = true;
                            return Ok(r);
                        }
                        Err(e) if e.code == "ERR_INVALID_PACKAGE_TARGET" => {
                            last_err = Some(e);
                        }
                        Err(e) => return Err(e),
                    }
                }
                if let Some(e) = last_err {
                    return Err(e);
                }
                Err(ResolverError::new(
                    "ERR_INVALID_PACKAGE_TARGET",
                    format!("Invalid \"imports\" target in {}", pkg_json_url),
                )
                .with_url(base_url))
            }
            JsonValue::Object(members) => {
                for (key, value) in members {
                    let hit = key == "default" || self.conditions.iter().any(|c| c == key);
                    if !hit {
                        continue;
                    }
                    match self.imports_target_resolve(
                        pkg_json_url,
                        pkg_dir,
                        base_url,
                        value,
                        capture,
                        pattern,
                    ) {
                        Ok(mut r) => {
                            r.is_imports = true;
                            r.package_json_url = pkg_json_url.to_string();
                            return Ok(r);
                        }
                        Err(e)
                            if e.code == "ERR_MODULE_NOT_FOUND"
                                || e.code == "ERR_INVALID_PACKAGE_TARGET" =>
                        {
                            continue;
                        }
                        Err(e) => return Err(e),
                    }
                }
                Err(ResolverError::new(
                    "ERR_PACKAGE_IMPORT_NOT_DEFINED",
                    format!(
                        "Package import specifier is not defined by \"imports\" in {}",
                        pkg_json_url
                    ),
                )
                .with_url(base_url))
            }
        }
    }

    fn load_as_file(&self, path: &str) -> String {
        if let Ok(addon_root) = env::var("CORK_NAPI_ADDON_ROOT") {
            if !addon_root.is_empty() && path.contains("/build/") {
                for suite in ["/test/js-native-api/", "/test/node-api/"] {
                    if let Some(pos) = path.find(suite) {
                        let rem = &path[pos + 6..];
                        let alt = format!("{}/{}", addon_root, rem);
                        if file_exists(&alt) {
                            return alt;
                        }
                        for ext in CJS_EXTENSIONS {
                            let cand = format!("{}{}", alt, ext);
                            if file_exists(&cand) {
                                return cand;
                            }
                        }
                    }
                }
            }
        }
        if file_exists(path) {
            return path.to_string();
        }
        for ext in CJS_EXTENSIONS {
            let cand = format!("{}{}", path, ext);
            if file_exists(&cand) {
                return cand;
            }
        }
        String::new()
    }

    fn load_as_directory(&mut self, dir: &str) -> Res<String> {
        let clean_dir = if dir.len() > 1 && dir.ends_with('/') {
            &dir[..dir.len() - 1]
        } else {
            dir
        };
        let dir_prefix = if clean_dir == "/" { "" } else { clean_dir };
        let pj = format!("{}/package.json", dir_prefix);
        let text = read_package_json_or_throw(&pj)?;
        let mut invalid_main = String::new();
        if let Some(t) = text {
            let config = parse_package_json(&path_to_file_url(&pj), &t)?;
            if config.has_exports {
                let base_url = path_to_file_url(&format!("{}/noop.js", dir));
                match self.resolve_from_package(&config, ".", dir, &base_url) {
                    Ok(r) => return Ok(r.filename),
                    Err(e) if e.code == "ERR_PACKAGE_PATH_NOT_EXPORTED" => return Err(e),
                    Err(_) => {}
                }
            }
            let main = if config.main.is_empty() {
                "index"
            } else {
                config.main.as_str()
            };
            let main_path = path_normalize(&path_join(dir, main));
            let found = self.load_as_file(&main_path);
            if !found.is_empty() {
                return Ok(found);
            }
            if dir_exists(&main_path) {
                let idx = self.load_as_directory(&main_path)?;
                if !idx.is_empty() {
                    return Ok(idx);
                }
            }
            if !config.main.is_empty() {
                invalid_main = config.main.clone();
            }
        }
        for ext in CJS_EXTENSIONS {
            let cand = format!("{}/index{}", dir_prefix, ext);
            if file_exists(&cand) {
                if !invalid_main.is_empty() {
                    self.dep0128_warning = format!(
                        "Invalid 'main' field in '{}' of '{}'. Please either fix that or report it to the module author",
                        pj, invalid_main
                    );
                }
                return Ok(cand);
            }
        }
        if !invalid_main.is_empty() {
            let main_target = path_normalize(&path_join(dir, &invalid_main));
            return Err(ResolverError::new(
                "ERR_MODULE_NOT_FOUND",
                format!(
                    "Cannot find module '{}'. Please verify that the package.json has a valid \"main\" entry",
                    main_target
                ),
            )
            .with_url(path_to_file_url(&pj)));
        }
        Ok(String::new())
    }

    fn load_node(&mut self, path: &str, dir_only: bool, orig_req: &str) -> Res<String> {
        let clean = if path.len() > 1 && path.ends_with('/') {
            &path[..path.len() - 1]
        } else {
            path
        };
        if !dir_only {
            let found = self.load_as_file(clean);
            if !found.is_empty() {
                return Ok(found);
            }
        }
        if dir_exists(clean) {
            let found = self.load_as_directory(clean)?;
            if !found.is_empty() {
                return Ok(found);
            }
        }
        let disp = if orig_req.is_empty() { clean } else { orig_req };
        Err(ResolverError::new(
            "ERR_MODULE_NOT_FOUND",
            format!("Cannot find module '{}'", disp),
        )
        .with_url(path_to_file_url(clean)))
    }

    fn node_modules_resolve(&mut self, request: &str, parent_dir: &str) -> Res<String> {
        let (name, subpath) = split_package_spec(request);
        let mut dir = parent_dir.to_string();
        let first_not_found = String::new();
        loop {
            let is_nm_dir = dir == "/node_modules" || dir.ends_with("/node_modules");
            if !is_nm_dir {
                let pkg_dir = format!("{}/{}", path_join(&dir, "node_modules"), name);
                if subpath == "." {
                    if file_exists(&pkg_dir) {
                        return Ok(pkg_dir);
                    }
                    for ext in CJS_EXTENSIONS {
                        let cand = format!("{}{}", pkg_dir, ext);
                        if file_exists(&cand) {
                            return Ok(cand);
                        }
                    }
                }
                if dir_exists(&pkg_dir) || file_exists(&pkg_dir) {
                    let cfg = make_minimal_config(&pkg_dir)?;
                    let base_url = path_to_file_url(&path_join(parent_dir, "noop.js"));
                    match self.resolve_from_package(&cfg, &subpath, &pkg_dir, &base_url) {
                        Ok(r) => return Ok(r.filename),
                        Err(e) => return Err(e),
                    }
                }
            }
            let parent = path_dirname(&dir);
            if parent == dir {
                break;
            }
            dir = parent;
        }
        let mut msg = format!("Cannot find module '{}'", request);
        if !first_not_found.is_empty() {
            msg.push_str(&format!(" (from {})", first_not_found));
        }
        Err(ResolverError::new("ERR_MODULE_NOT_FOUND", msg)
            .with_url(format!("file://{}/{}", path_join(parent_dir, "node_modules"), name)))
    }
}

fn validate_resolved(resolved: &str, pkg_json_url: &str, base_url: &str) -> Res<()> {
    if !resolved.starts_with("./") {
        return Err(ResolverError::new(
            "ERR_INVALID_MODULE_SPECIFIER",
            format!("Invalid module \"{}\" is not exported from {}", resolved, pkg_json_url),
        )
        .with_url(base_url));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_helpers_match_posix() {
        assert_eq!(path_normalize("/a/b/../c/./d"), "/a/c/d");
        assert_eq!(path_normalize("/a/b/"), "/a/b/");
        assert_eq!(path_normalize("a/../.."), "../");
        assert_eq!(path_dirname("/a/b/c"), "/a/b");
        assert_eq!(path_dirname("/a"), "/");
        assert_eq!(path_dirname("foo"), ".");
        assert_eq!(path_join("/a", "b/c"), "/a/b/c");
        assert_eq!(path_join("/a", "/b"), "/b");
    }

    #[test]
    fn url_helpers_roundtrip() {
        let u = path_to_file_url("/tmp/hello world/a#b.js");
        assert_eq!(u, "file:///tmp/hello%20world/a%23b.js");
        assert_eq!(file_url_to_path(&u).unwrap(), "/tmp/hello world/a#b.js");
        assert!(url_has_scheme("node:fs"));
        assert!(!url_has_scheme("./foo.js"));
        assert_eq!(
            url_resolve("file:///a/b/c.js", "../d.js").unwrap(),
            "file:///a/d.js"
        );
    }

    #[test]
    fn builtins_check() {
        assert!(is_builtin_module("fs"));
        assert!(is_builtin_module("node:fs"));
        assert_eq!(normalize_builtin_specifier("fs"), "node:fs");
        assert!(!is_builtin_module("test"));
    }
}
