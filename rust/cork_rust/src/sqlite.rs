//! Zero-dependency SQLite-compatible embedded SQL engine for Cork's `node:sqlite`.
//!
//! Designed to be 100% `std`-only so it builds cleanly on x86_64, Linux x32 (ILP32),
//! ASan/UBSan, and `-DCORK_FULLY_STATIC=ON` without requiring `libsqlite3-dev`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Mutex;

// ---------------------------------------------------------------------------
// SQLite error codes (matching sqlite3.h)
// ---------------------------------------------------------------------------

pub const SQLITE_ERROR: i32 = 1;
pub const SQLITE_READONLY: i32 = 8;
pub const SQLITE_CANTOPEN: i32 = 14;
pub const SQLITE_CONSTRAINT: i32 = 19;
pub const SQLITE_MISMATCH: i32 = 20;
pub const SQLITE_MISUSE: i32 = 21;
pub const SQLITE_RANGE: i32 = 25;
pub const SQLITE_CONSTRAINT_CHECK: i32 = 275;
pub const SQLITE_CONSTRAINT_NOTNULL: i32 = 1299;
pub const SQLITE_CONSTRAINT_PRIMARYKEY: i32 = 1555;
pub const SQLITE_CONSTRAINT_UNIQUE: i32 = 2067;

#[derive(Debug, Clone)]
pub struct SqliteError {
    pub errcode: i32,
    pub errstr: &'static str,
    pub message: String,
}

impl SqliteError {
    pub fn new(errcode: i32, message: impl Into<String>) -> Self {
        let errstr = match errcode {
            SQLITE_ERROR => "SQL logic error",
            SQLITE_READONLY => "attempt to write a readonly database",
            SQLITE_CANTOPEN => "unable to open database file",
            SQLITE_CONSTRAINT
            | SQLITE_CONSTRAINT_CHECK
            | SQLITE_CONSTRAINT_NOTNULL
            | SQLITE_CONSTRAINT_PRIMARYKEY
            | SQLITE_CONSTRAINT_UNIQUE => "constraint failed",
            SQLITE_MISMATCH => "datatype mismatch",
            SQLITE_MISUSE => "bad parameter or other API misuse",
            SQLITE_RANGE => "column index out of range",
            _ => "unknown error",
        };
        Self {
            errcode,
            errstr,
            message: message.into(),
        }
    }

    pub fn to_json(&self) -> String {
        format!(
            "{{\"errcode\":{},\"errstr\":{},\"message\":{}}}",
            self.errcode,
            json_escape_str(self.errstr),
            json_escape_str(&self.message)
        )
    }
}

pub type SqlResult<T> = Result<T, SqliteError>;

// ---------------------------------------------------------------------------
// Value representation (SQLite 5 storage classes)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum Value {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl Value {
    pub fn type_rank(&self) -> u8 {
        match self {
            Value::Null => 0,
            Value::Integer(_) | Value::Real(_) => 1,
            Value::Text(_) => 2,
            Value::Blob(_) => 3,
        }
    }

    pub fn typeof_str(&self) -> &'static str {
        match self {
            Value::Null => "null",
            Value::Integer(_) => "integer",
            Value::Real(_) => "real",
            Value::Text(_) => "text",
            Value::Blob(_) => "blob",
        }
    }

    pub fn is_truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Integer(i) => *i != 0,
            Value::Real(f) => *f != 0.0 && !f.is_nan(),
            Value::Text(s) => s.trim().parse::<f64>().map(|v| v != 0.0).unwrap_or(false),
            Value::Blob(_) => false,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Value::Integer(i) => Some(*i),
            Value::Real(f) => Some(*f as i64),
            Value::Text(s) => s.trim().parse::<i64>().ok(),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Value::Integer(i) => Some(*i as f64),
            Value::Real(f) => Some(*f),
            Value::Text(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        }
    }

    pub fn to_text_string(&self) -> String {
        match self {
            Value::Null => String::new(),
            Value::Integer(i) => i.to_string(),
            Value::Real(f) => {
                if f.fract() == 0.0 && f.is_finite() {
                    format!("{:.1}", f)
                } else {
                    f.to_string()
                }
            }
            Value::Text(s) => s.clone(),
            Value::Blob(b) => String::from_utf8_lossy(b).into_owned(),
        }
    }

    pub fn sql_cmp(&self, other: &Value) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        let r1 = self.type_rank();
        let r2 = other.type_rank();
        if r1 != r2 {
            return r1.cmp(&r2);
        }
        match (self, other) {
            (Value::Null, Value::Null) => Ordering::Equal,
            (Value::Integer(a), Value::Integer(b)) => a.cmp(b),
            (Value::Integer(a), Value::Real(b)) => {
                (*a as f64).partial_cmp(b).unwrap_or(Ordering::Equal)
            }
            (Value::Real(a), Value::Integer(b)) => {
                a.partial_cmp(&(*b as f64)).unwrap_or(Ordering::Equal)
            }
            (Value::Real(a), Value::Real(b)) => a.partial_cmp(b).unwrap_or(Ordering::Equal),
            (Value::Text(a), Value::Text(b)) => a.cmp(b),
            (Value::Blob(a), Value::Blob(b)) => a.cmp(b),
            _ => Ordering::Equal,
        }
    }

    pub fn sql_eq(&self, other: &Value) -> bool {
        self.sql_cmp(other) == std::cmp::Ordering::Equal
    }

    pub fn to_typed_json(&self) -> String {
        match self {
            Value::Null => "{\"t\":\"n\"}".to_string(),
            Value::Integer(i) => format!("{{\"t\":\"i\",\"v\":\"{}\"}}", i),
            Value::Real(f) => {
                if f.is_finite() {
                    format!("{{\"t\":\"r\",\"v\":{}}}", f)
                } else {
                    "{\"t\":\"n\"}".to_string()
                }
            }
            Value::Text(s) => format!("{{\"t\":\"s\",\"v\":{}}}", json_escape_str(s)),
            Value::Blob(b) => format!("{{\"t\":\"b\",\"v\":\"{}\"}}", hex_encode(b)),
        }
    }

    pub fn to_sql_literal(&self) -> String {
        match self {
            Value::Null => "NULL".to_string(),
            Value::Integer(i) => i.to_string(),
            Value::Real(f) => f.to_string(),
            Value::Text(s) => format!("'{}'", s.replace('\'', "''")),
            Value::Blob(b) => format!("X'{}'", hex_encode(b).to_uppercase()),
        }
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0xf) as usize] as char);
    }
    out
}

fn hex_decode(s: &str) -> Result<Vec<u8>, ()> {
    let bytes = s.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(());
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for i in (0..bytes.len()).step_by(2) {
        let hi = hex_nibble(bytes[i])?;
        let lo = hex_nibble(bytes[i + 1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Result<u8, ()> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(()),
    }
}

fn json_escape_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

// ---------------------------------------------------------------------------
// Minimal JSON parser for parameter payloads from JS
// ---------------------------------------------------------------------------

struct JsonParser<'a> {
    b: &'a [u8],
    pos: usize,
}

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(Vec<(String, JsonVal)>),
}

