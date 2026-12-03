// Cork — Portable C++20 WebAssembly 1.0 (+ Post-MVP) decoder, validator & interpreter.
#include "wasm/wasm_engine.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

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

#if defined(CORK_ENABLE_RUST)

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

#else  // !CORK_ENABLE_RUST
// ---------------------------------------------------------------------------
// Binary Reader
// ---------------------------------------------------------------------------
namespace {

class Reader {
 public:
  Reader(const uint8_t* data, size_t len) : data_(data), len_(len), pos_(0) {}

  size_t Pos() const { return pos_; }
  size_t Remaining() const { return len_ - pos_; }
  bool Eof() const { return pos_ >= len_; }

  bool ReadByte(uint8_t& out) {
    if (pos_ >= len_) return false;
    out = data_[pos_++];
    return true;
  }

  bool ReadBytes(void* dst, size_t n) {
    if (n > len_ - pos_) return false;
    if (n > 0) std::memcpy(dst, data_ + pos_, n);
    pos_ += n;
    return true;
  }

  bool ReadU32(uint32_t& out) {
    uint32_t result = 0;
    uint32_t shift = 0;
    for (int i = 0; i < 5; ++i) {
      uint8_t b = 0;
      if (!ReadByte(b)) return false;
      if (i == 4 && (b & 0xF0u) != 0) return false;
      result |= static_cast<uint32_t>(b & 0x7Fu) << shift;
      if ((b & 0x80u) == 0) {
        out = result;
        return true;
      }
      shift += 7;
    }
    return false;
  }

  bool ReadI32(int32_t& out) {
    uint32_t result = 0;
    uint32_t shift = 0;
    for (int i = 0; i < 5; ++i) {
      uint8_t b = 0;
      if (!ReadByte(b)) return false;
      result |= static_cast<uint32_t>(b & 0x7Fu) << shift;
      shift += 7;
      if ((b & 0x80u) == 0) {
        if (i == 4) {
          uint8_t sign = (b & 0x08u) ? 0xF0u : 0x00u;
          if ((b & 0xF0u) != sign) return false;
        }
        if (shift < 32 && (b & 0x40u)) {
          result |= (~0u << shift);
        }
        out = static_cast<int32_t>(result);
        return true;
      }
    }
    return false;
  }

  bool ReadI64(int64_t& out) {
    uint64_t result = 0;
    uint32_t shift = 0;
    for (int i = 0; i < 10; ++i) {
      uint8_t b = 0;
      if (!ReadByte(b)) return false;
      if (i == 9) {
        uint8_t sign = (b & 0x01u) ? 0xFEu : 0x00u;
        if ((b & 0xFEu) != sign) return false;
      }
      result |= static_cast<uint64_t>(b & 0x7Fu) << shift;
      shift += 7;
      if ((b & 0x80u) == 0) {
        if (shift < 64 && (b & 0x40u)) {
          result |= (~uint64_t{0} << shift);
        }
        out = static_cast<int64_t>(result);
        return true;
      }
    }
    return false;
  }

  bool ReadS33(int64_t& out) {
    // Block types are signed 33-bit LEB128 (or single-byte valtype/0x40).
    uint64_t result = 0;
    uint32_t shift = 0;
    for (int i = 0; i < 5; ++i) {
      uint8_t b = 0;
      if (!ReadByte(b)) return false;
      result |= static_cast<uint64_t>(b & 0x7Fu) << shift;
      shift += 7;
      if ((b & 0x80u) == 0) {
        if (shift < 64 && (b & 0x40u)) {
          result |= (~uint64_t{0} << shift);
        }
        out = static_cast<int64_t>(result);
        return true;
      }
    }
    return false;
  }

  bool ReadString(std::string& out) {
    uint32_t n = 0;
    if (!ReadU32(n) || n > Remaining()) return false;
    out.assign(reinterpret_cast<const char*>(data_ + pos_), n);
    pos_ += n;
    return true;
  }

  bool ReadValType(ValType& out) {
    uint8_t b = 0;
    if (!ReadByte(b)) return false;
    switch (b) {
      case 0x7F: out = ValType::kI32; return true;
      case 0x7E: out = ValType::kI64; return true;
      case 0x7D: out = ValType::kF32; return true;
      case 0x7C: out = ValType::kF64; return true;
      case 0x70: out = ValType::kFuncRef; return true;
      case 0x6F: out = ValType::kExternRef; return true;
      default: return false;
    }
  }

  bool ReadLimits(Limits& lim, uint32_t max_allowed) {
    uint8_t flags = 0;
    if (!ReadByte(flags)) return false;
    if (flags > 3) return false;
    lim.has_max = (flags & 1u) != 0;
    lim.shared = (flags & 2u) != 0;
    if (lim.shared && !lim.has_max) return false;
    if (!ReadU32(lim.initial)) return false;
    if (lim.initial > max_allowed) return false;
    if (lim.has_max) {
      if (!ReadU32(lim.maximum)) return false;
      if (lim.maximum > max_allowed || lim.maximum < lim.initial) return false;
    }
    return true;
  }

