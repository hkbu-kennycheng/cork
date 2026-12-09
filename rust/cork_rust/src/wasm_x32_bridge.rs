//! Cork — Bridge between Cork's WebAssembly FFI (`wasm_runtime`) and the
//! `wasm-x32` two-tier WebAssembly JIT runtime (Tier-2 optimizing + Tier-1 baseline).

use std::cell::RefCell;
use std::ffi::c_char;
use std::ptr;

use wasm_x32_asm::{Assembler, Cond, Gpr, TrapCode};
use wasm_x32_baseline::{CompileOptions, CompiledFunction};
use wasm_x32_frontend::{FuncIdx, ImportKind, ModuleInfo};
use wasm_x32_opt::compile_function_tier2;
use wasm_x32_runtime::{
    invoke_jit_args_raw, take_multi_ret, wasm_x32_multi_ret_store, with_suspended_trap_handler,
    ExecutableCode, LinearMemory, RuntimeTables, VMContext, WASM_PAGE_SIZE,
};
use wasm_x32_simdutf::SimdUtfHelperTable;

use crate::wasm_runtime::{
    ExternalKind, FuncEntry, TrapInfo, ValType, WasmHostOps, WasmInstance, WasmVal,
};

struct ActiveCallCtx {
    jit: *mut X32JitInstance,
    ops: *const WasmHostOps,
    funcs: *const FuncEntry,
    num_funcs: usize,
}

thread_local! {
    static TLS_ACTIVE_CALLS: RefCell<Vec<ActiveCallCtx>> = const { RefCell::new(Vec::new()) };
    static TLS_HOST_ERR: RefCell<Option<String>> = const { RefCell::new(None) };
}

struct ActiveCallGuard;
impl Drop for ActiveCallGuard {
    fn drop(&mut self) {
        TLS_ACTIVE_CALLS.with(|s| {
            s.borrow_mut().pop();
        });
    }
}

#[allow(dead_code)]
pub struct X32JitInstance {
    pub x32_mod: ModuleInfo,
    pub compiled: Vec<Option<CompiledFunction>>,
    pub host_trampolines: Vec<ExecutableCode>,
    pub func_refs: Box<[usize]>,
    pub memories: Box<Vec<LinearMemory>>,
    pub globals: Box<Vec<i64>>,
    pub data_segs: Box<Vec<Vec<u8>>>,
    pub rt_tables: Box<RuntimeTables>,
    pub simdutf: Box<SimdUtfHelperTable>,
    pub vmctx: Box<VMContext>,
    pub total_memories: u32,
    pub total_tables: u32,
    pub total_globals: u32,
    pub global_types: Vec<ValType>,
    pub global_mutables: Vec<bool>,
    pub num_imported_funcs: u32,
}

