// Cork — Portable C++20 WebAssembly 1.0 (+ Post-MVP) decoder, validator & interpreter.
#include "wasm/wasm_engine.hpp"
#include "cork_rust.h"

#include <algorithm>
#include <bit>
#include <cmath>
#include <cstring>
#include <limits>
#include <unordered_set>

namespace cork {
namespace wasm {

const char* ValTypeName(ValType t) {
  switch (t) {
    case ValType::kI32: return "i32";
    case ValType::kI64: return "i64";
    case ValType::kF32: return "f32";
    case ValType::kF64: return "f64";
    case ValType::kFuncRef: return "funcref";
    case ValType::kExternRef: return "externref";
    default: return "void";
  }
}

const char* ExternalKindName(ExternalKind k) {
  switch (k) {
    case ExternalKind::kFunc: return "function";
    case ExternalKind::kTable: return "table";
    case ExternalKind::kMemory: return "memory";
    case ExternalKind::kGlobal: return "global";
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// MemoryObject & TableObject
// ---------------------------------------------------------------------------
int32_t MemoryObject::Grow(uint32_t delta) {
  uint32_t old_pages = pages;
  uint64_t new_pages = static_cast<uint64_t>(old_pages) + static_cast<uint64_t>(delta);
  uint32_t cap = has_max ? std::min(max_pages, kMaxPages) : kMaxPages;
  if (new_pages > cap) return -1;
  uint64_t new_bytes_u64 = new_pages * static_cast<uint64_t>(kPageSize);
  // Guard against exceeding size_t on 32-bit / x32 targets.
  if (new_bytes_u64 > static_cast<uint64_t>(std::numeric_limits<size_t>::max() / 2)) {
    return -1;
  }
  size_t new_bytes = static_cast<size_t>(new_bytes_u64);
  if (resize_cb) {
    uint8_t* ptr = resize_cb(new_bytes);
    if (!ptr && new_bytes > 0) return -1;
    external_data = ptr;
    external_size = new_bytes;
    pages = static_cast<uint32_t>(new_pages);
    return static_cast<int32_t>(old_pages);
  }
  try {
    owned_data.resize(new_bytes, 0);
  } catch (...) {
    return -1;
  }
  pages = static_cast<uint32_t>(new_pages);
  return static_cast<int32_t>(old_pages);
}

int32_t TableObject::Grow(uint32_t delta, int32_t init_val) {
  uint32_t old_sz = static_cast<uint32_t>(elems.size());
  uint64_t new_sz = static_cast<uint64_t>(old_sz) + static_cast<uint64_t>(delta);
  if (has_max && new_sz > max_size) return -1;
  if (new_sz > 10000000u) return -1;
  elems.resize(static_cast<size_t>(new_sz), init_val);
  return static_cast<int32_t>(old_sz);
}


namespace {

std::string TakeRustString(char* p) {
  if (!p) return {};
  std::string s(p);
  cork_rust_string_free(p);
  return s;
}

CorkRustWasmVal ToRustVal(const Val& v) {
  CorkRustWasmVal out{};
  out.val_type = static_cast<uint8_t>(v.type);
  switch (v.type) {
    case ValType::kI32: out.bits = static_cast<uint32_t>(v.u.i32); break;
    case ValType::kI64: out.bits = static_cast<uint64_t>(v.u.i64); break;
    case ValType::kF32: {
      uint32_t b = 0;
      std::memcpy(&b, &v.u.f32, 4);
      out.bits = b;
      break;
    }
    case ValType::kF64: {
      uint64_t b = 0;
      std::memcpy(&b, &v.u.f64, 8);
      out.bits = b;
      break;
    }
    case ValType::kFuncRef:
    case ValType::kExternRef:
      out.bits = static_cast<uint32_t>(v.u.ref);
      break;
    default:
      out.bits = 0;
      break;
  }
  return out;
}

Val FromRustVal(const CorkRustWasmVal& v) {
  Val out;
  out.type = static_cast<ValType>(v.val_type);
  switch (out.type) {
    case ValType::kI32: out.u.i32 = static_cast<int32_t>(static_cast<uint32_t>(v.bits)); break;
    case ValType::kI64: out.u.i64 = static_cast<int64_t>(v.bits); break;
    case ValType::kF32: {
      uint32_t b = static_cast<uint32_t>(v.bits);
      std::memcpy(&out.u.f32, &b, 4);
      break;
    }
    case ValType::kF64: {
      uint64_t b = v.bits;
      std::memcpy(&out.u.f64, &b, 8);
      break;
    }
    case ValType::kFuncRef:
    case ValType::kExternRef:
      out.u.ref = static_cast<int32_t>(static_cast<uint32_t>(v.bits));
      break;
    default:
      break;
  }
  return out;
}

uint8_t HostMemData(void* ctx, uint32_t mem_idx, uint8_t** out_ptr, size_t* out_len) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || mem_idx >= inst->memories.size()) return 0;
  auto& mem = inst->memories[mem_idx];
  *out_ptr = mem->Data();
  *out_len = mem->ByteLength();
  return 1;
}

uint32_t HostMemPages(void* ctx, uint32_t mem_idx) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || mem_idx >= inst->memories.size()) return 0;
  return inst->memories[mem_idx]->pages;
}

int32_t HostMemGrow(void* ctx, uint32_t mem_idx, uint32_t delta) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || mem_idx >= inst->memories.size()) return -1;
  return inst->memories[mem_idx]->Grow(delta);
}