 private:
  const uint8_t* data_;
  size_t len_;
  size_t pos_;
};

bool DecodeExpr(Reader& r, std::vector<ExprInstr>& out, std::string& err, bool is_const_expr = false) {
  struct CtrlEntry {
    uint32_t pc;
    uint8_t op;  // 0x02 block, 0x03 loop, 0x04 if
    uint32_t else_pc;
  };
  std::vector<CtrlEntry> ctrl;

  while (true) {
    uint32_t off = static_cast<uint32_t>(r.Pos());
    uint8_t op = 0;
    if (!r.ReadByte(op)) {
      err = "unexpected end of expression";
      return false;
    }

    ExprInstr ins;
    ins.op = op;
    ins.offset = off;

    switch (op) {
      case 0x00:  // unreachable
      case 0x01:  // nop
      case 0x0F:  // return
      case 0x1A:  // drop
      case 0x1B:  // select
      case 0xD1:  // ref.is_null
        break;

      case 0x02:  // block
      case 0x03:  // loop
      case 0x04: {  // if
        int64_t bt = 0;
        if (!r.ReadS33(bt)) { err = "invalid blocktype"; return false; }
        ins.imm64 = bt;
        ctrl.push_back({static_cast<uint32_t>(out.size()), op, 0});
        break;
      }

      case 0x05: {  // else
        if (ctrl.empty() || ctrl.back().op != 0x04 || ctrl.back().else_pc != 0) {
          err = "unexpected else";
          return false;
        }
        uint32_t else_pc = static_cast<uint32_t>(out.size());
        ctrl.back().else_pc = else_pc;
        out[ctrl.back().pc].imm0 = else_pc;  // if -> else_pc
        break;
      }

      case 0x0B: {  // end
        uint32_t end_pc = static_cast<uint32_t>(out.size());
        if (ctrl.empty()) {
          out.push_back(std::move(ins));
          return true;
        }
        CtrlEntry ce = ctrl.back();
        ctrl.pop_back();
        out[ce.pc].imm1 = end_pc;  // block/loop/if -> end_pc
        if (ce.else_pc != 0) {
          out[ce.else_pc].imm1 = end_pc;  // else -> end_pc
        }
        break;
      }

      case 0x0C:  // br
      case 0x0D:  // br_if
      case 0x10:  // call
      case 0x20:  // local.get
      case 0x21:  // local.set
      case 0x22:  // local.tee
      case 0x23:  // global.get
      case 0x24:  // global.set
      case 0x25:  // table.get
      case 0x26:  // table.set
      case 0xD2:  // ref.func
        if (!r.ReadU32(ins.imm0)) { err = "truncated immediate"; return false; }
        break;

      case 0x0E: {  // br_table
        uint32_t count = 0;
        if (!r.ReadU32(count) || count > 100000u) { err = "invalid br_table"; return false; }
        ins.br_targets.resize(count);
        for (uint32_t i = 0; i < count; ++i) {
          if (!r.ReadU32(ins.br_targets[i])) { err = "truncated br_table"; return false; }
        }
        if (!r.ReadU32(ins.imm0)) { err = "truncated br_table default"; return false; }
        break;
      }

      case 0x11:  // call_indirect
        if (!r.ReadU32(ins.imm0) || !r.ReadU32(ins.imm1)) {
          err = "truncated call_indirect";
          return false;
        }
        break;

      case 0x1C: {  // select t*
        uint32_t n = 0;
        if (!r.ReadU32(n)) { err = "truncated typed select"; return false; }
        for (uint32_t i = 0; i < n; ++i) {
          ValType vt;
          if (!r.ReadValType(vt)) { err = "invalid select type"; return false; }
        }
        break;
      }

      case 0x28: case 0x29: case 0x2A: case 0x2B:
      case 0x2C: case 0x2D: case 0x2E: case 0x2F:
      case 0x30: case 0x31: case 0x32: case 0x33:
      case 0x34: case 0x35: case 0x36: case 0x37:
      case 0x38: case 0x39: case 0x3A: case 0x3B:
      case 0x3C: case 0x3D: case 0x3E: {  // memory load/store
        if (!r.ReadU32(ins.imm1) || !r.ReadU32(ins.imm0)) {
          err = "truncated memarg";
          return false;
        }
        break;
      }

      case 0x3F:  // memory.size
      case 0x40: {  // memory.grow
        uint8_t mem_idx = 0;
        if (!r.ReadByte(mem_idx) || mem_idx != 0) { err = "invalid memory index"; return false; }
        ins.imm0 = mem_idx;
        break;
      }

      case 0x41: {  // i32.const
        int32_t v = 0;
        if (!r.ReadI32(v)) { err = "invalid i32.const"; return false; }
        ins.imm64 = v;
        break;
      }
      case 0x42: {  // i64.const
        int64_t v = 0;
        if (!r.ReadI64(v)) { err = "invalid i64.const"; return false; }
        ins.imm64 = v;
        break;
      }
      case 0x43: {  // f32.const
        uint32_t bits = 0;
        if (!r.ReadBytes(&bits, 4)) { err = "truncated f32.const"; return false; }
        ins.imm64 = static_cast<int64_t>(bits);
        break;
      }
      case 0x44: {  // f64.const
        uint64_t bits = 0;
        if (!r.ReadBytes(&bits, 8)) { err = "truncated f64.const"; return false; }
        ins.imm64 = static_cast<int64_t>(bits);
        break;
      }

      case 0xD0: {  // ref.null t
        ValType vt;
        if (!r.ReadValType(vt)) { err = "invalid ref.null type"; return false; }
        ins.imm0 = static_cast<uint32_t>(vt);
        break;
      }

      case 0xFC: {  // saturating trunc / bulk memory / table ops
        uint32_t sub = 0;
        if (!r.ReadU32(sub) || sub > 17) { err = "invalid 0xFC opcode"; return false; }
        ins.subop = static_cast<uint8_t>(sub);
        if (sub <= 7) {
          // i32/i64.trunc_sat_f32/f64_s/u: no immediates
        } else if (sub == 8) {  // memory.init data_idx mem_idx
          uint8_t mid = 0;
          if (!r.ReadU32(ins.imm0) || !r.ReadByte(mid)) { err = "truncated memory.init"; return false; }
          ins.imm1 = mid;
        } else if (sub == 9) {  // data.drop data_idx
          if (!r.ReadU32(ins.imm0)) { err = "truncated data.drop"; return false; }
        } else if (sub == 10) {  // memory.copy dst src
          uint8_t b0 = 0, b1 = 0;
          if (!r.ReadByte(b0) || !r.ReadByte(b1)) { err = "truncated memory.copy"; return false; }
          ins.imm0 = b0; ins.imm1 = b1;
        } else if (sub == 11) {  // memory.fill mem_idx
          uint8_t b0 = 0;
          if (!r.ReadByte(b0)) { err = "truncated memory.fill"; return false; }
          ins.imm0 = b0;
        } else if (sub == 12) {  // table.init elem_idx table_idx
          if (!r.ReadU32(ins.imm0) || !r.ReadU32(ins.imm1)) { err = "truncated table.init"; return false; }
        } else if (sub == 13) {  // elem.drop elem_idx
          if (!r.ReadU32(ins.imm0)) { err = "truncated elem.drop"; return false; }
        } else if (sub == 14) {  // table.copy dst src
          if (!r.ReadU32(ins.imm0) || !r.ReadU32(ins.imm1)) { err = "truncated table.copy"; return false; }
        } else if (sub == 15 || sub == 16 || sub == 17) {  // table.grow / table.size / table.fill
          if (!r.ReadU32(ins.imm0)) { err = "truncated table op"; return false; }
        }
        break;
      }

      default:
        // Numeric unary/binary/comparison/conversion/sign-ext ops (0x45..0xC4)
        if ((op >= 0x45 && op <= 0xC4)) {
          break;
        }
        err = "unsupported or invalid opcode";
        return false;
    }

    (void)is_const_expr;
    out.push_back(std::move(ins));
  }
}

Val EvalConstExpr(const std::vector<ExprInstr>& expr,
                  const std::vector<std::shared_ptr<GlobalObject>>& globals) {
  Val res = Val::MakeI32(0);
  for (const auto& ins : expr) {
    switch (ins.op) {
      case 0x41: res = Val::MakeI32(static_cast<int32_t>(ins.imm64)); break;
      case 0x42: res = Val::MakeI64(ins.imm64); break;
      case 0x43: {
        uint32_t bits = static_cast<uint32_t>(ins.imm64);
        float f = 0.0f;
        std::memcpy(&f, &bits, 4);
        res = Val::MakeF32(f);
        break;
      }
      case 0x44: {
        uint64_t bits = static_cast<uint64_t>(ins.imm64);
        double d = 0.0;
        std::memcpy(&d, &bits, 8);
        res = Val::MakeF64(d);
        break;
      }
      case 0x23: {  // global.get
        if (ins.imm0 < globals.size()) res = globals[ins.imm0]->value;
        break;
      }
      case 0xD0: res = Val::MakeRef(static_cast<ValType>(ins.imm0), -1); break;
      case 0xD2: res = Val::MakeRef(ValType::kFuncRef, static_cast<int32_t>(ins.imm0)); break;
      case 0x0B: return res;
      default: break;
    }
  }
  return res;
}

template <typename T>
T LoadUnaligned(const uint8_t* p) {
  T v{};
  std::memcpy(&v, p, sizeof(T));
  return v;
}

template <typename T>
void StoreUnaligned(uint8_t* p, T v) {
  std::memcpy(p, &v, sizeof(T));
}

float WasmMinF32(float a, float b) {
  if (std::isnan(a) || std::isnan(b)) return std::numeric_limits<float>::quiet_NaN();
  if (a == 0.0f && b == 0.0f) return std::signbit(a) ? a : b;
  return a < b ? a : b;
}
float WasmMaxF32(float a, float b) {
  if (std::isnan(a) || std::isnan(b)) return std::numeric_limits<float>::quiet_NaN();
  if (a == 0.0f && b == 0.0f) return std::signbit(a) ? b : a;
  return a > b ? a : b;
}
double WasmMinF64(double a, double b) {
  if (std::isnan(a) || std::isnan(b)) return std::numeric_limits<double>::quiet_NaN();
  if (a == 0.0 && b == 0.0) return std::signbit(a) ? a : b;
  return a < b ? a : b;
}
double WasmMaxF64(double a, double b) {
  if (std::isnan(a) || std::isnan(b)) return std::numeric_limits<double>::quiet_NaN();
  if (a == 0.0 && b == 0.0) return std::signbit(a) ? b : a;
  return a > b ? a : b;
}

float WasmNearestF32(float a) {
  if (!std::isfinite(a) || a == 0.0f) return a;
  float r = std::nearbyint(a);
  if (r == 0.0f && std::signbit(a)) return -0.0f;
  return r;
}
double WasmNearestF64(double a) {
  if (!std::isfinite(a) || a == 0.0) return a;
  double r = std::nearbyint(a);
  if (r == 0.0 && std::signbit(a)) return -0.0;
  return r;
}

uint32_t Clz32(uint32_t v) { return v == 0 ? 32u : static_cast<uint32_t>(std::countl_zero(v)); }
uint32_t Ctz32(uint32_t v) { return v == 0 ? 32u : static_cast<uint32_t>(std::countr_zero(v)); }
uint32_t Popcnt32(uint32_t v) { return static_cast<uint32_t>(std::popcount(v)); }
uint64_t Clz64(uint64_t v) { return v == 0 ? 64u : static_cast<uint64_t>(std::countl_zero(v)); }
uint64_t Ctz64(uint64_t v) { return v == 0 ? 64u : static_cast<uint64_t>(std::countr_zero(v)); }
uint64_t Popcnt64(uint64_t v) { return static_cast<uint64_t>(std::popcount(v)); }

}  // namespace