fn build_host_trampoline(
    import_idx: u32,
    n_params: usize,
    n_results: usize,
) -> Result<ExecutableCode, String> {
    let mut a = Assembler::new();
    let trap_label = a.create_label();

    // Standard frame: [rbp+0]=saved rbp, [rbp+8]=retaddr, [rbp+16+k*8]=arg[2+k]
    a.push(Gpr::Rbp);
    a.mov_rr64(Gpr::Rbp, Gpr::Rsp);
    a.push(Gpr::Rbx); // [rbp-8] = saved rbx

    let total_slots = (n_params + n_results).max(1);
    let buf_bytes = ((total_slots * 8 + 15) & !15) as i32;
    a.sub_ri64(Gpr::Rsp, buf_bytes);

    // Store arguments into [rsp + 0 .. n_params*8]
    if n_params >= 1 {
        a.mov_mr64(Gpr::Rsp, 0, Gpr::Rdi);
    }
    if n_params >= 2 {
        a.mov_mr64(Gpr::Rsp, 8, Gpr::Rsi);
    }
    for j in 2..n_params {
        let src_off = 16 + ((j - 2) as i32) * 8;
        a.mov_rm64(Gpr::Rax, Gpr::Rbp, src_off);
        a.mov_mr64(Gpr::Rsp, (j as i32) * 8, Gpr::Rax);
    }

    // Save buffer base in rbx (callee-saved) and align rsp to 16 bytes for C ABI
    a.mov_rr64(Gpr::Rbx, Gpr::Rsp);
    a.emit_u8(0x48);
    a.emit_u8(0x83);
    a.emit_u8(0xE4);
    a.emit_u8(0xF0); // and rsp, -16

    // Call cork_wasm_x32_host_trampoline(vmctx: rdi, import_idx: esi, args_ptr: rdx, res_ptr: rcx) -> eax
    a.mov_rr64(Gpr::Rdi, Gpr::R12);
    a.mov_ri32(Gpr::Rsi, import_idx as i32);
    a.mov_rr64(Gpr::Rdx, Gpr::Rbx);
    a.mov_rr64(Gpr::Rcx, Gpr::Rbx);
    if n_params > 0 {
        a.add_ri64(Gpr::Rcx, (n_params as i32) * 8);
    }
    a.call_external(cork_wasm_x32_host_trampoline as *const () as usize);

    // Restore rsp = rbx
    a.mov_rr64(Gpr::Rsp, Gpr::Rbx);

    // Non-zero return means host threw an error -> trap cleanly
    a.test_rr32(Gpr::Rax, Gpr::Rax);
    a.jcc(Cond::Ne, trap_label);

    // Refresh pinned r14 (mem0_base) and r15 (mem0_len) in case host grew memory
    #[cfg(target_pointer_width = "32")]
    {
        a.mov_rm32(Gpr::R14, Gpr::R12, VMContext::OFF_MEM0_BASE);
        a.mov_rm32(Gpr::R15, Gpr::R12, VMContext::OFF_MEM0_LEN);
    }
    #[cfg(target_pointer_width = "64")]
    {
        a.mov_rm64(Gpr::R14, Gpr::R12, VMContext::OFF_MEM0_BASE);
        a.mov_rm64(Gpr::R15, Gpr::R12, VMContext::OFF_MEM0_LEN);
    }

    // Load results
    let res_base_off = (n_params as i32) * 8;
    if n_results <= 4 {
        let ret_regs = [Gpr::Rax, Gpr::Rdx, Gpr::Rcx, Gpr::R8];
        for k in 0..n_results {
            a.mov_rm64(ret_regs[k], Gpr::Rbx, res_base_off + (k as i32) * 8);
        }
    } else {
        // Push results in reverse so stack_top has result[n-1]..result[0] as expected by multi_ret_store
        for k in 0..n_results {
            a.mov_rm64(Gpr::Rax, Gpr::Rbx, res_base_off + (k as i32) * 8);
            a.push(Gpr::Rax);
        }
        a.mov_rr64(Gpr::Rdi, Gpr::Rsp);
        a.mov_ri32(Gpr::Rsi, n_results as i32);
        a.mov_rr64(Gpr::R11, Gpr::Rsp);
        a.emit_u8(0x48);
        a.emit_u8(0x83);
        a.emit_u8(0xE4);
        a.emit_u8(0xF0);
        a.call_external(wasm_x32_multi_ret_store as *const () as usize);
        a.mov_rr64(Gpr::Rsp, Gpr::R11);
        a.xor_rr32(Gpr::Rax, Gpr::Rax);
    }

    a.mov_rm64(Gpr::Rbx, Gpr::Rbp, -8);
    a.mov_rr64(Gpr::Rsp, Gpr::Rbp);
    a.pop(Gpr::Rbp);
    a.ret();

    a.bind_label(trap_label);
    a.ud2(TrapCode::Unreachable);

    a.finalize();
    ExecutableCode::allocate_and_seal(&a.code, &a.traps, &a.relocs)
}