uint32_t HostTableSize(void* ctx, uint32_t tbl_idx) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || tbl_idx >= inst->tables.size()) return 0xFFFFFFFFu;
  return static_cast<uint32_t>(inst->tables[tbl_idx]->elems.size());
}

uint8_t HostTableGet(void* ctx, uint32_t tbl_idx, uint32_t elem_idx,
                     int32_t* out_ref, uint8_t* out_type) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || tbl_idx >= inst->tables.size()) return 0;
  auto& tbl = inst->tables[tbl_idx];
  if (elem_idx >= tbl->elems.size()) return 0;
  *out_ref = tbl->elems[elem_idx];
  *out_type = static_cast<uint8_t>(tbl->elem_type);
  return 1;
}

uint8_t HostTableSet(void* ctx, uint32_t tbl_idx, uint32_t elem_idx, int32_t val_ref) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || tbl_idx >= inst->tables.size()) return 0;
  auto& tbl = inst->tables[tbl_idx];
  if (elem_idx >= tbl->elems.size()) return 0;
  tbl->elems[elem_idx] = val_ref;
  return 1;
}

int32_t HostTableGrow(void* ctx, uint32_t tbl_idx, uint32_t delta, int32_t init_val) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || tbl_idx >= inst->tables.size()) return -1;
  return inst->tables[tbl_idx]->Grow(delta, init_val);
}

uint8_t HostGlobalGet(void* ctx, uint32_t glob_idx, CorkRustWasmVal* out_val) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || glob_idx >= inst->globals.size()) return 0;
  *out_val = ToRustVal(inst->globals[glob_idx]->value);
  return 1;
}

uint8_t HostGlobalSet(void* ctx, uint32_t glob_idx, CorkRustWasmVal val) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || glob_idx >= inst->globals.size()) return 0;
  inst->globals[glob_idx]->value = FromRustVal(val);
  return 1;
}

uint8_t HostCall(void* ctx, uint32_t host_id,
                 const CorkRustWasmVal* args, size_t argc,
                 CorkRustWasmVal* out_results, size_t max_results,
                 size_t* out_resc, char* err_buf, size_t err_buf_len) {
  auto* inst = static_cast<Instance*>(ctx);
  if (!inst || !inst->host_call) {
    const char* msg = "missing host function trampoline";
    if (err_buf && err_buf_len > 0) {
      size_t n = std::min(std::strlen(msg), err_buf_len - 1);
      std::memcpy(err_buf, msg, n);
      err_buf[n] = '\0';
    }
    return 0;
  }
  std::vector<Val> cpp_args;
  cpp_args.reserve(argc);
  for (size_t i = 0; i < argc; ++i) cpp_args.push_back(FromRustVal(args[i]));
  std::vector<Val> cpp_res;
  std::string err_msg;
  if (!inst->host_call(host_id, cpp_args, cpp_res, err_msg)) {
    if (err_buf && err_buf_len > 0) {
      size_t n = std::min(err_msg.size(), err_buf_len - 1);
      std::memcpy(err_buf, err_msg.data(), n);
      err_buf[n] = '\0';
    }
    return 0;
  }
  size_t n = std::min(cpp_res.size(), max_results);
  for (size_t i = 0; i < n; ++i) out_results[i] = ToRustVal(cpp_res[i]);
  *out_resc = cpp_res.size();
  return 1;
}