// ---------------------------------------------------------------------------
// Module Decoder & Validator
// ---------------------------------------------------------------------------
CompileResult CompileModule(const uint8_t* bytes, size_t len, const std::string& source_url) {
  CompileResult res;
#if defined(CORK_ENABLE_RUST)
  {
    char err_buf[256] = {0};
    if (cork_rust_wasm_validate(bytes, len, err_buf, sizeof(err_buf)) == 0) {
      res.error = err_buf[0] ? std::string(err_buf) : std::string("invalid wasm binary");
      return res;
    }
  }
#endif
  if (!bytes || len < 8) {
    res.error = "expected magic word 00 61 73 6d, found truncated buffer";
    return res;
  }
  if (bytes[0] != 0x00 || bytes[1] != 0x61 || bytes[2] != 0x73 || bytes[3] != 0x6D) {
    res.error = "expected magic word 00 61 73 6d";
    return res;
  }
  if (bytes[4] != 0x01 || bytes[5] != 0x00 || bytes[6] != 0x00 || bytes[7] != 0x00) {
    res.error = "unknown binary version";
    return res;
  }

  auto mod = std::make_shared<Module>();
  mod->source_url = source_url;

  Reader r(bytes + 8, len - 8);
  // Track section ordering (DataCount=12 comes between Element=9 and Code=10).
  auto sectionOrder = [](uint8_t id) -> int32_t {
    if (id == 0) return -1;
    if (id == 12) return 10;  // DataCount before Code(11)
    if (id == 10) return 11;  // Code
    if (id == 11) return 12;  // Data
    return static_cast<int32_t>(id);
  };
  int32_t last_order = 0;

  while (!r.Eof()) {
    uint8_t sec_id = 0;
    uint32_t sec_len = 0;
    if (!r.ReadByte(sec_id) || !r.ReadU32(sec_len)) {
      res.error = "truncated section header";
      return res;
    }
    if (sec_id > 12) {
      res.error = "invalid section id";
      return res;
    }
    if (sec_len > r.Remaining()) {
      res.error = "section size exceeds remaining bytes";
      return res;
    }
    size_t sec_start_in_file = 8 + r.Pos();
    size_t sec_end_pos = r.Pos() + sec_len;

    if (sec_id != 0) {
      int32_t ord = sectionOrder(sec_id);
      if (ord <= last_order) {
        res.error = "unexpected section order";
        return res;
      }
      last_order = ord;
    }

    // Create a bounded sub-reader that keeps exact file offsets for code sections.
    Reader sr(bytes, sec_start_in_file + sec_len);
    // Advance sr to sec_start_in_file
    {
      uint8_t dummy = 0;
      (void)dummy;
    }
    // Use a helper reader starting at sec_start_in_file by slicing:
    Reader sec_r(bytes + sec_start_in_file, sec_len);

    switch (sec_id) {
      case 0: {  // Custom
        CustomSection cs;
        if (!sec_r.ReadString(cs.name)) {
          res.error = "invalid custom section name";
          return res;
        }
        cs.bytes.resize(sec_r.Remaining());
        if (!cs.bytes.empty()) {
          sec_r.ReadBytes(cs.bytes.data(), cs.bytes.size());
        }
        mod->custom_sections.push_back(std::move(cs));
        break;
      }

      case 1: {  // Type
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid type section"; return res; }
        mod->types.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          uint8_t form = 0;
          if (!sec_r.ReadByte(form) || form != 0x60) { res.error = "invalid functype tag"; return res; }
          FuncType ft;
          uint32_t np = 0, nr = 0;
          if (!sec_r.ReadU32(np)) { res.error = "invalid param count"; return res; }
          ft.params.resize(np);
          for (uint32_t j = 0; j < np; ++j) {
            if (!sec_r.ReadValType(ft.params[j])) { res.error = "invalid param type"; return res; }
          }
          if (!sec_r.ReadU32(nr)) { res.error = "invalid result count"; return res; }
          ft.results.resize(nr);
          for (uint32_t j = 0; j < nr; ++j) {
            if (!sec_r.ReadValType(ft.results[j])) { res.error = "invalid result type"; return res; }
          }
          mod->types.push_back(std::move(ft));
        }
        break;
      }

      case 2: {  // Import
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid import section"; return res; }
        mod->imports.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          ImportDesc imp;
          uint8_t kind = 0;
          if (!sec_r.ReadString(imp.module) || !sec_r.ReadString(imp.name) || !sec_r.ReadByte(kind)) {
            res.error = "truncated import entry";
            return res;
          }
          if (kind > 3) { res.error = "invalid import kind"; return res; }
          imp.kind = static_cast<ExternalKind>(kind);
          switch (imp.kind) {
            case ExternalKind::kFunc:
              if (!sec_r.ReadU32(imp.type_idx) || imp.type_idx >= mod->types.size()) {
                res.error = "invalid imported function type index";
                return res;
              }
              mod->num_imported_funcs++;
              break;
            case ExternalKind::kTable:
              if (!sec_r.ReadValType(imp.elem_type) || !sec_r.ReadLimits(imp.limits, 0xFFFFFFFFu)) {
                res.error = "invalid imported table";
                return res;
              }
              mod->num_imported_tables++;
              break;
            case ExternalKind::kMemory:
              if (!sec_r.ReadLimits(imp.limits, kMaxPages)) {
                res.error = "invalid imported memory";
                return res;
              }
              mod->num_imported_memories++;
              break;
            case ExternalKind::kGlobal: {
              uint8_t mut = 0;
              if (!sec_r.ReadValType(imp.global_type) || !sec_r.ReadByte(mut) || mut > 1) {
                res.error = "invalid imported global";
                return res;
              }
              imp.global_mutable = (mut == 1);
              mod->num_imported_globals++;
              break;
            }
          }
          mod->imports.push_back(std::move(imp));
        }
        break;
      }

      case 3: {  // Function
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid function section"; return res; }
        mod->func_type_indices.resize(count);
        for (uint32_t i = 0; i < count; ++i) {
          if (!sec_r.ReadU32(mod->func_type_indices[i]) ||
              mod->func_type_indices[i] >= mod->types.size()) {
            res.error = "invalid function type index";
            return res;
          }
        }
        break;
      }

      case 4: {  // Table
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid table section"; return res; }
        mod->tables.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          TableDecl td;
          if (!sec_r.ReadValType(td.elem_type) || !sec_r.ReadLimits(td.limits, 0xFFFFFFFFu)) {
            res.error = "invalid table declaration";
            return res;
          }
          mod->tables.push_back(td);
        }
        break;
      }

      case 5: {  // Memory
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid memory section"; return res; }
        mod->memories.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          MemoryDecl md;
          if (!sec_r.ReadLimits(md.limits, kMaxPages)) {
            res.error = "invalid memory limits";
            return res;
          }
          mod->memories.push_back(md);
        }
        break;
      }

      case 6: {  // Global
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid global section"; return res; }
        mod->globals.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          GlobalDecl gd;
          uint8_t mut = 0;
          if (!sec_r.ReadValType(gd.type) || !sec_r.ReadByte(mut) || mut > 1) {
            res.error = "invalid global header";
            return res;
          }
          gd.mutable_ = (mut == 1);
          if (!DecodeExpr(sec_r, gd.init_expr, res.error, true)) return res;
          mod->globals.push_back(std::move(gd));
        }
        break;
      }

      case 7: {  // Export
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid export section"; return res; }
        std::unordered_set<std::string> seen;
        mod->exports.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          ExportDesc ed;
          uint8_t kind = 0;
          if (!sec_r.ReadString(ed.name) || !sec_r.ReadByte(kind) || !sec_r.ReadU32(ed.index)) {
            res.error = "truncated export entry";
            return res;
          }
          if (kind > 3) { res.error = "invalid export kind"; return res; }
          if (!seen.insert(ed.name).second) { res.error = "duplicate export name"; return res; }
          ed.kind = static_cast<ExternalKind>(kind);
          mod->exports.push_back(std::move(ed));
        }
        break;
      }

      case 8: {  // Start
        uint32_t idx = 0;
        if (!sec_r.ReadU32(idx)) { res.error = "invalid start section"; return res; }
        mod->start_func = static_cast<int32_t>(idx);
        break;
      }

      case 9: {  // Element
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid element section"; return res; }
        mod->elements.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          ElemSegment seg;
          uint32_t flags = 0;
          if (!sec_r.ReadU32(flags)) { res.error = "invalid element flags"; return res; }
          if (flags == 0) {
            seg.mode = 0;
            seg.table_idx = 0;
            if (!DecodeExpr(sec_r, seg.offset_expr, res.error, true)) return res;
            uint32_t n = 0;
            if (!sec_r.ReadU32(n)) { res.error = "invalid elem vec"; return res; }
            seg.func_indices.resize(n);
            for (uint32_t j = 0; j < n; ++j) {
              uint32_t fi = 0;
              if (!sec_r.ReadU32(fi)) { res.error = "truncated elem funcidx"; return res; }
              seg.func_indices[j] = static_cast<int32_t>(fi);
            }
          } else if (flags == 1 || flags == 2 || flags == 3) {
            seg.mode = flags;
            if (flags == 2) {
              if (!sec_r.ReadU32(seg.table_idx)) { res.error = "invalid elem tableidx"; return res; }
              if (!DecodeExpr(sec_r, seg.offset_expr, res.error, true)) return res;
            }
            uint8_t elemkind = 0;
            if (!sec_r.ReadByte(elemkind) || elemkind != 0x00) { res.error = "invalid elemkind"; return res; }
            uint32_t n = 0;
            if (!sec_r.ReadU32(n)) { res.error = "invalid elem vec"; return res; }
            seg.func_indices.resize(n);
            for (uint32_t j = 0; j < n; ++j) {
              uint32_t fi = 0;
              if (!sec_r.ReadU32(fi)) { res.error = "truncated elem funcidx"; return res; }
              seg.func_indices[j] = static_cast<int32_t>(fi);
            }
          } else if (flags >= 4 && flags <= 7) {
            seg.mode = (flags == 4 || flags == 6) ? 0 : (flags == 5 ? 1 : 3);
            if (flags == 6) {
              if (!sec_r.ReadU32(seg.table_idx)) { res.error = "invalid elem tableidx"; return res; }
            }
            if (flags == 4 || flags == 6) {
              if (!DecodeExpr(sec_r, seg.offset_expr, res.error, true)) return res;
            }
            if (flags != 4) {
              if (!sec_r.ReadValType(seg.elem_type)) { res.error = "invalid elem reftype"; return res; }
            }
            uint32_t n = 0;
            if (!sec_r.ReadU32(n)) { res.error = "invalid elem expr vec"; return res; }
            seg.func_indices.resize(n, -1);
            for (uint32_t j = 0; j < n; ++j) {
              std::vector<ExprInstr> e;
              if (!DecodeExpr(sec_r, e, res.error, true)) return res;
              for (const auto& ins : e) {
                if (ins.op == 0xD2) seg.func_indices[j] = static_cast<int32_t>(ins.imm0);
                else if (ins.op == 0xD0) seg.func_indices[j] = -1;
              }
            }
          } else {
            res.error = "unsupported element segment flags";
            return res;
          }
          mod->elements.push_back(std::move(seg));
        }
        break;
      }

      case 12: {  // DataCount
        if (!sec_r.ReadU32(mod->data_count)) { res.error = "invalid datacount section"; return res; }
        mod->has_data_count = true;
        break;
      }

      case 10: {  // Code
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid code section"; return res; }
        if (count != mod->func_type_indices.size()) {
          res.error = "function and code section counts do not match";
          return res;
        }
        mod->codes.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          uint32_t body_size = 0;
          if (!sec_r.ReadU32(body_size) || body_size > sec_r.Remaining()) {
            res.error = "truncated function body";
            return res;
          }
          size_t body_file_offset = sec_start_in_file + sec_r.Pos();
          Reader br(bytes + body_file_offset, body_size);
          // Advance sec_r past body
          std::vector<uint8_t> skip_dummy;
          if (!sec_r.ReadBytes(nullptr, 0)) {}
          // Move sec_r forward by body_size safely:
          for (uint32_t s = 0; s < body_size; ++s) {
            uint8_t tmp = 0;
            sec_r.ReadByte(tmp);
          }

          FuncBody fb;
          fb.body_offset = static_cast<uint32_t>(body_file_offset);
          uint32_t local_decls = 0;
          if (!br.ReadU32(local_decls)) { res.error = "invalid local decl count"; return res; }
          for (uint32_t d = 0; d < local_decls; ++d) {
            uint32_t n = 0;
            ValType vt;
            if (!br.ReadU32(n) || !br.ReadValType(vt)) {
              res.error = "invalid local declaration";
              return res;
            }
            if (fb.locals.size() + n > 50000u) {
              res.error = "too many locals";
              return res;
            }
            fb.locals.insert(fb.locals.end(), n, vt);
          }
          if (!DecodeExpr(br, fb.code, res.error, false)) return res;
          if (!br.Eof()) {
            res.error = "trailing bytes in function body";
            return res;
          }
          // Fix up instruction offsets to be exact offsets from start of the .wasm file!
          for (auto& ins : fb.code) {
            ins.offset += fb.body_offset;
          }
          mod->codes.push_back(std::move(fb));
        }
        break;
      }

      case 11: {  // Data
        uint32_t count = 0;
        if (!sec_r.ReadU32(count)) { res.error = "invalid data section"; return res; }
        if (mod->has_data_count && count != mod->data_count) {
          res.error = "data count mismatch";
          return res;
        }
        mod->datas.reserve(count);
        for (uint32_t i = 0; i < count; ++i) {
          DataSegment ds;
          uint32_t flags = 0;
          if (!sec_r.ReadU32(flags) || flags > 2) { res.error = "invalid data segment flags"; return res; }
          ds.mode = flags;
          if (flags == 2) {
            if (!sec_r.ReadU32(ds.mem_idx)) { res.error = "invalid data memidx"; return res; }
          }
          if (flags == 0 || flags == 2) {
            if (!DecodeExpr(sec_r, ds.offset_expr, res.error, true)) return res;
          }
          uint32_t n = 0;
          if (!sec_r.ReadU32(n) || n > sec_r.Remaining()) {
            res.error = "truncated data segment bytes";
            return res;
          }
          ds.bytes.resize(n);
          if (n > 0) sec_r.ReadBytes(ds.bytes.data(), n);
          mod->datas.push_back(std::move(ds));
        }
        break;
      }
    }

    if (!sec_r.Eof()) {
      res.error = "section size mismatch (trailing bytes)";
      return res;
    }
    // Advance outer reader past section payload
    while (r.Pos() < sec_end_pos) {
      uint8_t tmp = 0;
      r.ReadByte(tmp);
    }
  }

  if (mod->func_type_indices.size() != mod->codes.size()) {
    res.error = "function and code section counts do not match";
    return res;
  }

  res.ok = true;
  res.module = std::move(mod);
  return res;
}