extern "C" fn cork_wasm_x32_host_trampoline(
    _vmctx: *mut VMContext,
    import_idx: u32,
    args_ptr: *const i64,
    res_ptr: *mut i64,
) -> u32 {
    with_suspended_trap_handler(|| {
        let ctx_opt = TLS_ACTIVE_CALLS.with(|s| {
            s.borrow().last().map(|c| ActiveCallCtx {
                jit: c.jit,
                ops: c.ops,
                funcs: c.funcs,
                num_funcs: c.num_funcs,
            })
        });
        let Some(ctx) = ctx_opt else {
            TLS_HOST_ERR.with(|e| *e.borrow_mut() = Some("missing active wasm host context".into()));
            return 1;
        };
        let jit = unsafe { &mut *ctx.jit };
        let ops = unsafe { &*ctx.ops };
        let funcs = unsafe { std::slice::from_raw_parts(ctx.funcs, ctx.num_funcs) };
        let Some(fe) = funcs.get(import_idx as usize) else {
            TLS_HOST_ERR.with(|e| *e.borrow_mut() = Some("invalid host function index".into()));
            return 1;
        };

        // Flush Wasm state -> host before invoking JS so host sees latest memory/globals/tables
        jit.sync_to_host(ops);

        let n_params = fe.sig.params.len();
        let n_results = fe.sig.results.len();
        let param_slots: usize = fe.sig.params.iter().map(|v| if *v == ValType::V128 { 2 } else { 1 }).sum();
        let result_slots: usize = fe.sig.results.iter().map(|v| if *v == ValType::V128 { 2 } else { 1 }).sum();
        let raw_args = if param_slots > 0 && !args_ptr.is_null() {
            unsafe { std::slice::from_raw_parts(args_ptr, param_slots) }
        } else {
            &[]
        };
        let mut wasm_args = Vec::with_capacity(n_params);
        let mut slot_i = 0usize;
        for &vt in &fe.sig.params {
            if vt == ValType::V128 {
                wasm_args.push(WasmVal {
                    val_type: vt as u8,
                    _pad: [0; 7],
                    bits: raw_args[slot_i] as u64,
                    hi: raw_args[slot_i + 1] as u64,
                });
                slot_i += 2;
            } else {
                wasm_args.push(WasmVal {
                    val_type: vt as u8,
                    _pad: [0; 7],
                    bits: raw_args[slot_i] as u64,
                    hi: 0,
                });
                slot_i += 1;
            }
        }

        let mut wasm_res = vec![WasmVal::zero(ValType::I32); n_results.max(1)];
        let mut resc: usize = 0;
        let mut err_buf = [0u8; 512];
        let ok = (ops.host_call)(
            ops.ctx,
            fe.host_id,
            wasm_args.as_ptr(),
            wasm_args.len(),
            wasm_res.as_mut_ptr(),
            wasm_res.len(),
            &mut resc,
            err_buf.as_mut_ptr() as *mut c_char,
            err_buf.len(),
        );

        // Reload host state -> Wasm (in case JS host mutated memory/globals/tables or grew memory)
        jit.sync_from_host(ops);

        if ok == 0 {
            let nul = err_buf.iter().position(|&b| b == 0).unwrap_or(err_buf.len());
            let msg = String::from_utf8_lossy(&err_buf[..nul]).into_owned();
            TLS_HOST_ERR.with(|e| *e.borrow_mut() = Some(msg));
            return 1;
        }

        if result_slots > 0 && !res_ptr.is_null() {
            let out_slice = unsafe { std::slice::from_raw_parts_mut(res_ptr, result_slots) };
            let mut slot_o = 0usize;
            for (i, &vt) in fe.sig.results.iter().enumerate() {
                out_slice[slot_o] = wasm_res[i].bits as i64;
                slot_o += 1;
                if vt == ValType::V128 {
                    out_slice[slot_o] = wasm_res[i].hi as i64;
                    slot_o += 1;
                }
            }
        }
        0
    })
}