CorkRustWasmHostOps MakeHostOps(Instance* inst) {
  CorkRustWasmHostOps ops{};
  ops.ctx = inst;
  ops.mem_data = HostMemData;
  ops.mem_pages = HostMemPages;
  ops.mem_grow = HostMemGrow;
  ops.table_size = HostTableSize;
  ops.table_get = HostTableGet;
  ops.table_set = HostTableSet;
  ops.table_grow = HostTableGrow;
  ops.global_get = HostGlobalGet;
  ops.global_set = HostGlobalSet;
  ops.host_call = HostCall;
  return ops;
}

}  // namespace

CompileResult CompileModule(const uint8_t* bytes, size_t len, const std::string& source_url) {
  CompileResult res;
  CorkRustWasmModule* raw_mod = nullptr;
  char* err_ptr = nullptr;
  if (!cork_rust_wasm_compile(bytes, len, &raw_mod, &err_ptr)) {
    res.error = TakeRustString(err_ptr);
    if (res.error.empty()) res.error = "invalid wasm binary";
    return res;
  }

  auto mod = std::make_shared<Module>();
  mod->source_url = source_url;
  mod->rust_handle = std::shared_ptr<void>(
      raw_mod, [](void* p) { cork_rust_wasm_module_free(static_cast<CorkRustWasmModule*>(p)); });

  uint32_t n_types = 0, n_imports = 0, n_funcs = 0, n_tables = 0;
  uint32_t n_memories = 0, n_globals = 0, n_exports = 0, n_customs = 0;
  cork_rust_wasm_module_counts(raw_mod, &n_types, &n_imports, &n_funcs, &n_tables,
                               &n_memories, &n_globals, &n_exports, &n_customs,
                               &mod->start_func, &mod->num_imported_funcs,
                               &mod->num_imported_tables, &mod->num_imported_memories,
                               &mod->num_imported_globals);

  mod->types.reserve(n_types);
  for (uint32_t i = 0; i < n_types; ++i) {
    const uint8_t* p_ptr = nullptr;
    const uint8_t* r_ptr = nullptr;
    size_t np = 0, nr = 0;
    cork_rust_wasm_module_get_type(raw_mod, i, &p_ptr, &np, &r_ptr, &nr);
    FuncType ft;
    ft.params.reserve(np);
    for (size_t j = 0; j < np; ++j) ft.params.push_back(static_cast<ValType>(p_ptr[j]));
    ft.results.reserve(nr);
    for (size_t j = 0; j < nr; ++j) ft.results.push_back(static_cast<ValType>(r_ptr[j]));
    mod->types.push_back(std::move(ft));
  }

  mod->imports.reserve(n_imports);
  for (uint32_t i = 0; i < n_imports; ++i) {
    CorkRustWasmImportInfo info{};
    cork_rust_wasm_module_get_import(raw_mod, i, &info);
    ImportDesc imp;
    imp.module.assign(info.module_ptr, info.module_len);
    imp.name.assign(info.name_ptr, info.name_len);
    imp.kind = static_cast<ExternalKind>(info.kind);
    imp.type_idx = info.type_idx;
    imp.elem_type = static_cast<ValType>(info.elem_type);
    imp.limits.initial = info.limits_initial;
    imp.limits.maximum = info.limits_maximum;
    imp.limits.has_max = info.limits_has_max != 0;
    imp.limits.shared = info.limits_shared != 0;
    imp.global_type = static_cast<ValType>(info.global_type);
    imp.global_mutable = info.global_mutable != 0;
    mod->imports.push_back(std::move(imp));
  }

  mod->func_type_indices.resize(n_funcs);
  for (uint32_t i = 0; i < n_funcs; ++i) {
    mod->func_type_indices[i] = cork_rust_wasm_module_get_func_type_idx(raw_mod, i);
  }

  mod->tables.reserve(n_tables);
  for (uint32_t i = 0; i < n_tables; ++i) {
    TableDecl td;
    uint8_t et = 0, hm = 0, sh = 0;
    cork_rust_wasm_module_get_table(raw_mod, i, &et, &td.limits.initial,
                                    &td.limits.maximum, &hm, &sh);
    td.elem_type = static_cast<ValType>(et);
    td.limits.has_max = hm != 0;
    td.limits.shared = sh != 0;
    mod->tables.push_back(td);
  }

  mod->memories.reserve(n_memories);
  for (uint32_t i = 0; i < n_memories; ++i) {
    MemoryDecl md;
    uint8_t hm = 0, sh = 0;
    cork_rust_wasm_module_get_memory(raw_mod, i, &md.limits.initial,
                                     &md.limits.maximum, &hm, &sh);
    md.limits.has_max = hm != 0;
    md.limits.shared = sh != 0;
    mod->memories.push_back(md);
  }

  mod->globals.reserve(n_globals);
  for (uint32_t i = 0; i < n_globals; ++i) {
    GlobalDecl gd;
    uint8_t vt = 0, mut = 0;
    cork_rust_wasm_module_get_global_hdr(raw_mod, i, &vt, &mut);
    gd.type = static_cast<ValType>(vt);
    gd.mutable_ = mut != 0;
    mod->globals.push_back(std::move(gd));
  }

  mod->exports.reserve(n_exports);
  for (uint32_t i = 0; i < n_exports; ++i) {
    const char* np = nullptr;
    size_t nl = 0;
    uint8_t kind = 0;
    uint32_t eidx = 0;
    cork_rust_wasm_module_get_export(raw_mod, i, &np, &nl, &kind, &eidx);
    ExportDesc ed;
    ed.name.assign(np, nl);
    ed.kind = static_cast<ExternalKind>(kind);
    ed.index = eidx;
    mod->exports.push_back(std::move(ed));
  }

  mod->custom_sections.reserve(n_customs);
  for (uint32_t i = 0; i < n_customs; ++i) {
    const char* np = nullptr;
    size_t nl = 0;
    const uint8_t* bp = nullptr;
    size_t bl = 0;
    cork_rust_wasm_module_get_custom(raw_mod, i, &np, &nl, &bp, &bl);
    CustomSection cs;
    cs.name.assign(np, nl);
    if (bp && bl > 0) cs.bytes.assign(bp, bp + bl);
    mod->custom_sections.push_back(std::move(cs));
  }

  res.ok = true;
  res.module = std::move(mod);
  return res;
}