// ---------------------------------------------------------------------------
// Instantiation
// ---------------------------------------------------------------------------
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

  // 4. Globals: imported + defined
  inst->globals = imported_globals;
  for (const auto& gd : mod->globals) {
    auto g = std::make_shared<GlobalObject>();
    g->type = gd.type;
    g->mutable_ = gd.mutable_;
    g->value = EvalConstExpr(gd.init_expr, inst->globals);
    g->value.type = gd.type;
    inst->globals.push_back(std::move(g));
  }

  // 5. Initialize active element segments
  inst->elem_dropped.assign(mod->elements.size(), false);
  for (size_t i = 0; i < mod->elements.size(); ++i) {
    const auto& seg = mod->elements[i];
    if (seg.mode == 0 || seg.mode == 2) {
      if (seg.table_idx >= inst->tables.size()) {
        out_error = "unknown table in element segment";
        out_is_link_error = true;
        return false;
      }
      auto& tbl = inst->tables[seg.table_idx];
      uint32_t offset = static_cast<uint32_t>(EvalConstExpr(seg.offset_expr, inst->globals).u.i32);
      if (static_cast<uint64_t>(offset) + seg.func_indices.size() > tbl->elems.size()) {
        out_error = "elements segment does not fit";
        out_is_link_error = true;
        return false;
      }
      for (size_t j = 0; j < seg.func_indices.size(); ++j) {
        tbl->elems[offset + j] = seg.func_indices[j];
      }
      inst->elem_dropped[i] = true;
    } else if (seg.mode == 3) {
      inst->elem_dropped[i] = true;
    }
  }

  // 6. Initialize active data segments
  inst->data_dropped.assign(mod->datas.size(), false);
  for (size_t i = 0; i < mod->datas.size(); ++i) {
    const auto& ds = mod->datas[i];
    if (ds.mode == 0 || ds.mode == 2) {
      if (ds.mem_idx >= inst->memories.size()) {
        out_error = "unknown memory in data segment";
        out_is_link_error = true;
        return false;
      }
      auto& mem = inst->memories[ds.mem_idx];
      uint32_t offset = static_cast<uint32_t>(EvalConstExpr(ds.offset_expr, inst->globals).u.i32);
      if (static_cast<uint64_t>(offset) + ds.bytes.size() > mem->ByteLength()) {
        out_error = "data segment does not fit";
        out_is_link_error = true;
        return false;
      }
      if (!ds.bytes.empty()) {
        std::memcpy(mem->Data() + offset, ds.bytes.data(), ds.bytes.size());
      }
      inst->data_dropped[i] = true;
    }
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

// ---------------------------------------------------------------------------
// Stack-Machine Interpreter
// ---------------------------------------------------------------------------
bool CallFunction(Instance& inst,
                  uint32_t func_idx,
                  const std::vector<Val>& args,
                  std::vector<Val>& results,
                  TrapInfo& trap,
                  uint32_t depth) {
  if (depth >= kMaxCallDepth) {
    trap.trapped = true;
    trap.message = "Maximum call stack size exceeded";
    trap.func_index = func_idx;
    return false;
  }
  if (func_idx >= inst.funcs.size()) {
    trap.trapped = true;
    trap.message = "function index out of bounds";
    trap.func_index = func_idx;
    return false;
  }

  const FuncEntry& fe = inst.funcs[func_idx];
  if (fe.is_host) {
    if (!inst.host_call) {
      trap.trapped = true;
      trap.message = "missing host function trampoline";
      trap.func_index = func_idx;
      return false;
    }
    std::string err_msg;
    if (!inst.host_call(fe.host_id, args, results, err_msg)) {
      trap.trapped = true;
      trap.message = err_msg;
      trap.func_index = func_idx;
      return false;
    }
    return true;
  }

  const Module& mod = *inst.module;
  const FuncBody& body = mod.codes[fe.body_idx];
  const auto& code = body.code;

  // Locals = params + declared locals (zero-initialized).
  std::vector<Val> locals;
  locals.reserve(fe.sig.params.size() + body.locals.size());
  for (size_t i = 0; i < fe.sig.params.size(); ++i) {
    if (i < args.size()) {
      locals.push_back(args[i]);
    } else {
      Val z;
      z.type = fe.sig.params[i];
      if (z.type == ValType::kFuncRef || z.type == ValType::kExternRef) z.u.ref = -1;
      locals.push_back(z);
    }
  }
  for (ValType vt : body.locals) {
    Val z;
    z.type = vt;
    if (vt == ValType::kFuncRef || vt == ValType::kExternRef) z.u.ref = -1;
    locals.push_back(z);
  }

  struct Label {
    uint32_t target_pc;    // loop: loop start pc; block/if: end pc
    uint32_t stack_height;
    uint32_t arity;        // branch value arity (loop: param_count; block/if: result_count)
    uint32_t result_arity; // end value arity
    bool is_loop;
  };

  auto blockArity = [&](int64_t bt, uint32_t& p_cnt, uint32_t& r_cnt) {
    if (bt == -64 || bt == 0x40) {  // void (0x40 signed is -64 in s33? 0x40 is +64 in 1-byte? No: 0x40 has bit 6 set -> -64!)
      p_cnt = 0; r_cnt = 0;
    } else if (bt < 0) {
      // Single valtype (-1=i32, -2=i64, -3=f32, -4=f64, -16=funcref, -17=externref)
      p_cnt = 0; r_cnt = 1;
    } else {
      uint32_t tidx = static_cast<uint32_t>(bt);
      if (tidx < mod.types.size()) {
        p_cnt = static_cast<uint32_t>(mod.types[tidx].params.size());
        r_cnt = static_cast<uint32_t>(mod.types[tidx].results.size());
      } else {
        p_cnt = 0; r_cnt = 0;
      }
    }
  };

  std::vector<Val> stack;
  stack.reserve(64);
  std::vector<Label> labels;
  labels.reserve(16);
  // Function-level implicit label
  labels.push_back({static_cast<uint32_t>(code.size() - 1), 0,
                    static_cast<uint32_t>(fe.sig.results.size()),
                    static_cast<uint32_t>(fe.sig.results.size()), false});

  auto setTrap = [&](const char* msg, uint32_t off) -> bool {
    trap.trapped = true;
    trap.message = msg;
    trap.func_index = func_idx;
    trap.bytecode_offset = off;
    return false;
  };

  auto doBranch = [&](uint32_t label_depth, uint32_t& pc) {
    size_t target_idx = labels.size() - 1 - label_depth;
    Label lbl = labels[target_idx];
    // Preserve top `lbl.arity` values
    std::vector<Val> keep;
    if (lbl.arity > 0) {
      keep.assign(stack.end() - lbl.arity, stack.end());
    }
    stack.resize(lbl.stack_height);
    for (const auto& v : keep) stack.push_back(v);
    if (lbl.is_loop) {
      labels.resize(target_idx + 1);
      pc = lbl.target_pc;  // loop start (next iteration increments to loop+1)
    } else {
      labels.resize(target_idx);
      pc = lbl.target_pc;  // points to `end` (loop increments past `end`)
    }
  };

  auto popVal = [&]() -> Val {
    Val v = stack.back();
    stack.pop_back();
    return v;
  };

  for (uint32_t pc = 0; pc < code.size(); ++pc) {
    const ExprInstr& ins = code[pc];
    switch (ins.op) {
      case 0x00:  // unreachable
        return setTrap("unreachable", ins.offset);

      case 0x01:  // nop
        break;

      case 0x02: {  // block
        uint32_t p = 0, r = 0;
        blockArity(ins.imm64, p, r);
        labels.push_back({ins.imm1, static_cast<uint32_t>(stack.size() - p), r, r, false});
        break;
      }

      case 0x03: {  // loop
        uint32_t p = 0, r = 0;
        blockArity(ins.imm64, p, r);
        labels.push_back({pc, static_cast<uint32_t>(stack.size() - p), p, r, true});
        break;
      }

      case 0x04: {  // if
        int32_t cond = popVal().u.i32;
        uint32_t p = 0, r = 0;
        blockArity(ins.imm64, p, r);
        if (cond != 0) {
          labels.push_back({ins.imm1, static_cast<uint32_t>(stack.size() - p), r, r, false});
        } else {
          if (ins.imm0 != 0) {
            // Jump to else body
            labels.push_back({ins.imm1, static_cast<uint32_t>(stack.size() - p), r, r, false});
            pc = ins.imm0;  // loop increments to else+1
          } else {
            pc = ins.imm1;  // no else: skip to end
          }
        }
        break;
      }

      case 0x05: {  // else (reached at end of then-branch)
        labels.pop_back();
        pc = ins.imm1;  // skip to end
        break;
      }

      case 0x0B: {  // end
        if (!labels.empty()) labels.pop_back();
        if (labels.empty()) {
          // Function return
          results.clear();
          size_t nr = fe.sig.results.size();
          if (nr > 0 && stack.size() >= nr) {
            results.assign(stack.end() - nr, stack.end());
          }
          return true;
        }
        break;
      }

      case 0x0C: {  // br
        doBranch(ins.imm0, pc);
        if (labels.empty()) {
          results.clear();
          size_t nr = fe.sig.results.size();
          if (nr > 0 && stack.size() >= nr) {
            results.assign(stack.end() - nr, stack.end());
          }
          return true;
        }
        break;
      }

      case 0x0D: {  // br_if
        int32_t cond = popVal().u.i32;
        if (cond != 0) {
          doBranch(ins.imm0, pc);
          if (labels.empty()) {
            results.clear();
            size_t nr = fe.sig.results.size();
            if (nr > 0 && stack.size() >= nr) {
              results.assign(stack.end() - nr, stack.end());
            }
            return true;
          }
        }
        break;
      }

      case 0x0E: {  // br_table
        uint32_t idx = static_cast<uint32_t>(popVal().u.i32);
        uint32_t target = idx < ins.br_targets.size() ? ins.br_targets[idx] : ins.imm0;
        doBranch(target, pc);
        if (labels.empty()) {
          results.clear();
          size_t nr = fe.sig.results.size();
          if (nr > 0 && stack.size() >= nr) {
            results.assign(stack.end() - nr, stack.end());
          }
          return true;
        }
        break;
      }

      case 0x0F: {  // return
        results.clear();
        size_t nr = fe.sig.results.size();
        if (nr > 0 && stack.size() >= nr) {
          results.assign(stack.end() - nr, stack.end());
        }
        return true;
      }

      case 0x10: {  // call
        uint32_t callee = ins.imm0;
        if (callee >= inst.funcs.size()) return setTrap("function index out of bounds", ins.offset);
        const FuncType& sig = inst.funcs[callee].sig;
        std::vector<Val> cargs(sig.params.size());
        for (size_t i = sig.params.size(); i > 0; --i) cargs[i - 1] = popVal();
        std::vector<Val> cres;
        if (!CallFunction(inst, callee, cargs, cres, trap, depth + 1)) return false;
        for (const auto& v : cres) stack.push_back(v);
        break;
      }

      case 0x11: {  // call_indirect
        uint32_t type_idx = ins.imm0;
        uint32_t table_idx = ins.imm1;
        uint32_t elem_idx = static_cast<uint32_t>(popVal().u.i32);
        if (table_idx >= inst.tables.size()) return setTrap("undefined element", ins.offset);
        auto& tbl = inst.tables[table_idx];
        if (elem_idx >= tbl->elems.size()) return setTrap("undefined element", ins.offset);
        int32_t callee = tbl->elems[elem_idx];
        if (callee < 0 || static_cast<uint32_t>(callee) >= inst.funcs.size()) {
          return setTrap("uninitialized element", ins.offset);
        }
        if (type_idx >= mod.types.size() || inst.funcs[callee].sig != mod.types[type_idx]) {
          return setTrap("indirect call type mismatch", ins.offset);
        }
        const FuncType& sig = inst.funcs[callee].sig;
        std::vector<Val> cargs(sig.params.size());
        for (size_t i = sig.params.size(); i > 0; --i) cargs[i - 1] = popVal();
        std::vector<Val> cres;
        if (!CallFunction(inst, static_cast<uint32_t>(callee), cargs, cres, trap, depth + 1)) return false;
        for (const auto& v : cres) stack.push_back(v);
        break;
      }

      case 0x1A:  // drop
        stack.pop_back();
        break;

      case 0x1B:  // select
      case 0x1C: {  // select t*
        int32_t c = popVal().u.i32;
        Val v2 = popVal();
        Val v1 = popVal();
        stack.push_back(c != 0 ? v1 : v2);
        break;
      }

      case 0x20: stack.push_back(locals[ins.imm0]); break;
      case 0x21: locals[ins.imm0] = popVal(); break;
      case 0x22: locals[ins.imm0] = stack.back(); break;
      case 0x23: stack.push_back(inst.globals[ins.imm0]->value); break;
      case 0x24: inst.globals[ins.imm0]->value = popVal(); break;

      case 0x25: {  // table.get
        uint32_t idx = static_cast<uint32_t>(popVal().u.i32);
        auto& tbl = inst.tables[ins.imm0];
        if (idx >= tbl->elems.size()) return setTrap("out of bounds table access", ins.offset);
        stack.push_back(Val::MakeRef(tbl->elem_type, tbl->elems[idx]));
        break;
      }
      case 0x26: {  // table.set
        Val v = popVal();
        uint32_t idx = static_cast<uint32_t>(popVal().u.i32);
        auto& tbl = inst.tables[ins.imm0];
        if (idx >= tbl->elems.size()) return setTrap("out of bounds table access", ins.offset);
        tbl->elems[idx] = v.u.ref;
        break;
      }

      // Memory loads (0x28..0x35)
      case 0x28: case 0x29: case 0x2A: case 0x2B:
      case 0x2C: case 0x2D: case 0x2E: case 0x2F:
      case 0x30: case 0x31: case 0x32: case 0x33:
      case 0x34: case 0x35: {
        uint32_t base = static_cast<uint32_t>(popVal().u.i32);
        if (inst.memories.empty()) return setTrap("memory access out of bounds", ins.offset);
        auto& mem = inst.memories[0];
        uint64_t ea = static_cast<uint64_t>(base) + static_cast<uint64_t>(ins.imm0);
        uint32_t sz = 4;
        if (ins.op == 0x29 || ins.op == 0x2B) sz = 8;
        else if (ins.op == 0x2C || ins.op == 0x2D || ins.op == 0x30 || ins.op == 0x31) sz = 1;
        else if (ins.op == 0x2E || ins.op == 0x2F || ins.op == 0x32 || ins.op == 0x33) sz = 2;
        if (ea + sz > mem->ByteLength()) return setTrap("memory access out of bounds", ins.offset);
        const uint8_t* p = mem->Data() + ea;
        switch (ins.op) {
          case 0x28: stack.push_back(Val::MakeI32(LoadUnaligned<int32_t>(p))); break;
          case 0x29: stack.push_back(Val::MakeI64(LoadUnaligned<int64_t>(p))); break;
          case 0x2A: stack.push_back(Val::MakeF32(LoadUnaligned<float>(p))); break;
          case 0x2B: stack.push_back(Val::MakeF64(LoadUnaligned<double>(p))); break;
          case 0x2C: stack.push_back(Val::MakeI32(static_cast<int32_t>(LoadUnaligned<int8_t>(p)))); break;
          case 0x2D: stack.push_back(Val::MakeI32(static_cast<int32_t>(LoadUnaligned<uint8_t>(p)))); break;
          case 0x2E: stack.push_back(Val::MakeI32(static_cast<int32_t>(LoadUnaligned<int16_t>(p)))); break;
          case 0x2F: stack.push_back(Val::MakeI32(static_cast<int32_t>(LoadUnaligned<uint16_t>(p)))); break;
          case 0x30: stack.push_back(Val::MakeI64(static_cast<int64_t>(LoadUnaligned<int8_t>(p)))); break;
          case 0x31: stack.push_back(Val::MakeI64(static_cast<int64_t>(LoadUnaligned<uint8_t>(p)))); break;
          case 0x32: stack.push_back(Val::MakeI64(static_cast<int64_t>(LoadUnaligned<int16_t>(p)))); break;
          case 0x33: stack.push_back(Val::MakeI64(static_cast<int64_t>(LoadUnaligned<uint16_t>(p)))); break;
          case 0x34: stack.push_back(Val::MakeI64(static_cast<int64_t>(LoadUnaligned<int32_t>(p)))); break;
          case 0x35: stack.push_back(Val::MakeI64(static_cast<int64_t>(LoadUnaligned<uint32_t>(p)))); break;
        }
        break;
      }

      // Memory stores (0x36..0x3E)
      case 0x36: case 0x37: case 0x38: case 0x39:
      case 0x3A: case 0x3B: case 0x3C: case 0x3D: case 0x3E: {
        Val v = popVal();
        uint32_t base = static_cast<uint32_t>(popVal().u.i32);
        if (inst.memories.empty()) return setTrap("memory access out of bounds", ins.offset);
        auto& mem = inst.memories[0];
        uint64_t ea = static_cast<uint64_t>(base) + static_cast<uint64_t>(ins.imm0);
        uint32_t sz = 4;
        if (ins.op == 0x37 || ins.op == 0x39) sz = 8;
        else if (ins.op == 0x3A || ins.op == 0x3C) sz = 1;
        else if (ins.op == 0x3B || ins.op == 0x3D) sz = 2;
        if (ea + sz > mem->ByteLength()) return setTrap("memory access out of bounds", ins.offset);
        uint8_t* p = mem->Data() + ea;
        switch (ins.op) {
          case 0x36: StoreUnaligned<int32_t>(p, v.u.i32); break;
          case 0x37: StoreUnaligned<int64_t>(p, v.u.i64); break;
          case 0x38: StoreUnaligned<float>(p, v.u.f32); break;
          case 0x39: StoreUnaligned<double>(p, v.u.f64); break;
          case 0x3A: StoreUnaligned<uint8_t>(p, static_cast<uint8_t>(v.u.i32)); break;
          case 0x3B: StoreUnaligned<uint16_t>(p, static_cast<uint16_t>(v.u.i32)); break;
          case 0x3C: StoreUnaligned<uint8_t>(p, static_cast<uint8_t>(v.u.i64)); break;
          case 0x3D: StoreUnaligned<uint16_t>(p, static_cast<uint16_t>(v.u.i64)); break;
          case 0x3E: StoreUnaligned<uint32_t>(p, static_cast<uint32_t>(v.u.i64)); break;
        }
        break;
      }

      case 0x3F:  // memory.size
        stack.push_back(Val::MakeI32(static_cast<int32_t>(inst.memories[0]->pages)));
        break;

      case 0x40: {  // memory.grow
        uint32_t delta = static_cast<uint32_t>(popVal().u.i32);
        stack.push_back(Val::MakeI32(inst.memories[0]->Grow(delta)));
        break;
      }

      // Constants
      case 0x41: stack.push_back(Val::MakeI32(static_cast<int32_t>(ins.imm64))); break;
      case 0x42: stack.push_back(Val::MakeI64(ins.imm64)); break;
      case 0x43: {
        uint32_t bits = static_cast<uint32_t>(ins.imm64);
        float f = 0.0f; std::memcpy(&f, &bits, 4);
        stack.push_back(Val::MakeF32(f));
        break;
      }
      case 0x44: {
        uint64_t bits = static_cast<uint64_t>(ins.imm64);
        double d = 0.0; std::memcpy(&d, &bits, 8);
        stack.push_back(Val::MakeF64(d));
        break;
      }

      // i32 comparisons (0x45..0x4F)
      case 0x45: { int32_t a = popVal().u.i32; stack.push_back(Val::MakeI32(a == 0 ? 1 : 0)); break; }
      case 0x46: { int32_t b = popVal().u.i32, a = popVal().u.i32; stack.push_back(Val::MakeI32(a == b)); break; }
      case 0x47: { int32_t b = popVal().u.i32, a = popVal().u.i32; stack.push_back(Val::MakeI32(a != b)); break; }
      case 0x48: { int32_t b = popVal().u.i32, a = popVal().u.i32; stack.push_back(Val::MakeI32(a < b)); break; }
      case 0x49: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(a < b)); break; }
      case 0x4A: { int32_t b = popVal().u.i32, a = popVal().u.i32; stack.push_back(Val::MakeI32(a > b)); break; }
      case 0x4B: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(a > b)); break; }
      case 0x4C: { int32_t b = popVal().u.i32, a = popVal().u.i32; stack.push_back(Val::MakeI32(a <= b)); break; }
      case 0x4D: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(a <= b)); break; }
      case 0x4E: { int32_t b = popVal().u.i32, a = popVal().u.i32; stack.push_back(Val::MakeI32(a >= b)); break; }
      case 0x4F: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(a >= b)); break; }

      // i64 comparisons (0x50..0x5A)
      case 0x50: { int64_t a = popVal().u.i64; stack.push_back(Val::MakeI32(a == 0 ? 1 : 0)); break; }
      case 0x51: { int64_t b = popVal().u.i64, a = popVal().u.i64; stack.push_back(Val::MakeI32(a == b)); break; }
      case 0x52: { int64_t b = popVal().u.i64, a = popVal().u.i64; stack.push_back(Val::MakeI32(a != b)); break; }
      case 0x53: { int64_t b = popVal().u.i64, a = popVal().u.i64; stack.push_back(Val::MakeI32(a < b)); break; }
      case 0x54: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI32(a < b)); break; }
      case 0x55: { int64_t b = popVal().u.i64, a = popVal().u.i64; stack.push_back(Val::MakeI32(a > b)); break; }
      case 0x56: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI32(a > b)); break; }
      case 0x57: { int64_t b = popVal().u.i64, a = popVal().u.i64; stack.push_back(Val::MakeI32(a <= b)); break; }
      case 0x58: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI32(a <= b)); break; }
      case 0x59: { int64_t b = popVal().u.i64, a = popVal().u.i64; stack.push_back(Val::MakeI32(a >= b)); break; }
      case 0x5A: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI32(a >= b)); break; }

      // f32 comparisons (0x5B..0x60)
      case 0x5B: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeI32(a == b)); break; }
      case 0x5C: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeI32(a != b)); break; }
      case 0x5D: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeI32(a < b)); break; }
      case 0x5E: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeI32(a > b)); break; }
      case 0x5F: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeI32(a <= b)); break; }
      case 0x60: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeI32(a >= b)); break; }

      // f64 comparisons (0x61..0x66)
      case 0x61: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeI32(a == b)); break; }
      case 0x62: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeI32(a != b)); break; }
      case 0x63: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeI32(a < b)); break; }
      case 0x64: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeI32(a > b)); break; }
      case 0x65: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeI32(a <= b)); break; }
      case 0x66: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeI32(a >= b)); break; }

      // i32 numeric ops (0x67..0x78)
      case 0x67: stack.push_back(Val::MakeI32(static_cast<int32_t>(Clz32(static_cast<uint32_t>(popVal().u.i32))))); break;
      case 0x68: stack.push_back(Val::MakeI32(static_cast<int32_t>(Ctz32(static_cast<uint32_t>(popVal().u.i32))))); break;
      case 0x69: stack.push_back(Val::MakeI32(static_cast<int32_t>(Popcnt32(static_cast<uint32_t>(popVal().u.i32))))); break;
      case 0x6A: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a + b))); break; }
      case 0x6B: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a - b))); break; }
      case 0x6C: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a * b))); break; }
      case 0x6D: {
        int32_t b = popVal().u.i32, a = popVal().u.i32;
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        if (a == std::numeric_limits<int32_t>::min() && b == -1) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI32(a / b));
        break;
      }
      case 0x6E: {
        uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32);
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        stack.push_back(Val::MakeI32(static_cast<int32_t>(a / b)));
        break;
      }
      case 0x6F: {
        int32_t b = popVal().u.i32, a = popVal().u.i32;
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        if (a == std::numeric_limits<int32_t>::min() && b == -1) { stack.push_back(Val::MakeI32(0)); break; }
        stack.push_back(Val::MakeI32(a % b));
        break;
      }
      case 0x70: {
        uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32);
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        stack.push_back(Val::MakeI32(static_cast<int32_t>(a % b)));
        break;
      }
      case 0x71: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a & b))); break; }
      case 0x72: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a | b))); break; }
      case 0x73: { uint32_t b = static_cast<uint32_t>(popVal().u.i32), a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a ^ b))); break; }
      case 0x74: { uint32_t b = static_cast<uint32_t>(popVal().u.i32) & 31u, a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a << b))); break; }
      case 0x75: { uint32_t b = static_cast<uint32_t>(popVal().u.i32) & 31u; int32_t a = popVal().u.i32; stack.push_back(Val::MakeI32(a >> b)); break; }
      case 0x76: { uint32_t b = static_cast<uint32_t>(popVal().u.i32) & 31u, a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(a >> b))); break; }
      case 0x77: { uint32_t b = static_cast<uint32_t>(popVal().u.i32) & 31u, a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(std::rotl(a, static_cast<int>(b))))); break; }
      case 0x78: { uint32_t b = static_cast<uint32_t>(popVal().u.i32) & 31u, a = static_cast<uint32_t>(popVal().u.i32); stack.push_back(Val::MakeI32(static_cast<int32_t>(std::rotr(a, static_cast<int>(b))))); break; }

      // i64 numeric ops (0x79..0x8A)
      case 0x79: stack.push_back(Val::MakeI64(static_cast<int64_t>(Clz64(static_cast<uint64_t>(popVal().u.i64))))); break;
      case 0x7A: stack.push_back(Val::MakeI64(static_cast<int64_t>(Ctz64(static_cast<uint64_t>(popVal().u.i64))))); break;
      case 0x7B: stack.push_back(Val::MakeI64(static_cast<int64_t>(Popcnt64(static_cast<uint64_t>(popVal().u.i64))))); break;
      case 0x7C: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a + b))); break; }
      case 0x7D: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a - b))); break; }
      case 0x7E: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a * b))); break; }
      case 0x7F: {
        int64_t b = popVal().u.i64, a = popVal().u.i64;
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        if (a == std::numeric_limits<int64_t>::min() && b == -1) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI64(a / b));
        break;
      }
      case 0x80: {
        uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64);
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        stack.push_back(Val::MakeI64(static_cast<int64_t>(a / b)));
        break;
      }
      case 0x81: {
        int64_t b = popVal().u.i64, a = popVal().u.i64;
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        if (a == std::numeric_limits<int64_t>::min() && b == -1) { stack.push_back(Val::MakeI64(0)); break; }
        stack.push_back(Val::MakeI64(a % b));
        break;
      }
      case 0x82: {
        uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64);
        if (b == 0) return setTrap("integer divide by zero", ins.offset);
        stack.push_back(Val::MakeI64(static_cast<int64_t>(a % b)));
        break;
      }
      case 0x83: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a & b))); break; }
      case 0x84: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a | b))); break; }
      case 0x85: { uint64_t b = static_cast<uint64_t>(popVal().u.i64), a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a ^ b))); break; }
      case 0x86: { uint32_t b = static_cast<uint32_t>(popVal().u.i64) & 63u; uint64_t a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a << b))); break; }
      case 0x87: { uint32_t b = static_cast<uint32_t>(popVal().u.i64) & 63u; int64_t a = popVal().u.i64; stack.push_back(Val::MakeI64(a >> b)); break; }
      case 0x88: { uint32_t b = static_cast<uint32_t>(popVal().u.i64) & 63u; uint64_t a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(a >> b))); break; }
      case 0x89: { uint32_t b = static_cast<uint32_t>(popVal().u.i64) & 63u; uint64_t a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(std::rotl(a, static_cast<int>(b))))); break; }
      case 0x8A: { uint32_t b = static_cast<uint32_t>(popVal().u.i64) & 63u; uint64_t a = static_cast<uint64_t>(popVal().u.i64); stack.push_back(Val::MakeI64(static_cast<int64_t>(std::rotr(a, static_cast<int>(b))))); break; }

      // f32 numeric ops (0x8B..0x98)
      case 0x8B: stack.push_back(Val::MakeF32(std::fabs(popVal().u.f32))); break;
      case 0x8C: stack.push_back(Val::MakeF32(-popVal().u.f32)); break;
      case 0x8D: stack.push_back(Val::MakeF32(std::ceil(popVal().u.f32))); break;
      case 0x8E: stack.push_back(Val::MakeF32(std::floor(popVal().u.f32))); break;
      case 0x8F: stack.push_back(Val::MakeF32(std::trunc(popVal().u.f32))); break;
      case 0x90: stack.push_back(Val::MakeF32(WasmNearestF32(popVal().u.f32))); break;
      case 0x91: stack.push_back(Val::MakeF32(std::sqrt(popVal().u.f32))); break;
      case 0x92: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeF32(a + b)); break; }
      case 0x93: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeF32(a - b)); break; }
      case 0x94: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeF32(a * b)); break; }
      case 0x95: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeF32(a / b)); break; }
      case 0x96: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeF32(WasmMinF32(a, b))); break; }
      case 0x97: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeF32(WasmMaxF32(a, b))); break; }
      case 0x98: { float b = popVal().u.f32, a = popVal().u.f32; stack.push_back(Val::MakeF32(std::copysign(a, b))); break; }

      // f64 numeric ops (0x99..0xA6)
      case 0x99: stack.push_back(Val::MakeF64(std::fabs(popVal().u.f64))); break;
      case 0x9A: stack.push_back(Val::MakeF64(-popVal().u.f64)); break;
      case 0x9B: stack.push_back(Val::MakeF64(std::ceil(popVal().u.f64))); break;
      case 0x9C: stack.push_back(Val::MakeF64(std::floor(popVal().u.f64))); break;
      case 0x9D: stack.push_back(Val::MakeF64(std::trunc(popVal().u.f64))); break;
      case 0x9E: stack.push_back(Val::MakeF64(WasmNearestF64(popVal().u.f64))); break;
      case 0x9F: stack.push_back(Val::MakeF64(std::sqrt(popVal().u.f64))); break;
      case 0xA0: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeF64(a + b)); break; }
      case 0xA1: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeF64(a - b)); break; }
      case 0xA2: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeF64(a * b)); break; }
      case 0xA3: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeF64(a / b)); break; }
      case 0xA4: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeF64(WasmMinF64(a, b))); break; }
      case 0xA5: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeF64(WasmMaxF64(a, b))); break; }
      case 0xA6: { double b = popVal().u.f64, a = popVal().u.f64; stack.push_back(Val::MakeF64(std::copysign(a, b))); break; }

      // Conversions (0xA7..0xC4)
      case 0xA7: stack.push_back(Val::MakeI32(static_cast<int32_t>(popVal().u.i64))); break;
      case 0xA8: {
        float v = popVal().u.f32;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v < -2147483648.0f || v >= 2147483648.0f) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI32(static_cast<int32_t>(v)));
        break;
      }
      case 0xA9: {
        float v = popVal().u.f32;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v <= -1.0f || v >= 4294967296.0f) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI32(static_cast<int32_t>(static_cast<uint32_t>(v))));
        break;
      }
      case 0xAA: {
        double v = popVal().u.f64;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v <= -2147483649.0 || v >= 2147483648.0) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI32(static_cast<int32_t>(v)));
        break;
      }
      case 0xAB: {
        double v = popVal().u.f64;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v <= -1.0 || v >= 4294967296.0) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI32(static_cast<int32_t>(static_cast<uint32_t>(v))));
        break;
      }
      case 0xAC: stack.push_back(Val::MakeI64(static_cast<int64_t>(popVal().u.i32))); break;
      case 0xAD: stack.push_back(Val::MakeI64(static_cast<int64_t>(static_cast<uint32_t>(popVal().u.i32)))); break;
      case 0xAE: {
        float v = popVal().u.f32;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v < -9223372036854775808.0f || v >= 9223372036854775808.0f) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI64(static_cast<int64_t>(v)));
        break;
      }
      case 0xAF: {
        float v = popVal().u.f32;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v <= -1.0f || v >= 18446744073709551616.0f) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI64(static_cast<int64_t>(static_cast<uint64_t>(v))));
        break;
      }
      case 0xB0: {
        double v = popVal().u.f64;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v < -9223372036854775808.0 || v >= 9223372036854775808.0) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI64(static_cast<int64_t>(v)));
        break;
      }
      case 0xB1: {
        double v = popVal().u.f64;
        if (std::isnan(v)) return setTrap("invalid conversion to integer", ins.offset);
        if (v <= -1.0 || v >= 18446744073709551616.0) return setTrap("integer overflow", ins.offset);
        stack.push_back(Val::MakeI64(static_cast<int64_t>(static_cast<uint64_t>(v))));
        break;
      }
      case 0xB2: stack.push_back(Val::MakeF32(static_cast<float>(popVal().u.i32))); break;
      case 0xB3: stack.push_back(Val::MakeF32(static_cast<float>(static_cast<uint32_t>(popVal().u.i32)))); break;
      case 0xB4: stack.push_back(Val::MakeF32(static_cast<float>(popVal().u.i64))); break;
      case 0xB5: stack.push_back(Val::MakeF32(static_cast<float>(static_cast<uint64_t>(popVal().u.i64)))); break;
      case 0xB6: stack.push_back(Val::MakeF32(static_cast<float>(popVal().u.f64))); break;
      case 0xB7: stack.push_back(Val::MakeF64(static_cast<double>(popVal().u.i32))); break;
      case 0xB8: stack.push_back(Val::MakeF64(static_cast<double>(static_cast<uint32_t>(popVal().u.i32)))); break;
      case 0xB9: stack.push_back(Val::MakeF64(static_cast<double>(popVal().u.i64))); break;
      case 0xBA: stack.push_back(Val::MakeF64(static_cast<double>(static_cast<uint64_t>(popVal().u.i64)))); break;
      case 0xBB: stack.push_back(Val::MakeF64(static_cast<double>(popVal().u.f32))); break;
      case 0xBC: { int32_t bits = 0; float f = popVal().u.f32; std::memcpy(&bits, &f, 4); stack.push_back(Val::MakeI32(bits)); break; }
      case 0xBD: { int64_t bits = 0; double d = popVal().u.f64; std::memcpy(&bits, &d, 8); stack.push_back(Val::MakeI64(bits)); break; }
      case 0xBE: { float f = 0.0f; int32_t bits = popVal().u.i32; std::memcpy(&f, &bits, 4); stack.push_back(Val::MakeF32(f)); break; }
      case 0xBF: { double d = 0.0; int64_t bits = popVal().u.i64; std::memcpy(&d, &bits, 8); stack.push_back(Val::MakeF64(d)); break; }

      // Sign-extension ops (0xC0..0xC4)
      case 0xC0: stack.push_back(Val::MakeI32(static_cast<int32_t>(static_cast<int8_t>(popVal().u.i32)))); break;
      case 0xC1: stack.push_back(Val::MakeI32(static_cast<int32_t>(static_cast<int16_t>(popVal().u.i32)))); break;
      case 0xC2: stack.push_back(Val::MakeI64(static_cast<int64_t>(static_cast<int8_t>(popVal().u.i64)))); break;
      case 0xC3: stack.push_back(Val::MakeI64(static_cast<int64_t>(static_cast<int16_t>(popVal().u.i64)))); break;
      case 0xC4: stack.push_back(Val::MakeI64(static_cast<int64_t>(static_cast<int32_t>(popVal().u.i64)))); break;

      // Reference ops
      case 0xD0: stack.push_back(Val::MakeRef(static_cast<ValType>(ins.imm0), -1)); break;
      case 0xD1: stack.push_back(Val::MakeI32(popVal().u.ref < 0 ? 1 : 0)); break;
      case 0xD2: stack.push_back(Val::MakeRef(ValType::kFuncRef, static_cast<int32_t>(ins.imm0))); break;

      // 0xFC prefix ops (saturating trunc, bulk memory, table ops)
      case 0xFC: {
        switch (ins.subop) {
          case 0: {  // i32.trunc_sat_f32_s
            float v = popVal().u.f32;
            int32_t r = 0;
            if (std::isnan(v)) r = 0;
            else if (v <= -2147483648.0f) r = std::numeric_limits<int32_t>::min();
            else if (v >= 2147483648.0f) r = std::numeric_limits<int32_t>::max();
            else r = static_cast<int32_t>(v);
            stack.push_back(Val::MakeI32(r));
            break;
          }
          case 1: {  // i32.trunc_sat_f32_u
            float v = popVal().u.f32;
            uint32_t r = 0;
            if (std::isnan(v) || v <= 0.0f) r = 0;
            else if (v >= 4294967296.0f) r = std::numeric_limits<uint32_t>::max();
            else r = static_cast<uint32_t>(v);
            stack.push_back(Val::MakeI32(static_cast<int32_t>(r)));
            break;
          }
          case 2: {  // i32.trunc_sat_f64_s
            double v = popVal().u.f64;
            int32_t r = 0;
            if (std::isnan(v)) r = 0;
            else if (v <= -2147483648.0) r = std::numeric_limits<int32_t>::min();
            else if (v >= 2147483647.0) r = std::numeric_limits<int32_t>::max();
            else r = static_cast<int32_t>(v);
            stack.push_back(Val::MakeI32(r));
            break;
          }
          case 3: {  // i32.trunc_sat_f64_u
            double v = popVal().u.f64;
            uint32_t r = 0;
            if (std::isnan(v) || v <= 0.0) r = 0;
            else if (v >= 4294967295.0) r = std::numeric_limits<uint32_t>::max();
            else r = static_cast<uint32_t>(v);
            stack.push_back(Val::MakeI32(static_cast<int32_t>(r)));
            break;
          }
          case 4: {  // i64.trunc_sat_f32_s
            float v = popVal().u.f32;
            int64_t r = 0;
            if (std::isnan(v)) r = 0;
            else if (v <= -9223372036854775808.0f) r = std::numeric_limits<int64_t>::min();
            else if (v >= 9223372036854775808.0f) r = std::numeric_limits<int64_t>::max();
            else r = static_cast<int64_t>(v);
            stack.push_back(Val::MakeI64(r));
            break;
          }
          case 5: {  // i64.trunc_sat_f32_u
            float v = popVal().u.f32;
            uint64_t r = 0;
            if (std::isnan(v) || v <= 0.0f) r = 0;
            else if (v >= 18446744073709551616.0f) r = std::numeric_limits<uint64_t>::max();
            else r = static_cast<uint64_t>(v);
            stack.push_back(Val::MakeI64(static_cast<int64_t>(r)));
            break;
          }
          case 6: {  // i64.trunc_sat_f64_s
            double v = popVal().u.f64;
            int64_t r = 0;
            if (std::isnan(v)) r = 0;
            else if (v <= -9223372036854775808.0) r = std::numeric_limits<int64_t>::min();
            else if (v >= 9223372036854775808.0) r = std::numeric_limits<int64_t>::max();
            else r = static_cast<int64_t>(v);
            stack.push_back(Val::MakeI64(r));
            break;
          }
          case 7: {  // i64.trunc_sat_f64_u
            double v = popVal().u.f64;
            uint64_t r = 0;
            if (std::isnan(v) || v <= 0.0) r = 0;
            else if (v >= 18446744073709551616.0) r = std::numeric_limits<uint64_t>::max();
            else r = static_cast<uint64_t>(v);
            stack.push_back(Val::MakeI64(static_cast<int64_t>(r)));
            break;
          }
          case 8: {  // memory.init
            uint32_t n = static_cast<uint32_t>(popVal().u.i32);
            uint32_t s = static_cast<uint32_t>(popVal().u.i32);
            uint32_t d = static_cast<uint32_t>(popVal().u.i32);
            auto& mem = inst.memories[0];
            size_t seg_len = inst.data_dropped[ins.imm0] ? 0 : mod.datas[ins.imm0].bytes.size();
            if (static_cast<uint64_t>(s) + n > seg_len || static_cast<uint64_t>(d) + n > mem->ByteLength()) {
              return setTrap("memory access out of bounds", ins.offset);
            }
            if (n > 0) std::memcpy(mem->Data() + d, mod.datas[ins.imm0].bytes.data() + s, n);
            break;
          }
          case 9:  // data.drop
            if (ins.imm0 < inst.data_dropped.size()) inst.data_dropped[ins.imm0] = true;
            break;
          case 10: {  // memory.copy
            uint32_t n = static_cast<uint32_t>(popVal().u.i32);
            uint32_t s = static_cast<uint32_t>(popVal().u.i32);
            uint32_t d = static_cast<uint32_t>(popVal().u.i32);
            auto& mem = inst.memories[0];
            if (static_cast<uint64_t>(s) + n > mem->ByteLength() || static_cast<uint64_t>(d) + n > mem->ByteLength()) {
              return setTrap("memory access out of bounds", ins.offset);
            }
            if (n > 0) std::memmove(mem->Data() + d, mem->Data() + s, n);
            break;
          }
          case 11: {  // memory.fill
            uint32_t n = static_cast<uint32_t>(popVal().u.i32);
            uint8_t val = static_cast<uint8_t>(popVal().u.i32);
            uint32_t d = static_cast<uint32_t>(popVal().u.i32);
            auto& mem = inst.memories[0];
            if (static_cast<uint64_t>(d) + n > mem->ByteLength()) {
              return setTrap("memory access out of bounds", ins.offset);
            }
            if (n > 0) std::memset(mem->Data() + d, val, n);
            break;
          }
          case 13:  // elem.drop
            if (ins.imm0 < inst.elem_dropped.size()) inst.elem_dropped[ins.imm0] = true;
            break;
          case 15: {  // table.grow
            uint32_t n = static_cast<uint32_t>(popVal().u.i32);
            int32_t init_v = popVal().u.ref;
            stack.push_back(Val::MakeI32(inst.tables[ins.imm0]->Grow(n, init_v)));
            break;
          }
          case 16:  // table.size
            stack.push_back(Val::MakeI32(static_cast<int32_t>(inst.tables[ins.imm0]->elems.size())));
            break;
          case 17: {  // table.fill
            uint32_t n = static_cast<uint32_t>(popVal().u.i32);
            int32_t val = popVal().u.ref;
            uint32_t i = static_cast<uint32_t>(popVal().u.i32);
            auto& tbl = inst.tables[ins.imm0];
            if (static_cast<uint64_t>(i) + n > tbl->elems.size()) {
              return setTrap("out of bounds table access", ins.offset);
            }
            for (uint32_t k = 0; k < n; ++k) tbl->elems[i + k] = val;
            break;
          }
          default:
            return setTrap("unsupported 0xFC opcode", ins.offset);
        }
        break;
      }

      default:
        return setTrap("unsupported opcode", ins.offset);
    }
  }

  results.clear();
  size_t nr = fe.sig.results.size();
  if (nr > 0 && stack.size() >= nr) {
    results.assign(stack.end() - nr, stack.end());
  }
  return true;
}

#endif  // CORK_ENABLE_RUST

}  // namespace wasm
}  // namespace cork
