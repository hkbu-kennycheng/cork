// Cork — Portable C++20 WebAssembly 1.0 (+ Post-MVP) decoder, validator & interpreter.
// Zero JIT, zero PROT_EXEC, zero `long` types: runs identically on x86_64 LP64 and Linux x32 ILP32.
#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace cork {
namespace wasm {

constexpr uint32_t kPageSize = 65536u;
constexpr uint32_t kMaxPages = 65536u;       // 4 GiB theoretical spec max
constexpr uint32_t kMaxCallDepth = 1024u;

enum class ValType : uint8_t {
  kI32 = 0x7F,
  kI64 = 0x7E,
  kF32 = 0x7D,
  kF64 = 0x7C,
  kFuncRef = 0x70,
  kExternRef = 0x6F,
  kVoid = 0x40,
};

enum class ExternalKind : uint8_t {
  kFunc = 0,
  kTable = 1,
  kMemory = 2,
  kGlobal = 3,
};

struct Val {
  ValType type = ValType::kI32;
  union {
    int32_t i32;
    int64_t i64;
    float f32;
    double f64;
    int32_t ref;  // -1 = null; for funcref: func index; for externref: host ref id
  } u{0};

  static Val MakeI32(int32_t v) { Val r; r.type = ValType::kI32; r.u.i32 = v; return r; }
  static Val MakeI64(int64_t v) { Val r; r.type = ValType::kI64; r.u.i64 = v; return r; }
  static Val MakeF32(float v)   { Val r; r.type = ValType::kF32; r.u.f32 = v; return r; }
  static Val MakeF64(double v)  { Val r; r.type = ValType::kF64; r.u.f64 = v; return r; }
  static Val MakeRef(ValType t, int32_t idx) { Val r; r.type = t; r.u.ref = idx; return r; }
};

struct FuncType {
  std::vector<ValType> params;
  std::vector<ValType> results;
  bool operator==(const FuncType& o) const {
    return params == o.params && results == o.results;
  }
  bool operator!=(const FuncType& o) const { return !(*this == o); }
};

struct Limits {
  uint32_t initial = 0;
  uint32_t maximum = 0;
  bool has_max = false;
  bool shared = false;
};

struct ImportDesc {
  std::string module;
  std::string name;
  ExternalKind kind = ExternalKind::kFunc;
  uint32_t type_idx = 0;      // kFunc
  ValType elem_type = ValType::kFuncRef;  // kTable
  Limits limits;              // kTable / kMemory
  ValType global_type = ValType::kI32;    // kGlobal
  bool global_mutable = false;            // kGlobal
};

struct ExportDesc {
  std::string name;
  ExternalKind kind = ExternalKind::kFunc;
  uint32_t index = 0;
};

struct TableDecl {
  ValType elem_type = ValType::kFuncRef;
  Limits limits;
};

struct MemoryDecl {
  Limits limits;
};

struct ExprInstr {
  uint8_t op = 0;
  uint8_t subop = 0;     // for 0xFC prefix ops
  uint32_t offset = 0;   // byte offset in original .wasm binary
  uint32_t imm0 = 0;     // local/global/func/type/memarg-offset/target-pc
  uint32_t imm1 = 0;     // memarg-align/table-idx/else-pc/end-pc
  int64_t imm64 = 0;     // i64/f32/f64 bits or blocktype
  std::vector<uint32_t> br_targets;  // for br_table
};

struct GlobalDecl {
  ValType type = ValType::kI32;
  bool mutable_ = false;
  std::vector<ExprInstr> init_expr;
};

struct ElemSegment {
  uint32_t mode = 0;  // 0=active(table 0), 1=passive, 2=active(table_idx), 3=declarative
  uint32_t table_idx = 0;
  ValType elem_type = ValType::kFuncRef;
  std::vector<ExprInstr> offset_expr;
  std::vector<int32_t> func_indices;  // -1 for null
  bool dropped = false;
};

struct DataSegment {
  uint32_t mode = 0;  // 0=active(mem 0), 1=passive, 2=active(mem_idx)
  uint32_t mem_idx = 0;
  std::vector<ExprInstr> offset_expr;
  std::vector<uint8_t> bytes;
};

struct CustomSection {
  std::string name;
  std::vector<uint8_t> bytes;
};

struct FuncBody {
  std::vector<ValType> locals;  // excluding params
  std::vector<ExprInstr> code;
  uint32_t body_offset = 0;
};

struct Module {
  std::string source_url;
  std::vector<FuncType> types;
  std::vector<ImportDesc> imports;
  std::vector<uint32_t> func_type_indices;  // defined functions only
  std::vector<TableDecl> tables;
  std::vector<MemoryDecl> memories;
  std::vector<GlobalDecl> globals;
  std::vector<ExportDesc> exports;
  int32_t start_func = -1;
  std::vector<ElemSegment> elements;
  std::vector<FuncBody> codes;
  std::vector<DataSegment> datas;
  std::vector<CustomSection> custom_sections;
  bool has_data_count = false;
  uint32_t data_count = 0;