impl X32JitInstance {
    pub fn build(inst: &WasmInstance, ops: &WasmHostOps) -> Result<Self, String> {
        let wm = &inst.module;
        let x32_mod = wm
            .x32_module
            .as_ref()
            .ok_or_else(|| "wasm-x32 frontend did not parse module".to_string())?
            .clone();
        let raw_bytes = &wm.raw_bytes;

        let num_imported_funcs = wm.num_imported_funcs;
        let total_funcs = inst.funcs.len();

        // Build host trampolines for imported functions
        let mut host_trampolines = Vec::with_capacity(num_imported_funcs as usize);
        let mut func_refs = vec![0usize; total_funcs].into_boxed_slice();
        for fi in 0..(num_imported_funcs as usize) {
            let sig = &inst.funcs[fi].sig;
            let param_slots: usize = sig.params.iter().map(|v| if *v == ValType::V128 { 2 } else { 1 }).sum();
            let result_slots: usize = sig.results.iter().map(|v| if *v == ValType::V128 { 2 } else { 1 }).sum();
            let tramp = build_host_trampoline(fi as u32, param_slots, result_slots)?;
            func_refs[fi] = tramp.entry_ptr();
            host_trampolines.push(tramp);
        }

        // Compile all defined functions via Tier-2 (auto-falling back to Tier-1 baseline)
        let mut compiled = Vec::with_capacity(x32_mod.bodies.len());
        for local_i in 0..x32_mod.bodies.len() {
            let fi = num_imported_funcs + local_i as u32;
            let cf = compile_function_tier2(
                raw_bytes,
                &x32_mod,
                FuncIdx(fi),
                CompileOptions {
                    poison_upper_bits: false,
                },
            )?;
            func_refs[fi as usize] = cf.code.entry_ptr();
            compiled.push(Some(cf));
        }

        // Allocate LinearMemory instances for all imported + defined memories
        let total_memories = wm.num_imported_memories + wm.memories.len() as u32;
        let mut mem_maxes: Vec<Option<u32>> = Vec::with_capacity(total_memories as usize);
        for imp in &wm.imports {
            if imp.kind == ExternalKind::Memory {
                mem_maxes.push(if imp.limits.has_max {
                    Some(imp.limits.maximum)
                } else {
                    None
                });
            }
        }
        for md in &wm.memories {
            mem_maxes.push(if md.limits.has_max {
                Some(md.limits.maximum)
            } else {
                None
            });
        }
        let mut memories_vec = Vec::with_capacity(total_memories as usize);
        for m in 0..total_memories {
            let cur_pages = (ops.mem_pages)(ops.ctx, m);
            let max_p = mem_maxes.get(m as usize).copied().flatten();
            let lm = LinearMemory::new(cur_pages, max_p)?;
            memories_vec.push(lm);
        }
        let mut memories = Box::new(memories_vec);

        // Globals metadata (imported + defined)
        let total_globals = wm.num_imported_globals + wm.globals.len() as u32;
        let mut global_types = Vec::with_capacity(total_globals as usize);
        let mut global_mutables = Vec::with_capacity(total_globals as usize);
        for imp in &wm.imports {
            if imp.kind == ExternalKind::Global {
                global_types.push(imp.global_type);
                global_mutables.push(imp.global_mutable);
            }
        }
        for gd in &wm.globals {
            global_types.push(gd.val_type);
            global_mutables.push(gd.mutable);
        }
        let mut globals = Box::new(vec![0i64; (total_globals as usize) * 2]);

        // Tables metadata (imported + defined)
        let total_tables = wm.num_imported_tables + wm.tables.len() as u32;
        let mut table_max: Vec<Option<u32>> = Vec::with_capacity(total_tables as usize);
        for imp in &wm.imports {
            if imp.kind == ExternalKind::Table {
                table_max.push(if imp.limits.has_max {
                    Some(imp.limits.maximum)
                } else {
                    None
                });
            }
        }
        for td in &wm.tables {
            table_max.push(if td.limits.has_max {
                Some(td.limits.maximum)
            } else {
                None
            });
        }
        let mut tables_vec = Vec::with_capacity(total_tables as usize);
        for t in 0..total_tables {
            let sz = (ops.table_size)(ops.ctx, t);
            let len = if sz == u32::MAX { 0 } else { sz as usize };
            tables_vec.push(vec![-1i64; len]);
        }

        // Passive element segments (respecting already-dropped status from init_segments)
        let mut elem_segments = Vec::with_capacity(wm.elements.len());
        for (i, seg) in wm.elements.iter().enumerate() {
            if inst.elem_dropped.get(i).copied().unwrap_or(false) {
                elem_segments.push(Vec::new());
            } else {
                elem_segments.push(seg.func_indices.iter().map(|&fi| fi as i64).collect());
            }
        }

        // Passive data segments (respecting already-dropped status from init_segments)
        let mut data_segs_vec = Vec::with_capacity(wm.datas.len());
        for (i, ds) in wm.datas.iter().enumerate() {
            if inst.data_dropped.get(i).copied().unwrap_or(false) {
                data_segs_vec.push(Vec::new());
            } else {
                data_segs_vec.push(ds.bytes.clone());
            }
        }
        let mut data_segs = Box::new(data_segs_vec);

        // Function type hashes & type indices for call_indirect
        let mut func_type_indices = vec![u32::MAX; total_funcs];
        let mut imp_f = 0usize;
        for imp in &x32_mod.imports {
            if let ImportKind::Func(ti) = imp.kind {
                if imp_f < total_funcs {
                    func_type_indices[imp_f] = ti.0;
                }
                imp_f += 1;
            }
        }
        for (li, ti) in x32_mod.func_types.iter().enumerate() {
            let fi = num_imported_funcs as usize + li;
            if fi < total_funcs {
                func_type_indices[fi] = ti.0;
            }
        }
        let mut func_type_hashes = vec![0u64; total_funcs];
        for fi in 0..total_funcs {
            let ti = func_type_indices[fi] as usize;
            if let Some(&h) = x32_mod.type_hashes.get(ti) {
                func_type_hashes[fi] = h;
            } else if let Some(ft) = x32_mod.func_type_of(FuncIdx(fi as u32)) {
                func_type_hashes[fi] = ft.canonical_hash();
            }
        }

        let shared_tables = vec![None; total_tables as usize];
        let mut rt_tables = Box::new(RuntimeTables {
            tables: tables_vec,
            table_max,
            elem_segments,
            func_type_hashes,
            type_hashes: x32_mod.type_hashes.clone(),
            func_refs: if func_refs.is_empty() {
                ptr::null()
            } else {
                func_refs.as_ptr()
            },
            num_funcs: total_funcs,
            gc_heap: Vec::new(),
            type_supers: x32_mod.type_supers.clone(),
            func_type_indices,
            tag_ids: Vec::new(),
            shared_tables,
        });

        let simdutf = Box::new(SimdUtfHelperTable::resolve());
        let globals_ptr = if globals.is_empty() {
            ptr::null_mut()
        } else {
            globals.as_mut_ptr()
        };
        let mut vmctx = Box::new(VMContext::new(memories.first(), globals_ptr, &*simdutf));
        if !memories.is_empty() {
            vmctx.memories_ptr = (&mut *memories) as *mut Vec<LinearMemory> as usize;
        }
        vmctx.tables_ptr = (&mut *rt_tables) as *mut RuntimeTables as usize;
        vmctx.func_refs_ptr = if func_refs.is_empty() {
            0
        } else {
            func_refs.as_ptr() as usize
        };
        vmctx.host_helpers_ptr = (&mut *data_segs) as *mut Vec<Vec<u8>> as usize;

        Ok(Self {
            x32_mod,
            compiled,
            host_trampolines,
            func_refs,
            memories,
            globals,
            data_segs,
            rt_tables,
            simdutf,
            vmctx,
            total_memories,
            total_tables,
            total_globals,
            global_types,
            global_mutables,
            num_imported_funcs,
        })
    }