bool InstantiateModule(std::shared_ptr<Module> mod,
                       const std::vector<FuncEntry>& imported_funcs,
                       const std::vector<std::shared_ptr<TableObject>>& imported_tables,
                       const std::vector<std::shared_ptr<MemoryObject>>& imported_memories,
                       const std::vector<std::shared_ptr<GlobalObject>>& imported_globals,
                       HostCallFn host_call,
                       std::shared_ptr<Instance>& out_instance,
                       std::string& out_error,
                       bool& out_is_link_error,
                       TrapInfo& out_trap) {
  out_is_link_error = false;
  auto* raw_mod = static_cast<const CorkRustWasmModule*>(mod->rust_handle.get());
  auto inst = std::make_shared<Instance>();
  inst->module = mod;
  inst->host_call = std::move(host_call);

  // 1. Functions: imported + defined
  inst->funcs = imported_funcs;
  for (uint32_t i = 0; i < mod->func_type_indices.size(); ++i) {
    FuncEntry fe;
    fe.is_host = false;
    fe.type_idx = mod->func_type_indices[i];
    fe.body_idx = i;
    fe.sig = mod->types[fe.type_idx];
    inst->funcs.push_back(std::move(fe));
  }

  // 2. Tables: imported + defined
  inst->tables = imported_tables;
  for (const auto& td : mod->tables) {
    auto tbl = std::make_shared<TableObject>();
    tbl->elem_type = td.elem_type;
    tbl->has_max = td.limits.has_max;
    tbl->max_size = td.limits.maximum;
    tbl->elems.assign(td.limits.initial, -1);
    inst->tables.push_back(std::move(tbl));
  }

  // 3. Memories: imported + defined
  inst->memories = imported_memories;
  for (const auto& md : mod->memories) {
    auto mem = std::make_shared<MemoryObject>();
    mem->has_max = md.limits.has_max;
    mem->max_pages = md.limits.has_max ? md.limits.maximum : kMaxPages;
    mem->shared = md.limits.shared;
    if (md.limits.initial > 0) {
      if (mem->Grow(md.limits.initial) < 0) {
        out_error = "unable to allocate WebAssembly memory";
        out_is_link_error = false;
        return false;
      }
    }
    inst->memories.push_back(std::move(mem));
  }

  CorkRustWasmHostOps ops = MakeHostOps(inst.get());

  // 4. Globals: imported + defined (const expr evaluated in Rust)
  inst->globals = imported_globals;
  for (uint32_t i = 0; i < mod->globals.size(); ++i) {
    const auto& gd = mod->globals[i];
    auto g = std::make_shared<GlobalObject>();
    g->type = gd.type;
    g->mutable_ = gd.mutable_;
    CorkRustWasmVal rv{};
    cork_rust_wasm_eval_global_init(raw_mod, i, &ops, &rv);
    g->value = FromRustVal(rv);
    g->value.type = gd.type;
    inst->globals.push_back(std::move(g));
  }

  // Build Rust instance handle
  std::vector<std::vector<uint8_t>> imp_params(imported_funcs.size());
  std::vector<std::vector<uint8_t>> imp_results(imported_funcs.size());
  std::vector<CorkRustWasmImportedFunc> rust_imps(imported_funcs.size());
  for (size_t i = 0; i < imported_funcs.size(); ++i) {
    for (ValType vt : imported_funcs[i].sig.params) {
      imp_params[i].push_back(static_cast<uint8_t>(vt));
    }
    for (ValType vt : imported_funcs[i].sig.results) {
      imp_results[i].push_back(static_cast<uint8_t>(vt));
    }
    rust_imps[i].is_host = imported_funcs[i].is_host ? 1 : 0;
    rust_imps[i].type_idx = imported_funcs[i].type_idx;
    rust_imps[i].body_idx = imported_funcs[i].body_idx;
    rust_imps[i].host_id = imported_funcs[i].host_id;
    rust_imps[i].params = imp_params[i].data();
    rust_imps[i].num_params = imp_params[i].size();
    rust_imps[i].results = imp_results[i].data();
    rust_imps[i].num_results = imp_results[i].size();
  }
  CorkRustWasmInstance* raw_inst = cork_rust_wasm_instance_new(
      raw_mod, rust_imps.data(), rust_imps.size());
  inst->rust_handle = std::shared_ptr<void>(
      raw_inst, [](void* p) { cork_rust_wasm_instance_free(static_cast<CorkRustWasmInstance*>(p)); });

  // 5 & 6. Active element & data segments initialized in Rust
  char* seg_err = nullptr;
  uint8_t is_link = 0;
  if (!cork_rust_wasm_init_segments(raw_inst, &ops, &seg_err, &is_link)) {
    out_error = TakeRustString(seg_err);
    out_is_link_error = is_link != 0;
    return false;
  }

  // 7. Run start function if present
  if (mod->start_func >= 0) {
    std::vector<Val> dummy_args, dummy_res;
    if (!CallFunction(*inst, static_cast<uint32_t>(mod->start_func), dummy_args, dummy_res, out_trap, 0)) {
      out_error = out_trap.message;
      return false;
    }
  }

  out_instance = std::move(inst);
  return true;
}