  uint32_t num_imported_funcs = 0;
  uint32_t num_imported_tables = 0;
  uint32_t num_imported_memories = 0;
  uint32_t num_imported_globals = 0;
  std::shared_ptr<void> rust_handle;
};

// Runtime Memory object (backing bytes live either in owned vector or external callback-allocated buffer).
struct MemoryObject {
  std::vector<uint8_t> owned_data;
  uint8_t* external_data = nullptr;
  size_t external_size = 0;
  uint32_t pages = 0;
  uint32_t max_pages = kMaxPages;
  bool has_max = false;
  bool shared = false;
  // Optional callback to resize an external JS ArrayBuffer backing store.
  // Returns new data pointer (or nullptr on OOM/failure).
  std::function<uint8_t*(size_t new_byte_len)> resize_cb;

  uint8_t* Data() { return external_data ? external_data : owned_data.data(); }
  const uint8_t* Data() const { return external_data ? external_data : owned_data.data(); }
  size_t ByteLength() const { return external_data ? external_size : owned_data.size(); }

  int32_t Grow(uint32_t delta);
};

struct TableObject {
  ValType elem_type = ValType::kFuncRef;
  uint32_t max_size = 0;
  bool has_max = false;
  // Each element stores either a func_id (for funcref, >=0) or host ref id, -1 = null.
  std::vector<int32_t> elems;

  int32_t Grow(uint32_t delta, int32_t init_val);
};

struct GlobalObject {
  ValType type = ValType::kI32;
  bool mutable_ = false;
  Val value;
};

struct TrapInfo {
  bool trapped = false;
  std::string message;
  uint32_t func_index = 0;
  uint32_t bytecode_offset = 0;
};

// Host function callback invoked when Wasm calls an imported JS function.
// Returns true on success (filling `results`), false on JS exception (filling `err_msg`).
using HostCallFn = std::function<bool(uint32_t host_id,
                                      const std::vector<Val>& args,
                                      std::vector<Val>& results,
                                      std::string& err_msg)>;

struct FuncEntry {
  bool is_host = false;
  uint32_t type_idx = 0;
  uint32_t body_idx = 0;   // index into module->codes (if !is_host)
  uint32_t host_id = 0;    // opaque host callback index (if is_host)
  FuncType sig;
};

struct Instance {
  std::shared_ptr<Module> module;
  std::vector<FuncEntry> funcs;
  std::vector<std::shared_ptr<MemoryObject>> memories;
  std::vector<std::shared_ptr<TableObject>> tables;
  std::vector<std::shared_ptr<GlobalObject>> globals;
  std::vector<bool> data_dropped;
  std::vector<bool> elem_dropped;
  HostCallFn host_call;
  std::shared_ptr<void> rust_handle;
};

struct CompileResult {
  bool ok = false;
  std::shared_ptr<Module> module;
  std::string error;
};

// Decode and validate a WebAssembly binary.
CompileResult CompileModule(const uint8_t* bytes, size_t len, const std::string& source_url = "");

// Instantiate a compiled module with resolved imports.
// `imported_funcs/tables/memories/globals` must match the module's imports in order.
bool InstantiateModule(std::shared_ptr<Module> mod,
                       const std::vector<FuncEntry>& imported_funcs,
                       const std::vector<std::shared_ptr<TableObject>>& imported_tables,
                       const std::vector<std::shared_ptr<MemoryObject>>& imported_memories,
                       const std::vector<std::shared_ptr<GlobalObject>>& imported_globals,
                       HostCallFn host_call,
                       std::shared_ptr<Instance>& out_instance,
                       std::string& out_error,
                       bool& out_is_link_error,
                       TrapInfo& out_trap);

// Invoke a function (by instance function index) on an instance.
bool CallFunction(Instance& inst,
                  uint32_t func_idx,
                  const std::vector<Val>& args,
                  std::vector<Val>& results,
                  TrapInfo& trap,
                  uint32_t depth = 0);

// Helpers
const char* ValTypeName(ValType t);
const char* ExternalKindName(ExternalKind k);

}  // namespace wasm
}  // namespace cork