    pub fn sync_from_host(&mut self, ops: &WasmHostOps) {
        // 1. Memories: host -> LinearMemory
        for m in 0..self.total_memories {
            let mut hptr: *mut u8 = ptr::null_mut();
            let mut hlen: usize = 0;
            if (ops.mem_data)(ops.ctx, m, &mut hptr, &mut hlen) != 0 {
                let hpages = (hlen / WASM_PAGE_SIZE) as u32;
                let lm = &mut self.memories[m as usize];
                if hpages > lm.pages() {
                    let _ = lm.grow(hpages - lm.pages());
                }
                if !hptr.is_null() && hlen > 0 && hlen <= lm.len() {
                    unsafe {
                        ptr::copy_nonoverlapping(hptr, lm.base_ptr(), hlen);
                    }
                }
            }
        }
        if let Some(m0) = self.memories.first() {
            self.vmctx.mem0_base = m0.base_ptr() as usize;
            self.vmctx.mem0_len = m0.len();
        }

        // 2. Globals: host -> globals[]
        for g in 0..self.total_globals {
            let mut val = WasmVal::zero(ValType::I32);
            if (ops.global_get)(ops.ctx, g, &mut val) != 0 {
                self.globals[(g as usize) * 2] = val.bits as i64;
                self.globals[(g as usize) * 2 + 1] = val.hi as i64;
            }
        }

        // 3. Tables: host -> rt_tables.tables[]
        for t in 0..self.total_tables {
            let sz = (ops.table_size)(ops.ctx, t);
            if sz == u32::MAX {
                continue;
            }
            let tbl = &mut self.rt_tables.tables[t as usize];
            tbl.resize(sz as usize, -1i64);
            for i in 0..sz {
                let mut r: i32 = -1;
                let mut ty: u8 = 0;
                if (ops.table_get)(ops.ctx, t, i, &mut r, &mut ty) != 0 {
                    tbl[i as usize] = r as i64;
                }
            }
        }
    }