bool CallFunction(Instance& inst,
                  uint32_t func_idx,
                  const std::vector<Val>& args,
                  std::vector<Val>& results,
                  TrapInfo& trap,
                  uint32_t depth) {
  auto* raw_inst = static_cast<CorkRustWasmInstance*>(inst.rust_handle.get());
  CorkRustWasmHostOps ops = MakeHostOps(&inst);

  std::vector<CorkRustWasmVal> r_args;
  r_args.reserve(args.size());
  for (const auto& a : args) r_args.push_back(ToRustVal(a));

  size_t max_res = (func_idx < inst.funcs.size()) ? inst.funcs[func_idx].sig.results.size() : 0;
  std::vector<CorkRustWasmVal> r_res(std::max<size_t>(max_res, 1));
  size_t resc = 0;
  CorkRustWasmTrap r_trap{0, nullptr, 0, 0};

  if (!cork_rust_wasm_call(raw_inst, &ops, func_idx,
                           r_args.data(), r_args.size(),
                           r_res.data(), r_res.size(), &resc,
                           depth, &r_trap)) {
    trap.trapped = r_trap.trapped != 0;
    trap.message = TakeRustString(r_trap.message);
    trap.func_index = r_trap.func_index;
    trap.bytecode_offset = r_trap.bytecode_offset;
    return false;
  }

  results.clear();
  results.reserve(resc);
  for (size_t i = 0; i < resc && i < r_res.size(); ++i) {
    results.push_back(FromRustVal(r_res[i]));
  }
  return true;
}


}  // namespace wasm
}  // namespace cork
