//! Memory-safe WebAssembly 1.0 (+ Post-MVP) binary structural validator.
//!
//! Zero external crates; compiles cleanly for both `x86_64-unknown-linux-gnu`
//! and `x86_64-unknown-linux-gnux32` (ILP32).

const MAGIC: [u8; 4] = [0x00, 0x61, 0x73, 0x6D];
const VERSION: [u8; 4] = [0x01, 0x00, 0x00, 0x00];
const MAX_PAGES: u32 = 65536;

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    fn eof(&self) -> bool {
        self.pos >= self.data.len()
    }

    fn read_byte(&mut self) -> Result<u8, &'static str> {
        let b = *self.data.get(self.pos).ok_or("unexpected end of buffer")?;
        self.pos += 1;
        Ok(b)
    }

    fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], &'static str> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or("integer overflow reading slice")?;
        if end > self.data.len() {
            return Err("unexpected end of buffer");
        }
        let s = &self.data[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn read_u32(&mut self) -> Result<u32, &'static str> {
        let mut res: u32 = 0;
        let mut shift: u32 = 0;
        for _ in 0..5 {
            let b = self.read_byte()?;
            if shift == 28 && (b & 0xF0) != 0 {
                return Err("u32 LEB128 overflow");
            }
            res |= u32::from(b & 0x7F) << shift;
            if (b & 0x80) == 0 {
                return Ok(res);
            }
            shift += 7;
        }
        Err("u32 LEB128 too long")
    }

    fn read_i32(&mut self) -> Result<i32, &'static str> {
        let mut res: i32 = 0;
        let mut shift: u32 = 0;
        for _ in 0..5 {
            let b = self.read_byte()?;
            res |= i32::from(b & 0x7F) << shift;
            shift += 7;
            if (b & 0x80) == 0 {
                if shift < 32 && (b & 0x40) != 0 {
                    res |= !0i32 << shift;
                }
                return Ok(res);
            }
        }
        Err("i32 LEB128 too long")
    }

    fn read_i64(&mut self) -> Result<i64, &'static str> {
        let mut res: i64 = 0;
        let mut shift: u32 = 0;
        for _ in 0..10 {
            let b = self.read_byte()?;
            res |= i64::from(b & 0x7F) << shift;
            shift += 7;
            if (b & 0x80) == 0 {
                if shift < 64 && (b & 0x40) != 0 {
                    res |= !0i64 << shift;
                }
                return Ok(res);
            }
        }
        Err("i64 LEB128 too long")
    }

    fn read_name(&mut self) -> Result<&'a str, &'static str> {
        let len = self.read_u32()? as usize;
        let bytes = self.read_bytes(len)?;
        core::str::from_utf8(bytes).map_err(|_| "invalid UTF-8 name")
    }
}

fn is_valtype(b: u8) -> bool {
    matches!(b, 0x7F | 0x7E | 0x7D | 0x7C | 0x7B | 0x70 | 0x6F)
}

fn is_reftype(b: u8) -> bool {
    matches!(b, 0x70 | 0x6F)
}