impl<'a> JsonParser<'a> {
    fn new(s: &'a str) -> Self {
        Self {
            b: s.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.b.len() && matches!(self.b[self.pos], b' ' | b'\t' | b'\n' | b'\r') {
            self.pos += 1;
        }
    }

    fn parse(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        if self.pos >= self.b.len() {
            return Err("unexpected EOF in JSON".to_string());
        }
        match self.b[self.pos] {
            b'n' => {
                if self.b[self.pos..].starts_with(b"null") {
                    self.pos += 4;
                    Ok(JsonVal::Null)
                } else {
                    Err("invalid null".to_string())
                }
            }
            b't' => {
                if self.b[self.pos..].starts_with(b"true") {
                    self.pos += 4;
                    Ok(JsonVal::Bool(true))
                } else {
                    Err("invalid true".to_string())
                }
            }
            b'f' => {
                if self.b[self.pos..].starts_with(b"false") {
                    self.pos += 5;
                    Ok(JsonVal::Bool(false))
                } else {
                    Err("invalid false".to_string())
                }
            }
            b'"' => self.parse_str().map(JsonVal::Str),
            b'[' => {
                self.pos += 1;
                let mut arr = Vec::new();
                self.skip_ws();
                if self.pos < self.b.len() && self.b[self.pos] == b']' {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(arr));
                }
                loop {
                    arr.push(self.parse()?);
                    self.skip_ws();
                    if self.pos >= self.b.len() {
                        return Err("unterminated array".to_string());
                    }
                    if self.b[self.pos] == b',' {
                        self.pos += 1;
                    } else if self.b[self.pos] == b']' {
                        self.pos += 1;
                        break;
                    } else {
                        return Err("expected ',' or ']'".to_string());
                    }
                }
                Ok(JsonVal::Arr(arr))
            }
            b'{' => {
                self.pos += 1;
                let mut entries = Vec::new();
                self.skip_ws();
                if self.pos < self.b.len() && self.b[self.pos] == b'}' {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(entries));
                }
                loop {
                    self.skip_ws();
                    let k = self.parse_str()?;
                    self.skip_ws();
                    if self.pos >= self.b.len() || self.b[self.pos] != b':' {
                        return Err("expected ':'".to_string());
                    }
                    self.pos += 1;
                    let v = self.parse()?;
                    entries.push((k, v));
                    self.skip_ws();
                    if self.pos >= self.b.len() {
                        return Err("unterminated object".to_string());
                    }
                    if self.b[self.pos] == b',' {
                        self.pos += 1;
                    } else if self.b[self.pos] == b'}' {
                        self.pos += 1;
                        break;
                    } else {
                        return Err("expected ',' or '}'".to_string());
                    }
                }
                Ok(JsonVal::Obj(entries))
            }
            _ => {
                let start = self.pos;
                while self.pos < self.b.len()
                    && matches!(
                        self.b[self.pos],
                        b'-' | b'+' | b'0'..=b'9' | b'.' | b'e' | b'E'
                    )
                {
                    self.pos += 1;
                }
                let s = std::str::from_utf8(&self.b[start..self.pos])
                    .map_err(|_| "invalid utf8 num".to_string())?;
                let num = s.parse::<f64>().map_err(|_| "invalid number".to_string())?;
                Ok(JsonVal::Num(num))
            }
        }
    }

    fn parse_str(&mut self) -> Result<String, String> {
        if self.pos >= self.b.len() || self.b[self.pos] != b'"' {
            return Err("expected '\"'".to_string());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.b.len() {
            let c = self.b[self.pos];
            if c == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if c == b'\\' {
                self.pos += 1;
                if self.pos >= self.b.len() {
                    return Err("unterminated escape".to_string());
                }
                match self.b[self.pos] {
                    b'"' => {
                        out.push('"');
                        self.pos += 1;
                    }
                    b'\\' => {
                        out.push('\\');
                        self.pos += 1;
                    }
                    b'/' => {
                        out.push('/');
                        self.pos += 1;
                    }
                    b'n' => {
                        out.push('\n');
                        self.pos += 1;
                    }
                    b'r' => {
                        out.push('\r');
                        self.pos += 1;
                    }
                    b't' => {
                        out.push('\t');
                        self.pos += 1;
                    }
                    b'b' => {
                        out.push('\u{0008}');
                        self.pos += 1;
                    }
                    b'f' => {
                        out.push('\u{000C}');
                        self.pos += 1;
                    }
                    b'u' => {
                        self.pos += 1;
                        if self.pos + 4 > self.b.len() {
                            return Err("short \\u escape".to_string());
                        }
                        let hex = std::str::from_utf8(&self.b[self.pos..self.pos + 4])
                            .map_err(|_| "bad \\u".to_string())?;
                        let code = u32::from_str_radix(hex, 16)
                            .map_err(|_| "bad \\u hex".to_string())?;
                        self.pos += 4;
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                        }
                    }
                    other => {
                        out.push(other as char);
                        self.pos += 1;
                    }
                }
            } else {
                let rest = std::str::from_utf8(&self.b[self.pos..])
                    .map_err(|_| "invalid utf8".to_string())?;
                let ch = rest.chars().next().unwrap();
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err("unterminated string".to_string())
    }
}

fn json_to_value(jv: &JsonVal) -> SqlResult<Value> {
    if let JsonVal::Obj(entries) = jv {
        let mut t: Option<&str> = None;
        let mut v: Option<&JsonVal> = None;
        for (k, val) in entries {
            if k == "t" {
                if let JsonVal::Str(s) = val {
                    t = Some(s.as_str());
                }
            } else if k == "v" {
                v = Some(val);
            }
        }
        match t {
            Some("n") => return Ok(Value::Null),
            Some("i") => {
                if let Some(JsonVal::Str(s)) = v {
                    let i = s.parse::<i64>().map_err(|_| {
                        SqliteError::new(SQLITE_RANGE, "BigInt value out of int64 range")
                    })?;
                    return Ok(Value::Integer(i));
                } else if let Some(JsonVal::Num(n)) = v {
                    return Ok(Value::Integer(*n as i64));
                }
            }
            Some("r") => {
                if let Some(JsonVal::Num(n)) = v {
                    return Ok(Value::Real(*n));
                }
            }
            Some("s") => {
                if let Some(JsonVal::Str(s)) = v {
                    return Ok(Value::Text(s.clone()));
                }
            }
            Some("b") => {
                if let Some(JsonVal::Str(h)) = v {
                    let bytes = hex_decode(h)
                        .map_err(|_| SqliteError::new(SQLITE_MISUSE, "invalid blob hex"))?;
                    return Ok(Value::Blob(bytes));
                }
            }
            _ => {}
        }
    }
    match jv {
        JsonVal::Null => Ok(Value::Null),
        JsonVal::Bool(b) => Ok(Value::Integer(if *b { 1 } else { 0 })),
        JsonVal::Num(n) => {
            if n.fract() == 0.0 && *n >= (i64::MIN as f64) && *n <= (i64::MAX as f64) {
                Ok(Value::Integer(*n as i64))
            } else {
                Ok(Value::Real(*n))
            }
        }
        JsonVal::Str(s) => Ok(Value::Text(s.clone())),
        _ => Err(SqliteError::new(SQLITE_MISUSE, "unsupported parameter value")),
    }
}

#[derive(Debug, Clone, Default)]
pub struct BoundParams {
    pub positional: Vec<Value>,
    pub named: HashMap<String, Value>,
    pub allow_bare_named: bool,
}

impl BoundParams {
    pub fn from_json(s: &str, allow_bare_named: bool) -> SqlResult<Self> {
        let mut out = BoundParams {
            positional: Vec::new(),
            named: HashMap::new(),
            allow_bare_named,
        };
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed == "{}" {
            return Ok(out);
        }
        let mut parser = JsonParser::new(trimmed);
        let root = parser
            .parse()
            .map_err(|e| SqliteError::new(SQLITE_MISUSE, format!("invalid params JSON: {}", e)))?;
        if let JsonVal::Obj(entries) = root {
            for (k, val) in entries {
                if k == "pos" {
                    if let JsonVal::Arr(arr) = val {
                        for item in arr {
                            out.positional.push(json_to_value(&item)?);
                        }
                    }
                } else if k == "named" {
                    if let JsonVal::Obj(nentries) = val {
                        for (nk, nv) in nentries {
                            out.named.insert(nk, json_to_value(&nv)?);
                        }
                    }
                }
            }
        }
        Ok(out)
    }

    pub fn resolve(&self, param: &ParamRef) -> Value {
        match param {
            ParamRef::Positional(idx) => {
                if *idx == 0 {
                    Value::Null
                } else {
                    self.positional.get(*idx - 1).cloned().unwrap_or(Value::Null)
                }
            }
            ParamRef::Named(full) => {
                if let Some(v) = self.named.get(full) {
                    return v.clone();
                }
                if self.allow_bare_named && full.len() > 1 {
                    let bare = &full[1..];
                    if let Some(v) = self.named.get(bare) {
                        return v.clone();
                    }
                }
                Value::Null
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Schema & Storage
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ColumnDef {
    pub name: String,
    pub col_type: String,
    pub primary_key: bool,
    pub autoincrement: bool,
    pub not_null: bool,
    pub unique: bool,
    pub default_expr: Option<Expr>,
}

#[derive(Debug, Clone)]
pub struct Table {
    pub name: String,
    pub create_sql: String,
    pub strict: bool,
    pub columns: Vec<ColumnDef>,
    pub pk_columns: Vec<String>,
    pub unique_constraints: Vec<Vec<String>>,
    pub rows: Vec<(i64, Vec<Value>)>,
    pub next_rowid: i64,
}

impl Table {
    pub fn col_index(&self, name: &str) -> Option<usize> {
        self.columns
            .iter()
            .position(|c| c.name.eq_ignore_ascii_case(name))
    }

    pub fn integer_pk_col(&self) -> Option<usize> {
        if self.pk_columns.len() == 1 {
            if let Some(idx) = self.col_index(&self.pk_columns[0]) {
                let ty = self.columns[idx].col_type.to_ascii_uppercase();
                if ty == "INTEGER" || ty == "INT" {
                    return Some(idx);
                }
            }
        }
        None
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct IndexDef {
    pub name: String,
    pub table: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub create_sql: String,
}

#[derive(Debug, Clone)]
pub struct ViewDef {
    pub name: String,
    pub query: SelectStmt,
    pub create_sql: String,
}

#[derive(Debug, Clone, Default)]
pub struct DbSnapshot {
    pub tables: BTreeMap<String, Table>,
    pub indexes: BTreeMap<String, IndexDef>,
    pub views: BTreeMap<String, ViewDef>,
    pub user_version: i64,
}

pub struct Database {
    pub path: String,
    pub readonly: bool,
    pub open: bool,
    pub state: DbSnapshot,
    pub tx_stack: Vec<(Option<String>, DbSnapshot)>,
    pub last_insert_rowid: i64,
    pub last_changes: i64,
    pub total_changes: i64,
    pub foreign_keys: bool,
    pub journal_mode: String,
}

impl Database {
    pub fn open(path: &str, readonly: bool) -> SqlResult<Self> {
        let mut db = Database {
            path: path.to_string(),
            readonly,
            open: true,
            state: DbSnapshot::default(),
            tx_stack: Vec::new(),
            last_insert_rowid: 0,
            last_changes: 0,
            total_changes: 0,
            foreign_keys: false,
            journal_mode: "delete".to_string(),
        };
        if path != ":memory:" && !path.is_empty() {
            let p = Path::new(path);
            if p.exists() {
                let bytes = fs::read(p)
                    .map_err(|e| SqliteError::new(SQLITE_CANTOPEN, format!("cannot open {}: {}", path, e)))?;
                if !bytes.is_empty() {
                    db.load_snapshot_bytes(&bytes)?;
                }
            } else if readonly {
                return Err(SqliteError::new(
                    SQLITE_CANTOPEN,
                    format!("unable to open database file: {}", path),
                ));
            } else {
                // Touch file to verify writability
                fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .open(p)
                    .map_err(|e| SqliteError::new(SQLITE_CANTOPEN, format!("cannot create {}: {}", path, e)))?;
            }
        }
        Ok(db)
    }

    pub fn is_transaction(&self) -> bool {
        !self.tx_stack.is_empty()
    }

    pub fn persist_if_needed(&self) -> SqlResult<()> {
        if self.path == ":memory:" || self.path.is_empty() || self.is_transaction() {
            return Ok(());
        }
        self.write_snapshot_to(Path::new(&self.path))
    }

    pub fn write_snapshot_to(&self, dest: &Path) -> SqlResult<()> {
        let mut out = Vec::new();
        out.extend_from_slice(b"CORKSQL1");
        put_i64(&mut out, self.state.user_version);
        put_u32(&mut out, self.state.tables.len() as u32);
        for tbl in self.state.tables.values() {
            put_str(&mut out, &tbl.name);
            put_str(&mut out, &tbl.create_sql);
            out.push(u8::from(tbl.strict));
            put_i64(&mut out, tbl.next_rowid);
            put_u32(&mut out, tbl.columns.len() as u32);
            for col in &tbl.columns {
                put_str(&mut out, &col.name);
                put_str(&mut out, &col.col_type);
                let flags = (u8::from(col.primary_key))
                    | (u8::from(col.autoincrement) << 1)
                    | (u8::from(col.not_null) << 2)
                    | (u8::from(col.unique) << 3);
                out.push(flags);
            }
            put_u32(&mut out, tbl.pk_columns.len() as u32);
            for pk in &tbl.pk_columns {
                put_str(&mut out, pk);
            }
            put_u32(&mut out, tbl.unique_constraints.len() as u32);
            for uc in &tbl.unique_constraints {
                put_u32(&mut out, uc.len() as u32);
                for c in uc {
                    put_str(&mut out, c);
                }
            }
            put_u32(&mut out, tbl.rows.len() as u32);
            for (rowid, vals) in &tbl.rows {
                put_i64(&mut out, *rowid);
                put_u32(&mut out, vals.len() as u32);
                for v in vals {
                    match v {
                        Value::Null => out.push(0),
                        Value::Integer(i) => {
                            out.push(1);
                            put_i64(&mut out, *i);
                        }
                        Value::Real(f) => {
                            out.push(2);
                            out.extend_from_slice(&f.to_le_bytes());
                        }
                        Value::Text(s) => {
                            out.push(3);
                            put_str(&mut out, s);
                        }
                        Value::Blob(b) => {
                            out.push(4);
                            put_u32(&mut out, b.len() as u32);
                            out.extend_from_slice(b);
                        }
                    }
                }
            }
        }
        fs::write(dest, &out)
            .map_err(|e| SqliteError::new(SQLITE_CANTOPEN, format!("failed to write database: {}", e)))
    }

    fn load_snapshot_bytes(&mut self, data: &[u8]) -> SqlResult<()> {
        if data.len() < 8 || &data[0..8] != b"CORKSQL1" {
            return Err(SqliteError::new(SQLITE_ERROR, "file is not a Cork SQLite database"));
        }
        let mut cur = 8usize;
        self.state.user_version = get_i64(data, &mut cur)?;
        let ntables = get_u32(data, &mut cur)? as usize;
        for _ in 0..ntables {
            let name = get_str(data, &mut cur)?;
            let create_sql = get_str(data, &mut cur)?;
            let strict = get_u8(data, &mut cur)? != 0;
            let next_rowid = get_i64(data, &mut cur)?;
            let ncols = get_u32(data, &mut cur)? as usize;
            let mut columns = Vec::with_capacity(ncols);
            for _ in 0..ncols {
                let cname = get_str(data, &mut cur)?;
                let ctype = get_str(data, &mut cur)?;
                let flags = get_u8(data, &mut cur)?;
                columns.push(ColumnDef {
                    name: cname,
                    col_type: ctype,
                    primary_key: (flags & 1) != 0,
                    autoincrement: (flags & 2) != 0,
                    not_null: (flags & 4) != 0,
                    unique: (flags & 8) != 0,
                    default_expr: None,
                });
            }
            let npk = get_u32(data, &mut cur)? as usize;
            let mut pk_columns = Vec::with_capacity(npk);
            for _ in 0..npk {
                pk_columns.push(get_str(data, &mut cur)?);
            }
            let nuc = get_u32(data, &mut cur)? as usize;
            let mut unique_constraints = Vec::with_capacity(nuc);
            for _ in 0..nuc {
                let len = get_u32(data, &mut cur)? as usize;
                let mut uc = Vec::with_capacity(len);
                for _ in 0..len {
                    uc.push(get_str(data, &mut cur)?);
                }
                unique_constraints.push(uc);
            }
            let nrows = get_u32(data, &mut cur)? as usize;
            let mut rows = Vec::with_capacity(nrows);
            for _ in 0..nrows {
                let rowid = get_i64(data, &mut cur)?;
                let nvals = get_u32(data, &mut cur)? as usize;
                let mut vals = Vec::with_capacity(nvals);
                for _ in 0..nvals {
                    let tag = get_u8(data, &mut cur)?;
                    let v = match tag {
                        0 => Value::Null,
                        1 => Value::Integer(get_i64(data, &mut cur)?),
                        2 => {
                            if cur + 8 > data.len() {
                                return Err(SqliteError::new(SQLITE_ERROR, "corrupt db real"));
                            }
                            let mut arr = [0u8; 8];
                            arr.copy_from_slice(&data[cur..cur + 8]);
                            cur += 8;
                            Value::Real(f64::from_le_bytes(arr))
                        }
                        3 => Value::Text(get_str(data, &mut cur)?),
                        4 => {
                            let blen = get_u32(data, &mut cur)? as usize;
                            if cur + blen > data.len() {
                                return Err(SqliteError::new(SQLITE_ERROR, "corrupt db blob"));
                            }
                            let b = data[cur..cur + blen].to_vec();
                            cur += blen;
                            Value::Blob(b)
                        }
                        _ => return Err(SqliteError::new(SQLITE_ERROR, "corrupt db value tag")),
                    };
                    vals.push(v);
                }
                rows.push((rowid, vals));
            }
            self.state.tables.insert(
                name.to_ascii_lowercase(),
                Table {
                    name,
                    create_sql,
                    strict,
                    columns,
                    pk_columns,
                    unique_constraints,
                    rows,
                    next_rowid,
                },
            );
        }
        Ok(())
    }
}

fn put_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put_i64(out: &mut Vec<u8>, v: i64) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put_str(out: &mut Vec<u8>, s: &str) {
    put_u32(out, s.len() as u32);
    out.extend_from_slice(s.as_bytes());
}
fn get_u8(data: &[u8], cur: &mut usize) -> SqlResult<u8> {
    if *cur >= data.len() {
        return Err(SqliteError::new(SQLITE_ERROR, "corrupt database file"));
    }
    let v = data[*cur];
    *cur += 1;
    Ok(v)
}
fn get_u32(data: &[u8], cur: &mut usize) -> SqlResult<u32> {
    if *cur + 4 > data.len() {
        return Err(SqliteError::new(SQLITE_ERROR, "corrupt database file"));
    }
    let mut arr = [0u8; 4];
    arr.copy_from_slice(&data[*cur..*cur + 4]);
    *cur += 4;
    Ok(u32::from_le_bytes(arr))
}
fn get_i64(data: &[u8], cur: &mut usize) -> SqlResult<i64> {
    if *cur + 8 > data.len() {
        return Err(SqliteError::new(SQLITE_ERROR, "corrupt database file"));
    }
    let mut arr = [0u8; 8];
    arr.copy_from_slice(&data[*cur..*cur + 8]);
    *cur += 8;
    Ok(i64::from_le_bytes(arr))
}
fn get_str(data: &[u8], cur: &mut usize) -> SqlResult<String> {
    let len = get_u32(data, cur)? as usize;
    if *cur + len > data.len() {
        return Err(SqliteError::new(SQLITE_ERROR, "corrupt database file"));
    }
    let s = String::from_utf8(data[*cur..*cur + len].to_vec())
        .map_err(|_| SqliteError::new(SQLITE_ERROR, "corrupt database utf8"))?;
    *cur += len;
    Ok(s)
}

// ---------------------------------------------------------------------------
// SQL Lexer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Ident(String),
    Number(String),
    StringLit(String),
    BlobLit(Vec<u8>),
    Param(ParamRef),
    LParen,
    RParen,
    Comma,
    Semicolon,
    Dot,
    Star,
    Plus,
    Minus,
    Slash,
    Percent,
    Concat,
    Eq,
    Neq,
    Lt,
    Lte,
    Gt,
    Gte,
    BitAnd,
    BitOr,
    BitNot,
    Shl,
    Shr,
    Eof,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParamRef {
    Positional(usize),
    Named(String),
}

fn tokenize(sql: &str) -> SqlResult<Vec<(Token, usize, usize)>> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens = Vec::new();
    let mut next_pos_param = 1usize;

    while i < len {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Line comment --
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment /* ... */
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        let start = i;
        // Blob literal X'...' or x'...'
        if (b == b'X' || b == b'x') && i + 1 < len && bytes[i + 1] == b'\'' {
            i += 2;
            let hstart = i;
            while i < len && bytes[i] != b'\'' {
                i += 1;
            }
            if i >= len {
                return Err(SqliteError::new(SQLITE_ERROR, "unterminated blob literal"));
            }
            let hstr = &sql[hstart..i];
            i += 1;
            let decoded = hex_decode(hstr)
                .map_err(|_| SqliteError::new(SQLITE_ERROR, "invalid hex in blob literal"))?;
            tokens.push((Token::BlobLit(decoded), start, i));
            continue;
        }
        // String literal '...'
        if b == b'\'' {
            i += 1;
            let mut s = String::new();
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        s.push('\'');
                        i += 2;
                    } else {
                        i += 1;
                        closed = true;
                        break;
                    }
                } else {
                    let ch = sql[i..].chars().next().unwrap();
                    s.push(ch);
                    i += ch.len_utf8();
                }
            }
            if !closed {
                return Err(SqliteError::new(SQLITE_ERROR, "unterminated string literal"));
            }
            tokens.push((Token::StringLit(s), start, i));
            continue;
        }
        // Quoted identifier "...", `...`, [...]
        if b == b'"' || b == b'`' || b == b'[' {
            let end_ch = if b == b'[' { b']' } else { b };
            i += 1;
            let mut s = String::new();
            while i < len {
                if bytes[i] == end_ch {
                    if end_ch != b']' && i + 1 < len && bytes[i + 1] == end_ch {
                        s.push(end_ch as char);
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    let ch = sql[i..].chars().next().unwrap();
                    s.push(ch);
                    i += ch.len_utf8();
                }
            }
            tokens.push((Token::Ident(s), start, i));
            continue;
        }
        // Parameters: ?, ?NNN, :name, @name, $name
        if b == b'?' {
            i += 1;
            let dstart = i;
            while i < len && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let idx = if i > dstart {
                let n = sql[dstart..i].parse::<usize>().unwrap_or(next_pos_param);
                if n >= next_pos_param {
                    next_pos_param = n + 1;
                }
                n
            } else {
                let n = next_pos_param;
                next_pos_param += 1;
                n
            };
            tokens.push((Token::Param(ParamRef::Positional(idx)), start, i));
            continue;
        }
        if b == b':' || b == b'@' || b == b'$' {
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let name = sql[start..i].to_string();
            tokens.push((Token::Param(ParamRef::Named(name)), start, i));
            continue;
        }
        // Number
        if b.is_ascii_digit() || (b == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit()) {
            if b == b'0' && i + 1 < len && (bytes[i + 1] == b'x' || bytes[i + 1] == b'X') {
                i += 2;
                while i < len && bytes[i].is_ascii_hexdigit() {
                    i += 1;
                }
            } else {
                while i < len && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if i < len && bytes[i] == b'.' {
                    i += 1;
                    while i < len && bytes[i].is_ascii_digit() {
                        i += 1;
                    }
                }
                if i < len && (bytes[i] == b'e' || bytes[i] == b'E') {
                    i += 1;
                    if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
                        i += 1;
                    }
                    while i < len && bytes[i].is_ascii_digit() {
                        i += 1;
                    }
                }
            }
            tokens.push((Token::Number(sql[start..i].to_string()), start, i));
            continue;
        }
        // Identifier / keyword
        if b.is_ascii_alphabetic() || b == b'_' || b >= 0x80 {
            while i < len {
                let c = bytes[i];
                if c.is_ascii_alphanumeric() || c == b'_' || c >= 0x80 {
                    i += 1;
                } else {
                    break;
                }
            }
            tokens.push((Token::Ident(sql[start..i].to_string()), start, i));
            continue;
        }
        // Operators & punctuation
        let tok = match b {
            b'(' => {
                i += 1;
                Token::LParen
            }
            b')' => {
                i += 1;
                Token::RParen
            }
            b',' => {
                i += 1;
                Token::Comma
            }
            b';' => {
                i += 1;
                Token::Semicolon
            }
            b'.' => {
                i += 1;
                Token::Dot
            }
            b'*' => {
                i += 1;
                Token::Star
            }
            b'+' => {
                i += 1;
                Token::Plus
            }
            b'-' => {
                i += 1;
                Token::Minus
            }
            b'/' => {
                i += 1;
                Token::Slash
            }
            b'%' => {
                i += 1;
                Token::Percent
            }
            b'&' => {
                i += 1;
                Token::BitAnd
            }
            b'~' => {
                i += 1;
                Token::BitNot
            }
            b'|' => {
                if i + 1 < len && bytes[i + 1] == b'|' {
                    i += 2;
                    Token::Concat
                } else {
                    i += 1;
                    Token::BitOr
                }
            }
            b'=' => {
                if i + 1 < len && bytes[i + 1] == b'=' {
                    i += 2;
                } else {
                    i += 1;
                }
                Token::Eq
            }
            b'!' => {
                if i + 1 < len && bytes[i + 1] == b'=' {
                    i += 2;
                    Token::Neq
                } else {
                    return Err(SqliteError::new(SQLITE_ERROR, "syntax error near '!'"));
                }
            }
            b'<' => {
                if i + 1 < len && bytes[i + 1] == b'=' {
                    i += 2;
                    Token::Lte
                } else if i + 1 < len && bytes[i + 1] == b'>' {
                    i += 2;
                    Token::Neq
                } else if i + 1 < len && bytes[i + 1] == b'<' {
                    i += 2;
                    Token::Shl
                } else {
                    i += 1;
                    Token::Lt
                }
            }
            b'>' => {
                if i + 1 < len && bytes[i + 1] == b'=' {
                    i += 2;
                    Token::Gte
                } else if i + 1 < len && bytes[i + 1] == b'>' {
                    i += 2;
                    Token::Shr
                } else {
                    i += 1;
                    Token::Gt
                }
            }
            _ => {
                return Err(SqliteError::new(
                    SQLITE_ERROR,
                    format!("unexpected character '{}'", b as char),
                ));
            }
        };
        tokens.push((tok, start, i));
    }
    tokens.push((Token::Eof, len, len));
    Ok(tokens)
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub enum Stmt {
    CreateTable {
        if_not_exists: bool,
        name: String,
        columns: Vec<ColumnDef>,
        pk_columns: Vec<String>,
        unique_constraints: Vec<Vec<String>>,
        strict: bool,
        create_sql: String,
    },
    DropTable {
        if_exists: bool,
        name: String,
    },
    AlterTable {
        name: String,
        action: AlterAction,
    },
    CreateIndex {
        if_not_exists: bool,
        unique: bool,
        name: String,
        table: String,
        columns: Vec<String>,
        create_sql: String,
    },
    DropIndex {
        if_exists: bool,
        name: String,
    },
    CreateView {
        if_not_exists: bool,
        name: String,
        query: SelectStmt,
        create_sql: String,
    },
    DropView {
        if_exists: bool,
        name: String,
    },
    Insert {
        or_action: ConflictAction,
        table: String,
        columns: Option<Vec<String>>,
        source: InsertSource,
        on_conflict: Option<OnConflictClause>,
        returning: Option<Vec<SelectItem>>,
    },
    Update {
        or_action: ConflictAction,
        table: String,
        assignments: Vec<(String, Expr)>,
        where_clause: Option<Expr>,
        returning: Option<Vec<SelectItem>>,
    },
    Delete {
        table: String,
        where_clause: Option<Expr>,
        returning: Option<Vec<SelectItem>>,
    },
    Select(SelectStmt),
    Begin,
    Commit,
    Rollback {
        savepoint: Option<String>,
    },
    Savepoint(String),
    Release(String),
    Pragma {
        name: String,
        arg: Option<String>,
        value: Option<String>,
    },
    Noop,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ConflictAction {
    Abort,
    Replace,
    Ignore,
}

#[derive(Debug, Clone)]
pub enum InsertSource {
    Values(Vec<Vec<Expr>>),
    Select(Box<SelectStmt>),
    DefaultValues,
}

#[derive(Debug, Clone)]
pub enum OnConflictClause {
    DoNothing,
    DoUpdate(Vec<(String, Expr)>),
}

#[derive(Debug, Clone)]
pub enum AlterAction {
    AddColumn(ColumnDef),
    DropColumn(String),
    RenameTable(String),
    RenameColumn(String, String),
}

#[derive(Debug, Clone)]
pub struct SelectStmt {
    pub distinct: bool,
    pub items: Vec<SelectItem>,
    pub from: Option<FromClause>,
    pub where_clause: Option<Expr>,
    pub group_by: Vec<Expr>,
    pub having: Option<Expr>,
    pub compound: Option<(CompoundOp, Box<SelectStmt>)>,
    pub order_by: Vec<OrderByItem>,
    pub limit: Option<Expr>,
    pub offset: Option<Expr>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CompoundOp {
    Union,
    UnionAll,
    Intersect,
    Except,
}

#[derive(Debug, Clone)]
pub enum SelectItem {
    Star,
    TableStar(String),
    Expr { expr: Expr, alias: Option<String>, raw_name: String },
}

#[derive(Debug, Clone)]
pub enum FromClause {
    Table { name: String, alias: Option<String> },
    Subquery { query: Box<SelectStmt>, alias: Option<String> },
    Join {
        left: Box<FromClause>,
        join_type: JoinType,
        right: Box<FromClause>,
        on: Option<Expr>,
        using: Option<Vec<String>>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum JoinType {
    Inner,
    Left,
    Cross,
}

#[derive(Debug, Clone)]
pub struct OrderByItem {
    pub expr: Expr,
    pub desc: bool,
}

#[derive(Debug, Clone)]
pub enum Expr {
    Literal(Value),
    Param(ParamRef),
    Column { table: Option<String>, name: String },
    Unary { op: UnaryOp, expr: Box<Expr> },
    Binary { left: Box<Expr>, op: BinaryOp, right: Box<Expr> },
    IsNull { expr: Box<Expr>, negated: bool },
    Between { expr: Box<Expr>, low: Box<Expr>, high: Box<Expr>, negated: bool },
    InList { expr: Box<Expr>, list: Vec<Expr>, negated: bool },
    InSubquery { expr: Box<Expr>, query: Box<SelectStmt>, negated: bool },
    Like { expr: Box<Expr>, pattern: Box<Expr>, escape: Option<Box<Expr>>, negated: bool, glob: bool },
    Case {
        operand: Option<Box<Expr>>,
        whens: Vec<(Expr, Expr)>,
        else_expr: Option<Box<Expr>>,
    },
    Cast { expr: Box<Expr>, target_type: String },
    Func { name: String, args: Vec<Expr>, distinct: bool, star: bool },
    Subquery(Box<SelectStmt>),
    Exists { query: Box<SelectStmt>, negated: bool },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum UnaryOp {
    Neg,
    Not,
    BitNot,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum BinaryOp {
    Add,
    Sub,
    Mul,
    Div,
    Mod,
    Concat,
    Eq,
    Neq,
    Is,
    IsNot,
    Lt,
    Lte,
    Gt,
    Gte,
    And,
    Or,
    BitAnd,
    BitOr,
    Shl,
    Shr,
}

// ---------------------------------------------------------------------------
// SQL Parser
// ---------------------------------------------------------------------------

struct Parser<'a> {
    sql: &'a str,
    tokens: Vec<(Token, usize, usize)>,
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(sql: &'a str) -> SqlResult<Self> {
        let tokens = tokenize(sql)?;
        Ok(Self { sql, tokens, pos: 0 })
    }

    fn peek(&self) -> &Token {
        &self.tokens[self.pos].0
    }

    fn peek_at(&self, offset: usize) -> &Token {
        let idx = (self.pos + offset).min(self.tokens.len() - 1);
        &self.tokens[idx].0
    }

    fn span_start(&self) -> usize {
        self.tokens[self.pos].1
    }

    fn prev_span_end(&self) -> usize {
        if self.pos == 0 {
            0
        } else {
            self.tokens[self.pos - 1].2
        }
    }

    fn next_tok(&mut self) -> Token {
        let t = self.tokens[self.pos].0.clone();
        if self.pos + 1 < self.tokens.len() {
            self.pos += 1;
        }
        t
    }

    fn is_kw(&self, kw: &str) -> bool {
        matches!(self.peek(), Token::Ident(s) if s.eq_ignore_ascii_case(kw))
    }

    fn is_kw_at(&self, offset: usize, kw: &str) -> bool {
        matches!(self.peek_at(offset), Token::Ident(s) if s.eq_ignore_ascii_case(kw))
    }

    fn eat_kw(&mut self, kw: &str) -> bool {
        if self.is_kw(kw) {
            self.next_tok();
            true
        } else {
            false
        }
    }

    fn expect_kw(&mut self, kw: &str) -> SqlResult<()> {
        if self.eat_kw(kw) {
            Ok(())
        } else {
            Err(SqliteError::new(
                SQLITE_ERROR,
                format!("near {:?}: expected {}", self.peek(), kw),
            ))
        }
    }

    fn expect_tok(&mut self, expected: Token) -> SqlResult<()> {
        if *self.peek() == expected {
            self.next_tok();
            Ok(())
        } else {
            Err(SqliteError::new(
                SQLITE_ERROR,
                format!("near {:?}: expected {:?}", self.peek(), expected),
            ))
        }
    }

    fn parse_ident(&mut self) -> SqlResult<String> {
        match self.next_tok() {
            Token::Ident(s) => Ok(s),
            other => Err(SqliteError::new(
                SQLITE_ERROR,
                format!("near {:?}: expected identifier", other),
            )),
        }
    }

    fn parse_all(&mut self) -> SqlResult<Vec<Stmt>> {
        let mut stmts = Vec::new();
        while *self.peek() != Token::Eof {
            while *self.peek() == Token::Semicolon {
                self.next_tok();
            }
            if *self.peek() == Token::Eof {
                break;
            }
            stmts.push(self.parse_stmt()?);
            if *self.peek() == Token::Semicolon {
                self.next_tok();
            } else if *self.peek() != Token::Eof {
                return Err(SqliteError::new(
                    SQLITE_ERROR,
                    format!("near {:?}: syntax error", self.peek()),
                ));
            }
        }
        Ok(stmts)
    }

    fn parse_stmt(&mut self) -> SqlResult<Stmt> {
        let stmt_start = self.span_start();
        if self.eat_kw("CREATE") {
            let _temp = self.eat_kw("TEMP") || self.eat_kw("TEMPORARY");
            if self.eat_kw("TABLE") {
                return self.parse_create_table(stmt_start);
            }
            let unique = self.eat_kw("UNIQUE");
            if self.eat_kw("INDEX") {
                return self.parse_create_index(unique, stmt_start);
            }
            if !unique && self.eat_kw("VIEW") {
                return self.parse_create_view(stmt_start);
            }
            return Err(SqliteError::new(SQLITE_ERROR, "unsupported CREATE statement"));
        }
        if self.eat_kw("DROP") {
            if self.eat_kw("TABLE") {
                let if_exists = self.eat_if_exists()?;
                let name = self.parse_ident()?;
                return Ok(Stmt::DropTable { if_exists, name });
            }
            if self.eat_kw("INDEX") {
                let if_exists = self.eat_if_exists()?;
                let name = self.parse_ident()?;
                return Ok(Stmt::DropIndex { if_exists, name });
            }
            if self.eat_kw("VIEW") {
                let if_exists = self.eat_if_exists()?;
                let name = self.parse_ident()?;
                return Ok(Stmt::DropView { if_exists, name });
            }
            return Err(SqliteError::new(SQLITE_ERROR, "unsupported DROP statement"));
        }
        if self.eat_kw("ALTER") {
            self.expect_kw("TABLE")?;
            let name = self.parse_ident()?;
            if self.eat_kw("ADD") {
                let _ = self.eat_kw("COLUMN");
                let col = self.parse_column_def()?;
                return Ok(Stmt::AlterTable {
                    name,
                    action: AlterAction::AddColumn(col),
                });
            }
            if self.eat_kw("DROP") {
                let _ = self.eat_kw("COLUMN");
                let col_name = self.parse_ident()?;
                return Ok(Stmt::AlterTable {
                    name,
                    action: AlterAction::DropColumn(col_name),
                });
            }
            if self.eat_kw("RENAME") {
                if self.eat_kw("TO") {
                    let new_name = self.parse_ident()?;
                    return Ok(Stmt::AlterTable {
                        name,
                        action: AlterAction::RenameTable(new_name),
                    });
                }
                let _ = self.eat_kw("COLUMN");
                let old_col = self.parse_ident()?;
                self.expect_kw("TO")?;
                let new_col = self.parse_ident()?;
                return Ok(Stmt::AlterTable {
                    name,
                    action: AlterAction::RenameColumn(old_col, new_col),
                });
            }
            return Err(SqliteError::new(SQLITE_ERROR, "unsupported ALTER TABLE action"));
        }
        if self.eat_kw("INSERT") {
            return self.parse_insert(ConflictAction::Abort);
        }
        if self.eat_kw("REPLACE") {
            return self.parse_insert(ConflictAction::Replace);
        }
        if self.eat_kw("UPDATE") {
            return self.parse_update();
        }
        if self.eat_kw("DELETE") {
            return self.parse_delete();
        }
        if self.is_kw("SELECT") || self.is_kw("VALUES") || self.is_kw("WITH") {
            if self.eat_kw("WITH") {
                // Skip simple non-recursive CTEs not yet expanded or reject cleanly
                let _ = self.eat_kw("RECURSIVE");
                return Err(SqliteError::new(SQLITE_ERROR, "CTE WITH not supported yet"));
            }
            let sel = self.parse_select()?;
            return Ok(Stmt::Select(sel));
        }
        if self.eat_kw("BEGIN") {
            let _ = self.eat_kw("DEFERRED") || self.eat_kw("IMMEDIATE") || self.eat_kw("EXCLUSIVE");
            let _ = self.eat_kw("TRANSACTION");
            return Ok(Stmt::Begin);
        }
        if self.eat_kw("COMMIT") || self.eat_kw("END") {
            let _ = self.eat_kw("TRANSACTION");
            return Ok(Stmt::Commit);
        }
        if self.eat_kw("ROLLBACK") {
            let _ = self.eat_kw("TRANSACTION");
            let savepoint = if self.eat_kw("TO") {
                let _ = self.eat_kw("SAVEPOINT");
                Some(self.parse_ident()?)
            } else {
                None
            };
            return Ok(Stmt::Rollback { savepoint });
        }
        if self.eat_kw("SAVEPOINT") {
            let name = self.parse_ident()?;
            return Ok(Stmt::Savepoint(name));
        }
        if self.eat_kw("RELEASE") {
            let _ = self.eat_kw("SAVEPOINT");
            let name = self.parse_ident()?;
            return Ok(Stmt::Release(name));
        }
        if self.eat_kw("PRAGMA") {
            let name = self.parse_ident()?;
            let mut arg = None;
            let mut value = None;
            if *self.peek() == Token::LParen {
                self.next_tok();
                arg = Some(self.parse_pragma_val()?);
                self.expect_tok(Token::RParen)?;
            } else if *self.peek() == Token::Eq {
                self.next_tok();
                value = Some(self.parse_pragma_val()?);
            }
            return Ok(Stmt::Pragma { name, arg, value });
        }
        if self.eat_kw("VACUUM") || self.eat_kw("ANALYZE") {
            while *self.peek() != Token::Semicolon && *self.peek() != Token::Eof {
                self.next_tok();
            }
            return Ok(Stmt::Noop);
        }
        Err(SqliteError::new(
            SQLITE_ERROR,
            format!("near {:?}: syntax error", self.peek()),
        ))
    }

    fn parse_pragma_val(&mut self) -> SqlResult<String> {
        match self.next_tok() {
            Token::Ident(s) | Token::StringLit(s) | Token::Number(s) => Ok(s),
            other => Err(SqliteError::new(
                SQLITE_ERROR,
                format!("invalid PRAGMA value: {:?}", other),
            )),
        }
    }

    fn eat_if_not_exists(&mut self) -> SqlResult<bool> {
        if self.eat_kw("IF") {
            self.expect_kw("NOT")?;
            self.expect_kw("EXISTS")?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn eat_if_exists(&mut self) -> SqlResult<bool> {
        if self.eat_kw("IF") {
            self.expect_kw("EXISTS")?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn parse_create_table(&mut self, stmt_start: usize) -> SqlResult<Stmt> {
        let if_not_exists = self.eat_if_not_exists()?;
        let name = self.parse_ident()?;
        self.expect_tok(Token::LParen)?;
        let mut columns = Vec::new();
        let mut pk_columns = Vec::new();
        let mut unique_constraints = Vec::new();
        loop {
            if *self.peek() == Token::RParen {
                self.next_tok();
                break;
            }
            // Table-level constraints
            if self.eat_kw("CONSTRAINT") {
                let _cname = self.parse_ident()?;
            }
            if self.eat_kw("PRIMARY") {
                self.expect_kw("KEY")?;
                let cols = self.parse_paren_ident_list()?;
                pk_columns = cols;
            } else if self.eat_kw("UNIQUE") {
                let cols = self.parse_paren_ident_list()?;
                unique_constraints.push(cols);
            } else if self.eat_kw("FOREIGN") {
                self.expect_kw("KEY")?;
                let _ = self.parse_paren_ident_list()?;
                self.skip_until_comma_or_rparen();
            } else if self.eat_kw("CHECK") {
                self.skip_paren_group()?;
            } else {
                let col = self.parse_column_def()?;
                if col.primary_key {
                    pk_columns.push(col.name.clone());
                }
                if col.unique {
                    unique_constraints.push(vec![col.name.clone()]);
                }
                columns.push(col);
            }
            if *self.peek() == Token::Comma {
                self.next_tok();
            } else if *self.peek() == Token::RParen {
                self.next_tok();
                break;
            } else {
                return Err(SqliteError::new(
                    SQLITE_ERROR,
                    format!("near {:?}: expected ',' or ')' in CREATE TABLE", self.peek()),
                ));
            }
        }
        let mut strict = false;
        loop {
            if self.eat_kw("STRICT") {
                strict = true;
            } else if self.eat_kw("WITHOUT") {
                self.expect_kw("ROWID")?;
            } else if *self.peek() == Token::Comma {
                self.next_tok();
            } else {
                break;
            }
        }
        let create_sql = self.sql[stmt_start..self.prev_span_end()].trim().to_string();
        Ok(Stmt::CreateTable {
            if_not_exists,
            name,
            columns,
            pk_columns,
            unique_constraints,
            strict,
            create_sql,
        })
    }

    fn parse_column_def(&mut self) -> SqlResult<ColumnDef> {
        let name = self.parse_ident()?;
        let mut col_type = String::new();
        // Parse optional type name (e.g. INTEGER, VARCHAR(255), DOUBLE PRECISION)
        while let Token::Ident(s) = self.peek() {
            let up = s.to_ascii_uppercase();
            if matches!(
                up.as_str(),
                "PRIMARY" | "NOT" | "NULL" | "UNIQUE" | "DEFAULT" | "CHECK" | "REFERENCES" | "CONSTRAINT" | "COLLATE" | "GENERATED" | "AS"
            ) {
                break;
            }
            if !col_type.is_empty() {
                col_type.push(' ');
            }
            col_type.push_str(&self.parse_ident()?);
            if *self.peek() == Token::LParen {
                self.skip_paren_group()?;
            }
        }
        let mut primary_key = false;
        let mut autoincrement = false;
        let mut not_null = false;
        let mut unique = false;
        let mut default_expr = None;
        loop {
            if self.eat_kw("CONSTRAINT") {
                let _ = self.parse_ident()?;
                continue;
            }
            if self.eat_kw("PRIMARY") {
                self.expect_kw("KEY")?;
                primary_key = true;
                let _ = self.eat_kw("ASC") || self.eat_kw("DESC");
                if self.eat_kw("AUTOINCREMENT") {
                    autoincrement = true;
                }
                continue;
            }
            if self.eat_kw("NOT") {
                self.expect_kw("NULL")?;
                not_null = true;
                continue;
            }
            if self.eat_kw("NULL") {
                continue;
            }
            if self.eat_kw("UNIQUE") {
                unique = true;
                continue;
            }
            if self.eat_kw("DEFAULT") {
                if *self.peek() == Token::LParen {
                    self.next_tok();
                    default_expr = Some(self.parse_expr()?);
                    self.expect_tok(Token::RParen)?;
                } else {
                    default_expr = Some(self.parse_primary_expr()?);
                }
                continue;
            }
            if self.eat_kw("CHECK") {
                self.skip_paren_group()?;
                continue;
            }
            if self.eat_kw("COLLATE") {
                let _ = self.parse_ident()?;
                continue;
            }
            if self.eat_kw("REFERENCES") {
                let _ = self.parse_ident()?;
                if *self.peek() == Token::LParen {
                    self.skip_paren_group()?;
                }
                while self.eat_kw("ON") {
                    let _ = self.eat_kw("DELETE") || self.eat_kw("UPDATE");
                    if self.eat_kw("SET") {
                        let _ = self.eat_kw("NULL") || self.eat_kw("DEFAULT");
                    } else if self.eat_kw("NO") {
                        let _ = self.eat_kw("ACTION");
                    } else {
                        let _ = self.eat_kw("CASCADE") || self.eat_kw("RESTRICT");
                    }
                }
                continue;
            }
            break;
        }
        Ok(ColumnDef {
            name,
            col_type,
            primary_key,
            autoincrement,
            not_null,
            unique,
            default_expr,
        })
    }

    fn parse_paren_ident_list(&mut self) -> SqlResult<Vec<String>> {
        self.expect_tok(Token::LParen)?;
        let mut cols = Vec::new();
        loop {
            cols.push(self.parse_ident()?);
            let _ = self.eat_kw("ASC") || self.eat_kw("DESC");
            if *self.peek() == Token::Comma {
                self.next_tok();
            } else {
                break;
            }
        }
        self.expect_tok(Token::RParen)?;
        Ok(cols)
    }

    fn skip_paren_group(&mut self) -> SqlResult<()> {
        self.expect_tok(Token::LParen)?;
        let mut depth = 1usize;
        while depth > 0 && *self.peek() != Token::Eof {
            match self.next_tok() {
                Token::LParen => depth += 1,
                Token::RParen => depth -= 1,
                _ => {}
            }
        }
        Ok(())
    }

    fn skip_until_comma_or_rparen(&mut self) {
        let mut depth = 0usize;
        while *self.peek() != Token::Eof {
            match self.peek() {
                Token::LParen => {
                    depth += 1;
                    self.next_tok();
                }
                Token::RParen => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                    self.next_tok();
                }
                Token::Comma if depth == 0 => break,
                _ => {
                    self.next_tok();
                }
            }
        }
    }

    fn parse_create_index(&mut self, unique: bool, stmt_start: usize) -> SqlResult<Stmt> {
        let if_not_exists = self.eat_if_not_exists()?;
        let name = self.parse_ident()?;
        self.expect_kw("ON")?;
        let table = self.parse_ident()?;
        let columns = self.parse_paren_ident_list()?;
        let create_sql = self.sql[stmt_start..self.prev_span_end()].trim().to_string();
        Ok(Stmt::CreateIndex {
            if_not_exists,
            unique,
            name,
            table,
            columns,
            create_sql,
        })
    }

    fn parse_create_view(&mut self, stmt_start: usize) -> SqlResult<Stmt> {
        let if_not_exists = self.eat_if_not_exists()?;
        let name = self.parse_ident()?;
        self.expect_kw("AS")?;
        let query = self.parse_select()?;
        let create_sql = self.sql[stmt_start..self.prev_span_end()].trim().to_string();
        Ok(Stmt::CreateView {
            if_not_exists,
            name,
            query,
            create_sql,
        })
    }

    fn parse_conflict_action(&mut self) -> SqlResult<ConflictAction> {
        if self.eat_kw("OR") {
            if self.eat_kw("REPLACE") {
                Ok(ConflictAction::Replace)
            } else if self.eat_kw("IGNORE") {
                Ok(ConflictAction::Ignore)
            } else if self.eat_kw("ABORT") || self.eat_kw("FAIL") || self.eat_kw("ROLLBACK") {
                Ok(ConflictAction::Abort)
            } else {
                Err(SqliteError::new(SQLITE_ERROR, "invalid OR conflict clause"))
            }
        } else {
            Ok(ConflictAction::Abort)
        }
    }

    fn parse_insert(&mut self, default_action: ConflictAction) -> SqlResult<Stmt> {
        let or_action = if default_action == ConflictAction::Replace {
            ConflictAction::Replace
        } else {
            self.parse_conflict_action()?
        };
        self.expect_kw("INTO")?;
        let table = self.parse_ident()?;
        let columns = if *self.peek() == Token::LParen {
            Some(self.parse_paren_ident_list()?)
        } else {
            None
        };
        let source = if self.eat_kw("VALUES") {
            let mut rows = Vec::new();
            loop {
                self.expect_tok(Token::LParen)?;
                let mut row = Vec::new();
                if *self.peek() != Token::RParen {
                    loop {
                        row.push(self.parse_expr()?);
                        if *self.peek() == Token::Comma {
                            self.next_tok();
                        } else {
                            break;
                        }
                    }
                }
                self.expect_tok(Token::RParen)?;
                rows.push(row);
                if *self.peek() == Token::Comma {
                    self.next_tok();
                } else {
                    break;
                }
            }
            InsertSource::Values(rows)
        } else if self.is_kw("SELECT") {
            InsertSource::Select(Box::new(self.parse_select()?))
        } else if self.eat_kw("DEFAULT") {
            self.expect_kw("VALUES")?;
            InsertSource::DefaultValues
        } else {
            return Err(SqliteError::new(
                SQLITE_ERROR,
                "expected VALUES or SELECT in INSERT",
            ));
        };
        let on_conflict = if self.eat_kw("ON") {
            self.expect_kw("CONFLICT")?;
            if *self.peek() == Token::LParen {
                self.skip_paren_group()?;
            }
            self.expect_kw("DO")?;
            if self.eat_kw("NOTHING") {
                Some(OnConflictClause::DoNothing)
            } else if self.eat_kw("UPDATE") {
                self.expect_kw("SET")?;
                let mut sets = Vec::new();
                loop {
                    let col = self.parse_ident()?;
                    self.expect_tok(Token::Eq)?;
                    let val = self.parse_expr()?;
                    sets.push((col, val));
                    if *self.peek() == Token::Comma {
                        self.next_tok();
                    } else {
                        break;
                    }
                }
                Some(OnConflictClause::DoUpdate(sets))
            } else {
                return Err(SqliteError::new(SQLITE_ERROR, "invalid ON CONFLICT clause"));
            }
        } else {
            None
        };
        let returning = if self.eat_kw("RETURNING") {
            Some(self.parse_select_items()?)
        } else {
            None
        };
        Ok(Stmt::Insert {
            or_action,
            table,
            columns,
            source,
            on_conflict,
            returning,
        })
    }

    fn parse_update(&mut self) -> SqlResult<Stmt> {
        let or_action = self.parse_conflict_action()?;
        let table = self.parse_ident()?;
        self.expect_kw("SET")?;
        let mut assignments = Vec::new();
        loop {
            let col = self.parse_ident()?;
            self.expect_tok(Token::Eq)?;
            let expr = self.parse_expr()?;
            assignments.push((col, expr));
            if *self.peek() == Token::Comma {
                self.next_tok();
            } else {
                break;
            }
        }
        let where_clause = if self.eat_kw("WHERE") {
            Some(self.parse_expr()?)
        } else {
            None
        };
        let returning = if self.eat_kw("RETURNING") {
            Some(self.parse_select_items()?)
        } else {
            None
        };
        Ok(Stmt::Update {
            or_action,
            table,
            assignments,
            where_clause,
            returning,
        })
    }

    fn parse_delete(&mut self) -> SqlResult<Stmt> {
        self.expect_kw("FROM")?;
        let table = self.parse_ident()?;
        let where_clause = if self.eat_kw("WHERE") {
            Some(self.parse_expr()?)
        } else {
            None
        };
        let returning = if self.eat_kw("RETURNING") {
            Some(self.parse_select_items()?)
        } else {
            None
        };
        Ok(Stmt::Delete {
            table,
            where_clause,
            returning,
        })
    }

    fn parse_select(&mut self) -> SqlResult<SelectStmt> {
        self.expect_kw("SELECT")?;
        let distinct = self.eat_kw("DISTINCT");
        let _ = self.eat_kw("ALL");
        let items = self.parse_select_items()?;
        let from = if self.eat_kw("FROM") {
            Some(self.parse_from_clause()?)
        } else {
            None
        };
        let where_clause = if self.eat_kw("WHERE") {
            Some(self.parse_expr()?)
        } else {
            None
        };
        let mut group_by = Vec::new();
        if self.eat_kw("GROUP") {
            self.expect_kw("BY")?;
            loop {
                group_by.push(self.parse_expr()?);
                if *self.peek() == Token::Comma {
                    self.next_tok();
                } else {
                    break;
                }
            }
        }
        let having = if self.eat_kw("HAVING") {
            Some(self.parse_expr()?)
        } else {
            None
        };
        let compound = if self.eat_kw("UNION") {
            let op = if self.eat_kw("ALL") {
                CompoundOp::UnionAll
            } else {
                CompoundOp::Union
            };
            Some((op, Box::new(self.parse_select()?)))
        } else if self.eat_kw("INTERSECT") {
            Some((CompoundOp::Intersect, Box::new(self.parse_select()?)))
        } else if self.eat_kw("EXCEPT") {
            Some((CompoundOp::Except, Box::new(self.parse_select()?)))
        } else {
            None
        };
        let mut order_by = Vec::new();
        if self.eat_kw("ORDER") {
            self.expect_kw("BY")?;
            loop {
                let expr = self.parse_expr()?;
                let desc = if self.eat_kw("DESC") {
                    true
                } else {
                    let _ = self.eat_kw("ASC");
                    false
                };
                order_by.push(OrderByItem { expr, desc });
                if *self.peek() == Token::Comma {
                    self.next_tok();
                } else {
                    break;
                }
            }
        }
        let mut limit = None;
        let mut offset = None;
        if self.eat_kw("LIMIT") {
            let first = self.parse_expr()?;
            if *self.peek() == Token::Comma {
                self.next_tok();
                let second = self.parse_expr()?;
                offset = Some(first);
                limit = Some(second);
            } else {
                limit = Some(first);
                if self.eat_kw("OFFSET") {
                    offset = Some(self.parse_expr()?);
                }
            }
        }
        Ok(SelectStmt {
            distinct,
            items,
            from,
            where_clause,
            group_by,
            having,
            compound,
            order_by,
            limit,
            offset,
        })
    }

    fn parse_select_items(&mut self) -> SqlResult<Vec<SelectItem>> {
        let mut items = Vec::new();
        loop {
            if *self.peek() == Token::Star {
                self.next_tok();
                items.push(SelectItem::Star);
            } else if matches!(self.peek(), Token::Ident(_))
                && *self.peek_at(1) == Token::Dot
                && *self.peek_at(2) == Token::Star
            {
                let tbl = self.parse_ident()?;
                self.next_tok(); // .
                self.next_tok(); // *
                items.push(SelectItem::TableStar(tbl));
            } else {
                let start = self.span_start();
                let expr = self.parse_expr()?;
                let raw_name = self.sql[start..self.prev_span_end()].trim().to_string();
                let alias = if self.eat_kw("AS") {
                    Some(self.parse_alias_ident()?)
                } else if self.is_implicit_alias() {
                    Some(self.parse_alias_ident()?)
                } else {
                    None
                };
                items.push(SelectItem::Expr {
                    expr,
                    alias,
                    raw_name,
                });
            }
            if *self.peek() == Token::Comma {
                self.next_tok();
            } else {
                break;
            }
        }
        Ok(items)
    }

    fn is_implicit_alias(&self) -> bool {
        match self.peek() {
            Token::Ident(s) => !matches!(
                s.to_ascii_uppercase().as_str(),
                "FROM" | "WHERE" | "GROUP" | "HAVING" | "ORDER" | "LIMIT" | "OFFSET"
                    | "UNION" | "INTERSECT" | "EXCEPT" | "JOIN" | "INNER" | "LEFT"
                    | "RIGHT" | "CROSS" | "ON" | "USING" | "SET" | "VALUES" | "INTO"
            ),
            _ => false,
        }
    }

    fn parse_alias_ident(&mut self) -> SqlResult<String> {
        match self.next_tok() {
            Token::Ident(s) | Token::StringLit(s) => Ok(s),
            other => Err(SqliteError::new(
                SQLITE_ERROR,
                format!("expected alias, got {:?}", other),
            )),
        }
    }

    fn parse_from_clause(&mut self) -> SqlResult<FromClause> {
        let mut left = self.parse_from_factor()?;
        loop {
            let join_type = if *self.peek() == Token::Comma {
                self.next_tok();
                JoinType::Cross
            } else if self.eat_kw("CROSS") {
                self.expect_kw("JOIN")?;
                JoinType::Cross
            } else if self.eat_kw("LEFT") {
                let _ = self.eat_kw("OUTER");
                self.expect_kw("JOIN")?;
                JoinType::Left
            } else if self.eat_kw("INNER") {
                self.expect_kw("JOIN")?;
                JoinType::Inner
            } else if self.eat_kw("JOIN") {
                JoinType::Inner
            } else {
                break;
            };
            let right = self.parse_from_factor()?;
            let mut on = None;
            let mut using = None;
            if self.eat_kw("ON") {
                on = Some(self.parse_expr()?);
            } else if self.eat_kw("USING") {
                using = Some(self.parse_paren_ident_list()?);
            }
            left = FromClause::Join {
                left: Box::new(left),
                join_type,
                right: Box::new(right),
                on,
                using,
            };
        }
        Ok(left)
    }

    fn parse_from_factor(&mut self) -> SqlResult<FromClause> {
        if *self.peek() == Token::LParen {
            self.next_tok();
            let q = self.parse_select()?;
            self.expect_tok(Token::RParen)?;
            let alias = if self.eat_kw("AS") {
                Some(self.parse_ident()?)
            } else if self.is_implicit_alias() {
                Some(self.parse_ident()?)
            } else {
                None
            };
            return Ok(FromClause::Subquery {
                query: Box::new(q),
                alias,
            });
        }
        let name = self.parse_ident()?;
        let alias = if self.eat_kw("AS") {
            Some(self.parse_ident()?)
        } else if self.is_implicit_alias() {
            Some(self.parse_ident()?)
        } else {
            None
        };
        Ok(FromClause::Table { name, alias })
    }

    fn parse_expr(&mut self) -> SqlResult<Expr> {
        self.parse_or()
    }

    fn parse_or(&mut self) -> SqlResult<Expr> {
        let mut left = self.parse_and()?;
        while self.eat_kw("OR") {
            let right = self.parse_and()?;
            left = Expr::Binary {
                left: Box::new(left),
                op: BinaryOp::Or,
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> SqlResult<Expr> {
        let mut left = self.parse_not()?;
        while self.eat_kw("AND") {
            let right = self.parse_not()?;
            left = Expr::Binary {
                left: Box::new(left),
                op: BinaryOp::And,
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_not(&mut self) -> SqlResult<Expr> {
        if self.eat_kw("NOT") {
            if self.eat_kw("EXISTS") {
                self.expect_tok(Token::LParen)?;
                let q = self.parse_select()?;
                self.expect_tok(Token::RParen)?;
                return Ok(Expr::Exists {
                    query: Box::new(q),
                    negated: true,
                });
            }
            let e = self.parse_not()?;
            return Ok(Expr::Unary {
                op: UnaryOp::Not,
                expr: Box::new(e),
            });
        }
        self.parse_comparison()
    }

    fn parse_comparison(&mut self) -> SqlResult<Expr> {
        let mut left = self.parse_bitwise()?;
        loop {
            if self.eat_kw("IS") {
                let negated = self.eat_kw("NOT");
                if self.eat_kw("NULL") {
                    left = Expr::IsNull {
                        expr: Box::new(left),
                        negated,
                    };
                } else {
                    let right = self.parse_bitwise()?;
                    left = Expr::Binary {
                        left: Box::new(left),
                        op: if negated { BinaryOp::IsNot } else { BinaryOp::Is },
                        right: Box::new(right),
                    };
                }
                continue;
            }
            if self.is_kw("NOT")
                && (self.is_kw_at(1, "IN")
                    || self.is_kw_at(1, "BETWEEN")
                    || self.is_kw_at(1, "LIKE")
                    || self.is_kw_at(1, "GLOB"))
            {
                self.next_tok(); // NOT
                left = self.parse_special_pred(left, true)?;
                continue;
            }
            if self.is_kw("IN")
                || self.is_kw("BETWEEN")
                || self.is_kw("LIKE")
                || self.is_kw("GLOB")
            {
                left = self.parse_special_pred(left, false)?;
                continue;
            }
            let op = match self.peek() {
                Token::Eq => BinaryOp::Eq,
                Token::Neq => BinaryOp::Neq,
                Token::Lt => BinaryOp::Lt,
                Token::Lte => BinaryOp::Lte,
                Token::Gt => BinaryOp::Gt,
                Token::Gte => BinaryOp::Gte,
                _ => break,
            };
            self.next_tok();
            let right = self.parse_bitwise()?;
            left = Expr::Binary {
                left: Box::new(left),
                op,
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_special_pred(&mut self, left: Expr, negated: bool) -> SqlResult<Expr> {
        if self.eat_kw("IN") {
            self.expect_tok(Token::LParen)?;
            if self.is_kw("SELECT") {
                let q = self.parse_select()?;
                self.expect_tok(Token::RParen)?;
                return Ok(Expr::InSubquery {
                    expr: Box::new(left),
                    query: Box::new(q),
                    negated,
                });
            }
            let mut list = Vec::new();
            if *self.peek() != Token::RParen {
                loop {
                    list.push(self.parse_expr()?);
                    if *self.peek() == Token::Comma {
                        self.next_tok();
                    } else {
                        break;
                    }
                }
            }
            self.expect_tok(Token::RParen)?;
            return Ok(Expr::InList {
                expr: Box::new(left),
                list,
                negated,
            });
        }
        if self.eat_kw("BETWEEN") {
            let low = self.parse_bitwise()?;
            self.expect_kw("AND")?;
            let high = self.parse_bitwise()?;
            return Ok(Expr::Between {
                expr: Box::new(left),
                low: Box::new(low),
                high: Box::new(high),
                negated,
            });
        }
        let glob = if self.eat_kw("GLOB") {
            true
        } else {
            self.expect_kw("LIKE")?;
            false
        };
        let pattern = self.parse_bitwise()?;
        let escape = if self.eat_kw("ESCAPE") {
            Some(Box::new(self.parse_bitwise()?))
        } else {
            None
        };
        Ok(Expr::Like {
            expr: Box::new(left),
            pattern: Box::new(pattern),
            escape,
            negated,
            glob,
        })
    }

    fn parse_bitwise(&mut self) -> SqlResult<Expr> {
        let mut left = self.parse_additive()?;
        loop {
            let op = match self.peek() {
                Token::BitAnd => BinaryOp::BitAnd,
                Token::BitOr => BinaryOp::BitOr,
                Token::Shl => BinaryOp::Shl,
                Token::Shr => BinaryOp::Shr,
                _ => break,
            };
            self.next_tok();
            let right = self.parse_additive()?;
            left = Expr::Binary {
                left: Box::new(left),
                op,
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_additive(&mut self) -> SqlResult<Expr> {
        let mut left = self.parse_multiplicative()?;
        loop {
            let op = match self.peek() {
                Token::Plus => BinaryOp::Add,
                Token::Minus => BinaryOp::Sub,
                Token::Concat => BinaryOp::Concat,
                _ => break,
            };
            self.next_tok();
            let right = self.parse_multiplicative()?;
            left = Expr::Binary {
                left: Box::new(left),
                op,
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_multiplicative(&mut self) -> SqlResult<Expr> {
        let mut left = self.parse_unary()?;
        loop {
            let op = match self.peek() {
                Token::Star => BinaryOp::Mul,
                Token::Slash => BinaryOp::Div,
                Token::Percent => BinaryOp::Mod,
                _ => break,
            };
            self.next_tok();
            let right = self.parse_unary()?;
            left = Expr::Binary {
                left: Box::new(left),
                op,
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_unary(&mut self) -> SqlResult<Expr> {
        match self.peek() {
            Token::Minus => {
                self.next_tok();
                Ok(Expr::Unary {
                    op: UnaryOp::Neg,
                    expr: Box::new(self.parse_unary()?),
                })
            }
            Token::Plus => {
                self.next_tok();
                self.parse_unary()
            }
            Token::BitNot => {
                self.next_tok();
                Ok(Expr::Unary {
                    op: UnaryOp::BitNot,
                    expr: Box::new(self.parse_unary()?),
                })
            }
            _ => self.parse_primary_expr(),
        }
    }

    fn parse_primary_expr(&mut self) -> SqlResult<Expr> {
        if self.eat_kw("NULL") {
            return Ok(Expr::Literal(Value::Null));
        }
        if self.eat_kw("TRUE") {
            return Ok(Expr::Literal(Value::Integer(1)));
        }
        if self.eat_kw("FALSE") {
            return Ok(Expr::Literal(Value::Integer(0)));
        }
        if self.eat_kw("CURRENT_TIMESTAMP") {
            return Ok(Expr::Literal(Value::Text("1970-01-01 00:00:00".to_string())));
        }
        if self.eat_kw("CASE") {
            let operand = if !self.is_kw("WHEN") {
                Some(Box::new(self.parse_expr()?))
            } else {
                None
            };
            let mut whens = Vec::new();
            while self.eat_kw("WHEN") {
                let w = self.parse_expr()?;
                self.expect_kw("THEN")?;
                let t = self.parse_expr()?;
                whens.push((w, t));
            }
            let else_expr = if self.eat_kw("ELSE") {
                Some(Box::new(self.parse_expr()?))
            } else {
                None
            };
            self.expect_kw("END")?;
            return Ok(Expr::Case {
                operand,
                whens,
                else_expr,
            });
        }
        if self.eat_kw("CAST") {
            self.expect_tok(Token::LParen)?;
            let expr = self.parse_expr()?;
            self.expect_kw("AS")?;
            let target_type = self.parse_ident()?;
            if *self.peek() == Token::LParen {
                self.skip_paren_group()?;
            }
            self.expect_tok(Token::RParen)?;
            return Ok(Expr::Cast {
                expr: Box::new(expr),
                target_type,
            });
        }
        if self.eat_kw("EXISTS") {
            self.expect_tok(Token::LParen)?;
            let q = self.parse_select()?;
            self.expect_tok(Token::RParen)?;
            return Ok(Expr::Exists {
                query: Box::new(q),
                negated: false,
            });
        }
        match self.next_tok() {
            Token::Number(s) => {
                if s.starts_with("0x") || s.starts_with("0X") {
                    let i = i64::from_str_radix(&s[2..], 16)
                        .map_err(|_| SqliteError::new(SQLITE_ERROR, "invalid hex literal"))?;
                    Ok(Expr::Literal(Value::Integer(i)))
                } else if s.contains('.') || s.contains('e') || s.contains('E') {
                    let f = s
                        .parse::<f64>()
                        .map_err(|_| SqliteError::new(SQLITE_ERROR, "invalid float literal"))?;
                    Ok(Expr::Literal(Value::Real(f)))
                } else if let Ok(i) = s.parse::<i64>() {
                    Ok(Expr::Literal(Value::Integer(i)))
                } else {
                    let f = s
                        .parse::<f64>()
                        .map_err(|_| SqliteError::new(SQLITE_ERROR, "invalid number literal"))?;
                    Ok(Expr::Literal(Value::Real(f)))
                }
            }
            Token::StringLit(s) => Ok(Expr::Literal(Value::Text(s))),
            Token::BlobLit(b) => Ok(Expr::Literal(Value::Blob(b))),
            Token::Param(p) => Ok(Expr::Param(p)),
            Token::LParen => {
                if self.is_kw("SELECT") {
                    let q = self.parse_select()?;
                    self.expect_tok(Token::RParen)?;
                    Ok(Expr::Subquery(Box::new(q)))
                } else {
                    let e = self.parse_expr()?;
                    self.expect_tok(Token::RParen)?;
                    Ok(e)
                }
            }
            Token::Ident(name) => {
                if *self.peek() == Token::LParen {
                    self.next_tok();
                    let mut star = false;
                    let mut distinct = false;
                    let mut args = Vec::new();
                    if *self.peek() == Token::Star {
                        self.next_tok();
                        star = true;
                    } else if *self.peek() != Token::RParen {
                        distinct = self.eat_kw("DISTINCT");
                        loop {
                            args.push(self.parse_expr()?);
                            if *self.peek() == Token::Comma {
                                self.next_tok();
                            } else {
                                break;
                            }
                        }
                    }
                    self.expect_tok(Token::RParen)?;
                    Ok(Expr::Func {
                        name,
                        args,
                        distinct,
                        star,
                    })
                } else if *self.peek() == Token::Dot {
                    self.next_tok();
                    let col = self.parse_ident()?;
                    Ok(Expr::Column {
                        table: Some(name),
                        name: col,
                    })
                } else {
                    Ok(Expr::Column { table: None, name })
                }
            }
            other => Err(SqliteError::new(
                SQLITE_ERROR,
                format!("near {:?}: syntax error in expression", other),
            )),
        }
    }
}

// ---------------------------------------------------------------------------
// Execution Engine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct QueryResult {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub changes: i64,
    pub last_insert_rowid: i64,
}

#[derive(Debug, Clone)]
pub struct ColumnMeta {
    pub name: String,
    pub column: Option<String>,
    pub table: Option<String>,
    pub database: Option<String>,
    pub col_type: Option<String>,
}

#[derive(Debug, Clone)]
struct EvalRow {
    /// (table_alias_or_name, col_name, value)
    cols: Vec<(String, String, Value)>,
    rowid: Option<i64>,
}

impl EvalRow {
    fn get(&self, table: Option<&str>, name: &str) -> Option<Value> {
        if table.is_none()
            && (name.eq_ignore_ascii_case("rowid")
                || name.eq_ignore_ascii_case("_rowid_")
                || name.eq_ignore_ascii_case("oid"))
        {
            // Explicit column named rowid takes precedence
            for (_, cn, v) in &self.cols {
                if cn.eq_ignore_ascii_case(name) {
                    return Some(v.clone());
                }
            }
            if let Some(id) = self.rowid {
                return Some(Value::Integer(id));
            }
        }
        for (tn, cn, v) in &self.cols {
            if cn.eq_ignore_ascii_case(name) {
                if let Some(t) = table {
                    if tn.eq_ignore_ascii_case(t) {
                        return Some(v.clone());
                    }
                } else {
                    return Some(v.clone());
                }
            }
        }
        None
    }
}

fn apply_strict_type(col: &ColumnDef, val: Value) -> SqlResult<Value> {
    if matches!(val, Value::Null) {
        return Ok(val);
    }
    match col.col_type.to_ascii_uppercase().as_str() {
        "INT" | "INTEGER" => match val {
            Value::Integer(_) => Ok(val),
            Value::Real(f) if f.fract() == 0.0 => Ok(Value::Integer(f as i64)),
            _ => Err(SqliteError::new(
                SQLITE_CONSTRAINT,
                format!("cannot store {} value in {} column {}", val.typeof_str(), col.col_type, col.name),
            )),
        },
        "REAL" => match val {
            Value::Real(_) => Ok(val),
            Value::Integer(i) => Ok(Value::Real(i as f64)),
            _ => Err(SqliteError::new(
                SQLITE_CONSTRAINT,
                format!("cannot store {} value in REAL column {}", val.typeof_str(), col.name),
            )),
        },
        "TEXT" => match val {
            Value::Text(_) => Ok(val),
            _ => Err(SqliteError::new(
                SQLITE_CONSTRAINT,
                format!("cannot store {} value in TEXT column {}", val.typeof_str(), col.name),
            )),
        },
        "BLOB" => match val {
            Value::Blob(_) => Ok(val),
            _ => Err(SqliteError::new(
                SQLITE_CONSTRAINT,
                format!("cannot store {} value in BLOB column {}", val.typeof_str(), col.name),
            )),
        },
        _ => Ok(val),
    }
}

fn validate_row_constraints(
    tbl: &Table,
    row: &[Value],
    skip_row_idx: Option<usize>,
) -> SqlResult<()> {
    for (ci, col) in tbl.columns.iter().enumerate() {
        let v = &row[ci];
        if col.not_null && matches!(v, Value::Null) {
            return Err(SqliteError::new(
                SQLITE_CONSTRAINT_NOTNULL,
                format!("NOT NULL constraint failed: {}.{}", tbl.name, col.name),
            ));
        }
    }
    // PRIMARY KEY uniqueness
    if !tbl.pk_columns.is_empty() {
        let pk_indices: Vec<usize> = tbl
            .pk_columns
            .iter()
            .filter_map(|c| tbl.col_index(c))
            .collect();
        if !pk_indices.is_empty() {
            let new_key: Vec<&Value> = pk_indices.iter().map(|&i| &row[i]).collect();
            let all_null = new_key.iter().all(|v| matches!(v, Value::Null));
            if !all_null {
                for (ri, (_, existing)) in tbl.rows.iter().enumerate() {
                    if Some(ri) == skip_row_idx {
                        continue;
                    }
                    let same = pk_indices.iter().all(|&i| existing[i].sql_eq(&row[i]));
                    if same {
                        let cols_str = tbl
                            .pk_columns
                            .iter()
                            .map(|c| format!("{}.{}", tbl.name, c))
                            .collect::<Vec<_>>()
                            .join(", ");
                        return Err(SqliteError::new(
                            SQLITE_CONSTRAINT_PRIMARYKEY,
                            format!("UNIQUE constraint failed: {}", cols_str),
                        ));
                    }
                }
            }
        }
    }
    // UNIQUE constraints (NULLs are distinct in SQLite)
    for uc in &tbl.unique_constraints {
        let u_indices: Vec<usize> = uc.iter().filter_map(|c| tbl.col_index(c)).collect();
        if u_indices.is_empty() {
            continue;
        }
        if u_indices.iter().any(|&i| matches!(row[i], Value::Null)) {
            continue;
        }
        for (ri, (_, existing)) in tbl.rows.iter().enumerate() {
            if Some(ri) == skip_row_idx {
                continue;
            }
            if u_indices.iter().all(|&i| existing[i].sql_eq(&row[i])) {
                let cols_str = uc
                    .iter()
                    .map(|c| format!("{}.{}", tbl.name, c))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(SqliteError::new(
                    SQLITE_CONSTRAINT_UNIQUE,
                    format!("UNIQUE constraint failed: {}", cols_str),
                ));
            }
        }
    }
    Ok(())
}

fn find_conflict_row_index(tbl: &Table, row: &[Value]) -> Option<usize> {
    if !tbl.pk_columns.is_empty() {
        let pk_indices: Vec<usize> = tbl
            .pk_columns
            .iter()
            .filter_map(|c| tbl.col_index(c))
            .collect();
        if !pk_indices.is_empty() && !pk_indices.iter().all(|&i| matches!(row[i], Value::Null)) {
            for (ri, (_, existing)) in tbl.rows.iter().enumerate() {
                if pk_indices.iter().all(|&i| existing[i].sql_eq(&row[i])) {
                    return Some(ri);
                }
            }
        }
    }
    for uc in &tbl.unique_constraints {
        let u_indices: Vec<usize> = uc.iter().filter_map(|c| tbl.col_index(c)).collect();
        if u_indices.is_empty() || u_indices.iter().any(|&i| matches!(row[i], Value::Null)) {
            continue;
        }
        for (ri, (_, existing)) in tbl.rows.iter().enumerate() {
            if u_indices.iter().all(|&i| existing[i].sql_eq(&row[i])) {
                return Some(ri);
            }
        }
    }
    None
}

impl Database {
    pub fn exec_sql(&mut self, sql: &str) -> SqlResult<()> {
        if !self.open {
            return Err(SqliteError::new(SQLITE_MISUSE, "database is not open"));
        }
        let mut parser = Parser::new(sql)?;
        let stmts = parser.parse_all()?;
        let empty = BoundParams::default();
        for stmt in stmts {
            self.execute_stmt(&stmt, &empty)?;
        }
        Ok(())
    }

    pub fn execute_stmt(&mut self, stmt: &Stmt, params: &BoundParams) -> SqlResult<QueryResult> {
        if !self.open {
            return Err(SqliteError::new(SQLITE_MISUSE, "database is not open"));
        }
        match stmt {
            Stmt::Noop => Ok(QueryResult {
                columns: Vec::new(),
                rows: Vec::new(),
                changes: 0,
                last_insert_rowid: self.last_insert_rowid,
            }),
            Stmt::Begin => {
                self.tx_stack.push((None, self.state.clone()));
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::Commit => {
                if self.tx_stack.is_empty() {
                    return Err(SqliteError::new(
                        SQLITE_ERROR,
                        "cannot commit - no transaction is active",
                    ));
                }
                self.tx_stack.clear();
                self.persist_if_needed()?;
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::Rollback { savepoint } => {
                if let Some(sp) = savepoint {
                    if let Some(pos) = self
                        .tx_stack
                        .iter()
                        .rposition(|(n, _)| n.as_deref().map(|s| s.eq_ignore_ascii_case(sp)).unwrap_or(false))
                    {
                        self.state = self.tx_stack[pos].1.clone();
                        self.tx_stack.truncate(pos + 1);
                    } else {
                        return Err(SqliteError::new(
                            SQLITE_ERROR,
                            format!("no such savepoint: {}", sp),
                        ));
                    }
                } else {
                    if self.tx_stack.is_empty() {
                        return Err(SqliteError::new(
                            SQLITE_ERROR,
                            "cannot rollback - no transaction is active",
                        ));
                    }
                    let (_, snap) = self.tx_stack.remove(0);
                    self.tx_stack.clear();
                    self.state = snap;
                }
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::Savepoint(name) => {
                self.tx_stack.push((Some(name.clone()), self.state.clone()));
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::Release(name) => {
                if let Some(pos) = self
                    .tx_stack
                    .iter()
                    .rposition(|(n, _)| n.as_deref().map(|s| s.eq_ignore_ascii_case(name)).unwrap_or(false))
                {
                    self.tx_stack.truncate(pos);
                    self.persist_if_needed()?;
                    Ok(QueryResult {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        changes: 0,
                        last_insert_rowid: self.last_insert_rowid,
                    })
                } else {
                    Err(SqliteError::new(
                        SQLITE_ERROR,
                        format!("no such savepoint: {}", name),
                    ))
                }
            }
            Stmt::Pragma { name, arg, value } => self.exec_pragma(name, arg.as_deref(), value.as_deref()),
            Stmt::CreateTable {
                if_not_exists,
                name,
                columns,
                pk_columns,
                unique_constraints,
                strict,
                create_sql,
            } => {
                if self.readonly {
                    return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
                }
                let key = name.to_ascii_lowercase();
                if self.state.tables.contains_key(&key) {
                    if *if_not_exists {
                        return Ok(QueryResult {
                            columns: Vec::new(),
                            rows: Vec::new(),
                            changes: 0,
                            last_insert_rowid: self.last_insert_rowid,
                        });
                    }
                    return Err(SqliteError::new(
                        SQLITE_ERROR,
                        format!("table {} already exists", name),
                    ));
                }
                let tbl = Table {
                    name: name.clone(),
                    create_sql: create_sql.clone(),
                    strict: *strict,
                    columns: columns.clone(),
                    pk_columns: pk_columns.clone(),
                    unique_constraints: unique_constraints.clone(),
                    rows: Vec::new(),
                    next_rowid: 1,
                };
                self.state.tables.insert(key, tbl);
                self.persist_if_needed()?;
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::DropTable { if_exists, name } => {
                if self.readonly {
                    return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
                }
                let key = name.to_ascii_lowercase();
                if self.state.tables.remove(&key).is_none() && !*if_exists {
                    return Err(SqliteError::new(
                        SQLITE_ERROR,
                        format!("no such table: {}", name),
                    ));
                }
                self.persist_if_needed()?;
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::AlterTable { name, action } => {
                if self.readonly {
                    return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
                }
                let key = name.to_ascii_lowercase();
                match action {
                    AlterAction::AddColumn(col) => {
                        let def_val = if let Some(ref e) = col.default_expr {
                            self.eval_expr(e, &EvalRow { cols: Vec::new(), rowid: None }, params)?
                        } else {
                            Value::Null
                        };
                        let tbl = self
                            .state
                            .tables
                            .get_mut(&key)
                            .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", name)))?;
                        if tbl.col_index(&col.name).is_some() {
                            return Err(SqliteError::new(
                                SQLITE_ERROR,
                                format!("duplicate column name: {}", col.name),
                            ));
                        }
                        tbl.columns.push(col.clone());
                        for (_, vals) in &mut tbl.rows {
                            vals.push(def_val.clone());
                        }
                    }
                    AlterAction::DropColumn(col_name) => {
                        let tbl = self
                            .state
                            .tables
                            .get_mut(&key)
                            .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", name)))?;
                        let idx = tbl.col_index(col_name).ok_or_else(|| {
                            SqliteError::new(SQLITE_ERROR, format!("no such column: \"{}\"", col_name))
                        })?;
                        tbl.columns.remove(idx);
                        for (_, vals) in &mut tbl.rows {
                            vals.remove(idx);
                        }
                    }
                    AlterAction::RenameTable(new_name) => {
                        let mut tbl = self
                            .state
                            .tables
                            .remove(&key)
                            .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", name)))?;
                        tbl.name = new_name.clone();
                        self.state.tables.insert(new_name.to_ascii_lowercase(), tbl);
                    }
                    AlterAction::RenameColumn(old_col, new_col) => {
                        let tbl = self
                            .state
                            .tables
                            .get_mut(&key)
                            .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", name)))?;
                        let idx = tbl.col_index(old_col).ok_or_else(|| {
                            SqliteError::new(SQLITE_ERROR, format!("no such column: \"{}\"", old_col))
                        })?;
                        tbl.columns[idx].name = new_col.clone();
                    }
                }
                self.persist_if_needed()?;
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::CreateIndex {
                if_not_exists,
                unique,
                name,
                table,
                columns,
                create_sql,
            } => {
                if self.readonly {
                    return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
                }
                let key = name.to_ascii_lowercase();
                if self.state.indexes.contains_key(&key) {
                    if *if_not_exists {
                        return Ok(QueryResult {
                            columns: Vec::new(),
                            rows: Vec::new(),
                            changes: 0,
                            last_insert_rowid: self.last_insert_rowid,
                        });
                    }
                    return Err(SqliteError::new(
                        SQLITE_ERROR,
                        format!("index {} already exists", name),
                    ));
                }
                if *unique {
                    if let Some(tbl) = self.state.tables.get_mut(&table.to_ascii_lowercase()) {
                        tbl.unique_constraints.push(columns.clone());
                    }
                }
                self.state.indexes.insert(
                    key,
                    IndexDef {
                        name: name.clone(),
                        table: table.clone(),
                        columns: columns.clone(),
                        unique: *unique,
                        create_sql: create_sql.clone(),
                    },
                );
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::DropIndex { if_exists, name } => {
                if self.readonly {
                    return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
                }
                if self.state.indexes.remove(&name.to_ascii_lowercase()).is_none() && !*if_exists {
                    return Err(SqliteError::new(
                        SQLITE_ERROR,
                        format!("no such index: {}", name),
                    ));
                }
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::CreateView {
                if_not_exists,
                name,
                query,
                create_sql,
            } => {
                let key = name.to_ascii_lowercase();
                if self.state.views.contains_key(&key) && !*if_not_exists {
                    return Err(SqliteError::new(
                        SQLITE_ERROR,
                        format!("view {} already exists", name),
                    ));
                }
                self.state.views.insert(
                    key,
                    ViewDef {
                        name: name.clone(),
                        query: query.clone(),
                        create_sql: create_sql.clone(),
                    },
                );
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::DropView { if_exists, name } => {
                if self.state.views.remove(&name.to_ascii_lowercase()).is_none() && !*if_exists {
                    return Err(SqliteError::new(
                        SQLITE_ERROR,
                        format!("no such view: {}", name),
                    ));
                }
                Ok(QueryResult {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    changes: 0,
                    last_insert_rowid: self.last_insert_rowid,
                })
            }
            Stmt::Insert {
                or_action,
                table,
                columns,
                source,
                on_conflict,
                returning,
            } => self.exec_insert(*or_action, table, columns.as_deref(), source, on_conflict.as_ref(), returning.as_deref(), params),
            Stmt::Update {
                or_action,
                table,
                assignments,
                where_clause,
                returning,
            } => self.exec_update(*or_action, table, assignments, where_clause.as_ref(), returning.as_deref(), params),
            Stmt::Delete {
                table,
                where_clause,
                returning,
            } => self.exec_delete(table, where_clause.as_ref(), returning.as_deref(), params),
            Stmt::Select(sel) => self.exec_select(sel, params),
        }
    }

    fn exec_pragma(
        &mut self,
        name: &str,
        arg: Option<&str>,
        value: Option<&str>,
    ) -> SqlResult<QueryResult> {
        let lower = name.to_ascii_lowercase();
        let mut columns = Vec::new();
        let mut rows = Vec::new();
        match lower.as_str() {
            "user_version" => {
                if let Some(v) = value {
                    self.state.user_version = v.parse::<i64>().unwrap_or(0);
                    self.persist_if_needed()?;
                } else {
                    columns.push(ColumnMeta {
                        name: "user_version".to_string(),
                        column: None,
                        table: None,
                        database: None,
                        col_type: None,
                    });
                    rows.push(vec![Value::Integer(self.state.user_version)]);
                }
            }
            "foreign_keys" => {
                if let Some(v) = value {
                    let up = v.to_ascii_uppercase();
                    self.foreign_keys = up == "1" || up == "ON" || up == "TRUE";
                } else {
                    columns.push(ColumnMeta {
                        name: "foreign_keys".to_string(),
                        column: None,
                        table: None,
                        database: None,
                        col_type: None,
                    });
                    rows.push(vec![Value::Integer(if self.foreign_keys { 1 } else { 0 })]);
                }
            }
            "journal_mode" => {
                if let Some(v) = value {
                    self.journal_mode = v.to_ascii_lowercase();
                }
                columns.push(ColumnMeta {
                    name: "journal_mode".to_string(),
                    column: None,
                    table: None,
                    database: None,
                    col_type: None,
                });
                rows.push(vec![Value::Text(self.journal_mode.clone())]);
            }
            "table_info" => {
                for cname in ["cid", "name", "type", "notnull", "dflt_value", "pk"] {
                    columns.push(ColumnMeta {
                        name: cname.to_string(),
                        column: None,
                        table: None,
                        database: None,
                        col_type: None,
                    });
                }
                if let Some(tname) = arg {
                    if let Some(tbl) = self.state.tables.get(&tname.to_ascii_lowercase()) {
                        for (cid, col) in tbl.columns.iter().enumerate() {
                            rows.push(vec![
                                Value::Integer(cid as i64),
                                Value::Text(col.name.clone()),
                                Value::Text(col.col_type.clone()),
                                Value::Integer(if col.not_null { 1 } else { 0 }),
                                Value::Null,
                                Value::Integer(if col.primary_key { 1 } else { 0 }),
                            ]);
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(QueryResult {
            columns,
            rows,
            changes: 0,
            last_insert_rowid: self.last_insert_rowid,
        })
    }

    fn exec_insert(
        &mut self,
        or_action: ConflictAction,
        table: &str,
        columns: Option<&[String]>,
        source: &InsertSource,
        on_conflict: Option<&OnConflictClause>,
        returning: Option<&[SelectItem]>,
        params: &BoundParams,
    ) -> SqlResult<QueryResult> {
        if self.readonly {
            return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
        }
        let key = table.to_ascii_lowercase();
        let tbl_meta = self
            .state
            .tables
            .get(&key)
            .cloned()
            .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", table)))?;

        let target_indices: Vec<usize> = if let Some(cols) = columns {
            let mut idxs = Vec::with_capacity(cols.len());
            for c in cols {
                let idx = tbl_meta.col_index(c).ok_or_else(|| {
                    SqliteError::new(SQLITE_ERROR, format!("table {} has no column named {}", table, c))
                })?;
                idxs.push(idx);
            }
            idxs
        } else {
            (0..tbl_meta.columns.len()).collect()
        };

        let raw_rows: Vec<Vec<Value>> = match source {
            InsertSource::Values(expr_rows) => {
                let empty_row = EvalRow {
                    cols: Vec::new(),
                    rowid: None,
                };
                let mut out = Vec::with_capacity(expr_rows.len());
                for erow in expr_rows {
                    if erow.len() != target_indices.len() {
                        return Err(SqliteError::new(
                            SQLITE_ERROR,
                            format!(
                                "{} values for {} columns",
                                erow.len(),
                                target_indices.len()
                            ),
                        ));
                    }
                    let mut vals = Vec::with_capacity(erow.len());
                    for e in erow {
                        vals.push(self.eval_expr(e, &empty_row, params)?);
                    }
                    out.push(vals);
                }
                out
            }
            InsertSource::Select(sel) => {
                let res = self.exec_select(sel, params)?;
                res.rows
            }
            InsertSource::DefaultValues => vec![Vec::new()],
        };

        // Precompute default values
        let empty_row = EvalRow {
            cols: Vec::new(),
            rowid: None,
        };
        let mut defaults = Vec::with_capacity(tbl_meta.columns.len());
        for col in &tbl_meta.columns {
            if let Some(ref de) = col.default_expr {
                defaults.push(self.eval_expr(de, &empty_row, params)?);
            } else {
                defaults.push(Value::Null);
            }
        }

        let ipk = tbl_meta.integer_pk_col();
        let mut changes = 0i64;
        let mut ret_rows = Vec::new();
        let mut ret_cols = Vec::new();

        for raw in raw_rows {
            let mut full_row = defaults.clone();
            if !matches!(source, InsertSource::DefaultValues) {
                for (pos, &ci) in target_indices.iter().enumerate() {
                    let mut val = raw[pos].clone();
                    if tbl_meta.strict {
                        val = apply_strict_type(&tbl_meta.columns[ci], val)?;
                    }
                    full_row[ci] = val;
                }
            }
            let tbl = self.state.tables.get_mut(&key).unwrap();
            let rowid = if let Some(pk_i) = ipk {
                match &full_row[pk_i] {
                    Value::Integer(id) => {
                        if *id >= tbl.next_rowid {
                            tbl.next_rowid = *id + 1;
                        }
                        *id
                    }
                    Value::Null => {
                        let id = tbl.next_rowid;
                        tbl.next_rowid += 1;
                        full_row[pk_i] = Value::Integer(id);
                        id
                    }
                    _ => {
                        let id = tbl.next_rowid;
                        tbl.next_rowid += 1;
                        id
                    }
                }
            } else {
                let id = tbl.next_rowid;
                tbl.next_rowid += 1;
                id
            };

            if let Err(err) = validate_row_constraints(tbl, &full_row, None) {
                if or_action == ConflictAction::Ignore
                    || matches!(on_conflict, Some(OnConflictClause::DoNothing))
                {
                    continue;
                } else if or_action == ConflictAction::Replace {
                    if let Some(conflict_idx) = find_conflict_row_index(tbl, &full_row) {
                        tbl.rows[conflict_idx] = (rowid, full_row.clone());
                        changes += 1;
                        self.last_insert_rowid = rowid;
                        if let Some(ret_items) = returning {
                            let er = make_table_eval_row(&tbl_meta, rowid, &full_row);
                            let (cols, r) = self.project_items(ret_items, &[er], params)?;
                            ret_cols = cols;
                            ret_rows.extend(r);
                        }
                        continue;
                    }
                    return Err(err);
                } else if let Some(OnConflictClause::DoUpdate(sets)) = on_conflict {
                    if let Some(conflict_idx) = find_conflict_row_index(tbl, &full_row) {
                        let (existing_rowid, mut existing_row) = tbl.rows[conflict_idx].clone();
                        let mut er = make_table_eval_row(&tbl_meta, existing_rowid, &existing_row);
                        for (ci, col) in tbl_meta.columns.iter().enumerate() {
                            er.cols.push(("excluded".to_string(), col.name.clone(), full_row[ci].clone()));
                        }
                        for (col_name, expr) in sets {
                            let val = self.eval_expr(expr, &er, params)?;
                            if let Some(ci) = tbl_meta.col_index(col_name) {
                                existing_row[ci] = val;
                            }
                        }
                        let tbl2 = self.state.tables.get_mut(&key).unwrap();
                        validate_row_constraints(tbl2, &existing_row, Some(conflict_idx))?;
                        tbl2.rows[conflict_idx] = (existing_rowid, existing_row.clone());
                        changes += 1;
                        self.last_insert_rowid = existing_rowid;
                        if let Some(ret_items) = returning {
                            let er2 = make_table_eval_row(&tbl_meta, existing_rowid, &existing_row);
                            let (cols, r) = self.project_items(ret_items, &[er2], params)?;
                            ret_cols = cols;
                            ret_rows.extend(r);
                        }
                        continue;
                    }
                    return Err(err);
                } else {
                    return Err(err);
                }
            }

            tbl.rows.push((rowid, full_row.clone()));
            changes += 1;
            self.last_insert_rowid = rowid;
            if let Some(ret_items) = returning {
                let er = make_table_eval_row(&tbl_meta, rowid, &full_row);
                let (cols, r) = self.project_items(ret_items, &[er], params)?;
                ret_cols = cols;
                ret_rows.extend(r);
            }
        }
        self.last_changes = changes;
        self.total_changes += changes;
        self.persist_if_needed()?;
        Ok(QueryResult {
            columns: ret_cols,
            rows: ret_rows,
            changes,
            last_insert_rowid: self.last_insert_rowid,
        })
    }

    fn exec_update(
        &mut self,
        or_action: ConflictAction,
        table: &str,
        assignments: &[(String, Expr)],
        where_clause: Option<&Expr>,
        returning: Option<&[SelectItem]>,
        params: &BoundParams,
    ) -> SqlResult<QueryResult> {
        if self.readonly {
            return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
        }
        let key = table.to_ascii_lowercase();
        let tbl_meta = self
            .state
            .tables
            .get(&key)
            .cloned()
            .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", table)))?;

        let mut changes = 0i64;
        let mut ret_rows = Vec::new();
        let mut ret_cols = Vec::new();
        let nrows = tbl_meta.rows.len();

        for ri in 0..nrows {
            let (rowid, current_row) = self.state.tables.get(&key).unwrap().rows[ri].clone();
            let er = make_table_eval_row(&tbl_meta, rowid, &current_row);
            if let Some(w) = where_clause {
                if !self.eval_expr(w, &er, params)?.is_truthy() {
                    continue;
                }
            }
            let mut updated = current_row.clone();
            for (col_name, expr) in assignments {
                let ci = tbl_meta.col_index(col_name).ok_or_else(|| {
                    SqliteError::new(SQLITE_ERROR, format!("no such column: {}", col_name))
                })?;
                let mut val = self.eval_expr(expr, &er, params)?;
                if tbl_meta.strict {
                    val = apply_strict_type(&tbl_meta.columns[ci], val)?;
                }
                updated[ci] = val;
            }
            let tbl = self.state.tables.get_mut(&key).unwrap();
            if let Err(err) = validate_row_constraints(tbl, &updated, Some(ri)) {
                if or_action == ConflictAction::Ignore {
                    continue;
                }
                return Err(err);
            }
            tbl.rows[ri].1 = updated.clone();
            changes += 1;
            if let Some(ret_items) = returning {
                let er2 = make_table_eval_row(&tbl_meta, rowid, &updated);
                let (cols, r) = self.project_items(ret_items, &[er2], params)?;
                ret_cols = cols;
                ret_rows.extend(r);
            }
        }
        self.last_changes = changes;
        self.total_changes += changes;
        self.persist_if_needed()?;
        Ok(QueryResult {
            columns: ret_cols,
            rows: ret_rows,
            changes,
            last_insert_rowid: self.last_insert_rowid,
        })
    }

    fn exec_delete(
        &mut self,
        table: &str,
        where_clause: Option<&Expr>,
        returning: Option<&[SelectItem]>,
        params: &BoundParams,
    ) -> SqlResult<QueryResult> {
        if self.readonly {
            return Err(SqliteError::new(SQLITE_READONLY, "attempt to write a readonly database"));
        }
        let key = table.to_ascii_lowercase();
        let tbl_meta = self
            .state
            .tables
            .get(&key)
            .cloned()
            .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", table)))?;

        let mut kept = Vec::new();
        let mut changes = 0i64;
        let mut ret_rows = Vec::new();
        let mut ret_cols = Vec::new();
        for (rowid, row) in &tbl_meta.rows {
            let er = make_table_eval_row(&tbl_meta, *rowid, row);
            let del = if let Some(w) = where_clause {
                self.eval_expr(w, &er, params)?.is_truthy()
            } else {
                true
            };
            if del {
                changes += 1;
                if let Some(ret_items) = returning {
                    let (cols, r) = self.project_items(ret_items, &[er], params)?;
                    ret_cols = cols;
                    ret_rows.extend(r);
                }
            } else {
                kept.push((*rowid, row.clone()));
            }
        }
        self.state.tables.get_mut(&key).unwrap().rows = kept;
        self.last_changes = changes;
        self.total_changes += changes;
        self.persist_if_needed()?;
        Ok(QueryResult {
            columns: ret_cols,
            rows: ret_rows,
            changes,
            last_insert_rowid: self.last_insert_rowid,
        })
    }

    fn exec_select(&self, sel: &SelectStmt, params: &BoundParams) -> SqlResult<QueryResult> {
        let mut rows = if let Some(ref from) = sel.from {
            self.eval_from(from, params)?
        } else {
            vec![EvalRow {
                cols: Vec::new(),
                rowid: None,
            }]
        };

        if let Some(ref w) = sel.where_clause {
            let mut filtered = Vec::new();
            for r in rows {
                if self.eval_expr(w, &r, params)?.is_truthy() {
                    filtered.push(r);
                }
            }
            rows = filtered;
        }

        let has_agg = sel.items.iter().any(select_item_has_aggregate)
            || !sel.group_by.is_empty()
            || sel.having.is_some();

        let (columns, mut out_rows) = if has_agg {
            self.eval_grouped_select(sel, &rows, params)?
        } else {
            // Order before projection if ORDER BY references non-projected columns
            if !sel.order_by.is_empty() && sel.compound.is_none() {
                let mut keyed: Vec<(Vec<Value>, EvalRow)> = Vec::with_capacity(rows.len());
                for r in rows {
                    let mut ks = Vec::with_capacity(sel.order_by.len());
                    for ob in &sel.order_by {
                        let v = match self.eval_expr(&ob.expr, &r, params) {
                            Ok(val) => val,
                            Err(err) => {
                                if let Expr::Column { table: None, name } = &ob.expr {
                                    if let Some(SelectItem::Expr { expr: aliased, .. }) = sel.items.iter().find(|it| matches!(it, SelectItem::Expr { alias: Some(a), .. } if a.eq_ignore_ascii_case(name))) {
                                        self.eval_expr(aliased, &r, params)?
                                    } else {
                                        return Err(err);
                                    }
                                } else {
                                    return Err(err);
                                }
                            }
                        };
                        ks.push(v);
                    }
                    keyed.push((ks, r));
                }
                keyed.sort_by(|(ka, _), (kb, _)| compare_order_keys(ka, kb, &sel.order_by));
                rows = keyed.into_iter().map(|(_, r)| r).collect();
            }
            self.project_items(&sel.items, &rows, params)?
        };

        if sel.distinct {
            let mut unique_rows: Vec<Vec<Value>> = Vec::new();
            for r in out_rows {
                if !unique_rows.iter().any(|u| rows_eq(u, &r)) {
                    unique_rows.push(r);
                }
            }
            out_rows = unique_rows;
        }

        if let Some((op, ref rhs)) = sel.compound {
            let rhs_res = self.exec_select(rhs, params)?;
            match op {
                CompoundOp::UnionAll => {
                    out_rows.extend(rhs_res.rows);
                }
                CompoundOp::Union => {
                    let mut merged: Vec<Vec<Value>> = Vec::new();
                    for r in out_rows.into_iter().chain(rhs_res.rows.into_iter()) {
                        if !merged.iter().any(|u| rows_eq(u, &r)) {
                            merged.push(r);
                        }
                    }
                    out_rows = merged;
                }
                CompoundOp::Intersect => {
                    let mut res: Vec<Vec<Value>> = Vec::new();
                    for r in out_rows {
                        if rhs_res.rows.iter().any(|b| rows_eq(b, &r))
                            && !res.iter().any(|u| rows_eq(u, &r))
                        {
                            res.push(r);
                        }
                    }
                    out_rows = res;
                }
                CompoundOp::Except => {
                    let mut res: Vec<Vec<Value>> = Vec::new();
                    for r in out_rows {
                        if !rhs_res.rows.iter().any(|b| rows_eq(b, &r))
                            && !res.iter().any(|u| rows_eq(u, &r))
                        {
                            res.push(r);
                        }
                    }
                    out_rows = res;
                }
            }
            if !sel.order_by.is_empty() {
                let col_names: Vec<String> = columns.iter().map(|c| c.name.clone()).collect();
                let mut keyed: Vec<(Vec<Value>, Vec<Value>)> = Vec::with_capacity(out_rows.len());
                for r in out_rows {
                    let er = EvalRow {
                        cols: col_names
                            .iter()
                            .zip(r.iter())
                            .map(|(n, v)| (String::new(), n.clone(), v.clone()))
                            .collect(),
                        rowid: None,
                    };
                    let mut ks = Vec::with_capacity(sel.order_by.len());
                    for ob in &sel.order_by {
                        ks.push(self.eval_expr(&ob.expr, &er, params)?);
                    }
                    keyed.push((ks, r));
                }
                keyed.sort_by(|(ka, _), (kb, _)| compare_order_keys(ka, kb, &sel.order_by));
                out_rows = keyed.into_iter().map(|(_, r)| r).collect();
            }
        }

        // LIMIT / OFFSET
        let empty_row = EvalRow {
            cols: Vec::new(),
            rowid: None,
        };
        if let Some(ref off_e) = sel.offset {
            let off = self.eval_expr(off_e, &empty_row, params)?.as_i64().unwrap_or(0).max(0) as usize;
            if off >= out_rows.len() {
                out_rows.clear();
            } else {
                out_rows.drain(0..off);
            }
        }
        if let Some(ref lim_e) = sel.limit {
            let lim = self.eval_expr(lim_e, &empty_row, params)?.as_i64().unwrap_or(-1);
            if lim >= 0 && (lim as usize) < out_rows.len() {
                out_rows.truncate(lim as usize);
            }
        }

        Ok(QueryResult {
            columns,
            rows: out_rows,
            changes: 0,
            last_insert_rowid: self.last_insert_rowid,
        })
    }

    fn eval_from(&self, from: &FromClause, params: &BoundParams) -> SqlResult<Vec<EvalRow>> {
        match from {
            FromClause::Table { name, alias } => {
                let lower = name.to_ascii_lowercase();
                let eff_alias = alias.as_deref().unwrap_or(name).to_string();
                if lower == "sqlite_master" || lower == "sqlite_schema" {
                    let mut out = Vec::new();
                    for tbl in self.state.tables.values() {
                        out.push(EvalRow {
                            cols: vec![
                                (eff_alias.clone(), "type".to_string(), Value::Text("table".to_string())),
                                (eff_alias.clone(), "name".to_string(), Value::Text(tbl.name.clone())),
                                (eff_alias.clone(), "tbl_name".to_string(), Value::Text(tbl.name.clone())),
                                (eff_alias.clone(), "rootpage".to_string(), Value::Integer(2)),
                                (eff_alias.clone(), "sql".to_string(), Value::Text(tbl.create_sql.clone())),
                            ],
                            rowid: None,
                        });
                    }
                    for idx in self.state.indexes.values() {
                        out.push(EvalRow {
                            cols: vec![
                                (eff_alias.clone(), "type".to_string(), Value::Text("index".to_string())),
                                (eff_alias.clone(), "name".to_string(), Value::Text(idx.name.clone())),
                                (eff_alias.clone(), "tbl_name".to_string(), Value::Text(idx.table.clone())),
                                (eff_alias.clone(), "rootpage".to_string(), Value::Integer(3)),
                                (eff_alias.clone(), "sql".to_string(), Value::Text(idx.create_sql.clone())),
                            ],
                            rowid: None,
                        });
                    }
                    for v in self.state.views.values() {
                        out.push(EvalRow {
                            cols: vec![
                                (eff_alias.clone(), "type".to_string(), Value::Text("view".to_string())),
                                (eff_alias.clone(), "name".to_string(), Value::Text(v.name.clone())),
                                (eff_alias.clone(), "tbl_name".to_string(), Value::Text(v.name.clone())),
                                (eff_alias.clone(), "rootpage".to_string(), Value::Integer(0)),
                                (eff_alias.clone(), "sql".to_string(), Value::Text(v.create_sql.clone())),
                            ],
                            rowid: None,
                        });
                    }
                    return Ok(out);
                }
                if let Some(view) = self.state.views.get(&lower) {
                    let res = self.exec_select(&view.query, params)?;
                    let mut out = Vec::with_capacity(res.rows.len());
                    for r in res.rows {
                        let cols = res
                            .columns
                            .iter()
                            .zip(r.into_iter())
                            .map(|(cm, v)| (eff_alias.clone(), cm.name.clone(), v))
                            .collect();
                        out.push(EvalRow { cols, rowid: None });
                    }
                    return Ok(out);
                }
                let tbl = self
                    .state
                    .tables
                    .get(&lower)
                    .ok_or_else(|| SqliteError::new(SQLITE_ERROR, format!("no such table: {}", name)))?;
                let mut out = Vec::with_capacity(tbl.rows.len());
                for (rowid, vals) in &tbl.rows {
                    let cols = tbl
                        .columns
                        .iter()
                        .zip(vals.iter())
                        .map(|(c, v)| (eff_alias.clone(), c.name.clone(), v.clone()))
                        .collect();
                    out.push(EvalRow {
                        cols,
                        rowid: Some(*rowid),
                    });
                }
                Ok(out)
            }
            FromClause::Subquery { query, alias } => {
                let res = self.exec_select(query, params)?;
                let eff_alias = alias.clone().unwrap_or_default();
                let mut out = Vec::with_capacity(res.rows.len());
                for r in res.rows {
                    let cols = res
                        .columns
                        .iter()
                        .zip(r.into_iter())
                        .map(|(cm, v)| (eff_alias.clone(), cm.name.clone(), v))
                        .collect();
                    out.push(EvalRow { cols, rowid: None });
                }
                Ok(out)
            }
            FromClause::Join {
                left,
                join_type,
                right,
                on,
                using,
            } => {
                let lrows = self.eval_from(left, params)?;
                let rrows = self.eval_from(right, params)?;
                let r_template: Vec<(String, String, Value)> = if let Some(first) = rrows.first() {
                    first
                        .cols
                        .iter()
                        .map(|(t, c, _)| (t.clone(), c.clone(), Value::Null))
                        .collect()
                } else {
                    self.empty_from_columns(right)
                };
                let mut out = Vec::new();
                for lr in &lrows {
                    let mut matched = false;
                    for rr in &rrows {
                        let mut combined_cols = lr.cols.clone();
                        combined_cols.extend(rr.cols.iter().cloned());
                        let combined = EvalRow {
                            cols: combined_cols,
                            rowid: None,
                        };
                        let ok = if let Some(ref on_expr) = on {
                            self.eval_expr(on_expr, &combined, params)?.is_truthy()
                        } else if let Some(ref ucols) = using {
                            ucols.iter().all(|uc| {
                                match (lr.get(None, uc), rr.get(None, uc)) {
                                    (Some(a), Some(b)) if !matches!(a, Value::Null) => a.sql_eq(&b),
                                    _ => false,
                                }
                            })
                        } else {
                            true
                        };
                        if ok {
                            matched = true;
                            out.push(combined);
                        }
                    }
                    if !matched && *join_type == JoinType::Left {
                        let mut combined_cols = lr.cols.clone();
                        combined_cols.extend(r_template.iter().cloned());
                        out.push(EvalRow {
                            cols: combined_cols,
                            rowid: None,
                        });
                    }
                }
                Ok(out)
            }
        }
    }

    fn empty_from_columns(&self, from: &FromClause) -> Vec<(String, String, Value)> {
        match from {
            FromClause::Table { name, alias } => {
                let eff = alias.as_deref().unwrap_or(name).to_string();
                if let Some(tbl) = self.state.tables.get(&name.to_ascii_lowercase()) {
                    return tbl
                        .columns
                        .iter()
                        .map(|c| (eff.clone(), c.name.clone(), Value::Null))
                        .collect();
                }
                Vec::new()
            }
            FromClause::Join { left, right, .. } => {
                let mut v = self.empty_from_columns(left);
                v.extend(self.empty_from_columns(right));
                v
            }
            FromClause::Subquery { .. } => Vec::new(),
        }
    }

    fn project_items(
        &self,
        items: &[SelectItem],
        rows: &[EvalRow],
        params: &BoundParams,
    ) -> SqlResult<(Vec<ColumnMeta>, Vec<Vec<Value>>)> {
        let mut columns = Vec::new();
        // Determine column metadata from first row (or schema if 0 rows)
        if let Some(first) = rows.first() {
            for item in items {
                match item {
                    SelectItem::Star => {
                        for (tn, cn, _) in &first.cols {
                            columns.push(ColumnMeta {
                                name: cn.clone(),
                                column: Some(cn.clone()),
                                table: if tn.is_empty() { None } else { Some(tn.clone()) },
                                database: Some("main".to_string()),
                                col_type: None,
                            });
                        }
                    }
                    SelectItem::TableStar(t) => {
                        for (tn, cn, _) in &first.cols {
                            if tn.eq_ignore_ascii_case(t) {
                                columns.push(ColumnMeta {
                                    name: cn.clone(),
                                    column: Some(cn.clone()),
                                    table: Some(tn.clone()),
                                    database: Some("main".to_string()),
                                    col_type: None,
                                });
                            }
                        }
                    }
                    SelectItem::Expr {
                        expr,
                        alias,
                        raw_name,
                    } => {
                        let name = alias
                            .clone()
                            .unwrap_or_else(|| default_col_name(expr, raw_name));
                        columns.push(ColumnMeta {
                            name,
                            column: match expr {
                                Expr::Column { name, .. } => Some(name.clone()),
                                _ => None,
                            },
                            table: match expr {
                                Expr::Column { table, .. } => table.clone(),
                                _ => None,
                            },
                            database: None,
                            col_type: None,
                        });
                    }
                }
            }
        } else {
            for item in items {
                if let SelectItem::Expr {
                    expr,
                    alias,
                    raw_name,
                } = item
                {
                    columns.push(ColumnMeta {
                        name: alias
                            .clone()
                            .unwrap_or_else(|| default_col_name(expr, raw_name)),
                        column: None,
                        table: None,
                        database: None,
                        col_type: None,
                    });
                }
            }
        }

        let mut out_rows = Vec::with_capacity(rows.len());
        for r in rows {
            let mut vals = Vec::new();
            for item in items {
                match item {
                    SelectItem::Star => {
                        for (_, _, v) in &r.cols {
                            vals.push(v.clone());
                        }
                    }
                    SelectItem::TableStar(t) => {
                        for (tn, _, v) in &r.cols {
                            if tn.eq_ignore_ascii_case(t) {
                                vals.push(v.clone());
                            }
                        }
                    }
                    SelectItem::Expr { expr, .. } => {
                        vals.push(self.eval_expr(expr, r, params)?);
                    }
                }
            }
            out_rows.push(vals);
        }
        Ok((columns, out_rows))
    }

    fn eval_grouped_select(
        &self,
        sel: &SelectStmt,
        rows: &[EvalRow],
        params: &BoundParams,
    ) -> SqlResult<(Vec<ColumnMeta>, Vec<Vec<Value>>)> {
        let mut groups: Vec<(Vec<Value>, Vec<&EvalRow>)> = Vec::new();
        if sel.group_by.is_empty() {
            // Single aggregate group (even if 0 input rows)
            groups.push((Vec::new(), rows.iter().collect()));
        } else {
            for r in rows {
                let mut key = Vec::with_capacity(sel.group_by.len());
                for ge in &sel.group_by {
                    key.push(self.eval_expr(ge, r, params)?);
                }
                if let Some((_, g)) = groups.iter_mut().find(|(k, _)| rows_eq(k, &key)) {
                    g.push(r);
                } else {
                    groups.push((key, vec![r]));
                }
            }
        }

        let mut columns = Vec::new();
        for item in &sel.items {
            match item {
                SelectItem::Expr {
                    expr,
                    alias,
                    raw_name,
                } => {
                    columns.push(ColumnMeta {
                        name: alias
                            .clone()
                            .unwrap_or_else(|| default_col_name(expr, raw_name)),
                        column: None,
                        table: None,
                        database: None,
                        col_type: None,
                    });
                }
                _ => {}
            }
        }

        let mut keyed_out: Vec<(Vec<Value>, Vec<Value>)> = Vec::new();
        for (_, grp) in groups {
            if let Some(ref hav) = sel.having {
                if !self.eval_agg_expr(hav, &grp, params)?.is_truthy() {
                    continue;
                }
            }
            let mut row_vals = Vec::new();
            for item in &sel.items {
                if let SelectItem::Expr { expr, .. } = item {
                    row_vals.push(self.eval_agg_expr(expr, &grp, params)?);
                }
            }
            let mut order_keys = Vec::with_capacity(sel.order_by.len());
            for ob in &sel.order_by {
                if let Expr::Column { table: None, name } = &ob.expr {
                    if let Some(pos) = columns.iter().position(|c| c.name.eq_ignore_ascii_case(name)) {
                        order_keys.push(row_vals[pos].clone());
                        continue;
                    }
                }
                order_keys.push(self.eval_agg_expr(&ob.expr, &grp, params)?);
            }
            keyed_out.push((order_keys, row_vals));
        }

        if !sel.order_by.is_empty() {
            keyed_out.sort_by(|(ka, _), (kb, _)| compare_order_keys(ka, kb, &sel.order_by));
        }
        let out_rows = keyed_out.into_iter().map(|(_, r)| r).collect();
        Ok((columns, out_rows))
    }

    fn eval_agg_expr(
        &self,
        expr: &Expr,
        grp: &[&EvalRow],
        params: &BoundParams,
    ) -> SqlResult<Value> {
        match expr {
            Expr::Func {
                name,
                args,
                distinct,
                star,
            } => {
                let up = name.to_ascii_uppercase();
                match up.as_str() {
                    "COUNT" => {
                        if *star {
                            return Ok(Value::Integer(grp.len() as i64));
                        }
                        let arg = args.first().ok_or_else(|| {
                            SqliteError::new(SQLITE_ERROR, "COUNT requires 1 argument")
                        })?;
                        let mut seen = Vec::new();
                        let mut cnt = 0i64;
                        for r in grp {
                            let v = self.eval_expr(arg, r, params)?;
                            if !matches!(v, Value::Null) {
                                if *distinct {
                                    if !seen.iter().any(|s: &Value| s.sql_eq(&v)) {
                                        seen.push(v);
                                        cnt += 1;
                                    }
                                } else {
                                    cnt += 1;
                                }
                            }
                        }
                        return Ok(Value::Integer(cnt));
                    }
                    "SUM" | "TOTAL" => {
                        let arg = args.first().ok_or_else(|| {
                            SqliteError::new(SQLITE_ERROR, "SUM requires 1 argument")
                        })?;
                        let mut has_val = false;
                        let mut is_real = up == "TOTAL";
                        let mut sum_i = 0i64;
                        let mut sum_f = 0.0f64;
                        for r in grp {
                            let v = self.eval_expr(arg, r, params)?;
                            match v {
                                Value::Null => {}
                                Value::Integer(i) => {
                                    has_val = true;
                                    if is_real {
                                        sum_f += i as f64;
                                    } else {
                                        sum_i = sum_i.wrapping_add(i);
                                    }
                                }
                                Value::Real(f) => {
                                    has_val = true;
                                    if !is_real {
                                        is_real = true;
                                        sum_f = sum_i as f64;
                                    }
                                    sum_f += f;
                                }
                                Value::Text(s) => {
                                    if let Ok(f) = s.trim().parse::<f64>() {
                                        has_val = true;
                                        if !is_real {
                                            is_real = true;
                                            sum_f = sum_i as f64;
                                        }
                                        sum_f += f;
                                    }
                                }
                                Value::Blob(_) => {}
                            }
                        }
                        if !has_val {
                            return Ok(if up == "TOTAL" {
                                Value::Real(0.0)
                            } else {
                                Value::Null
                            });
                        }
                        return Ok(if is_real {
                            Value::Real(sum_f)
                        } else {
                            Value::Integer(sum_i)
                        });
                    }
                    "AVG" => {
                        let arg = args.first().ok_or_else(|| {
                            SqliteError::new(SQLITE_ERROR, "AVG requires 1 argument")
                        })?;
                        let mut sum = 0.0f64;
                        let mut cnt = 0usize;
                        for r in grp {
                            let v = self.eval_expr(arg, r, params)?;
                            if let Some(f) = v.as_f64() {
                                sum += f;
                                cnt += 1;
                            }
                        }
                        return Ok(if cnt == 0 {
                            Value::Null
                        } else {
                            Value::Real(sum / (cnt as f64))
                        });
                    }
                    "MIN" if args.len() == 1 => {
                        let mut best: Option<Value> = None;
                        for r in grp {
                            let v = self.eval_expr(&args[0], r, params)?;
                            if matches!(v, Value::Null) {
                                continue;
                            }
                            if best
                                .as_ref()
                                .map(|b| v.sql_cmp(b) == std::cmp::Ordering::Less)
                                .unwrap_or(true)
                            {
                                best = Some(v);
                            }
                        }
                        return Ok(best.unwrap_or(Value::Null));
                    }
                    "MAX" if args.len() == 1 => {
                        let mut best: Option<Value> = None;
                        for r in grp {
                            let v = self.eval_expr(&args[0], r, params)?;
                            if matches!(v, Value::Null) {
                                continue;
                            }
                            if best
                                .as_ref()
                                .map(|b| v.sql_cmp(b) == std::cmp::Ordering::Greater)
                                .unwrap_or(true)
                            {
                                best = Some(v);
                            }
                        }
                        return Ok(best.unwrap_or(Value::Null));
                    }
                    "GROUP_CONCAT" => {
                        let arg = args.first().ok_or_else(|| {
                            SqliteError::new(SQLITE_ERROR, "GROUP_CONCAT requires 1-2 arguments")
                        })?;
                        let sep = if args.len() > 1 {
                            if let Some(r0) = grp.first() {
                                self.eval_expr(&args[1], r0, params)?.to_text_string()
                            } else {
                                ",".to_string()
                            }
                        } else {
                            ",".to_string()
                        };
                        let mut parts = Vec::new();
                        for r in grp {
                            let v = self.eval_expr(arg, r, params)?;
                            if !matches!(v, Value::Null) {
                                parts.push(v.to_text_string());
                            }
                        }
                        return Ok(if parts.is_empty() {
                            Value::Null
                        } else {
                            Value::Text(parts.join(&sep))
                        });
                    }
                    _ => {}
                }
            }
            Expr::Binary { left, op, right } => {
                let l = self.eval_agg_expr(left, grp, params)?;
                let r = self.eval_agg_expr(right, grp, params)?;
                return eval_binary_op(*op, l, r);
            }
            Expr::Unary { op, expr } => {
                let v = self.eval_agg_expr(expr, grp, params)?;
                return eval_unary_op(*op, v);
            }
            _ => {}
        }
        if let Some(first) = grp.first() {
            self.eval_expr(expr, first, params)
        } else {
            let empty = EvalRow {
                cols: Vec::new(),
                rowid: None,
            };
            self.eval_expr(expr, &empty, params)
        }
    }

    fn eval_expr(&self, expr: &Expr, row: &EvalRow, params: &BoundParams) -> SqlResult<Value> {
        match expr {
            Expr::Literal(v) => Ok(v.clone()),
            Expr::Param(p) => Ok(params.resolve(p)),
            Expr::Column { table, name } => row.get(table.as_deref(), name).ok_or_else(|| {
                SqliteError::new(SQLITE_ERROR, format!("no such column: {}", name))
            }),
            Expr::Unary { op, expr } => {
                let v = self.eval_expr(expr, row, params)?;
                eval_unary_op(*op, v)
            }
            Expr::Binary { left, op, right } => {
                let l = self.eval_expr(left, row, params)?;
                if *op == BinaryOp::And && !matches!(l, Value::Null) && !l.is_truthy() {
                    return Ok(Value::Integer(0));
                }
                if *op == BinaryOp::Or && l.is_truthy() {
                    return Ok(Value::Integer(1));
                }
                let r = self.eval_expr(right, row, params)?;
                eval_binary_op(*op, l, r)
            }
            Expr::IsNull { expr, negated } => {
                let v = self.eval_expr(expr, row, params)?;
                let is_null = matches!(v, Value::Null);
                Ok(Value::Integer(if is_null ^ *negated { 1 } else { 0 }))
            }
            Expr::Between {
                expr,
                low,
                high,
                negated,
            } => {
                let v = self.eval_expr(expr, row, params)?;
                let lo = self.eval_expr(low, row, params)?;
                let hi = self.eval_expr(high, row, params)?;
                if matches!(v, Value::Null) || matches!(lo, Value::Null) || matches!(hi, Value::Null) {
                    return Ok(Value::Null);
                }
                let ok = v.sql_cmp(&lo) != std::cmp::Ordering::Less
                    && v.sql_cmp(&hi) != std::cmp::Ordering::Greater;
                Ok(Value::Integer(if ok ^ *negated { 1 } else { 0 }))
            }
            Expr::InList {
                expr,
                list,
                negated,
            } => {
                let v = self.eval_expr(expr, row, params)?;
                if matches!(v, Value::Null) {
                    return Ok(Value::Null);
                }
                let mut found = false;
                let mut saw_null = false;
                for item in list {
                    let iv = self.eval_expr(item, row, params)?;
                    if matches!(iv, Value::Null) {
                        saw_null = true;
                    } else if v.sql_eq(&iv) {
                        found = true;
                        break;
                    }
                }
                if found {
                    Ok(Value::Integer(if *negated { 0 } else { 1 }))
                } else if saw_null {
                    Ok(Value::Null)
                } else {
                    Ok(Value::Integer(if *negated { 1 } else { 0 }))
                }
            }
            Expr::InSubquery {
                expr,
                query,
                negated,
            } => {
                let v = self.eval_expr(expr, row, params)?;
                if matches!(v, Value::Null) {
                    return Ok(Value::Null);
                }
                let res = self.exec_select(query, params)?;
                let found = res
                    .rows
                    .iter()
                    .any(|r| r.first().map(|rv| v.sql_eq(rv)).unwrap_or(false));
                Ok(Value::Integer(if found ^ *negated { 1 } else { 0 }))
            }
            Expr::Like {
                expr,
                pattern,
                escape,
                negated,
                glob,
            } => {
                let v = self.eval_expr(expr, row, params)?;
                let p = self.eval_expr(pattern, row, params)?;
                if matches!(v, Value::Null) || matches!(p, Value::Null) {
                    return Ok(Value::Null);
                }
                let esc = if let Some(e) = escape {
                    self.eval_expr(e, row, params)?.to_text_string().chars().next()
                } else {
                    None
                };
                let vs = v.to_text_string();
                let ps = p.to_text_string();
                let matched = if *glob {
                    glob_match(&ps, &vs)
                } else {
                    like_match(&ps, &vs, esc)
                };
                Ok(Value::Integer(if matched ^ *negated { 1 } else { 0 }))
            }
            Expr::Case {
                operand,
                whens,
                else_expr,
            } => {
                let base = if let Some(op) = operand {
                    Some(self.eval_expr(op, row, params)?)
                } else {
                    None
                };
                for (w, t) in whens {
                    let wv = self.eval_expr(w, row, params)?;
                    let hit = match &base {
                        Some(b) => !matches!(b, Value::Null) && !matches!(wv, Value::Null) && b.sql_eq(&wv),
                        None => wv.is_truthy(),
                    };
                    if hit {
                        return self.eval_expr(t, row, params);
                    }
                }
                if let Some(el) = else_expr {
                    self.eval_expr(el, row, params)
                } else {
                    Ok(Value::Null)
                }
            }
            Expr::Cast { expr, target_type } => {
                let v = self.eval_expr(expr, row, params)?;
                if matches!(v, Value::Null) {
                    return Ok(Value::Null);
                }
                let up = target_type.to_ascii_uppercase();
                if up.contains("INT") {
                    Ok(Value::Integer(v.as_i64().unwrap_or(0)))
                } else if up.contains("REAL") || up.contains("FLOA") || up.contains("DOUB") {
                    Ok(Value::Real(v.as_f64().unwrap_or(0.0)))
                } else if up.contains("TEXT") || up.contains("CHAR") || up.contains("CLOB") {
                    Ok(Value::Text(v.to_text_string()))
                } else if up.contains("BLOB") {
                    Ok(match v {
                        Value::Blob(b) => Value::Blob(b),
                        other => Value::Blob(other.to_text_string().into_bytes()),
                    })
                } else {
                    Ok(v)
                }
            }
            Expr::Subquery(q) => {
                let res = self.exec_select(q, params)?;
                Ok(res
                    .rows
                    .first()
                    .and_then(|r| r.first())
                    .cloned()
                    .unwrap_or(Value::Null))
            }
            Expr::Exists { query, negated } => {
                let res = self.exec_select(query, params)?;
                let ex = !res.rows.is_empty();
                Ok(Value::Integer(if ex ^ *negated { 1 } else { 0 }))
            }
            Expr::Func { name, args, .. } => {
                let mut eval_args = Vec::with_capacity(args.len());
                for a in args {
                    eval_args.push(self.eval_expr(a, row, params)?);
                }
                self.eval_scalar_func(name, &eval_args)
            }
        }
    }

    fn eval_scalar_func(&self, name: &str, args: &[Value]) -> SqlResult<Value> {
        match name.to_ascii_uppercase().as_str() {
            "ABS" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(Value::Integer(i)) => Ok(Value::Integer(i.wrapping_abs())),
                Some(v) => Ok(Value::Real(v.as_f64().unwrap_or(0.0).abs())),
            },
            "COALESCE" | "IFNULL" => {
                for a in args {
                    if !matches!(a, Value::Null) {
                        return Ok(a.clone());
                    }
                }
                Ok(Value::Null)
            }
            "NULLIF" => {
                if args.len() == 2 && !matches!(args[0], Value::Null) && args[0].sql_eq(&args[1]) {
                    Ok(Value::Null)
                } else {
                    Ok(args.first().cloned().unwrap_or(Value::Null))
                }
            }
            "IIF" => {
                if args.len() != 3 {
                    return Err(SqliteError::new(SQLITE_ERROR, "wrong number of arguments to function IIF()"));
                }
                Ok(if args[0].is_truthy() {
                    args[1].clone()
                } else {
                    args[2].clone()
                })
            }
            "LENGTH" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(Value::Blob(b)) => Ok(Value::Integer(b.len() as i64)),
                Some(v) => Ok(Value::Integer(v.to_text_string().chars().count() as i64)),
            },
            "OCTET_LENGTH" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(Value::Blob(b)) => Ok(Value::Integer(b.len() as i64)),
                Some(v) => Ok(Value::Integer(v.to_text_string().len() as i64)),
            },
            "LOWER" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => Ok(Value::Text(v.to_text_string().to_lowercase())),
            },
            "UPPER" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => Ok(Value::Text(v.to_text_string().to_uppercase())),
            },
            "TRIM" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => {
                    let s = v.to_text_string();
                    if let Some(chars) = args.get(1) {
                        let cs: Vec<char> = chars.to_text_string().chars().collect();
                        Ok(Value::Text(s.trim_matches(cs.as_slice()).to_string()))
                    } else {
                        Ok(Value::Text(s.trim().to_string()))
                    }
                }
            },
            "LTRIM" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => Ok(Value::Text(v.to_text_string().trim_start().to_string())),
            },
            "RTRIM" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => Ok(Value::Text(v.to_text_string().trim_end().to_string())),
            },
            "SUBSTR" | "SUBSTRING" => {
                if args.len() < 2 {
                    return Err(SqliteError::new(SQLITE_ERROR, "SUBSTR requires 2 or 3 args"));
                }
                if matches!(args[0], Value::Null) {
                    return Ok(Value::Null);
                }
                let chars: Vec<char> = args[0].to_text_string().chars().collect();
                let start_raw = args[1].as_i64().unwrap_or(1);
                let len = chars.len() as i64;
                let start = if start_raw > 0 {
                    (start_raw - 1).min(len) as usize
                } else if start_raw < 0 {
                    (len + start_raw).max(0) as usize
                } else {
                    0
                };
                let count = if let Some(l) = args.get(2) {
                    l.as_i64().unwrap_or(0).max(0) as usize
                } else {
                    chars.len().saturating_sub(start)
                };
                let end = (start + count).min(chars.len());
                Ok(Value::Text(chars[start..end].iter().collect()))
            }
            "REPLACE" => {
                if args.len() != 3 {
                    return Err(SqliteError::new(SQLITE_ERROR, "REPLACE requires 3 args"));
                }
                if args.iter().any(|a| matches!(a, Value::Null)) {
                    return Ok(Value::Null);
                }
                Ok(Value::Text(
                    args[0]
                        .to_text_string()
                        .replace(&args[1].to_text_string(), &args[2].to_text_string()),
                ))
            }
            "INSTR" => {
                if args.len() != 2 {
                    return Err(SqliteError::new(SQLITE_ERROR, "INSTR requires 2 args"));
                }
                if args.iter().any(|a| matches!(a, Value::Null)) {
                    return Ok(Value::Null);
                }
                let hay = args[0].to_text_string();
                let needle = args[1].to_text_string();
                let pos = hay
                    .find(&needle)
                    .map(|byte_idx| hay[..byte_idx].chars().count() as i64 + 1)
                    .unwrap_or(0);
                Ok(Value::Integer(pos))
            }
            "HEX" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Text(String::new())),
                Some(Value::Blob(b)) => Ok(Value::Text(hex_encode(b).to_uppercase())),
                Some(v) => Ok(Value::Text(hex_encode(v.to_text_string().as_bytes()).to_uppercase())),
            },
            "TYPEOF" => Ok(Value::Text(
                args.first().map(|v| v.typeof_str()).unwrap_or("null").to_string(),
            )),
            "ROUND" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => {
                    let f = v.as_f64().unwrap_or(0.0);
                    let digits = args.get(1).and_then(|d| d.as_i64()).unwrap_or(0);
                    let factor = 10f64.powi(digits as i32);
                    Ok(Value::Real((f * factor).round() / factor))
                }
            },
            "FLOOR" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => Ok(Value::Real(v.as_f64().unwrap_or(0.0).floor())),
            },
            "CEIL" | "CEILING" => match args.first() {
                Some(Value::Null) | None => Ok(Value::Null),
                Some(v) => Ok(Value::Real(v.as_f64().unwrap_or(0.0).ceil())),
            },
            "MIN" => {
                if args.iter().any(|a| matches!(a, Value::Null)) {
                    return Ok(Value::Null);
                }
                Ok(args
                    .iter()
                    .min_by(|a, b| a.sql_cmp(b))
                    .cloned()
                    .unwrap_or(Value::Null))
            }
            "MAX" => {
                if args.iter().any(|a| matches!(a, Value::Null)) {
                    return Ok(Value::Null);
                }
                Ok(args
                    .iter()
                    .max_by(|a, b| a.sql_cmp(b))
                    .cloned()
                    .unwrap_or(Value::Null))
            }
            "ZEROBLOB" => {
                let n = args.first().and_then(|v| v.as_i64()).unwrap_or(0).max(0) as usize;
                Ok(Value::Blob(vec![0u8; n]))
            }
            "LAST_INSERT_ROWID" => Ok(Value::Integer(self.last_insert_rowid)),
            "CHANGES" => Ok(Value::Integer(self.last_changes)),
            "TOTAL_CHANGES" => Ok(Value::Integer(self.total_changes)),
            "SQLITE_VERSION" => Ok(Value::Text("3.46.0-cork".to_string())),
            _ => Err(SqliteError::new(
                SQLITE_ERROR,
                format!("no such function: {}", name),
            )),
        }
    }
}

fn make_table_eval_row(tbl: &Table, rowid: i64, vals: &[Value]) -> EvalRow {
    let cols = tbl
        .columns
        .iter()
        .zip(vals.iter())
        .map(|(c, v)| (tbl.name.clone(), c.name.clone(), v.clone()))
        .collect();
    EvalRow {
        cols,
        rowid: Some(rowid),
    }
}

fn default_col_name(expr: &Expr, raw_name: &str) -> String {
    match expr {
        Expr::Column { name, .. } => name.clone(),
        _ => raw_name.to_string(),
    }
}

fn select_item_has_aggregate(item: &SelectItem) -> bool {
    match item {
        SelectItem::Expr { expr, .. } => expr_has_aggregate(expr),
        _ => false,
    }
}

fn expr_has_aggregate(expr: &Expr) -> bool {
    match expr {
        Expr::Func { name, args, .. } => {
            let up = name.to_ascii_uppercase();
            if matches!(up.as_str(), "COUNT" | "SUM" | "TOTAL" | "AVG" | "GROUP_CONCAT")
                || ((up == "MIN" || up == "MAX") && args.len() == 1)
            {
                return true;
            }
            args.iter().any(expr_has_aggregate)
        }
        Expr::Binary { left, right, .. } => expr_has_aggregate(left) || expr_has_aggregate(right),
        Expr::Unary { expr, .. } => expr_has_aggregate(expr),
        Expr::Case {
            operand,
            whens,
            else_expr,
        } => {
            operand.as_ref().map(|e| expr_has_aggregate(e)).unwrap_or(false)
                || whens
                    .iter()
                    .any(|(w, t)| expr_has_aggregate(w) || expr_has_aggregate(t))
                || else_expr.as_ref().map(|e| expr_has_aggregate(e)).unwrap_or(false)
        }
        Expr::Cast { expr, .. } => expr_has_aggregate(expr),
        _ => false,
    }
}

fn eval_unary_op(op: UnaryOp, v: Value) -> SqlResult<Value> {
    match op {
        UnaryOp::Neg => match v {
            Value::Null => Ok(Value::Null),
            Value::Integer(i) => Ok(Value::Integer(i.wrapping_neg())),
            Value::Real(f) => Ok(Value::Real(-f)),
            other => Ok(Value::Real(-other.as_f64().unwrap_or(0.0))),
        },
        UnaryOp::Not => match v {
            Value::Null => Ok(Value::Null),
            other => Ok(Value::Integer(if other.is_truthy() { 0 } else { 1 })),
        },
        UnaryOp::BitNot => match v {
            Value::Null => Ok(Value::Null),
            other => Ok(Value::Integer(!other.as_i64().unwrap_or(0))),
        },
    }
}

fn eval_binary_op(op: BinaryOp, l: Value, r: Value) -> SqlResult<Value> {
    match op {
        BinaryOp::Is => return Ok(Value::Integer(if l.sql_eq(&r) { 1 } else { 0 })),
        BinaryOp::IsNot => return Ok(Value::Integer(if l.sql_eq(&r) { 0 } else { 1 })),
        BinaryOp::And => {
            let lt = match l {
                Value::Null => None,
                v => Some(v.is_truthy()),
            };
            let rt = match r {
                Value::Null => None,
                v => Some(v.is_truthy()),
            };
            return Ok(match (lt, rt) {
                (Some(false), _) | (_, Some(false)) => Value::Integer(0),
                (Some(true), Some(true)) => Value::Integer(1),
                _ => Value::Null,
            });
        }
        BinaryOp::Or => {
            let lt = match l {
                Value::Null => None,
                v => Some(v.is_truthy()),
            };
            let rt = match r {
                Value::Null => None,
                v => Some(v.is_truthy()),
            };
            return Ok(match (lt, rt) {
                (Some(true), _) | (_, Some(true)) => Value::Integer(1),
                (Some(false), Some(false)) => Value::Integer(0),
                _ => Value::Null,
            });
        }
        _ => {}
    }
    if matches!(l, Value::Null) || matches!(r, Value::Null) {
        return Ok(Value::Null);
    }
    match op {
        BinaryOp::Concat => Ok(Value::Text(format!("{}{}", l.to_text_string(), r.to_text_string()))),
        BinaryOp::Eq => Ok(Value::Integer(if l.sql_eq(&r) { 1 } else { 0 })),
        BinaryOp::Neq => Ok(Value::Integer(if l.sql_eq(&r) { 0 } else { 1 })),
        BinaryOp::Lt => Ok(Value::Integer(if l.sql_cmp(&r) == std::cmp::Ordering::Less { 1 } else { 0 })),
        BinaryOp::Lte => Ok(Value::Integer(if l.sql_cmp(&r) != std::cmp::Ordering::Greater { 1 } else { 0 })),
        BinaryOp::Gt => Ok(Value::Integer(if l.sql_cmp(&r) == std::cmp::Ordering::Greater { 1 } else { 0 })),
        BinaryOp::Gte => Ok(Value::Integer(if l.sql_cmp(&r) != std::cmp::Ordering::Less { 1 } else { 0 })),
        BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Mod => {
            if let (Value::Integer(a), Value::Integer(b)) = (&l, &r) {
                match op {
                    BinaryOp::Add => Ok(Value::Integer(a.wrapping_add(*b))),
                    BinaryOp::Sub => Ok(Value::Integer(a.wrapping_sub(*b))),
                    BinaryOp::Mul => Ok(Value::Integer(a.wrapping_mul(*b))),
                    BinaryOp::Div => {
                        if *b == 0 {
                            Ok(Value::Null)
                        } else {
                            Ok(Value::Integer(a / b))
                        }
                    }
                    BinaryOp::Mod => {
                        if *b == 0 {
                            Ok(Value::Null)
                        } else {
                            Ok(Value::Integer(a % b))
                        }
                    }
                    _ => unreachable!(),
                }
            } else {
                let a = l.as_f64().unwrap_or(0.0);
                let b = r.as_f64().unwrap_or(0.0);
                match op {
                    BinaryOp::Add => Ok(Value::Real(a + b)),
                    BinaryOp::Sub => Ok(Value::Real(a - b)),
                    BinaryOp::Mul => Ok(Value::Real(a * b)),
                    BinaryOp::Div => Ok(if b == 0.0 { Value::Null } else { Value::Real(a / b) }),
                    BinaryOp::Mod => Ok(if b == 0.0 { Value::Null } else { Value::Real(a % b) }),
                    _ => unreachable!(),
                }
            }
        }
        BinaryOp::BitAnd => Ok(Value::Integer(l.as_i64().unwrap_or(0) & r.as_i64().unwrap_or(0))),
        BinaryOp::BitOr => Ok(Value::Integer(l.as_i64().unwrap_or(0) | r.as_i64().unwrap_or(0))),
        BinaryOp::Shl => Ok(Value::Integer(l.as_i64().unwrap_or(0).wrapping_shl(r.as_i64().unwrap_or(0) as u32))),
        BinaryOp::Shr => Ok(Value::Integer(l.as_i64().unwrap_or(0).wrapping_shr(r.as_i64().unwrap_or(0) as u32))),
        _ => unreachable!(),
    }
}

fn compare_order_keys(a: &[Value], b: &[Value], specs: &[OrderByItem]) -> std::cmp::Ordering {
    for ((va, vb), spec) in a.iter().zip(b.iter()).zip(specs.iter()) {
        let ord = va.sql_cmp(vb);
        if ord != std::cmp::Ordering::Equal {
            return if spec.desc { ord.reverse() } else { ord };
        }
    }
    std::cmp::Ordering::Equal
}

fn rows_eq(a: &[Value], b: &[Value]) -> bool {
    a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x.sql_eq(y))
}

fn like_match(pattern: &str, text: &str, escape: Option<char>) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    fn rec(p: &[char], t: &[char], esc: Option<char>) -> bool {
        if p.is_empty() {
            return t.is_empty();
        }
        if let Some(ec) = esc {
            if p[0] == ec && p.len() >= 2 {
                return !t.is_empty() && t[0] == p[1] && rec(&p[2..], &t[1..], esc);
            }
        }
        if p[0] == '%' {
            return rec(&p[1..], t, esc) || (!t.is_empty() && rec(p, &t[1..], esc));
        }
        if p[0] == '_' {
            return !t.is_empty() && rec(&p[1..], &t[1..], esc);
        }
        !t.is_empty() && p[0] == t[0] && rec(&p[1..], &t[1..], esc)
    }
    rec(&p, &t, escape)
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn rec(p: &[char], t: &[char]) -> bool {
        if p.is_empty() {
            return t.is_empty();
        }
        if p[0] == '*' {
            return rec(&p[1..], t) || (!t.is_empty() && rec(p, &t[1..]));
        }
        if p[0] == '?' {
            return !t.is_empty() && rec(&p[1..], &t[1..]);
        }
        !t.is_empty() && p[0] == t[0] && rec(&p[1..], &t[1..])
    }
    rec(&p, &t)
}

fn expand_sql(sql: &str, params: &BoundParams) -> SqlResult<String> {
    let tokens = tokenize(sql)?;
    let mut out = String::with_capacity(sql.len() + 32);
    let mut last = 0usize;
    for (tok, start, end) in tokens {
        if let Token::Param(p) = tok {
            out.push_str(&sql[last..start]);
            out.push_str(&params.resolve(&p).to_sql_literal());
            last = end;
        }
    }
    out.push_str(&sql[last..]);
    Ok(out)
}

// ---------------------------------------------------------------------------
// Global Handle Registry (DBs + Prepared Statements)
// ---------------------------------------------------------------------------

struct PreparedStmt {
    db_id: i32,
    source_sql: String,
    stmt: Stmt,
    closed: bool,
}

struct Registry {
    next_id: i32,
    dbs: HashMap<i32, Database>,
    stmts: HashMap<i32, PreparedStmt>,
}

impl Registry {
    fn new() -> Self {
        Self {
            next_id: 1,
            dbs: HashMap::new(),
            stmts: HashMap::new(),
        }
    }
    fn alloc_id(&mut self) -> i32 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }
}

static REGISTRY: Mutex<Option<Registry>> = Mutex::new(None);

fn with_registry<R>(f: impl FnOnce(&mut Registry) -> R) -> R {
    let mut guard = REGISTRY.lock().unwrap();
    if guard.is_none() {
        *guard = Some(Registry::new());
    }
    f(guard.as_mut().unwrap())
}

pub fn api_open(path: &str, readonly: bool) -> SqlResult<i32> {
    let db = Database::open(path, readonly)?;
    Ok(with_registry(|reg| {
        let id = reg.alloc_id();
        reg.dbs.insert(id, db);
        id
    }))
}

pub fn api_close(db_id: i32) -> SqlResult<()> {
    with_registry(|reg| {
        if let Some(db) = reg.dbs.get_mut(&db_id) {
            if !db.open {
                return Err(SqliteError::new(SQLITE_MISUSE, "database is not open"));
            }
            let _ = db.persist_if_needed();
            db.open = false;
            // Finalize any open statements for this DB
            for st in reg.stmts.values_mut() {
                if st.db_id == db_id {
                    st.closed = true;
                }
            }
            Ok(())
        } else {
            Err(SqliteError::new(SQLITE_MISUSE, "database is not open"))
        }
    })
}

pub fn api_reopen(db_id: i32) -> SqlResult<()> {
    with_registry(|reg| {
        if let Some(db) = reg.dbs.get_mut(&db_id) {
            if db.open {
                return Err(SqliteError::new(SQLITE_MISUSE, "database is already open"));
            }
            let fresh = Database::open(&db.path, db.readonly)?;
            *db = fresh;
            Ok(())
        } else {
            Err(SqliteError::new(SQLITE_MISUSE, "invalid database handle"))
        }
    })
}

pub fn api_is_open(db_id: i32) -> bool {
    with_registry(|reg| reg.dbs.get(&db_id).map(|d| d.open).unwrap_or(false))
}

pub fn api_is_transaction(db_id: i32) -> bool {
    with_registry(|reg| {
        reg.dbs
            .get(&db_id)
            .map(|d| d.open && d.is_transaction())
            .unwrap_or(false)
    })
}

pub fn api_location(db_id: i32) -> Option<String> {
    with_registry(|reg| {
        reg.dbs.get(&db_id).and_then(|d| {
            if !d.open || d.path == ":memory:" || d.path.is_empty() {
                None
            } else {
                Some(d.path.clone())
            }
        })
    })
}

pub fn api_exec(db_id: i32, sql: &str) -> SqlResult<()> {
    with_registry(|reg| {
        let db = reg
            .dbs
            .get_mut(&db_id)
            .ok_or_else(|| SqliteError::new(SQLITE_MISUSE, "database is not open"))?;
        db.exec_sql(sql)
    })
}

pub fn api_prepare(db_id: i32, sql: &str) -> SqlResult<i32> {
    with_registry(|reg| {
        let db = reg
            .dbs
            .get(&db_id)
            .ok_or_else(|| SqliteError::new(SQLITE_MISUSE, "database is not open"))?;
        if !db.open {
            return Err(SqliteError::new(SQLITE_MISUSE, "database is not open"));
        }
        let mut parser = Parser::new(sql)?;
        let stmts = parser.parse_all()?;
        let stmt = stmts
            .into_iter()
            .next()
            .unwrap_or(Stmt::Noop);
        let sid = reg.alloc_id();
        reg.stmts.insert(
            sid,
            PreparedStmt {
                db_id,
                source_sql: sql.to_string(),
                stmt,
                closed: false,
            },
        );
        Ok(sid)
    })
}

pub fn api_stmt_close(stmt_id: i32) {
    with_registry(|reg| {
        if let Some(st) = reg.stmts.get_mut(&stmt_id) {
            st.closed = true;
        }
    });
}

pub fn api_stmt_source_sql(stmt_id: i32) -> SqlResult<String> {
    with_registry(|reg| {
        let st = reg
            .stmts
            .get(&stmt_id)
            .ok_or_else(|| SqliteError::new(SQLITE_MISUSE, "statement has been finalized"))?;
        Ok(st.source_sql.clone())
    })
}

pub fn api_stmt_exec(
    stmt_id: i32,
    mode: i32,
    params_json: &str,
    allow_bare_named: bool,
) -> SqlResult<String> {
    with_registry(|reg| {
        let (db_id, source_sql, stmt) = {
            let st = reg
                .stmts
                .get(&stmt_id)
                .ok_or_else(|| SqliteError::new(SQLITE_MISUSE, "statement has been finalized"))?;
            if st.closed {
                return Err(SqliteError::new(SQLITE_MISUSE, "statement has been finalized"));
            }
            (st.db_id, st.source_sql.clone(), st.stmt.clone())
        };
        let params = BoundParams::from_json(params_json, allow_bare_named)?;
        if mode == 3 {
            let expanded = expand_sql(&source_sql, &params)?;
            return Ok(json_escape_str(&expanded));
        }
        let db = reg
            .dbs
            .get_mut(&db_id)
            .ok_or_else(|| SqliteError::new(SQLITE_MISUSE, "database is not open"))?;
        if !db.open {
            return Err(SqliteError::new(SQLITE_MISUSE, "database is not open"));
        }
        let res = db.execute_stmt(&stmt, &params)?;
        if mode == 0 {
            return Ok(format!(
                "{{\"changes\":{},\"lastInsertRowid\":\"{}\"}}",
                res.changes, res.last_insert_rowid
            ));
        }
        // mode 1 = get, mode 2 = all, mode 4 = columns
        let mut out = String::new();
        out.push_str("{\"columns\":[");
        for (i, c) in res.columns.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"name\":");
            out.push_str(&json_escape_str(&c.name));
            out.push_str(",\"column\":");
            match &c.column {
                Some(s) => out.push_str(&json_escape_str(s)),
                None => out.push_str("null"),
            }
            out.push_str(",\"table\":");
            match &c.table {
                Some(s) => out.push_str(&json_escape_str(s)),
                None => out.push_str("null"),
            }
            out.push_str(",\"database\":");
            match &c.database {
                Some(s) => out.push_str(&json_escape_str(s)),
                None => out.push_str("null"),
            }
            out.push_str(",\"type\":");
            match &c.col_type {
                Some(s) => out.push_str(&json_escape_str(s)),
                None => out.push_str("null"),
            }
            out.push('}');
        }
        out.push_str("],\"rows\":[");
        let limit = if mode == 1 { 1 } else if mode == 4 { 0 } else { res.rows.len() };
        for (ri, r) in res.rows.iter().take(limit).enumerate() {
            if ri > 0 {
                out.push(',');
            }
            out.push('[');
            for (ci, v) in r.iter().enumerate() {
                if ci > 0 {
                    out.push(',');
                }
                out.push_str(&v.to_typed_json());
            }
            out.push(']');
        }
        out.push_str("]}");
        Ok(out)
    })
}

pub fn api_backup(db_id: i32, dest_path: &str) -> SqlResult<i64> {
    with_registry(|reg| {
        let db = reg
            .dbs
            .get(&db_id)
            .ok_or_else(|| SqliteError::new(SQLITE_MISUSE, "database is not open"))?;
        if !db.open {
            return Err(SqliteError::new(SQLITE_MISUSE, "database is not open"));
        }
        db.write_snapshot_to(Path::new(dest_path))?;
        Ok(db.state.tables.len().max(1) as i64)
    })
}

// Suppress unused import warning on HashSet if not needed
#[allow(dead_code)]
fn _keep_hashset(_: HashSet<String>) {}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_basic_crud_and_constraints() {
        let mut db = Database::open(":memory:", false).unwrap();
        db.exec_sql("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE)").unwrap();

        let mut p = Parser::new("INSERT INTO users (name, email) VALUES (?, ?)").unwrap();
        let stmt = p.parse_all().unwrap().remove(0);
        let r1 = db.execute_stmt(&stmt, &BoundParams {
            positional: vec![Value::Text("Alice".into()), Value::Text("a@b.c".into())],
            named: HashMap::new(),
            allow_bare_named: true,
        }).unwrap();
        assert_eq!(r1.changes, 1);
        assert_eq!(r1.last_insert_rowid, 1);

        // Duplicate email should fail with SQLITE_CONSTRAINT_UNIQUE
        let err = db.execute_stmt(&stmt, &BoundParams {
            positional: vec![Value::Text("Bob".into()), Value::Text("a@b.c".into())],
            named: HashMap::new(),
            allow_bare_named: true,
        }).unwrap_err();
        assert_eq!(err.errcode, SQLITE_CONSTRAINT_UNIQUE);
    }

    #[test]
    fn test_joins_aggregates_and_transactions() {
        let mut db = Database::open(":memory:", false).unwrap();
        db.exec_sql("
            CREATE TABLE dept (id INTEGER PRIMARY KEY, name TEXT);
            CREATE TABLE emp (id INTEGER PRIMARY KEY, dept_id INTEGER, salary INTEGER);
            INSERT INTO dept VALUES (1, 'Eng'), (2, 'Sales');
            INSERT INTO emp VALUES (1, 1, 100), (2, 1, 200), (3, 2, 150);
        ").unwrap();

        let mut p = Parser::new(
            "SELECT d.name, COUNT(*) AS cnt, SUM(e.salary) AS total FROM dept d JOIN emp e ON d.id = e.dept_id GROUP BY d.name ORDER BY total DESC"
        ).unwrap();
        let sel = p.parse_all().unwrap().remove(0);
        let res = db.execute_stmt(&sel, &BoundParams::default()).unwrap();
        assert_eq!(res.rows.len(), 2);
        assert_eq!(res.rows[0][0].to_text_string(), "Eng");
        assert_eq!(res.rows[0][1].as_i64(), Some(2));
        assert_eq!(res.rows[0][2].as_i64(), Some(300));

        // Transaction rollback
        db.exec_sql("BEGIN; DELETE FROM emp; ROLLBACK;").unwrap();
        let res2 = db.execute_stmt(&sel, &BoundParams::default()).unwrap();
        assert_eq!(res2.rows.len(), 2);
    }

    #[test]
    fn test_alter_table_and_named_params() {
        let mut db = Database::open(":memory:", false).unwrap();
        db.exec_sql("CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)").unwrap();
        db.exec_sql("INSERT INTO t VALUES (1, 'x')").unwrap();
        db.exec_sql("ALTER TABLE t ADD COLUMN c INTEGER DEFAULT 42").unwrap();

        let mut p = Parser::new("SELECT * FROM t WHERE a = :id").unwrap();
        let sel = p.parse_all().unwrap().remove(0);
        let mut named = HashMap::new();
        named.insert("id".to_string(), Value::Integer(1));
        let res = db.execute_stmt(&sel, &BoundParams {
            positional: Vec::new(),
            named,
            allow_bare_named: true,
        }).unwrap();
        assert_eq!(res.columns.len(), 3);
        assert_eq!(res.rows[0][2].as_i64(), Some(42));
    }
}