    pub fn sync_to_host(&mut self, ops: &WasmHostOps) {
        // 1. Memories: LinearMemory -> host (growing host if Wasm called memory.grow)
        for m in 0..self.total_memories {
            let lm = &self.memories[m as usize];
            let lpages = lm.pages();
            let hpages = (ops.mem_pages)(ops.ctx, m);
            if lpages > hpages {
                let _ = (ops.mem_grow)(ops.ctx, m, lpages - hpages);
            }
            let mut hptr: *mut u8 = ptr::null_mut();
            let mut hlen: usize = 0;
            if (ops.mem_data)(ops.ctx, m, &mut hptr, &mut hlen) != 0 {
                let n = hlen.min(lm.len());
                if !hptr.is_null() && n > 0 {
                    unsafe {
                        ptr::copy_nonoverlapping(lm.base_ptr(), hptr, n);
                    }
                }
            }
        }

        // 2. Mutable globals: globals[] -> host
        for g in 0..self.total_globals {
            if self.global_mutables[g as usize] {
                let val = WasmVal {
                    val_type: self.global_types[g as usize] as u8,
                    _pad: [0; 7],
                    bits: self.globals[(g as usize) * 2] as u64,
                    hi: self.globals[(g as usize) * 2 + 1] as u64,
                };
                let _ = (ops.global_set)(ops.ctx, g, val);
            }
        }

        // 3. Tables: rt_tables.tables[] -> host (growing host if Wasm called table.grow)
        for t in 0..self.total_tables {
            let tbl = &self.rt_tables.tables[t as usize];
            let hsz = (ops.table_size)(ops.ctx, t);
            if hsz == u32::MAX {
                continue;
            }
            if tbl.len() > hsz as usize {
                let delta = (tbl.len() - hsz as usize) as u32;
                let _ = (ops.table_grow)(ops.ctx, t, delta, -1);
            }
            for (i, &v) in tbl.iter().enumerate() {
                let _ = (ops.table_set)(ops.ctx, t, i as u32, v as i32);
            }
        }
    }
}