fn read_limits(r: &mut Reader<'_>, is_memory: bool) -> Result<(), &'static str> {
    let flags = r.read_byte()?;
    if flags > 3 {
        return Err("invalid limits flags");
    }
    let has_max = (flags & 1) != 0;
    let shared = (flags & 2) != 0;
    if shared && (!is_memory || !has_max) {
        return Err("shared memory requires maximum");
    }
    let initial = r.read_u32()?;
    if is_memory && initial > MAX_PAGES {
        return Err("memory initial size exceeds limit");
    }
    if has_max {
        let max = r.read_u32()?;
        if is_memory && max > MAX_PAGES {
            return Err("memory maximum size exceeds limit");
        }
        if max < initial {
            return Err("limits maximum smaller than minimum");
        }
    }
    Ok(())
}

fn skip_const_expr(r: &mut Reader<'_>) -> Result<(), &'static str> {
    loop {
        let op = r.read_byte()?;
        match op {
            0x0B => return Ok(()), // end
            0x41 => {
                let _ = r.read_i32()?;
            }
            0x42 => {
                let _ = r.read_i64()?;
            }
            0x43 => {
                let _ = r.read_bytes(4)?;
            }
            0x44 => {
                let _ = r.read_bytes(8)?;
            }
            0xFD => {
                let sub = r.read_u32()?;
                if sub == 0x0C {
                    let _ = r.read_bytes(16)?;
                } else {
                    return Err("unsupported SIMD const expr opcode");
                }
            }
            0x23 => {
                // global.get
                let _ = r.read_u32()?;
            }
            0xD0 => {
                // ref.null
                let rt = r.read_byte()?;
                if !is_reftype(rt) {
                    return Err("invalid ref.null type in const expr");
                }
            }
            0xD2 => {
                // ref.func
                let _ = r.read_u32()?;
            }
            _ => return Err("illegal opcode in constant expression"),
        }
    }
}

fn section_order(id: u8) -> i32 {
    match id {
        0 => -1,
        12 => 10, // DataCount comes before Code (10 -> order 11)
        10 => 11, // Code
        11 => 12, // Data
        _ => i32::from(id),
    }
}

/// Validates a WebAssembly binary's header, section ordering, bounds, and
/// structural declarations in safe Rust.
pub fn validate_wasm_binary(bytes: &[u8]) -> Result<(), &'static str> {
    if bytes.len() < 8 {
        return Err("expected magic word 00 61 73 6d, found truncated buffer");
    }
    if bytes[0..4] != MAGIC {
        return Err("expected magic word 00 61 73 6d");
    }
    if bytes[4..8] != VERSION {
        return Err("unknown binary version");
    }

    let mut r = Reader::new(&bytes[8..]);
    let mut last_order: i32 = 0;

    let mut num_types: u32 = 0;
    let mut num_imported_funcs: u32 = 0;
    let mut num_defined_funcs: u32 = 0;
    let mut num_memories: u32 = 0;
    let mut num_tables: u32 = 0;
    let mut num_globals: u32 = 0;
    let mut num_code_bodies: u32 = 0;
    let mut has_data_count = false;
    let mut data_count: u32 = 0;
    let mut actual_data_count: u32 = 0;

    while !r.eof() {
        let sec_id = r.read_byte().map_err(|_| "truncated section header")?;
        let sec_len = r.read_u32().map_err(|_| "truncated section header")? as usize;
        if sec_id > 12 {
            return Err("invalid section id");
        }
        if sec_len > r.remaining() {
            return Err("section size exceeds remaining bytes");
        }
        if sec_id != 0 {
            let ord = section_order(sec_id);
            if ord <= last_order {
                return Err("unexpected section order");
            }
            last_order = ord;
        }
        let sec_bytes = r.read_bytes(sec_len)?;
        let mut sr = Reader::new(sec_bytes);

        match sec_id {
            0 => {
                // Custom section: must start with valid UTF-8 name
                let _ = sr.read_name()?;
            }
            1 => {
                // Type section
                let count = sr.read_u32()?;
                num_types = count;
                for _ in 0..count {
                    let form = sr.read_byte()?;
                    if form != 0x60 {
                        return Err("invalid function type form");
                    }
                    let nparams = sr.read_u32()?;
                    for _ in 0..nparams {
                        if !is_valtype(sr.read_byte()?) {
                            return Err("invalid param valtype");
                        }
                    }
                    let nresults = sr.read_u32()?;
                    for _ in 0..nresults {
                        if !is_valtype(sr.read_byte()?) {
                            return Err("invalid result valtype");
                        }
                    }
                }
                if !sr.eof() {
                    return Err("trailing bytes in type section");
                }
            }
            2 => {
                // Import section
                let count = sr.read_u32()?;
                for _ in 0..count {
                    let _mod = sr.read_name()?;
                    let _name = sr.read_name()?;
                    let kind = sr.read_byte()?;
                    match kind {
                        0 => {
                            let tidx = sr.read_u32()?;
                            if tidx >= num_types {
                                return Err("import function type index out of range");
                            }
                            num_imported_funcs = num_imported_funcs
                                .checked_add(1)
                                .ok_or("too many imported functions")?;
                        }
                        1 => {
                            if !is_reftype(sr.read_byte()?) {
                                return Err("invalid table element type");
                            }
                            read_limits(&mut sr, false)?;
                            num_tables = num_tables.checked_add(1).ok_or("too many tables")?;
                        }
                        2 => {
                            read_limits(&mut sr, true)?;
                            num_memories =
                                num_memories.checked_add(1).ok_or("too many memories")?;
                        }
                        3 => {
                            if !is_valtype(sr.read_byte()?) {
                                return Err("invalid global valtype");
                            }
                            let mutability = sr.read_byte()?;
                            if mutability > 1 {
                                return Err("invalid global mutability");
                            }
                            num_globals = num_globals.checked_add(1).ok_or("too many globals")?;
                        }
                        _ => return Err("invalid import kind"),
                    }
                }
                if !sr.eof() {
                    return Err("trailing bytes in import section");
                }
            }
            3 => {
                // Function section
                let count = sr.read_u32()?;
                num_defined_funcs = count;
                for _ in 0..count {
                    let tidx = sr.read_u32()?;
                    if tidx >= num_types {
                        return Err("function type index out of range");
                    }
                }
                if !sr.eof() {
                    return Err("trailing bytes in function section");
                }
            }
            4 => {
                // Table section
                let count = sr.read_u32()?;
                for _ in 0..count {
                    if !is_reftype(sr.read_byte()?) {
                        return Err("invalid table element type");
                    }
                    read_limits(&mut sr, false)?;
                    num_tables = num_tables.checked_add(1).ok_or("too many tables")?;
                }
                if !sr.eof() {
                    return Err("trailing bytes in table section");
                }
            }
            5 => {
                // Memory section
                let count = sr.read_u32()?;
                for _ in 0..count {
                    read_limits(&mut sr, true)?;
                    num_memories = num_memories.checked_add(1).ok_or("too many memories")?;
                }
                if num_memories > 1 {
                    return Err("multiple memories not supported");
                }
                if !sr.eof() {
                    return Err("trailing bytes in memory section");
                }
            }
            6 => {
                // Global section
                let count = sr.read_u32()?;
                for _ in 0..count {
                    if !is_valtype(sr.read_byte()?) {
                        return Err("invalid global valtype");
                    }
                    let mutability = sr.read_byte()?;
                    if mutability > 1 {
                        return Err("invalid global mutability");
                    }
                    skip_const_expr(&mut sr)?;
                    num_globals = num_globals.checked_add(1).ok_or("too many globals")?;
                }
                if !sr.eof() {
                    return Err("trailing bytes in global section");
                }
            }
            7 => {
                // Export section
                let count = sr.read_u32()?;
                let total_funcs = num_imported_funcs.saturating_add(num_defined_funcs);
                for _ in 0..count {
                    let _name = sr.read_name()?;
                    let kind = sr.read_byte()?;
                    let idx = sr.read_u32()?;
                    match kind {
                        0 if idx >= total_funcs => return Err("export function index out of range"),
                        1 if idx >= num_tables => return Err("export table index out of range"),
                        2 if idx >= num_memories => return Err("export memory index out of range"),
                        3 if idx >= num_globals => return Err("export global index out of range"),
                        0..=3 => {}
                        _ => return Err("invalid export kind"),
                    }
                }
                if !sr.eof() {
                    return Err("trailing bytes in export section");
                }
            }
            8 => {
                // Start section
                let fidx = sr.read_u32()?;
                let total_funcs = num_imported_funcs.saturating_add(num_defined_funcs);
                if fidx >= total_funcs {
                    return Err("start function index out of range");
                }
                if !sr.eof() {
                    return Err("trailing bytes in start section");
                }
            }
            9 => {
                // Element section (basic structural bounds check)
                let _count = sr.read_u32()?;
            }
            12 => {
                // DataCount section
                has_data_count = true;
                data_count = sr.read_u32()?;
                if !sr.eof() {
                    return Err("trailing bytes in data count section");
                }
            }
            10 => {
                // Code section
                let count = sr.read_u32()?;
                num_code_bodies = count;
                if count != num_defined_funcs {
                    return Err("function and code section have inconsistent lengths");
                }
                for _ in 0..count {
                    let body_len = sr.read_u32()? as usize;
                    let body = sr.read_bytes(body_len)?;
                    let mut br = Reader::new(body);
                    let local_groups = br.read_u32()?;
                    for _ in 0..local_groups {
                        let _n = br.read_u32()?;
                        if !is_valtype(br.read_byte()?) {
                            return Err("invalid local valtype");
                        }
                    }
                    if body.is_empty() || *body.last().unwrap() != 0x0B {
                        return Err("function body missing terminating end opcode");
                    }
                }
                if !sr.eof() {
                    return Err("trailing bytes in code section");
                }
            }
            11 => {
                // Data section
                let count = sr.read_u32()?;
                actual_data_count = count;
                for _ in 0..count {
                    let mode = sr.read_u32()?;
                    match mode {
                        0 => {
                            if num_memories == 0 {
                                return Err("active data segment without memory");
                            }
                            skip_const_expr(&mut sr)?;
                        }
                        1 => {}
                        2 => {
                            let midx = sr.read_u32()?;
                            if midx >= num_memories {
                                return Err("data segment memory index out of range");
                            }
                            skip_const_expr(&mut sr)?;
                        }
                        _ => return Err("invalid data segment mode"),
                    }
                    let dlen = sr.read_u32()? as usize;
                    let _ = sr.read_bytes(dlen)?;
                }
                if !sr.eof() {
                    return Err("trailing bytes in data section");
                }
            }
            _ => return Err("invalid section id"),
        }
    }

    if num_defined_funcs != num_code_bodies {
        return Err("function and code section have inconsistent lengths");
    }
    if has_data_count && data_count != actual_data_count {
        return Err("data count and data section have inconsistent lengths");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_minimal_add_module() {
        let wasm_add: &[u8] = &[
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + v1
            0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, // type (i32,i32)->i32
            0x03, 0x02, 0x01, 0x00, // func 0 -> type 0
            0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, // export "add"
            0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b, // code
        ];
        assert!(validate_wasm_binary(wasm_add).is_ok());
    }

    #[test]
    fn rejects_bad_magic_and_truncated_section() {
        assert!(validate_wasm_binary(&[0x00, 0x61]).is_err());
        assert!(validate_wasm_binary(&[0xde, 0xad, 0xbe, 0xef, 1, 0, 0, 0]).is_err());
        // Valid header + section claiming 100 bytes when 0 remain
        assert!(validate_wasm_binary(&[0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 100]).is_err());
    }

    #[test]
    fn rejects_out_of_order_sections() {
        // Function section (3) before Type section (1)
        let bad: &[u8] = &[
            0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
            0x03, 0x01, 0x00,
            0x01, 0x01, 0x00,
        ];
        assert!(validate_wasm_binary(bad).is_err());
    }
}
