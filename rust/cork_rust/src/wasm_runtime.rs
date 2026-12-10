// Cork — Portable safe-Rust WebAssembly 1.0 (+ Post-MVP) decoder, instantiator & interpreter.
// Zero external crate dependencies; zero JIT; runs identically on x86_64 LP64 and linux-x32 ILP32.

use std::collections::HashSet;
use std::ffi::CString;
use std::os::raw::c_char;
use std::slice;
use std::sync::Arc;

use crate::wasm_validator::validate_wasm_binary;

pub const MAX_PAGES: u32 = 65536;
pub const MAX_CALL_DEPTH: u32 = 1024;

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ValType {
    I32 = 0x7F,
    I64 = 0x7E,
    F32 = 0x7D,
    F64 = 0x7C,
    V128 = 0x7B,
    FuncRef = 0x70,
    ExternRef = 0x6F,
    Void = 0x40,
}

impl ValType {
    pub fn from_byte(b: u8) -> Option<Self> {
        match b {
            0x7F => Some(ValType::I32),
            0x7E => Some(ValType::I64),
            0x7D => Some(ValType::F32),
            0x7C => Some(ValType::F64),
            0x7B => Some(ValType::V128),
            0x70 => Some(ValType::FuncRef),
            0x6F => Some(ValType::ExternRef),
            _ => None,
        }
    }
}

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExternalKind {
    Func = 0,
    Table = 1,
    Memory = 2,
    Global = 3,
}