fn trap_code_to_message(code: TrapCode) -> String {
    match code {
        TrapCode::MemoryOob => "out of bounds memory access".to_string(),
        TrapCode::IntDivByZero => "integer divide by zero".to_string(),
        TrapCode::IntOverflow => "integer overflow".to_string(),
        TrapCode::Unreachable => "unreachable".to_string(),
        TrapCode::IndirectCallTypeMismatch => "indirect call type mismatch".to_string(),
        TrapCode::IndirectCallNull => "uninitialized element".to_string(),
        TrapCode::StackOverflow => "Maximum call stack size exceeded".to_string(),
        TrapCode::UncaughtException => "uncaught WebAssembly exception".to_string(),
    }
}

/// Execute a defined Wasm function using the `wasm-x32` JIT runtime.
pub fn call_jit(
    inst: &mut WasmInstance,
    ops: &WasmHostOps,
    func_idx: u32,
    args: &[WasmVal],
) -> Result<Vec<WasmVal>, TrapInfo> {
    if inst.jit.is_none() {
        let built = X32JitInstance::build(inst, ops).map_err(|msg| TrapInfo {
            trapped: true,
            message: format!("wasm-x32 JIT compile failed: {}", msg),
            func_index: func_idx,
            bytecode_offset: 0,
        })?;
        inst.jit = Some(built);
    }

    let funcs_ptr = inst.funcs.as_ptr();
    let num_funcs = inst.funcs.len();
    let result_types = inst.funcs[func_idx as usize].sig.results.clone();
    let jit = inst.jit.as_mut().unwrap();

    let entry_ptr = jit
        .func_refs
        .get(func_idx as usize)
        .copied()
        .unwrap_or(0);
    if entry_ptr == 0 {
        return Err(TrapInfo {
            trapped: true,
            message: "invalid WebAssembly function entry".to_string(),
            func_index: func_idx,
            bytecode_offset: 0,
        });
    }

    jit.sync_from_host(ops);

    let mut raw_args: Vec<i64> = Vec::with_capacity(args.len() * 2);
    for a in args {
        raw_args.push(a.bits as i64);
        if a.val_type == ValType::V128 as u8 {
            raw_args.push(a.hi as i64);
        }
    }

    TLS_HOST_ERR.with(|e| *e.borrow_mut() = None);
    let jit_ptr = jit as *mut X32JitInstance;
    TLS_ACTIVE_CALLS.with(|s| {
        s.borrow_mut().push(ActiveCallCtx {
            jit: jit_ptr,
            ops: ops as *const WasmHostOps,
            funcs: funcs_ptr,
            num_funcs,
        });
    });
    let _guard = ActiveCallGuard;

    let call_res = unsafe { invoke_jit_args_raw(entry_ptr, &mut jit.vmctx, &raw_args) };

    jit.sync_to_host(ops);

    match call_res {
        Ok(regs) => {
            let n_res = result_types.len();
            let n_res_slots: usize = result_types
                .iter()
                .map(|v| if *v == ValType::V128 { 2 } else { 1 })
                .sum();
            let slots: Vec<i64> = if n_res_slots <= 4 {
                regs[..n_res_slots].to_vec()
            } else {
                take_multi_ret(n_res_slots)
            };
            let mut out = Vec::with_capacity(n_res);
            let mut si = 0usize;
            for &vt in &result_types {
                if vt == ValType::V128 {
                    out.push(WasmVal {
                        val_type: vt as u8,
                        _pad: [0; 7],
                        bits: slots[si] as u64,
                        hi: slots[si + 1] as u64,
                    });
                    si += 2;
                } else {
                    out.push(WasmVal {
                        val_type: vt as u8,
                        _pad: [0; 7],
                        bits: slots[si] as u64,
                        hi: 0,
                    });
                    si += 1;
                }
            }
            Ok(out)
        }
        Err(code) => {
            let host_err = TLS_HOST_ERR.with(|e| e.borrow_mut().take());
            let message = host_err.unwrap_or_else(|| trap_code_to_message(code));
            Err(TrapInfo {
                trapped: true,
                message,
                func_index: func_idx,
                bytecode_offset: 0,
            })
        }
    }
}