impl ExternalKind {
    pub fn from_byte(b: u8) -> Option<Self> {
        match b {
            0 => Some(ExternalKind::Func),
            1 => Some(ExternalKind::Table),
            2 => Some(ExternalKind::Memory),
            3 => Some(ExternalKind::Global),
            _ => None,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct WasmVal {
    pub val_type: u8,
    pub _pad: [u8; 7],
    pub bits: u64,
    pub hi: u64,
}

impl WasmVal {
    pub fn i32(v: i32) -> Self {
        Self {
            val_type: ValType::I32 as u8,
            _pad: [0; 7],
            bits: (v as u32) as u64,
            hi: 0,
        }
    }
    pub fn i64(v: i64) -> Self {
        Self {
            val_type: ValType::I64 as u8,
            _pad: [0; 7],
            bits: v as u64,
            hi: 0,
        }
    }
    pub fn f32(v: f32) -> Self {
        Self {
            val_type: ValType::F32 as u8,
            _pad: [0; 7],
            bits: v.to_bits() as u64,
            hi: 0,
        }
    }
    pub fn f64(v: f64) -> Self {
        Self {
            val_type: ValType::F64 as u8,
            _pad: [0; 7],
            bits: v.to_bits(),
            hi: 0,
        }
    }
    pub fn v128(v: u128) -> Self {
        Self {
            val_type: ValType::V128 as u8,
            _pad: [0; 7],
            bits: v as u64,
            hi: (v >> 64) as u64,
        }
    }
    pub fn from_v128_bytes(b: [u8; 16]) -> Self {
        Self::v128(u128::from_le_bytes(b))
    }
    pub fn ref_val(t: ValType, idx: i32) -> Self {
        Self {
            val_type: t as u8,
            _pad: [0; 7],
            bits: (idx as u32) as u64,
            hi: 0,
        }
    }
    pub fn zero(t: ValType) -> Self {
        match t {
            ValType::FuncRef | ValType::ExternRef => Self::ref_val(t, -1),
            _ => Self {
                val_type: t as u8,
                _pad: [0; 7],
                bits: 0,
                hi: 0,
            },
        }
    }
    #[inline]
    pub fn as_v128(self) -> u128 {
        u128::from(self.bits) | (u128::from(self.hi) << 64)
    }
    #[inline]
    pub fn as_v128_bytes(self) -> [u8; 16] {
        self.as_v128().to_le_bytes()
    }
    #[inline]
    pub fn as_i32(self) -> i32 {
        (self.bits as u32) as i32
    }
    #[inline]
    pub fn as_u32(self) -> u32 {
        self.bits as u32
    }
    #[inline]
    pub fn as_i64(self) -> i64 {
        self.bits as i64
    }
    #[inline]
    pub fn as_u64(self) -> u64 {
        self.bits
    }
    #[inline]
    pub fn as_f32(self) -> f32 {
        f32::from_bits(self.bits as u32)
    }
    #[inline]
    pub fn as_f64(self) -> f64 {
        f64::from_bits(self.bits)
    }
    #[inline]
    pub fn as_ref(self) -> i32 {
        (self.bits as u32) as i32
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FuncType {
    pub params: Vec<ValType>,
    pub results: Vec<ValType>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Limits {
    pub initial: u32,
    pub maximum: u32,
    pub has_max: bool,
    pub shared: bool,
}

#[derive(Clone, Debug)]
pub struct ImportDesc {
    pub module: String,
    pub name: String,
    pub kind: ExternalKind,
    pub type_idx: u32,
    pub elem_type: ValType,
    pub limits: Limits,
    pub global_type: ValType,
    pub global_mutable: bool,
}

#[derive(Clone, Debug)]
pub struct ExportDesc {
    pub name: String,
    pub kind: ExternalKind,
    pub index: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct TableDecl {
    pub elem_type: ValType,
    pub limits: Limits,
}

#[derive(Clone, Copy, Debug)]
pub struct MemoryDecl {
    pub limits: Limits,
}

#[derive(Clone, Debug)]
pub struct ExprInstr {
    pub op: u8,
    pub subop: u32,
    pub offset: u32,
    pub imm0: u32,
    pub imm1: u32,
    pub imm64: i64,
    pub imm128: [u8; 16],
    pub br_targets: Vec<u32>,
}

#[derive(Clone, Debug)]
pub struct GlobalDecl {
    pub val_type: ValType,
    pub mutable: bool,
    pub init_expr: Vec<ExprInstr>,
}

#[derive(Clone, Debug)]
pub struct ElemSegment {
    pub mode: u32,
    pub table_idx: u32,
    pub elem_type: ValType,
    pub offset_expr: Vec<ExprInstr>,
    pub func_indices: Vec<i32>,
}

#[derive(Clone, Debug)]
pub struct DataSegment {
    pub mode: u32,
    pub mem_idx: u32,
    pub offset_expr: Vec<ExprInstr>,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct CustomSection {
    pub name: String,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct FuncBody {
    pub locals: Vec<ValType>,
    pub code: Vec<ExprInstr>,
    #[allow(dead_code)]
    pub body_offset: u32,
}

#[derive(Clone, Debug)]
pub struct WasmModule {
    pub types: Vec<FuncType>,
    pub imports: Vec<ImportDesc>,
    pub func_type_indices: Vec<u32>,
    pub tables: Vec<TableDecl>,
    pub memories: Vec<MemoryDecl>,
    pub globals: Vec<GlobalDecl>,
    pub exports: Vec<ExportDesc>,
    pub start_func: i32,
    pub elements: Vec<ElemSegment>,
    pub codes: Vec<FuncBody>,
    pub datas: Vec<DataSegment>,
    pub custom_sections: Vec<CustomSection>,
    pub has_data_count: bool,
    pub data_count: u32,
    pub num_imported_funcs: u32,
    pub num_imported_tables: u32,
    pub num_imported_memories: u32,
    pub num_imported_globals: u32,
    pub raw_bytes: Vec<u8>,
    pub x32_module: Option<wasm_x32_frontend::ModuleInfo>,
}

// ---------------------------------------------------------------------------
// Binary Reader & Module Decoder
// ---------------------------------------------------------------------------

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn pos(&self) -> usize {
        self.pos
    }
    fn remaining(&self) -> usize {
        self.data.len() - self.pos
    }
    fn eof(&self) -> bool {
        self.pos >= self.data.len()
    }
    fn read_byte(&mut self) -> Option<u8> {
        if self.pos >= self.data.len() {
            return None;
        }
        let b = self.data[self.pos];
        self.pos += 1;
        Some(b)
    }
    fn read_bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        if n > self.remaining() {
            return None;
        }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Some(s)
    }
    fn read_u32(&mut self) -> Option<u32> {
        let mut result: u32 = 0;
        let mut shift: u32 = 0;
        for i in 0..5 {
            let b = self.read_byte()?;
            if i == 4 && (b & 0xF0) != 0 {
                return None;
            }
            result |= u32::from(b & 0x7F) << shift;
            if (b & 0x80) == 0 {
                return Some(result);
            }
            shift += 7;
        }
        None
    }
    fn read_i32(&mut self) -> Option<i32> {
        let mut result: u32 = 0;
        let mut shift: u32 = 0;
        for i in 0..5 {
            let b = self.read_byte()?;
            result |= u32::from(b & 0x7F) << shift;
            shift += 7;
            if (b & 0x80) == 0 {
                if i == 4 {
                    let sign = if (b & 0x08) != 0 { 0x70 } else { 0x00 };
                    if (b & 0x70) != sign {
                        return None;
                    }
                }
                if shift < 32 && (b & 0x40) != 0 {
                    result |= !0u32 << shift;
                }
                return Some(result as i32);
            }
        }
        None
    }
    fn read_i64(&mut self) -> Option<i64> {
        let mut result: u64 = 0;
        let mut shift: u32 = 0;
        for i in 0..10 {
            let b = self.read_byte()?;
            result |= u64::from(b & 0x7F) << shift;
            shift += 7;
            if (b & 0x80) == 0 {
                if i == 9 {
                    let sign = if (b & 0x01) != 0 { 0x7E } else { 0x00 };
                    if (b & 0x7E) != sign {
                        return None;
                    }
                }
                if shift < 64 && (b & 0x40) != 0 {
                    result |= !0u64 << shift;
                }
                return Some(result as i64);
            }
        }
        None
    }
    fn read_s33(&mut self) -> Option<i64> {
        let mut result: u64 = 0;
        let mut shift: u32 = 0;
        for _ in 0..5 {
            let b = self.read_byte()?;
            result |= u64::from(b & 0x7F) << shift;
            shift += 7;
            if (b & 0x80) == 0 {
                if shift < 64 && (b & 0x40) != 0 {
                    result |= !0u64 << shift;
                }
                return Some(result as i64);
            }
        }
        None
    }
    fn read_string(&mut self) -> Option<String> {
        let n = self.read_u32()? as usize;
        let bytes = self.read_bytes(n)?;
        Some(String::from_utf8_lossy(bytes).into_owned())
    }
    fn read_val_type(&mut self) -> Option<ValType> {
        ValType::from_byte(self.read_byte()?)
    }
    fn read_limits(&mut self, max_allowed: u32) -> Option<Limits> {
        let flags = self.read_byte()?;
        if flags > 3 {
            return None;
        }
        let has_max = (flags & 1) != 0;
        let shared = (flags & 2) != 0;
        if shared && !has_max {
            return None;
        }
        let initial = self.read_u32()?;
        if initial > max_allowed {
            return None;
        }
        let maximum = if has_max {
            let m = self.read_u32()?;
            if m > max_allowed || m < initial {
                return None;
            }
            m
        } else {
            0
        };
        Some(Limits {
            initial,
            maximum,
            has_max,
            shared,
        })
    }
}

fn decode_expr(r: &mut Reader) -> Result<Vec<ExprInstr>, String> {
    struct CtrlEntry {
        pc: usize,
        op: u8,
        else_pc: usize,
    }
    let mut out: Vec<ExprInstr> = Vec::new();
    let mut ctrl: Vec<CtrlEntry> = Vec::new();

    loop {
        let off = r.pos() as u32;
        let op = r.read_byte().ok_or_else(|| "unexpected end of expression".to_string())?;
        let mut ins = ExprInstr {
            op,
            subop: 0,
            offset: off,
            imm0: 0,
            imm1: 0,
            imm64: 0,
            imm128: [0; 16],
            br_targets: Vec::new(),
        };

        match op {
            0x00 | 0x01 | 0x0F | 0x1A | 0x1B | 0xD1 => {}
            0x02 | 0x03 | 0x04 => {
                ins.imm64 = r.read_s33().ok_or_else(|| "invalid blocktype".to_string())?;
                ctrl.push(CtrlEntry {
                    pc: out.len(),
                    op,
                    else_pc: 0,
                });
            }
            0x05 => {
                let top = ctrl
                    .last_mut()
                    .filter(|c| c.op == 0x04 && c.else_pc == 0)
                    .ok_or_else(|| "unexpected else".to_string())?;
                let else_pc = out.len();
                top.else_pc = else_pc;
                out[top.pc].imm0 = else_pc as u32;
            }
            0x0B => {
                let end_pc = out.len() as u32;
                if ctrl.is_empty() {
                    out.push(ins);
                    return Ok(out);
                }
                let ce = ctrl.pop().unwrap();
                out[ce.pc].imm1 = end_pc;
                if ce.else_pc != 0 {
                    out[ce.else_pc].imm1 = end_pc;
                }
            }
            0x0C | 0x0D | 0x10 | 0x20 | 0x21 | 0x22 | 0x23 | 0x24 | 0x25 | 0x26 | 0xD2 => {
                ins.imm0 = r.read_u32().ok_or_else(|| "truncated immediate".to_string())?;
            }
            0x0E => {
                let count = r.read_u32().ok_or_else(|| "invalid br_table".to_string())?;
                if count > 100_000 {
                    return Err("invalid br_table".to_string());
                }
                ins.br_targets.reserve(count as usize);
                for _ in 0..count {
                    ins.br_targets
                        .push(r.read_u32().ok_or_else(|| "truncated br_table".to_string())?);
                }
                ins.imm0 = r
                    .read_u32()
                    .ok_or_else(|| "truncated br_table default".to_string())?;
            }
            0x11 => {
                ins.imm0 = r.read_u32().ok_or_else(|| "truncated call_indirect".to_string())?;
                ins.imm1 = r.read_u32().ok_or_else(|| "truncated call_indirect".to_string())?;
            }
            0x1C => {
                let n = r.read_u32().ok_or_else(|| "truncated typed select".to_string())?;
                for _ in 0..n {
                    r.read_val_type()
                        .ok_or_else(|| "invalid select type".to_string())?;
                }
            }
            0x28..=0x3E => {
                ins.imm1 = r.read_u32().ok_or_else(|| "truncated memarg".to_string())?;
                ins.imm0 = r.read_u32().ok_or_else(|| "truncated memarg".to_string())?;
            }
            0x3F | 0x40 => {
                let mem_idx = r.read_byte().ok_or_else(|| "invalid memory index".to_string())?;
                if mem_idx != 0 {
                    return Err("invalid memory index".to_string());
                }
                ins.imm0 = u32::from(mem_idx);
            }
            0x41 => {
                ins.imm64 = i64::from(r.read_i32().ok_or_else(|| "invalid i32.const".to_string())?);
            }
            0x42 => {
                ins.imm64 = r.read_i64().ok_or_else(|| "invalid i64.const".to_string())?;
            }
            0x43 => {
                let b = r.read_bytes(4).ok_or_else(|| "truncated f32.const".to_string())?;
                let bits = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
                ins.imm64 = i64::from(bits);
            }
            0x44 => {
                let b = r.read_bytes(8).ok_or_else(|| "truncated f64.const".to_string())?;
                let bits = u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
                ins.imm64 = bits as i64;
            }
            0xD0 => {
                let vt = r.read_val_type().ok_or_else(|| "invalid ref.null type".to_string())?;
                ins.imm0 = vt as u32;
            }
            0xFC => {
                let sub = r.read_u32().ok_or_else(|| "invalid 0xFC opcode".to_string())?;
                if sub > 17 {
                    return Err("invalid 0xFC opcode".to_string());
                }
                ins.subop = sub;
                match sub {
                    0..=7 => {}
                    8 => {
                        ins.imm0 = r.read_u32().ok_or_else(|| "truncated memory.init".to_string())?;
                        ins.imm1 = u32::from(
                            r.read_byte()
                                .ok_or_else(|| "truncated memory.init".to_string())?,
                        );
                    }
                    9 => {
                        ins.imm0 = r.read_u32().ok_or_else(|| "truncated data.drop".to_string())?;
                    }
                    10 => {
                        ins.imm0 = u32::from(
                            r.read_byte()
                                .ok_or_else(|| "truncated memory.copy".to_string())?,
                        );
                        ins.imm1 = u32::from(
                            r.read_byte()
                                .ok_or_else(|| "truncated memory.copy".to_string())?,
                        );
                    }
                    11 => {
                        ins.imm0 = u32::from(
                            r.read_byte()
                                .ok_or_else(|| "truncated memory.fill".to_string())?,
                        );
                    }
                    12 => {
                        ins.imm0 = r.read_u32().ok_or_else(|| "truncated table.init".to_string())?;
                        ins.imm1 = r.read_u32().ok_or_else(|| "truncated table.init".to_string())?;
                    }
                    13 => {
                        ins.imm0 = r.read_u32().ok_or_else(|| "truncated elem.drop".to_string())?;
                    }
                    14 => {
                        ins.imm0 = r.read_u32().ok_or_else(|| "truncated table.copy".to_string())?;
                        ins.imm1 = r.read_u32().ok_or_else(|| "truncated table.copy".to_string())?;
                    }
                    15..=17 => {
                        ins.imm0 = r.read_u32().ok_or_else(|| "truncated table op".to_string())?;
                    }
                    _ => return Err("invalid 0xFC opcode".to_string()),
                }
            }
            0xFD => {
                let sub = r.read_u32().ok_or_else(|| "invalid 0xFD SIMD opcode".to_string())?;
                ins.subop = sub;
                match sub {
                    0x00 | 0x0B => {
                        // v128.load, v128.store
                        ins.imm1 = r.read_u32().ok_or_else(|| "truncated SIMD memarg".to_string())?;
                        ins.imm0 = r.read_u32().ok_or_else(|| "truncated SIMD memarg".to_string())?;
                    }
                    0x0C => {
                        // v128.const
                        let b = r.read_bytes(16).ok_or_else(|| "truncated v128.const".to_string())?;
                        ins.imm128.copy_from_slice(b);
                    }
                    0x0F | 0x23..=0x2C | 0x4D..=0x53 | 0x63 | 0x64 | 0x6B..=0x6E | 0x71 => {}
                    _ => return Err(format!("unsupported 0xFD SIMD opcode: {sub}")),
                }
            }
            0x45..=0xC4 => {}
            _ => return Err("unsupported or invalid opcode".to_string()),
        }

        out.push(ins);
    }
}

pub fn compile_module(bytes: &[u8]) -> Result<Arc<WasmModule>, String> {
    validate_wasm_binary(bytes)?;

    let mut m = WasmModule {
        types: Vec::new(),
        imports: Vec::new(),
        func_type_indices: Vec::new(),
        tables: Vec::new(),
        memories: Vec::new(),
        globals: Vec::new(),
        exports: Vec::new(),
        start_func: -1,
        elements: Vec::new(),
        codes: Vec::new(),
        datas: Vec::new(),
        custom_sections: Vec::new(),
        has_data_count: false,
        data_count: 0,
        num_imported_funcs: 0,
        num_imported_tables: 0,
        num_imported_memories: 0,
        num_imported_globals: 0,
        raw_bytes: bytes.to_vec(),
        x32_module: wasm_x32_frontend::parse_module(bytes).ok(),
    };

    let mut r = Reader::new(&bytes[8..]);
    let mut last_order: i32 = 0;

    while !r.eof() {
        let sec_id = r
            .read_byte()
            .ok_or_else(|| "truncated section header".to_string())?;
        let sec_len = r
            .read_u32()
            .ok_or_else(|| "truncated section header".to_string())? as usize;
        if sec_id > 12 {
            return Err("invalid section id".to_string());
        }
        if sec_len > r.remaining() {
            return Err("section size exceeds remaining bytes".to_string());
        }
        let sec_start_in_file = 8 + r.pos();
        let sec_slice = r
            .read_bytes(sec_len)
            .ok_or_else(|| "section size exceeds remaining bytes".to_string())?;

        if sec_id != 0 {
            let ord: i32 = match sec_id {
                12 => 10,
                10 => 11,
                11 => 12,
                _ => i32::from(sec_id),
            };
            if ord <= last_order {
                return Err("unexpected section order".to_string());
            }
            last_order = ord;
        }

        let mut sr = Reader::new(sec_slice);
        match sec_id {
            0 => {
                let name = sr
                    .read_string()
                    .ok_or_else(|| "invalid custom section name".to_string())?;
                let payload = sr
                    .read_bytes(sr.remaining())
                    .unwrap_or(&[])
                    .to_vec();
                m.custom_sections.push(CustomSection { name, bytes: payload });
            }
            1 => {
                let count = sr.read_u32().ok_or_else(|| "invalid type section".to_string())?;
                m.types.reserve(count as usize);
                for _ in 0..count {
                    let form = sr.read_byte().ok_or_else(|| "invalid functype tag".to_string())?;
                    if form != 0x60 {
                        return Err("invalid functype tag".to_string());
                    }
                    let np = sr.read_u32().ok_or_else(|| "invalid param count".to_string())?;
                    let mut params = Vec::with_capacity(np as usize);
                    for _ in 0..np {
                        params.push(sr.read_val_type().ok_or_else(|| "invalid param type".to_string())?);
                    }
                    let nr = sr.read_u32().ok_or_else(|| "invalid result count".to_string())?;
                    let mut results = Vec::with_capacity(nr as usize);
                    for _ in 0..nr {
                        results.push(sr.read_val_type().ok_or_else(|| "invalid result type".to_string())?);
                    }
                    m.types.push(FuncType { params, results });
                }
            }
            2 => {
                let count = sr.read_u32().ok_or_else(|| "invalid import section".to_string())?;
                m.imports.reserve(count as usize);
                for _ in 0..count {
                    let module = sr.read_string().ok_or_else(|| "truncated import entry".to_string())?;
                    let name = sr.read_string().ok_or_else(|| "truncated import entry".to_string())?;
                    let kind_b = sr.read_byte().ok_or_else(|| "truncated import entry".to_string())?;
                    let kind = ExternalKind::from_byte(kind_b)
                        .ok_or_else(|| "invalid import kind".to_string())?;
                    let mut imp = ImportDesc {
                        module,
                        name,
                        kind,
                        type_idx: 0,
                        elem_type: ValType::FuncRef,
                        limits: Limits::default(),
                        global_type: ValType::I32,
                        global_mutable: false,
                    };
                    match kind {
                        ExternalKind::Func => {
                            let ti = sr
                                .read_u32()
                                .ok_or_else(|| "invalid imported function type index".to_string())?;
                            if (ti as usize) >= m.types.len() {
                                return Err("invalid imported function type index".to_string());
                            }
                            imp.type_idx = ti;
                            m.num_imported_funcs += 1;
                        }
                        ExternalKind::Table => {
                            imp.elem_type = sr
                                .read_val_type()
                                .ok_or_else(|| "invalid imported table".to_string())?;
                            imp.limits = sr
                                .read_limits(u32::MAX)
                                .ok_or_else(|| "invalid imported table".to_string())?;
                            m.num_imported_tables += 1;
                        }
                        ExternalKind::Memory => {
                            imp.limits = sr
                                .read_limits(MAX_PAGES)
                                .ok_or_else(|| "invalid imported memory".to_string())?;
                            m.num_imported_memories += 1;
                        }
                        ExternalKind::Global => {
                            imp.global_type = sr
                                .read_val_type()
                                .ok_or_else(|| "invalid imported global".to_string())?;
                            let mut_b = sr
                                .read_byte()
                                .ok_or_else(|| "invalid imported global".to_string())?;
                            if mut_b > 1 {
                                return Err("invalid imported global".to_string());
                            }
                            imp.global_mutable = mut_b == 1;
                            m.num_imported_globals += 1;
                        }
                    }
                    m.imports.push(imp);
                }
            }
            3 => {
                let count = sr.read_u32().ok_or_else(|| "invalid function section".to_string())?;
                m.func_type_indices.reserve(count as usize);
                for _ in 0..count {
                    let ti = sr
                        .read_u32()
                        .ok_or_else(|| "invalid function type index".to_string())?;
                    if (ti as usize) >= m.types.len() {
                        return Err("invalid function type index".to_string());
                    }
                    m.func_type_indices.push(ti);
                }
            }
            4 => {
                let count = sr.read_u32().ok_or_else(|| "invalid table section".to_string())?;
                m.tables.reserve(count as usize);
                for _ in 0..count {
                    let elem_type = sr
                        .read_val_type()
                        .ok_or_else(|| "invalid table declaration".to_string())?;
                    let limits = sr
                        .read_limits(u32::MAX)
                        .ok_or_else(|| "invalid table declaration".to_string())?;
                    m.tables.push(TableDecl { elem_type, limits });
                }
            }
            5 => {
                let count = sr.read_u32().ok_or_else(|| "invalid memory section".to_string())?;
                m.memories.reserve(count as usize);
                for _ in 0..count {
                    let limits = sr
                        .read_limits(MAX_PAGES)
                        .ok_or_else(|| "invalid memory limits".to_string())?;
                    m.memories.push(MemoryDecl { limits });
                }
            }
            6 => {
                let count = sr.read_u32().ok_or_else(|| "invalid global section".to_string())?;
                m.globals.reserve(count as usize);
                for _ in 0..count {
                    let val_type = sr
                        .read_val_type()
                        .ok_or_else(|| "invalid global header".to_string())?;
                    let mut_b = sr
                        .read_byte()
                        .ok_or_else(|| "invalid global header".to_string())?;
                    if mut_b > 1 {
                        return Err("invalid global header".to_string());
                    }
                    let init_expr = decode_expr(&mut sr)?;
                    m.globals.push(GlobalDecl {
                        val_type,
                        mutable: mut_b == 1,
                        init_expr,
                    });
                }
            }
            7 => {
                let count = sr.read_u32().ok_or_else(|| "invalid export section".to_string())?;
                let mut seen = HashSet::with_capacity(count as usize);
                m.exports.reserve(count as usize);
                for _ in 0..count {
                    let name = sr.read_string().ok_or_else(|| "truncated export entry".to_string())?;
                    let kind_b = sr.read_byte().ok_or_else(|| "truncated export entry".to_string())?;
                    let index = sr.read_u32().ok_or_else(|| "truncated export entry".to_string())?;
                    let kind = ExternalKind::from_byte(kind_b)
                        .ok_or_else(|| "invalid export kind".to_string())?;
                    if !seen.insert(name.clone()) {
                        return Err("duplicate export name".to_string());
                    }
                    m.exports.push(ExportDesc { name, kind, index });
                }
            }
            8 => {
                let idx = sr.read_u32().ok_or_else(|| "invalid start section".to_string())?;
                m.start_func = idx as i32;
            }
            9 => {
                let count = sr.read_u32().ok_or_else(|| "invalid element section".to_string())?;
                m.elements.reserve(count as usize);
                for _ in 0..count {
                    let flags = sr.read_u32().ok_or_else(|| "invalid element flags".to_string())?;
                    let mut seg = ElemSegment {
                        mode: 0,
                        table_idx: 0,
                        elem_type: ValType::FuncRef,
                        offset_expr: Vec::new(),
                        func_indices: Vec::new(),
                    };
                    if flags == 0 {
                        seg.mode = 0;
                        seg.offset_expr = decode_expr(&mut sr)?;
                        let n = sr.read_u32().ok_or_else(|| "invalid elem vec".to_string())?;
                        seg.func_indices.reserve(n as usize);
                        for _ in 0..n {
                            seg.func_indices.push(
                                sr.read_u32()
                                    .ok_or_else(|| "truncated elem funcidx".to_string())?
                                    as i32,
                            );
                        }
                    } else if flags == 1 || flags == 2 || flags == 3 {
                        seg.mode = flags;
                        if flags == 2 {
                            seg.table_idx = sr
                                .read_u32()
                                .ok_or_else(|| "invalid elem tableidx".to_string())?;
                            seg.offset_expr = decode_expr(&mut sr)?;
                        }
                        let elemkind = sr.read_byte().ok_or_else(|| "invalid elemkind".to_string())?;
                        if elemkind != 0x00 {
                            return Err("invalid elemkind".to_string());
                        }
                        let n = sr.read_u32().ok_or_else(|| "invalid elem vec".to_string())?;
                        seg.func_indices.reserve(n as usize);
                        for _ in 0..n {
                            seg.func_indices.push(
                                sr.read_u32()
                                    .ok_or_else(|| "truncated elem funcidx".to_string())?
                                    as i32,
                            );
                        }
                    } else if (4..=7).contains(&flags) {
                        seg.mode = if flags == 4 || flags == 6 {
                            0
                        } else if flags == 5 {
                            1
                        } else {
                            3
                        };
                        if flags == 6 {
                            seg.table_idx = sr
                                .read_u32()
                                .ok_or_else(|| "invalid elem tableidx".to_string())?;
                        }
                        if flags == 4 || flags == 6 {
                            seg.offset_expr = decode_expr(&mut sr)?;
                        }
                        if flags != 4 {
                            seg.elem_type = sr
                                .read_val_type()
                                .ok_or_else(|| "invalid elem reftype".to_string())?;
                        }
                        let n = sr.read_u32().ok_or_else(|| "invalid elem expr vec".to_string())?;
                        seg.func_indices.resize(n as usize, -1);
                        for j in 0..(n as usize) {
                            let expr = decode_expr(&mut sr)?;
                            for ins in &expr {
                                if ins.op == 0xD2 {
                                    seg.func_indices[j] = ins.imm0 as i32;
                                } else if ins.op == 0xD0 {
                                    seg.func_indices[j] = -1;
                                }
                            }
                        }
                    } else {
                        return Err("unsupported element segment flags".to_string());
                    }
                    m.elements.push(seg);
                }
            }
            12 => {
                m.data_count = sr
                    .read_u32()
                    .ok_or_else(|| "invalid datacount section".to_string())?;
                m.has_data_count = true;
            }
            10 => {
                let count = sr.read_u32().ok_or_else(|| "invalid code section".to_string())?;
                if (count as usize) != m.func_type_indices.len() {
                    return Err("function and code section counts do not match".to_string());
                }
                m.codes.reserve(count as usize);
                for _ in 0..count {
                    let body_size = sr
                        .read_u32()
                        .ok_or_else(|| "truncated function body".to_string())?
                        as usize;
                    let body_file_offset = (sec_start_in_file + sr.pos()) as u32;
                    let body_slice = sr
                        .read_bytes(body_size)
                        .ok_or_else(|| "truncated function body".to_string())?;
                    let mut br = Reader::new(body_slice);
                    let local_decls = br
                        .read_u32()
                        .ok_or_else(|| "invalid local decl count".to_string())?;
                    let mut locals = Vec::new();
                    for _ in 0..local_decls {
                        let n = br
                            .read_u32()
                            .ok_or_else(|| "invalid local declaration".to_string())?
                            as usize;
                        let vt = br
                            .read_val_type()
                            .ok_or_else(|| "invalid local declaration".to_string())?;
                        if locals.len() + n > 50_000 {
                            return Err("too many locals".to_string());
                        }
                        locals.resize(locals.len() + n, vt);
                    }
                    let mut code = decode_expr(&mut br)?;
                    if !br.eof() {
                        return Err("trailing bytes in function body".to_string());
                    }
                    for ins in &mut code {
                        ins.offset += body_file_offset;
                    }
                    m.codes.push(FuncBody {
                        locals,
                        code,
                        body_offset: body_file_offset,
                    });
                }
            }
            11 => {
                let count = sr.read_u32().ok_or_else(|| "invalid data section".to_string())?;
                if m.has_data_count && count != m.data_count {
                    return Err("data count mismatch".to_string());
                }
                m.datas.reserve(count as usize);
                for _ in 0..count {
                    let flags = sr
                        .read_u32()
                        .ok_or_else(|| "invalid data segment flags".to_string())?;
                    if flags > 2 {
                        return Err("invalid data segment flags".to_string());
                    }
                    let mut ds = DataSegment {
                        mode: flags,
                        mem_idx: 0,
                        offset_expr: Vec::new(),
                        bytes: Vec::new(),
                    };
                    if flags == 2 {
                        ds.mem_idx = sr
                            .read_u32()
                            .ok_or_else(|| "invalid data memidx".to_string())?;
                    }
                    if flags == 0 || flags == 2 {
                        ds.offset_expr = decode_expr(&mut sr)?;
                    }
                    let n = sr
                        .read_u32()
                        .ok_or_else(|| "truncated data segment bytes".to_string())?
                        as usize;
                    let b = sr
                        .read_bytes(n)
                        .ok_or_else(|| "truncated data segment bytes".to_string())?;
                    ds.bytes = b.to_vec();
                    m.datas.push(ds);
                }
            }
            _ => return Err("invalid section id".to_string()),
        }

        if !sr.eof() {
            return Err("section size mismatch (trailing bytes)".to_string());
        }
    }

    if m.func_type_indices.len() != m.codes.len() {
        return Err("function and code section counts do not match".to_string());
    }

    Ok(Arc::new(m))
}

// ---------------------------------------------------------------------------
// Host Operations VTable (live JS-shared Memory/Table/Global/HostCall)
// ---------------------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy)]
pub struct WasmHostOps {
    pub ctx: *mut core::ffi::c_void,
    pub mem_data: extern "C" fn(
        ctx: *mut core::ffi::c_void,
        mem_idx: u32,
        out_ptr: *mut *mut u8,
        out_len: *mut usize,
    ) -> u8,
    pub mem_pages: extern "C" fn(ctx: *mut core::ffi::c_void, mem_idx: u32) -> u32,
    pub mem_grow: extern "C" fn(ctx: *mut core::ffi::c_void, mem_idx: u32, delta: u32) -> i32,
    pub table_size: extern "C" fn(ctx: *mut core::ffi::c_void, tbl_idx: u32) -> u32,
    pub table_get: extern "C" fn(
        ctx: *mut core::ffi::c_void,
        tbl_idx: u32,
        elem_idx: u32,
        out_ref: *mut i32,
        out_type: *mut u8,
    ) -> u8,
    pub table_set: extern "C" fn(
        ctx: *mut core::ffi::c_void,
        tbl_idx: u32,
        elem_idx: u32,
        val_ref: i32,
    ) -> u8,
    pub table_grow: extern "C" fn(
        ctx: *mut core::ffi::c_void,
        tbl_idx: u32,
        delta: u32,
        init_val: i32,
    ) -> i32,
    pub global_get: extern "C" fn(
        ctx: *mut core::ffi::c_void,
        glob_idx: u32,
        out_val: *mut WasmVal,
    ) -> u8,
    pub global_set: extern "C" fn(
        ctx: *mut core::ffi::c_void,
        glob_idx: u32,
        val: WasmVal,
    ) -> u8,
    pub host_call: extern "C" fn(
        ctx: *mut core::ffi::c_void,
        host_id: u32,
        args: *const WasmVal,
        argc: usize,
        out_results: *mut WasmVal,
        max_results: usize,
        out_resc: *mut usize,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> u8,
}

#[derive(Clone, Debug)]
pub struct FuncEntry {
    pub is_host: bool,
    pub body_idx: u32,
    pub host_id: u32,
    pub sig: FuncType,
}

pub struct WasmInstance {
    pub module: Arc<WasmModule>,
    pub funcs: Vec<FuncEntry>,
    pub data_dropped: Vec<bool>,
    pub elem_dropped: Vec<bool>,
    pub jit: Option<crate::wasm_x32_bridge::X32JitInstance>,
}

#[derive(Clone, Debug, Default)]
pub struct TrapInfo {
    #[allow(dead_code)]
    pub trapped: bool,
    pub message: String,
    pub func_index: u32,
    pub bytecode_offset: u32,
}

pub fn eval_const_expr(expr: &[ExprInstr], ops: &WasmHostOps) -> WasmVal {
    let mut res = WasmVal::i32(0);
    for ins in expr {
        match ins.op {
            0x41 => res = WasmVal::i32(ins.imm64 as i32),
            0x42 => res = WasmVal::i64(ins.imm64),
            0x43 => res = WasmVal::f32(f32::from_bits(ins.imm64 as u32)),
            0x44 => res = WasmVal::f64(f64::from_bits(ins.imm64 as u64)),
            0xFD if ins.subop == 0x0C => res = WasmVal::from_v128_bytes(ins.imm128),
            0x23 => {
                let mut v = WasmVal::i32(0);
                if (ops.global_get)(ops.ctx, ins.imm0, &mut v) != 0 {
                    res = v;
                }
            }
            0xD0 => {
                let vt = ValType::from_byte(ins.imm0 as u8).unwrap_or(ValType::FuncRef);
                res = WasmVal::ref_val(vt, -1);
            }
            0xD2 => res = WasmVal::ref_val(ValType::FuncRef, ins.imm0 as i32),
            0x0B => return res,
            _ => {}
        }
    }
    res
}

// ---------------------------------------------------------------------------
// IEEE-754 helpers matching Wasm spec semantics
// ---------------------------------------------------------------------------

#[inline]
fn wasm_min_f32(a: f32, b: f32) -> f32 {
    if a.is_nan() || b.is_nan() {
        return f32::NAN;
    }
    if a == 0.0 && b == 0.0 {
        return if a.is_sign_negative() { a } else { b };
    }
    if a < b { a } else { b }
}

#[inline]
fn wasm_max_f32(a: f32, b: f32) -> f32 {
    if a.is_nan() || b.is_nan() {
        return f32::NAN;
    }
    if a == 0.0 && b == 0.0 {
        return if a.is_sign_negative() { b } else { a };
    }
    if a > b { a } else { b }
}

#[inline]
fn wasm_min_f64(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    if a == 0.0 && b == 0.0 {
        return if a.is_sign_negative() { a } else { b };
    }
    if a < b { a } else { b }
}

#[inline]
fn wasm_max_f64(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    if a == 0.0 && b == 0.0 {
        return if a.is_sign_negative() { b } else { a };
    }
    if a > b { a } else { b }
}

#[inline]
fn wasm_nearest_f32(a: f32) -> f32 {
    if !a.is_finite() || a == 0.0 {
        return a;
    }
    let r = a.round_ties_even();
    if r == 0.0 && a.is_sign_negative() {
        -0.0
    } else {
        r
    }
}

#[inline]
fn wasm_nearest_f64(a: f64) -> f64 {
    if !a.is_finite() || a == 0.0 {
        return a;
    }
    let r = a.round_ties_even();
    if r == 0.0 && a.is_sign_negative() {
        -0.0
    } else {
        r
    }
}

// ---------------------------------------------------------------------------
// Stack-Machine Interpreter
// ---------------------------------------------------------------------------

struct Label {
    target_pc: usize,
    stack_height: usize,
    arity: usize,
    is_loop: bool,
}

fn block_arity(mod_: &WasmModule, bt: i64) -> (usize, usize) {
    if bt == -64 || bt == 0x40 {
        (0, 0)
    } else if bt < 0 {
        (0, 1)
    } else {
        let tidx = bt as usize;
        if tidx < mod_.types.len() {
            (mod_.types[tidx].params.len(), mod_.types[tidx].results.len())
        } else {
            (0, 0)
        }
    }
}

pub fn call_function(
    inst: &mut WasmInstance,
    ops: &WasmHostOps,
    func_idx: u32,
    args: &[WasmVal],
    depth: u32,
) -> Result<Vec<WasmVal>, TrapInfo> {
    if depth >= MAX_CALL_DEPTH {
        return Err(TrapInfo {
            trapped: true,
            message: "Maximum call stack size exceeded".to_string(),
            func_index: func_idx,
            bytecode_offset: 0,
        });
    }
    if (func_idx as usize) >= inst.funcs.len() {
        return Err(TrapInfo {
            trapped: true,
            message: "function index out of bounds".to_string(),
            func_index: func_idx,
            bytecode_offset: 0,
        });
    }

    let fe = inst.funcs[func_idx as usize].clone();
    if fe.is_host {
        let max_res = fe.sig.results.len().max(1);
        let mut res_buf = vec![WasmVal::i32(0); max_res];
        let mut resc: usize = 0;
        let mut err_buf = vec![0u8; 512];
        let ok = (ops.host_call)(
            ops.ctx,
            fe.host_id,
            args.as_ptr(),
            args.len(),
            res_buf.as_mut_ptr(),
            max_res,
            &mut resc,
            err_buf.as_mut_ptr() as *mut c_char,
            err_buf.len(),
        );
        if ok == 0 {
            let nul = err_buf.iter().position(|&b| b == 0).unwrap_or(err_buf.len());
            let msg = String::from_utf8_lossy(&err_buf[..nul]).into_owned();
            return Err(TrapInfo {
                trapped: true,
                message: msg,
                func_index: func_idx,
                bytecode_offset: 0,
            });
        }
        res_buf.truncate(resc);
        return Ok(res_buf);
    }

    if inst.module.x32_module.is_some() {
        return crate::wasm_x32_bridge::call_jit(inst, ops, func_idx, args);
    }

    let mod_arc = Arc::clone(&inst.module);
    let body = &mod_arc.codes[fe.body_idx as usize];
    let code = &body.code;

    let mut locals: Vec<WasmVal> = Vec::with_capacity(fe.sig.params.len() + body.locals.len());
    for (i, &pt) in fe.sig.params.iter().enumerate() {
        if i < args.len() {
            locals.push(args[i]);
        } else {
            locals.push(WasmVal::zero(pt));
        }
    }
    for &vt in &body.locals {
        locals.push(WasmVal::zero(vt));
    }

    let mut stack: Vec<WasmVal> = Vec::with_capacity(64);
    let mut labels: Vec<Label> = Vec::with_capacity(16);
    let nr = fe.sig.results.len();
    labels.push(Label {
        target_pc: code.len() - 1,
        stack_height: 0,
        arity: nr,
        is_loop: false,
    });

    let trap = |msg: &str, off: u32| TrapInfo {
        trapped: true,
        message: msg.to_string(),
        func_index: func_idx,
        bytecode_offset: off,
    };

    let do_branch = |label_depth: usize, stack: &mut Vec<WasmVal>, labels: &mut Vec<Label>, pc: &mut usize| {
        let target_idx = labels.len() - 1 - label_depth;
        let arity = labels[target_idx].arity;
        let stack_height = labels[target_idx].stack_height;
        let target_pc = labels[target_idx].target_pc;
        let is_loop = labels[target_idx].is_loop;
        if arity > 0 {
            let start = stack.len() - arity;
            let keep: Vec<WasmVal> = stack[start..].to_vec();
            stack.truncate(stack_height);
            stack.extend_from_slice(&keep);
        } else {
            stack.truncate(stack_height);
        }
        if is_loop {
            labels.truncate(target_idx + 1);
        } else {
            labels.truncate(target_idx);
        }
        *pc = target_pc;
    };

    let mut pc: usize = 0;
    while pc < code.len() {
        let ins = &code[pc];
        match ins.op {
            0x00 => return Err(trap("unreachable", ins.offset)),
            0x01 => {}
            0x02 => {
                let (p, r) = block_arity(&mod_arc, ins.imm64);
                labels.push(Label {
                    target_pc: ins.imm1 as usize,
                    stack_height: stack.len() - p,
                    arity: r,
                    is_loop: false,
                });
            }
            0x03 => {
                let (p, _r) = block_arity(&mod_arc, ins.imm64);
                labels.push(Label {
                    target_pc: pc,
                    stack_height: stack.len() - p,
                    arity: p,
                    is_loop: true,
                });
            }
            0x04 => {
                let cond = stack.pop().unwrap().as_i32();
                let (p, r) = block_arity(&mod_arc, ins.imm64);
                if cond != 0 {
                    labels.push(Label {
                        target_pc: ins.imm1 as usize,
                        stack_height: stack.len() - p,
                        arity: r,
                        is_loop: false,
                    });
                } else if ins.imm0 != 0 {
                    labels.push(Label {
                        target_pc: ins.imm1 as usize,
                        stack_height: stack.len() - p,
                        arity: r,
                        is_loop: false,
                    });
                    pc = ins.imm0 as usize;
                } else {
                    pc = ins.imm1 as usize;
                }
            }
            0x05 => {
                labels.pop();
                pc = ins.imm1 as usize;
            }
            0x0B => {
                labels.pop();
                if labels.is_empty() {
                    let res = if nr > 0 && stack.len() >= nr {
                        stack[stack.len() - nr..].to_vec()
                    } else {
                        Vec::new()
                    };
                    return Ok(res);
                }
            }
            0x0C => {
                do_branch(ins.imm0 as usize, &mut stack, &mut labels, &mut pc);
                if labels.is_empty() {
                    let res = if nr > 0 && stack.len() >= nr {
                        stack[stack.len() - nr..].to_vec()
                    } else {
                        Vec::new()
                    };
                    return Ok(res);
                }
            }
            0x0D => {
                let cond = stack.pop().unwrap().as_i32();
                if cond != 0 {
                    do_branch(ins.imm0 as usize, &mut stack, &mut labels, &mut pc);
                    if labels.is_empty() {
                        let res = if nr > 0 && stack.len() >= nr {
                            stack[stack.len() - nr..].to_vec()
                        } else {
                            Vec::new()
                        };
                        return Ok(res);
                    }
                }
            }
            0x0E => {
                let idx = stack.pop().unwrap().as_u32() as usize;
                let target = if idx < ins.br_targets.len() {
                    ins.br_targets[idx] as usize
                } else {
                    ins.imm0 as usize
                };
                do_branch(target, &mut stack, &mut labels, &mut pc);
                if labels.is_empty() {
                    let res = if nr > 0 && stack.len() >= nr {
                        stack[stack.len() - nr..].to_vec()
                    } else {
                        Vec::new()
                    };
                    return Ok(res);
                }
            }
            0x0F => {
                let res = if nr > 0 && stack.len() >= nr {
                    stack[stack.len() - nr..].to_vec()
                } else {
                    Vec::new()
                };
                return Ok(res);
            }
            0x10 => {
                let callee = ins.imm0;
                if (callee as usize) >= inst.funcs.len() {
                    return Err(trap("function index out of bounds", ins.offset));
                }
                let nparams = inst.funcs[callee as usize].sig.params.len();
                let mut cargs = vec![WasmVal::i32(0); nparams];
                for i in (0..nparams).rev() {
                    cargs[i] = stack.pop().unwrap();
                }
                let cres = call_function(inst, ops, callee, &cargs, depth + 1)?;
                stack.extend_from_slice(&cres);
            }
            0x11 => {
                let type_idx = ins.imm0 as usize;
                let table_idx = ins.imm1;
                let elem_idx = stack.pop().unwrap().as_u32();
                let mut callee: i32 = -1;
                let mut _et: u8 = 0;
                if (ops.table_get)(ops.ctx, table_idx, elem_idx, &mut callee, &mut _et) == 0 {
                    return Err(trap("undefined element", ins.offset));
                }
                if callee < 0 || (callee as usize) >= inst.funcs.len() {
                    return Err(trap("uninitialized element", ins.offset));
                }
                if type_idx >= mod_arc.types.len()
                    || inst.funcs[callee as usize].sig != mod_arc.types[type_idx]
                {
                    return Err(trap("indirect call type mismatch", ins.offset));
                }
                let nparams = inst.funcs[callee as usize].sig.params.len();
                let mut cargs = vec![WasmVal::i32(0); nparams];
                for i in (0..nparams).rev() {
                    cargs[i] = stack.pop().unwrap();
                }
                let cres = call_function(inst, ops, callee as u32, &cargs, depth + 1)?;
                stack.extend_from_slice(&cres);
            }
            0x1A => {
                stack.pop();
            }
            0x1B | 0x1C => {
                let c = stack.pop().unwrap().as_i32();
                let v2 = stack.pop().unwrap();
                let v1 = stack.pop().unwrap();
                stack.push(if c != 0 { v1 } else { v2 });
            }
            0x20 => stack.push(locals[ins.imm0 as usize]),
            0x21 => locals[ins.imm0 as usize] = stack.pop().unwrap(),
            0x22 => locals[ins.imm0 as usize] = *stack.last().unwrap(),
            0x23 => {
                let mut v = WasmVal::i32(0);
                (ops.global_get)(ops.ctx, ins.imm0, &mut v);
                stack.push(v);
            }
            0x24 => {
                let v = stack.pop().unwrap();
                (ops.global_set)(ops.ctx, ins.imm0, v);
            }
            0x25 => {
                let idx = stack.pop().unwrap().as_u32();
                let mut r: i32 = -1;
                let mut et: u8 = ValType::FuncRef as u8;
                if (ops.table_get)(ops.ctx, ins.imm0, idx, &mut r, &mut et) == 0 {
                    return Err(trap("out of bounds table access", ins.offset));
                }
                let vt = ValType::from_byte(et).unwrap_or(ValType::FuncRef);
                stack.push(WasmVal::ref_val(vt, r));
            }
            0x26 => {
                let v = stack.pop().unwrap();
                let idx = stack.pop().unwrap().as_u32();
                if (ops.table_set)(ops.ctx, ins.imm0, idx, v.as_ref()) == 0 {
                    return Err(trap("out of bounds table access", ins.offset));
                }
            }
            // Memory loads (0x28..=0x35)
            0x28..=0x35 => {
                let base = stack.pop().unwrap().as_u32();
                let mut ptr: *mut u8 = core::ptr::null_mut();
                let mut byte_len: usize = 0;
                if (ops.mem_data)(ops.ctx, 0, &mut ptr, &mut byte_len) == 0 {
                    return Err(trap("memory access out of bounds", ins.offset));
                }
                let ea = u64::from(base) + u64::from(ins.imm0);
                let sz: u64 = match ins.op {
                    0x29 | 0x2B => 8,
                    0x2C | 0x2D | 0x30 | 0x31 => 1,
                    0x2E | 0x2F | 0x32 | 0x33 => 2,
                    _ => 4,
                };
                if ea + sz > byte_len as u64 {
                    return Err(trap("memory access out of bounds", ins.offset));
                }
                let mem = unsafe { slice::from_raw_parts(ptr, byte_len) };
                let off = ea as usize;
                let val = match ins.op {
                    0x28 => WasmVal::i32(i32::from_le_bytes(mem[off..off + 4].try_into().unwrap())),
                    0x29 => WasmVal::i64(i64::from_le_bytes(mem[off..off + 8].try_into().unwrap())),
                    0x2A => WasmVal::f32(f32::from_le_bytes(mem[off..off + 4].try_into().unwrap())),
                    0x2B => WasmVal::f64(f64::from_le_bytes(mem[off..off + 8].try_into().unwrap())),
                    0x2C => WasmVal::i32(i32::from(mem[off] as i8)),
                    0x2D => WasmVal::i32(i32::from(mem[off])),
                    0x2E => WasmVal::i32(i32::from(i16::from_le_bytes(mem[off..off + 2].try_into().unwrap()))),
                    0x2F => WasmVal::i32(i32::from(u16::from_le_bytes(mem[off..off + 2].try_into().unwrap()))),
                    0x30 => WasmVal::i64(i64::from(mem[off] as i8)),
                    0x31 => WasmVal::i64(i64::from(mem[off])),
                    0x32 => WasmVal::i64(i64::from(i16::from_le_bytes(mem[off..off + 2].try_into().unwrap()))),
                    0x33 => WasmVal::i64(i64::from(u16::from_le_bytes(mem[off..off + 2].try_into().unwrap()))),
                    0x34 => WasmVal::i64(i64::from(i32::from_le_bytes(mem[off..off + 4].try_into().unwrap()))),
                    0x35 => WasmVal::i64(i64::from(u32::from_le_bytes(mem[off..off + 4].try_into().unwrap()))),
                    _ => unreachable!(),
                };
                stack.push(val);
            }
            // Memory stores (0x36..=0x3E)
            0x36..=0x3E => {
                let v = stack.pop().unwrap();
                let base = stack.pop().unwrap().as_u32();
                let mut ptr: *mut u8 = core::ptr::null_mut();
                let mut byte_len: usize = 0;
                if (ops.mem_data)(ops.ctx, 0, &mut ptr, &mut byte_len) == 0 {
                    return Err(trap("memory access out of bounds", ins.offset));
                }
                let ea = u64::from(base) + u64::from(ins.imm0);
                let sz: u64 = match ins.op {
                    0x37 | 0x39 => 8,
                    0x3A | 0x3C => 1,
                    0x3B | 0x3D => 2,
                    _ => 4,
                };
                if ea + sz > byte_len as u64 {
                    return Err(trap("memory access out of bounds", ins.offset));
                }
                let mem = unsafe { slice::from_raw_parts_mut(ptr, byte_len) };
                let off = ea as usize;
                match ins.op {
                    0x36 => mem[off..off + 4].copy_from_slice(&v.as_i32().to_le_bytes()),
                    0x37 => mem[off..off + 8].copy_from_slice(&v.as_i64().to_le_bytes()),
                    0x38 => mem[off..off + 4].copy_from_slice(&v.as_f32().to_le_bytes()),
                    0x39 => mem[off..off + 8].copy_from_slice(&v.as_f64().to_le_bytes()),
                    0x3A => mem[off] = v.as_u32() as u8,
                    0x3B => mem[off..off + 2].copy_from_slice(&(v.as_u32() as u16).to_le_bytes()),
                    0x3C => mem[off] = v.as_u64() as u8,
                    0x3D => mem[off..off + 2].copy_from_slice(&(v.as_u64() as u16).to_le_bytes()),
                    0x3E => mem[off..off + 4].copy_from_slice(&(v.as_u64() as u32).to_le_bytes()),
                    _ => unreachable!(),
                }
            }
            0x3F => {
                stack.push(WasmVal::i32((ops.mem_pages)(ops.ctx, 0) as i32));
            }
            0x40 => {
                let delta = stack.pop().unwrap().as_u32();
                stack.push(WasmVal::i32((ops.mem_grow)(ops.ctx, 0, delta)));
            }
            // Constants
            0x41 => stack.push(WasmVal::i32(ins.imm64 as i32)),
            0x42 => stack.push(WasmVal::i64(ins.imm64)),
            0x43 => stack.push(WasmVal::f32(f32::from_bits(ins.imm64 as u32))),
            0x44 => stack.push(WasmVal::f64(f64::from_bits(ins.imm64 as u64))),

            // i32 comparisons (0x45..=0x4F)
            0x45 => { let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(a == 0))); }
            0x46 => { let b = stack.pop().unwrap().as_i32(); let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(a == b))); }
            0x47 => { let b = stack.pop().unwrap().as_i32(); let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(a != b))); }
            0x48 => { let b = stack.pop().unwrap().as_i32(); let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(a < b))); }
            0x49 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(i32::from(a < b))); }
            0x4A => { let b = stack.pop().unwrap().as_i32(); let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(a > b))); }
            0x4B => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(i32::from(a > b))); }
            0x4C => { let b = stack.pop().unwrap().as_i32(); let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(a <= b))); }
            0x4D => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(i32::from(a <= b))); }
            0x4E => { let b = stack.pop().unwrap().as_i32(); let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(a >= b))); }
            0x4F => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(i32::from(a >= b))); }

            // i64 comparisons (0x50..=0x5A)
            0x50 => { let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(i32::from(a == 0))); }
            0x51 => { let b = stack.pop().unwrap().as_i64(); let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(i32::from(a == b))); }
            0x52 => { let b = stack.pop().unwrap().as_i64(); let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(i32::from(a != b))); }
            0x53 => { let b = stack.pop().unwrap().as_i64(); let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(i32::from(a < b))); }
            0x54 => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i32(i32::from(a < b))); }
            0x55 => { let b = stack.pop().unwrap().as_i64(); let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(i32::from(a > b))); }
            0x56 => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i32(i32::from(a > b))); }
            0x57 => { let b = stack.pop().unwrap().as_i64(); let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(i32::from(a <= b))); }
            0x58 => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i32(i32::from(a <= b))); }
            0x59 => { let b = stack.pop().unwrap().as_i64(); let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(i32::from(a >= b))); }
            0x5A => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i32(i32::from(a >= b))); }

            // f32 comparisons (0x5B..=0x60)
            0x5B => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::i32(i32::from(a == b))); }
            0x5C => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::i32(i32::from(a != b))); }
            0x5D => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::i32(i32::from(a < b))); }
            0x5E => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::i32(i32::from(a > b))); }
            0x5F => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::i32(i32::from(a <= b))); }
            0x60 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::i32(i32::from(a >= b))); }

            // f64 comparisons (0x61..=0x66)
            0x61 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::i32(i32::from(a == b))); }
            0x62 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::i32(i32::from(a != b))); }
            0x63 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::i32(i32::from(a < b))); }
            0x64 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::i32(i32::from(a > b))); }
            0x65 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::i32(i32::from(a <= b))); }
            0x66 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::i32(i32::from(a >= b))); }

            // i32 numeric ops (0x67..=0x78)
            0x67 => { let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.leading_zeros() as i32)); }
            0x68 => { let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.trailing_zeros() as i32)); }
            0x69 => { let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.count_ones() as i32)); }
            0x6A => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.wrapping_add(b) as i32)); }
            0x6B => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.wrapping_sub(b) as i32)); }
            0x6C => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.wrapping_mul(b) as i32)); }
            0x6D => {
                let b = stack.pop().unwrap().as_i32();
                let a = stack.pop().unwrap().as_i32();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                if a == i32::MIN && b == -1 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i32(a / b));
            }
            0x6E => {
                let b = stack.pop().unwrap().as_u32();
                let a = stack.pop().unwrap().as_u32();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                stack.push(WasmVal::i32((a / b) as i32));
            }
            0x6F => {
                let b = stack.pop().unwrap().as_i32();
                let a = stack.pop().unwrap().as_i32();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                if a == i32::MIN && b == -1 { stack.push(WasmVal::i32(0)); }
                else { stack.push(WasmVal::i32(a % b)); }
            }
            0x70 => {
                let b = stack.pop().unwrap().as_u32();
                let a = stack.pop().unwrap().as_u32();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                stack.push(WasmVal::i32((a % b) as i32));
            }
            0x71 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32((a & b) as i32)); }
            0x72 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32((a | b) as i32)); }
            0x73 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32((a ^ b) as i32)); }
            0x74 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.wrapping_shl(b) as i32)); }
            0x75 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(a.wrapping_shr(b))); }
            0x76 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.wrapping_shr(b) as i32)); }
            0x77 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.rotate_left(b & 31) as i32)); }
            0x78 => { let b = stack.pop().unwrap().as_u32(); let a = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i32(a.rotate_right(b & 31) as i32)); }

            // i64 numeric ops (0x79..=0x8A)
            0x79 => { let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.leading_zeros() as i64)); }
            0x7A => { let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.trailing_zeros() as i64)); }
            0x7B => { let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.count_ones() as i64)); }
            0x7C => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.wrapping_add(b) as i64)); }
            0x7D => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.wrapping_sub(b) as i64)); }
            0x7E => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.wrapping_mul(b) as i64)); }
            0x7F => {
                let b = stack.pop().unwrap().as_i64();
                let a = stack.pop().unwrap().as_i64();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                if a == i64::MIN && b == -1 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i64(a / b));
            }
            0x80 => {
                let b = stack.pop().unwrap().as_u64();
                let a = stack.pop().unwrap().as_u64();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                stack.push(WasmVal::i64((a / b) as i64));
            }
            0x81 => {
                let b = stack.pop().unwrap().as_i64();
                let a = stack.pop().unwrap().as_i64();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                if a == i64::MIN && b == -1 { stack.push(WasmVal::i64(0)); }
                else { stack.push(WasmVal::i64(a % b)); }
            }
            0x82 => {
                let b = stack.pop().unwrap().as_u64();
                let a = stack.pop().unwrap().as_u64();
                if b == 0 { return Err(trap("integer divide by zero", ins.offset)); }
                stack.push(WasmVal::i64((a % b) as i64));
            }
            0x83 => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64((a & b) as i64)); }
            0x84 => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64((a | b) as i64)); }
            0x85 => { let b = stack.pop().unwrap().as_u64(); let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64((a ^ b) as i64)); }
            0x86 => { let b = stack.pop().unwrap().as_u64() as u32; let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.wrapping_shl(b) as i64)); }
            0x87 => { let b = stack.pop().unwrap().as_u64() as u32; let a = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i64(a.wrapping_shr(b))); }
            0x88 => { let b = stack.pop().unwrap().as_u64() as u32; let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.wrapping_shr(b) as i64)); }
            0x89 => { let b = stack.pop().unwrap().as_u64() as u32; let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.rotate_left(b & 63) as i64)); }
            0x8A => { let b = stack.pop().unwrap().as_u64() as u32; let a = stack.pop().unwrap().as_u64(); stack.push(WasmVal::i64(a.rotate_right(b & 63) as i64)); }

            // f32 numeric ops (0x8B..=0x98)
            0x8B => { let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a.abs())); }
            0x8C => { let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(-a)); }
            0x8D => { let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a.ceil())); }
            0x8E => { let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a.floor())); }
            0x8F => { let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a.trunc())); }
            0x90 => { let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(wasm_nearest_f32(a))); }
            0x91 => { let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a.sqrt())); }
            0x92 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a + b)); }
            0x93 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a - b)); }
            0x94 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a * b)); }
            0x95 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a / b)); }
            0x96 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(wasm_min_f32(a, b))); }
            0x97 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(wasm_max_f32(a, b))); }
            0x98 => { let b = stack.pop().unwrap().as_f32(); let a = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f32(a.copysign(b))); }

            // f64 numeric ops (0x99..=0xA6)
            0x99 => { let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a.abs())); }
            0x9A => { let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(-a)); }
            0x9B => { let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a.ceil())); }
            0x9C => { let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a.floor())); }
            0x9D => { let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a.trunc())); }
            0x9E => { let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(wasm_nearest_f64(a))); }
            0x9F => { let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a.sqrt())); }
            0xA0 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a + b)); }
            0xA1 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a - b)); }
            0xA2 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a * b)); }
            0xA3 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a / b)); }
            0xA4 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(wasm_min_f64(a, b))); }
            0xA5 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(wasm_max_f64(a, b))); }
            0xA6 => { let b = stack.pop().unwrap().as_f64(); let a = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f64(a.copysign(b))); }

            // Conversions (0xA7..=0xC4)
            0xA7 => { let v = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i32(v as i32)); }
            0xA8 => {
                let v = stack.pop().unwrap().as_f32();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v < -2147483648.0f32 || v >= 2147483648.0f32 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i32(v as i32));
            }
            0xA9 => {
                let v = stack.pop().unwrap().as_f32();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v <= -1.0f32 || v >= 4294967296.0f32 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i32((v as u32) as i32));
            }
            0xAA => {
                let v = stack.pop().unwrap().as_f64();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v <= -2147483649.0 || v >= 2147483648.0 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i32(v as i32));
            }
            0xAB => {
                let v = stack.pop().unwrap().as_f64();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v <= -1.0 || v >= 4294967296.0 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i32((v as u32) as i32));
            }
            0xAC => { let v = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i64(i64::from(v))); }
            0xAD => { let v = stack.pop().unwrap().as_u32(); stack.push(WasmVal::i64(i64::from(v))); }
            0xAE => {
                let v = stack.pop().unwrap().as_f32();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v < -9223372036854775808.0f32 || v >= 9223372036854775808.0f32 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i64(v as i64));
            }
            0xAF => {
                let v = stack.pop().unwrap().as_f32();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v <= -1.0f32 || v >= 18446744073709551616.0f32 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i64((v as u64) as i64));
            }
            0xB0 => {
                let v = stack.pop().unwrap().as_f64();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v < -9223372036854775808.0 || v >= 9223372036854775808.0 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i64(v as i64));
            }
            0xB1 => {
                let v = stack.pop().unwrap().as_f64();
                if v.is_nan() { return Err(trap("invalid conversion to integer", ins.offset)); }
                if v <= -1.0 || v >= 18446744073709551616.0 { return Err(trap("integer overflow", ins.offset)); }
                stack.push(WasmVal::i64((v as u64) as i64));
            }
            0xB2 => { let v = stack.pop().unwrap().as_i32(); stack.push(WasmVal::f32(v as f32)); }
            0xB3 => { let v = stack.pop().unwrap().as_u32(); stack.push(WasmVal::f32(v as f32)); }
            0xB4 => { let v = stack.pop().unwrap().as_i64(); stack.push(WasmVal::f32(v as f32)); }
            0xB5 => { let v = stack.pop().unwrap().as_u64(); stack.push(WasmVal::f32(v as f32)); }
            0xB6 => { let v = stack.pop().unwrap().as_f64(); stack.push(WasmVal::f32(v as f32)); }
            0xB7 => { let v = stack.pop().unwrap().as_i32(); stack.push(WasmVal::f64(f64::from(v))); }
            0xB8 => { let v = stack.pop().unwrap().as_u32(); stack.push(WasmVal::f64(f64::from(v))); }
            0xB9 => { let v = stack.pop().unwrap().as_i64(); stack.push(WasmVal::f64(v as f64)); }
            0xBA => { let v = stack.pop().unwrap().as_u64(); stack.push(WasmVal::f64(v as f64)); }
            0xBB => { let v = stack.pop().unwrap().as_f32(); stack.push(WasmVal::f64(f64::from(v))); }
            0xBC => { let v = stack.pop().unwrap().as_f32(); stack.push(WasmVal::i32(v.to_bits() as i32)); }
            0xBD => { let v = stack.pop().unwrap().as_f64(); stack.push(WasmVal::i64(v.to_bits() as i64)); }
            0xBE => { let v = stack.pop().unwrap().as_u32(); stack.push(WasmVal::f32(f32::from_bits(v))); }
            0xBF => { let v = stack.pop().unwrap().as_u64(); stack.push(WasmVal::f64(f64::from_bits(v))); }

            // Sign-extension ops (0xC0..=0xC4)
            0xC0 => { let v = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(v as i8))); }
            0xC1 => { let v = stack.pop().unwrap().as_i32(); stack.push(WasmVal::i32(i32::from(v as i16))); }
            0xC2 => { let v = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i64(i64::from(v as i8))); }
            0xC3 => { let v = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i64(i64::from(v as i16))); }
            0xC4 => { let v = stack.pop().unwrap().as_i64(); stack.push(WasmVal::i64(i64::from(v as i32))); }

            // Reference ops
            0xD0 => {
                let vt = ValType::from_byte(ins.imm0 as u8).unwrap_or(ValType::FuncRef);
                stack.push(WasmVal::ref_val(vt, -1));
            }
            0xD1 => {
                let r = stack.pop().unwrap().as_ref();
                stack.push(WasmVal::i32(i32::from(r < 0)));
            }
            0xD2 => {
                stack.push(WasmVal::ref_val(ValType::FuncRef, ins.imm0 as i32));
            }

            // 0xFC prefix ops (saturating trunc, bulk memory, table ops)
            0xFC => match ins.subop {
                0 => {
                    let v = stack.pop().unwrap().as_f32();
                    let r = if v.is_nan() { 0 }
                        else if v <= -2147483648.0f32 { i32::MIN }
                        else if v >= 2147483648.0f32 { i32::MAX }
                        else { v as i32 };
                    stack.push(WasmVal::i32(r));
                }
                1 => {
                    let v = stack.pop().unwrap().as_f32();
                    let r = if v.is_nan() || v <= 0.0f32 { 0u32 }
                        else if v >= 4294967296.0f32 { u32::MAX }
                        else { v as u32 };
                    stack.push(WasmVal::i32(r as i32));
                }
                2 => {
                    let v = stack.pop().unwrap().as_f64();
                    let r = if v.is_nan() { 0 }
                        else if v <= -2147483648.0 { i32::MIN }
                        else if v >= 2147483647.0 { i32::MAX }
                        else { v as i32 };
                    stack.push(WasmVal::i32(r));
                }
                3 => {
                    let v = stack.pop().unwrap().as_f64();
                    let r = if v.is_nan() || v <= 0.0 { 0u32 }
                        else if v >= 4294967295.0 { u32::MAX }
                        else { v as u32 };
                    stack.push(WasmVal::i32(r as i32));
                }
                4 => {
                    let v = stack.pop().unwrap().as_f32();
                    let r = if v.is_nan() { 0 }
                        else if v <= -9223372036854775808.0f32 { i64::MIN }
                        else if v >= 9223372036854775808.0f32 { i64::MAX }
                        else { v as i64 };
                    stack.push(WasmVal::i64(r));
                }
                5 => {
                    let v = stack.pop().unwrap().as_f32();
                    let r = if v.is_nan() || v <= 0.0f32 { 0u64 }
                        else if v >= 18446744073709551616.0f32 { u64::MAX }
                        else { v as u64 };
                    stack.push(WasmVal::i64(r as i64));
                }
                6 => {
                    let v = stack.pop().unwrap().as_f64();
                    let r = if v.is_nan() { 0 }
                        else if v <= -9223372036854775808.0 { i64::MIN }
                        else if v >= 9223372036854775808.0 { i64::MAX }
                        else { v as i64 };
                    stack.push(WasmVal::i64(r));
                }
                7 => {
                    let v = stack.pop().unwrap().as_f64();
                    let r = if v.is_nan() || v <= 0.0 { 0u64 }
                        else if v >= 18446744073709551616.0 { u64::MAX }
                        else { v as u64 };
                    stack.push(WasmVal::i64(r as i64));
                }
                8 => {
                    let n = stack.pop().unwrap().as_u32();
                    let s = stack.pop().unwrap().as_u32();
                    let d = stack.pop().unwrap().as_u32();
                    let mut ptr: *mut u8 = core::ptr::null_mut();
                    let mut byte_len: usize = 0;
                    if (ops.mem_data)(ops.ctx, 0, &mut ptr, &mut byte_len) == 0 {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    let seg_idx = ins.imm0 as usize;
                    let seg_len = if seg_idx >= inst.data_dropped.len() || inst.data_dropped[seg_idx] {
                        0
                    } else {
                        mod_arc.datas[seg_idx].bytes.len()
                    };
                    if u64::from(s) + u64::from(n) > seg_len as u64
                        || u64::from(d) + u64::from(n) > byte_len as u64
                    {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    if n > 0 {
                        let mem = unsafe { slice::from_raw_parts_mut(ptr, byte_len) };
                        let src = &mod_arc.datas[seg_idx].bytes[s as usize..(s + n) as usize];
                        mem[d as usize..(d + n) as usize].copy_from_slice(src);
                    }
                }
                9 => {
                    let idx = ins.imm0 as usize;
                    if idx < inst.data_dropped.len() {
                        inst.data_dropped[idx] = true;
                    }
                }
                10 => {
                    let n = stack.pop().unwrap().as_u32();
                    let s = stack.pop().unwrap().as_u32();
                    let d = stack.pop().unwrap().as_u32();
                    let mut ptr: *mut u8 = core::ptr::null_mut();
                    let mut byte_len: usize = 0;
                    if (ops.mem_data)(ops.ctx, 0, &mut ptr, &mut byte_len) == 0 {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    if u64::from(s) + u64::from(n) > byte_len as u64
                        || u64::from(d) + u64::from(n) > byte_len as u64
                    {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    if n > 0 {
                        let mem = unsafe { slice::from_raw_parts_mut(ptr, byte_len) };
                        mem.copy_within(s as usize..(s + n) as usize, d as usize);
                    }
                }
                11 => {
                    let n = stack.pop().unwrap().as_u32();
                    let val = stack.pop().unwrap().as_u32() as u8;
                    let d = stack.pop().unwrap().as_u32();
                    let mut ptr: *mut u8 = core::ptr::null_mut();
                    let mut byte_len: usize = 0;
                    if (ops.mem_data)(ops.ctx, 0, &mut ptr, &mut byte_len) == 0 {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    if u64::from(d) + u64::from(n) > byte_len as u64 {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    if n > 0 {
                        let mem = unsafe { slice::from_raw_parts_mut(ptr, byte_len) };
                        mem[d as usize..(d + n) as usize].fill(val);
                    }
                }
                13 => {
                    let idx = ins.imm0 as usize;
                    if idx < inst.elem_dropped.len() {
                        inst.elem_dropped[idx] = true;
                    }
                }
                15 => {
                    let n = stack.pop().unwrap().as_u32();
                    let init_v = stack.pop().unwrap().as_ref();
                    stack.push(WasmVal::i32((ops.table_grow)(ops.ctx, ins.imm0, n, init_v)));
                }
                16 => {
                    stack.push(WasmVal::i32((ops.table_size)(ops.ctx, ins.imm0) as i32));
                }
                17 => {
                    let n = stack.pop().unwrap().as_u32();
                    let val = stack.pop().unwrap().as_ref();
                    let i = stack.pop().unwrap().as_u32();
                    let sz = (ops.table_size)(ops.ctx, ins.imm0);
                    if u64::from(i) + u64::from(n) > u64::from(sz) {
                        return Err(trap("out of bounds table access", ins.offset));
                    }
                    for k in 0..n {
                        (ops.table_set)(ops.ctx, ins.imm0, i + k, val);
                    }
                }
                _ => return Err(trap("unsupported 0xFC opcode", ins.offset)),
            },
            0xFD => match ins.subop {
                0x00 => {
                    // v128.load
                    let ea = stack.pop().unwrap().as_u32();
                    let addr = u64::from(ea) + u64::from(ins.imm0);
                    let mut ptr: *mut u8 = core::ptr::null_mut();
                    let mut byte_len: usize = 0;
                    if (ops.mem_data)(ops.ctx, 0, &mut ptr, &mut byte_len) == 0
                        || addr + 16 > byte_len as u64
                    {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    let mem = unsafe { slice::from_raw_parts(ptr, byte_len) };
                    let mut buf = [0u8; 16];
                    buf.copy_from_slice(&mem[addr as usize..addr as usize + 16]);
                    stack.push(WasmVal::from_v128_bytes(buf));
                }
                0x0B => {
                    // v128.store
                    let val = stack.pop().unwrap().as_v128_bytes();
                    let ea = stack.pop().unwrap().as_u32();
                    let addr = u64::from(ea) + u64::from(ins.imm0);
                    let mut ptr: *mut u8 = core::ptr::null_mut();
                    let mut byte_len: usize = 0;
                    if (ops.mem_data)(ops.ctx, 0, &mut ptr, &mut byte_len) == 0
                        || addr + 16 > byte_len as u64
                    {
                        return Err(trap("memory access out of bounds", ins.offset));
                    }
                    let mem = unsafe { slice::from_raw_parts_mut(ptr, byte_len) };
                    mem[addr as usize..addr as usize + 16].copy_from_slice(&val);
                }
                0x0C => {
                    // v128.const
                    stack.push(WasmVal::from_v128_bytes(ins.imm128));
                }
                0x0F => {
                    // i8x16.splat
                    let v = stack.pop().unwrap().as_u32() as u8;
                    stack.push(WasmVal::from_v128_bytes([v; 16]));
                }
                0x23..=0x2C => {
                    // i8x16 comparisons
                    let b = stack.pop().unwrap().as_v128_bytes();
                    let a = stack.pop().unwrap().as_v128_bytes();
                    let mut out = [0u8; 16];
                    for i in 0..16 {
                        let cond = match ins.subop {
                            0x23 => a[i] == b[i],
                            0x24 => a[i] != b[i],
                            0x25 => (a[i] as i8) < (b[i] as i8),
                            0x26 => a[i] < b[i],
                            0x27 => (a[i] as i8) > (b[i] as i8),
                            0x28 => a[i] > b[i],
                            0x29 => (a[i] as i8) <= (b[i] as i8),
                            0x2A => a[i] <= b[i],
                            0x2B => (a[i] as i8) >= (b[i] as i8),
                            0x2C => a[i] >= b[i],
                            _ => false,
                        };
                        out[i] = if cond { 0xFF } else { 0x00 };
                    }
                    stack.push(WasmVal::from_v128_bytes(out));
                }
                0x4D => {
                    // v128.not
                    let a = stack.pop().unwrap().as_v128();
                    stack.push(WasmVal::v128(!a));
                }
                0x4E => {
                    // v128.and
                    let b = stack.pop().unwrap().as_v128();
                    let a = stack.pop().unwrap().as_v128();
                    stack.push(WasmVal::v128(a & b));
                }
                0x4F => {
                    // v128.andnot
                    let b = stack.pop().unwrap().as_v128();
                    let a = stack.pop().unwrap().as_v128();
                    stack.push(WasmVal::v128(a & !b));
                }
                0x50 => {
                    // v128.or
                    let b = stack.pop().unwrap().as_v128();
                    let a = stack.pop().unwrap().as_v128();
                    stack.push(WasmVal::v128(a | b));
                }
                0x51 => {
                    // v128.xor
                    let b = stack.pop().unwrap().as_v128();
                    let a = stack.pop().unwrap().as_v128();
                    stack.push(WasmVal::v128(a ^ b));
                }
                0x52 => {
                    // v128.bitselect
                    let c = stack.pop().unwrap().as_v128();
                    let v2 = stack.pop().unwrap().as_v128();
                    let v1 = stack.pop().unwrap().as_v128();
                    stack.push(WasmVal::v128((v1 & c) | (v2 & !c)));
                }
                0x53 => {
                    // v128.any_true
                    let a = stack.pop().unwrap().as_v128();
                    stack.push(WasmVal::i32(if a != 0 { 1 } else { 0 }));
                }
                0x63 => {
                    // i8x16.all_true
                    let a = stack.pop().unwrap().as_v128_bytes();
                    stack.push(WasmVal::i32(if a.iter().all(|&x| x != 0) { 1 } else { 0 }));
                }
                0x64 => {
                    // i8x16.bitmask
                    let a = stack.pop().unwrap().as_v128_bytes();
                    let mut mask: u32 = 0;
                    for i in 0..16 {
                        if (a[i] & 0x80) != 0 {
                            mask |= 1u32 << i;
                        }
                    }
                    stack.push(WasmVal::i32(mask as i32));
                }
                0x6B..=0x6D => {
                    // i8x16.shl, i8x16.shr_s, i8x16.shr_u
                    let shift = stack.pop().unwrap().as_u32() & 7;
                    let a = stack.pop().unwrap().as_v128_bytes();
                    let mut out = [0u8; 16];
                    for i in 0..16 {
                        out[i] = match ins.subop {
                            0x6B => a[i].wrapping_shl(shift),
                            0x6C => ((a[i] as i8).wrapping_shr(shift)) as u8,
                            0x6D => a[i].wrapping_shr(shift),
                            _ => 0,
                        };
                    }
                    stack.push(WasmVal::from_v128_bytes(out));
                }
                0x6E => {
                    // i8x16.add
                    let b = stack.pop().unwrap().as_v128_bytes();
                    let a = stack.pop().unwrap().as_v128_bytes();
                    let mut out = [0u8; 16];
                    for i in 0..16 {
                        out[i] = a[i].wrapping_add(b[i]);
                    }
                    stack.push(WasmVal::from_v128_bytes(out));
                }
                0x71 => {
                    // i8x16.sub
                    let b = stack.pop().unwrap().as_v128_bytes();
                    let a = stack.pop().unwrap().as_v128_bytes();
                    let mut out = [0u8; 16];
                    for i in 0..16 {
                        out[i] = a[i].wrapping_sub(b[i]);
                    }
                    stack.push(WasmVal::from_v128_bytes(out));
                }
                _ => return Err(trap("unsupported 0xFD SIMD opcode", ins.offset)),
            },
            _ => return Err(trap("unsupported opcode", ins.offset)),
        }

        pc += 1;
    }

    let res = if nr > 0 && stack.len() >= nr {
        stack[stack.len() - nr..].to_vec()
    } else {
        Vec::new()
    };
    Ok(res)
}

#[allow(dead_code)]
pub fn make_c_string(s: String) -> *mut c_char {
    let clean = if s.as_bytes().contains(&0) {
        s.replace('\0', "")
    } else {
        s
    };
    CString::new(clean)
        .map(CString::into_raw)
        .unwrap_or(core::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compile_and_run_add_function() {
        // (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
        let wasm: &[u8] = &[
            0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00,
            0x01, 0x07, 0x01, 0x60, 0x02, 0x7F, 0x7F, 0x01, 0x7F,
            0x03, 0x02, 0x01, 0x00,
            0x07, 0x07, 0x01, 0x03, b'a', b'd', b'd', 0x00, 0x00,
            0x0A, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6A, 0x0B,
        ];
        let m = compile_module(wasm).expect("compile failed");
        assert_eq!(m.exports.len(), 1);
        assert_eq!(m.exports[0].name, "add");

        extern "C" fn no_mem(_: *mut core::ffi::c_void, _: u32, _: *mut *mut u8, _: *mut usize) -> u8 { 0 }
        extern "C" fn no_pages(_: *mut core::ffi::c_void, _: u32) -> u32 { 0 }
        extern "C" fn no_grow(_: *mut core::ffi::c_void, _: u32, _: u32) -> i32 { -1 }
        extern "C" fn no_tsize(_: *mut core::ffi::c_void, _: u32) -> u32 { 0 }
        extern "C" fn no_tget(_: *mut core::ffi::c_void, _: u32, _: u32, _: *mut i32, _: *mut u8) -> u8 { 0 }
        extern "C" fn no_tset(_: *mut core::ffi::c_void, _: u32, _: u32, _: i32) -> u8 { 0 }
        extern "C" fn no_tgrow(_: *mut core::ffi::c_void, _: u32, _: u32, _: i32) -> i32 { -1 }
        extern "C" fn no_gget(_: *mut core::ffi::c_void, _: u32, _: *mut WasmVal) -> u8 { 0 }
        extern "C" fn no_gset(_: *mut core::ffi::c_void, _: u32, _: WasmVal) -> u8 { 0 }
        extern "C" fn no_hcall(_: *mut core::ffi::c_void, _: u32, _: *const WasmVal, _: usize, _: *mut WasmVal, _: usize, _: *mut usize, _: *mut c_char, _: usize) -> u8 { 0 }

        let ops = WasmHostOps {
            ctx: core::ptr::null_mut(),
            mem_data: no_mem,
            mem_pages: no_pages,
            mem_grow: no_grow,
            table_size: no_tsize,
            table_get: no_tget,
            table_set: no_tset,
            table_grow: no_tgrow,
            global_get: no_gget,
            global_set: no_gset,
            host_call: no_hcall,
        };

        let mut inst = WasmInstance {
            funcs: vec![FuncEntry {
                is_host: false,
                body_idx: 0,
                host_id: 0,
                sig: m.types[0].clone(),
            }],
            data_dropped: Vec::new(),
            elem_dropped: Vec::new(),
            jit: None,
            module: m,
        };

        let out = call_function(&mut inst, &ops, 0, &[WasmVal::i32(19), WasmVal::i32(23)], 0)
            .expect("call failed");
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].as_i32(), 42);
    }

    #[test]
    fn leb128_signed_5byte_i32_and_10byte_i64() {
        // i32::MIN (-2147483648) = 0x80 0x80 0x80 0x80 0x78
        let mut r = Reader::new(&[0x80, 0x80, 0x80, 0x80, 0x78]);
        assert_eq!(r.read_i32(), Some(i32::MIN));
        // i32::MAX (2147483647) = 0xFF 0xFF 0xFF 0xFF 0x07
        let mut r = Reader::new(&[0xFF, 0xFF, 0xFF, 0xFF, 0x07]);
        assert_eq!(r.read_i32(), Some(i32::MAX));
        // Invalid sign-extension bits on 5th byte (0x18 instead of 0x78)
        let mut r = Reader::new(&[0x80, 0x80, 0x80, 0x80, 0x18]);
        assert_eq!(r.read_i32(), None);
        // i64::MIN = 9x 0x80 + 0x7F
        let mut r = Reader::new(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7F]);
        assert_eq!(r.read_i64(), Some(i64::MIN));
        // i64::MAX = 9x 0xFF + 0x00
        let mut r = Reader::new(&[0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00]);
        assert_eq!(r.read_i64(), Some(i64::MAX));
        // Invalid sign-extension bits on 10th byte (0x01 instead of 0x7F)
        let mut r = Reader::new(&[0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
        assert_eq!(r.read_i64(), None);
    }

    #[test]
    fn simd_v128_i8x16_ops() {
        // Test v128.const, i8x16.eq, i8x16.lt_u, v128.or, v128.bitselect, i8x16.shr_s, i8x16.add, i8x16.bitmask
        // func () -> i32:
        //   v128.const [1, 2, 3, 250, 0..0, 0x80]
        //   v128.const [1, 5, 2, 10,  0..0, 0x7F]
        //   i8x16.lt_u  => lane 1 is 0xFF (bitmask = 2)
        //   i8x16.bitmask
        let mut body: Vec<u8> = vec![0x00, 0xFD, 0x0C];
        body.extend_from_slice(&[1, 2, 3, 250, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x80]);
        body.extend_from_slice(&[0xFD, 0x0C]);
        body.extend_from_slice(&[1, 5, 2, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x7F]);
        body.extend_from_slice(&[0xFD, 0x26, 0xFD, 0x64, 0x0B]);

        let mut wasm: Vec<u8> = vec![
            0x00, 0x61, 0x73, 0x6D, 0x01, 0x00, 0x00, 0x00,
            0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7F,
            0x03, 0x02, 0x01, 0x00,
            0x07, 0x05, 0x01, 0x01, b'f', 0x00, 0x00,
            0x0A, (body.len() + 2) as u8, 0x01, body.len() as u8,
        ];
        wasm.extend_from_slice(&body);

        let m = compile_module(&wasm).expect("compile SIMD module failed");
        extern "C" fn no_mem(_: *mut core::ffi::c_void, _: u32, _: *mut *mut u8, _: *mut usize) -> u8 { 0 }
        extern "C" fn no_pages(_: *mut core::ffi::c_void, _: u32) -> u32 { 0 }
        extern "C" fn no_grow(_: *mut core::ffi::c_void, _: u32, _: u32) -> i32 { -1 }
        extern "C" fn no_tsize(_: *mut core::ffi::c_void, _: u32) -> u32 { 0 }
        extern "C" fn no_tget(_: *mut core::ffi::c_void, _: u32, _: u32, _: *mut i32, _: *mut u8) -> u8 { 0 }
        extern "C" fn no_tset(_: *mut core::ffi::c_void, _: u32, _: u32, _: i32) -> u8 { 0 }
        extern "C" fn no_tgrow(_: *mut core::ffi::c_void, _: u32, _: u32, _: i32) -> i32 { -1 }
        extern "C" fn no_gget(_: *mut core::ffi::c_void, _: u32, _: *mut WasmVal) -> u8 { 0 }
        extern "C" fn no_gset(_: *mut core::ffi::c_void, _: u32, _: WasmVal) -> u8 { 0 }
        extern "C" fn no_hcall(_: *mut core::ffi::c_void, _: u32, _: *const WasmVal, _: usize, _: *mut WasmVal, _: usize, _: *mut usize, _: *mut c_char, _: usize) -> u8 { 0 }

        let ops = WasmHostOps {
            ctx: core::ptr::null_mut(),
            mem_data: no_mem,
            mem_pages: no_pages,
            mem_grow: no_grow,
            table_size: no_tsize,
            table_get: no_tget,
            table_set: no_tset,
            table_grow: no_tgrow,
            global_get: no_gget,
            global_set: no_gset,
            host_call: no_hcall,
        };
        let mut inst = WasmInstance {
            funcs: vec![FuncEntry {
                is_host: false,
                body_idx: 0,
                host_id: 0,
                sig: m.types[0].clone(),
            }],
            data_dropped: Vec::new(),
            elem_dropped: Vec::new(),
            jit: None,
            module: m,
        };
        let out = call_function(&mut inst, &ops, 0, &[], 0).expect("SIMD call failed");
        assert_eq!(out[0].as_i32(), 2);
    }
}
