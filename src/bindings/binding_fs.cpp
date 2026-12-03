// Cork — internalBinding('fs'). See lib/fs.js for the JS contract.
// libuv-backed filesystem binding with Node-shaped options objects
// ({ encoding, flag, mode }) and (err, result) callbacks.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`. 64-bit file offsets are
// int64_t. `fs.statSync(path, { bigint: true })` returns stats fields as JS
// BigInt (NewInteger); plain numbers otherwise.
//
// Async I/O memory rule (hard): every async request that touches a Buffer's
// bytes pins the JSC ArrayBuffer via PinBuffer (Strong) in the request; the
// pin is released on completion. A raw uint8_t* NEVER crosses a tick.
#include "bindings/binding_common.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/VM.h>

#include <fcntl.h>
#include <sys/stat.h>
#include <cerrno>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>
#include <cmath>

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::jsUndefined;
using JSC::VM;


// ---------------------------------------------------------------------------
// Options.
// ---------------------------------------------------------------------------
struct FsOptions {
  std::string encoding;  // "" = null encoding (Buffers)
  std::string flag = "r";
  bool has_num_flag = false;
  int num_flag = 0;
  int mode = 0666;
};

std::string PropStr(JSGlobalObject* global, JSObject* o, const char* name,
                    const std::string& fallback = "") {
  JSValue v = GetProperty(global, o, name);
  if (v.isUndefined() || v.isNull()) return fallback;
  return ToUtf8(global, v);
}
std::string PropStr(JSGlobalObject* global, JSValue val, const char* name,
                    const std::string& fallback = "") {
  if (!val.isObject()) return fallback;
  return PropStr(global, dynamicDowncast<JSC::JSObject>(val), name, fallback);
}
// Node ToIntegerOrInfinity semantics clamped to int32: non-finite (NaN from
// functions/undefined in numeric positions) coerces to 0, matching what
// fs.js relies on when callers omit numeric args.
int IntArg(JSGlobalObject* global, JSValue v) {
  double d = v.toNumber(global);
  if (!std::isfinite(d)) return 0;
  d = d < 0 ? std::floor(d) : std::trunc(d);
  if (d > 2147483647.0) return 2147483647;
  if (d < -2147483648.0) return -2147483647 - 1;
  return static_cast<int>(d);
}

int64_t PropInt(JSGlobalObject* global, JSObject* o, const char* name, int64_t fb) {
  JSValue v = GetProperty(global, o, name);
  if (v.isUndefined() || v.isNull()) return fb;
  return static_cast<int64_t>(v.toNumber(global));
}

FsOptions DecodeOptions(JSGlobalObject* global, JSValue opts) {
  FsOptions out;
  if (!opts.isObject()) return out;
  JSObject* o = dynamicDowncast<JSC::JSObject>(opts);
  out.encoding = PropStr(global, o, "encoding");
  JSValue flag_v = GetProperty(global, o, "flag");
  if (flag_v.isNumber()) {
    out.has_num_flag = true;
    out.num_flag = IntArg(global, flag_v);
  } else if (!flag_v.isUndefinedOrNull()) {
    out.flag = ToUtf8(global, flag_v);
  } else {
    out.flag.clear();
  }
  out.mode = static_cast<int>(PropInt(global, o, "mode", 0666));
  return out;
}

int ParseOpenFlags(const std::string& f) {
#if defined(CORK_ENABLE_RUST)
  uint32_t bits = cork_rust_fs_parse_open_flags(f.data(), f.size());
  int out = 0;
  if (bits & CORK_RUST_FS_O_WRONLY) out |= UV_FS_O_WRONLY;
  else if (bits & CORK_RUST_FS_O_RDWR) out |= UV_FS_O_RDWR;
  else out |= UV_FS_O_RDONLY;
  if (bits & CORK_RUST_FS_O_CREAT) out |= UV_FS_O_CREAT;
  if (bits & CORK_RUST_FS_O_TRUNC) out |= UV_FS_O_TRUNC;
  if (bits & CORK_RUST_FS_O_EXCL) out |= UV_FS_O_EXCL;
  if (bits & CORK_RUST_FS_O_APPEND) out |= UV_FS_O_APPEND;
  if (bits & CORK_RUST_FS_O_SYNC) out |= UV_FS_O_SYNC;
  return out;
#else
  if (f == "r") return UV_FS_O_RDONLY;
  if (f == "rs" || f == "sr") return UV_FS_O_RDONLY | UV_FS_O_SYNC;
  if (f == "r+") return UV_FS_O_RDWR;
  if (f == "rs+" || f == "sr+") return UV_FS_O_RDWR | UV_FS_O_SYNC;
  if (f == "w") return UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_WRONLY;
  if (f == "wx" || f == "xw") return UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_WRONLY | UV_FS_O_EXCL;
  if (f == "w+") return UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_RDWR;
  if (f == "wx+" || f == "xw+") return UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_RDWR | UV_FS_O_EXCL;
  if (f == "a") return UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_WRONLY;
  if (f == "ax" || f == "xa") return UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_WRONLY | UV_FS_O_EXCL;
  if (f == "as" || f == "sa") return UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_WRONLY | UV_FS_O_SYNC;
  if (f == "a+") return UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_RDWR;
  if (f == "ax+" || f == "xa+") return UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_RDWR | UV_FS_O_EXCL;
  if (f == "as+" || f == "sa+") return UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_RDWR | UV_FS_O_SYNC;
  return UV_FS_O_RDONLY;
#endif
}

bool PropBool(JSGlobalObject* global, JSValue opts, const char* name) {
  if (!opts.isObject()) return false;
  return PropInt(global, dynamicDowncast<JSC::JSObject>(opts), name, 0) != 0;
}

// ---------------------------------------------------------------------------
// Async request plumbing.
//
// FsRequest owns the uv_fs_t, the JS callback (Strong), an optional pinned
// ArrayBuffer (x32 async rule), and the snapshot data for write-phase ops.
// The uv completion callback (FsAfter) runs on a libuv threadpool thread, so
// it snapshots the result (error code, stats, strings, dirents) into the
// request and moves it to the completion queue. DrainFs() — invoked by the
// engine's loop tick hook with the JSC lock held — builds the JS values and
// invokes the callback with (err, ...). The request frees itself there.
// ---------------------------------------------------------------------------
struct FsRequest {
  uv_fs_t req;
  std::unique_ptr<JSC::Strong<JSC::Unknown>> callback;
  std::unique_ptr<JSC::Strong<JSC::Unknown>> pin;  // pinned ArrayBuffer (JS wrapper)
  void* buffer_pin = nullptr;                      // PinBuffer (ArrayBuffer ref())
  std::string path;
  std::vector<uint8_t> owned_data;                 // writeFile/appendFile/readFile snapshot
  uv_file fd = -1;
  int64_t truncate_len = 0;
  uv_buf_t iov{};  // owned iovec: uv_buf_t must outlive the uv_fs_* call (stack-use-after-return otherwise)

  // Completion snapshot (computed on the uv thread, consumed by DrainFs).
  // kind: 0 none, 1 stats, 2 string, 3 read, 4 write, 5 open, 6 readdir,
  // 7 readFile, 8 writev, 9 fstats (stats, same builder).
  int32_t kind = 0;
  int32_t error = 0;  // negative libuv status; 0 = success
  int64_t result = 0;
  std::string result_str;
  std::vector<std::pair<std::string, int32_t>> entries;  // readdir (name, type)
  uv_stat_t stats{};
  bool bigint = false;
  std::string encoding;
  bool with_file_types = false;
  std::string syscall;
  std::vector<uv_buf_t> bufs;  // writev: owned iovec array
  std::vector<void*> extra_pins;  // writev: one PinBuffer per buffer
  std::unique_ptr<JSC::Strong<JSC::Unknown>> js_buffers;  // writev: JS array (for callback)
};

using FsRequestPtr = std::unique_ptr<FsRequest>;

#if !defined(CORK_ENABLE_RUST)
// g_requests/g_completed are touched from libuv threadpool threads (FsAfter),
// so all access is under g_fs_mutex (std::mutex, JSC-free).
std::unordered_map<uv_fs_t*, FsRequestPtr> g_requests;
std::vector<FsRequestPtr> g_completed;
std::mutex g_fs_mutex;
#endif

// uv completion (libuv threadpool thread): snapshot the result, release pins,
// and hand off to DrainFs via the completion queue.
void FsAfter(uv_fs_t* req) {
  FsRequestPtr owned;
#if defined(CORK_ENABLE_RUST)
  auto* raw_req = static_cast<FsRequest*>(cork_rust_fs_req_take(req));
  if (!raw_req) return;
  owned.reset(raw_req);
#else
  {
    std::lock_guard<std::mutex> lock(g_fs_mutex);
    auto it = g_requests.find(req);
    if (it == g_requests.end()) return;
    owned = std::move(it->second);
    g_requests.erase(it);
  }
#endif
  // Snapshot the result BEFORE uv_fs_req_cleanup frees req.ptr storage.
  int32_t rc = static_cast<int32_t>(req->result);
  owned->error = rc < 0 ? rc : 0;
  switch (owned->kind) {
    case 1:  // stats (stat/lstat/fstat)
      owned->stats = req->statbuf;
      break;
    case 2:  // string result (realpath/readlink)
      if (req->ptr) owned->result_str = static_cast<const char*>(req->ptr);
      break;
    case 6:
    case 10: {  // readdir/opendir: copy the dirent entries out of the request
      uv_dirent_t ent;
      while (uv_fs_scandir_next(req, &ent) == 0)
        owned->entries.emplace_back(ent.name, static_cast<int32_t>(ent.type));
      break;
    }
    default:
      owned->result = static_cast<int64_t>(rc);
      break;
  }
  uv_fs_req_cleanup(req);
  owned->pin.reset();  // async I/O memory rule: release the pin
  if (owned->buffer_pin) {
    UnpinBuffer(owned->buffer_pin);
    owned->buffer_pin = nullptr;
  }
  for (void* p : owned->extra_pins) UnpinBuffer(p);
  owned->extra_pins.clear();
#if defined(CORK_ENABLE_RUST)
  cork_rust_fs_completed_push(owned.release());
#else
  {
    std::lock_guard<std::mutex> lock(g_fs_mutex);
    g_completed.push_back(std::move(owned));
  }
#endif
  // Wake the loop so DrainFs runs promptly (loop may be idle in epoll).
  KickTick();
}

// ---------------------------------------------------------------------------
// Async request helpers.
// ---------------------------------------------------------------------------
FsRequest* TrackRequest(FsRequestPtr r) {
  FsRequest* raw = r.get();
  raw->req.data = raw;
#if defined(CORK_ENABLE_RUST)
  cork_rust_fs_req_track(&raw->req, r.release());
#else
  std::lock_guard<std::mutex> lock(g_fs_mutex);
  g_requests.emplace(&raw->req, std::move(r));
#endif
  return raw;
}

// ---------------------------------------------------------------------------
// Dirent / readdir result helpers.
// ---------------------------------------------------------------------------
struct DirState {
  std::vector<std::pair<std::string, int32_t>> entries;
  size_t index = 0;
  std::string path;
  std::string encoding = "utf8";
};
JSValue BuildDirObject(JSGlobalObject* global, DirState&& st);

JSValue DirentToJs(JSGlobalObject* global, const std::string& name,
                    const std::string& parent_path, int32_t type) {
  VM& vm = global->vm();
  JSObject* d = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, d, "name", NewString(vm, name));
  SetProperty(global, d, "parentPath", NewString(vm, parent_path));
  SetProperty(global, d, "path", NewString(vm, parent_path));
  SetProperty(global, d, "isFile", JSC::jsBoolean(type == UV_DIRENT_FILE));
  SetProperty(global, d, "isDirectory", JSC::jsBoolean(type == UV_DIRENT_DIR));
  SetProperty(global, d, "isSymbolicLink", JSC::jsBoolean(type == UV_DIRENT_LINK));
  SetProperty(global, d, "isBlockDevice", JSC::jsBoolean(type == UV_DIRENT_BLOCK));
  SetProperty(global, d, "isCharacterDevice", JSC::jsBoolean(type == UV_DIRENT_CHAR));
  SetProperty(global, d, "isFIFO", JSC::jsBoolean(type == UV_DIRENT_FIFO));
  SetProperty(global, d, "isSocket", JSC::jsBoolean(type == UV_DIRENT_SOCKET));
  return d;
}

void DrainWatchers(JSGlobalObject* global);
JSValue StatsToJs(JSGlobalObject* global, const uv_stat_t* st, bool bigint, const struct stat* posix_st = nullptr);
JSValue MakeDirent(JSGlobalObject* global, const std::string& name,
                   const std::string& parent_path, int32_t type,
                   const std::string& encoding = {});


// ---------------------------------------------------------------------------
// DrainFs — invoked by the engine loop tick hook with the JSC lock held.
// Invokes each completed request's JS callback with the Node-shaped result.
// ---------------------------------------------------------------------------
void DrainFsImpl(JSC::JSGlobalObject* global) {
  std::vector<FsRequestPtr> batch;
#if defined(CORK_ENABLE_RUST)
  {
    void** raw_batch = nullptr;
    size_t raw_count = 0;
    cork_rust_fs_completed_drain(&raw_batch, &raw_count);
    batch.reserve(raw_count);
    for (size_t i = 0; i < raw_count; ++i) {
      batch.emplace_back(static_cast<FsRequest*>(raw_batch[i]));
    }
    cork_rust_ptr_list_free(raw_batch, raw_count);
  }
#else
  {
    std::lock_guard<std::mutex> lock(g_fs_mutex);
    batch.swap(g_completed);
  }
#endif
  for (FsRequestPtr& rq : batch) {
    FsRequest* r = rq.get();
    JSValue cb = r->callback ? r->callback->get() : jsUndefined();
    JSC::CallData cd = JSC::getCallData(cb);
    if (cd.type == JSC::CallData::Type::None) continue;
    JSC::MarkedArgumentBuffer argv;
    if (r->error != 0) {
      argv.append(NewSystemError(global, r->error, r->syscall.c_str(), r->path));
    } else {
      argv.append(JSC::jsNull());
      switch (r->kind) {
        case 1:  // stats
          argv.append(StatsToJs(global, &r->stats, r->bigint));
          break;
        case 2: {  // string (realpath/readlink); mkdir-recursive path
          if (r->encoding.empty() || r->encoding == "utf8" || r->encoding == "utf-8") {
            argv.append(NewString(global->vm(), r->result_str));
          } else if (r->encoding == "buffer") {
            argv.append(NewUint8ArrayFrom(global,
                reinterpret_cast<const uint8_t*>(r->result_str.data()), r->result_str.size()));
          } else {
            std::string enc = EncodedToString(
                reinterpret_cast<const uint8_t*>(r->result_str.data()), r->result_str.size(),
                r->encoding);
            argv.append(NewString(global->vm(), enc));
          }
          break;
        }
        case 3: {  // read (err, bytesRead, buffer)
          argv.append(NewNumber(global->vm(), static_cast<double>(r->result)));
          argv.append(r->js_buffers ? r->js_buffers->get() : jsUndefined());
          break;
        }
        case 4: {  // write (err, written, buffer)
          argv.append(NewNumber(global->vm(), static_cast<double>(r->result)));
          argv.append(r->js_buffers ? r->js_buffers->get() : jsUndefined());
          break;
        }
        case 5:  // open (err, fd)
          argv.append(NewNumber(global->vm(), static_cast<double>(r->result)));
          break;
        case 6: {  // readdir (err, names[] | dirents[])
          JSC::JSArray* arr = JSC::constructEmptyArray(
              global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 0);
          size_t i = 0;
          for (auto& [name, type] : r->entries) {
            JSValue v;
            if (r->with_file_types) {
              v = MakeDirent(global, name, r->path, type, r->encoding);
            } else if (r->encoding.empty() || r->encoding == "utf8" || r->encoding == "utf-8") {
              v = NewString(global->vm(), name);
            } else {
              std::string enc = EncodedToString(
                  reinterpret_cast<const uint8_t*>(name.data()), name.size(), r->encoding);
              v = NewString(global->vm(), enc);
            }
            arr->putDirectIndex(global, i++, v);
          }
          argv.append(arr);
          break;
        }
        case 7: {  // readFile (err, Buffer)
          if (r->encoding.empty() || r->encoding == "buffer" || r->encoding == "null") {
            argv.append(NewUint8ArrayFrom(global, r->owned_data.data(), r->owned_data.size()));
          } else {
            std::string text = EncodedToString(r->owned_data.data(), r->owned_data.size(),
                                               r->encoding);
            argv.append(NewString(global->vm(), text));
          }
          break;
        }
        case 8:  // writev (err, bytesWritten, buffers[])
          argv.append(NewNumber(global->vm(), static_cast<double>(r->result)));
          argv.append(r->js_buffers ? r->js_buffers->get() : jsUndefined());
          break;
        case 10: {  // opendir (err, Dir handle object)
          DirState st;
          st.path = r->path;
          st.encoding = r->encoding;
          st.entries = std::move(r->entries);
          argv.append(BuildDirObject(global, std::move(st)));
          break;
        }
        default:
          break;
      }
    }
    // DrainWatchers is invoked once after the batch loop (see below).
    auto scope = DECLARE_THROW_SCOPE(global->vm());
    JSC::call(global, cb, cd, jsUndefined(), JSC::ArgList(argv));
    if (JSValue ex = scope.exception()) {
      scope.tryClearException();
      if (ex.isCell() && !ex.isObject()) {
        if (auto* cell = ex.asCell();
            cell->classInfo() != nullptr &&
            cell->classInfo()->className == WTF::String::fromUTF8("Exception")) {
          ex = static_cast<JSC::Exception*>(cell)->value();
        }
      }
      // Node parity: a throw inside an fs callback is an uncaught exception.
      JSValue process_v = GetProperty(global, global, "process");
      if (process_v.isObject()) {
        JSObject* process_obj = dynamicDowncast<JSObject>(process_v);
        JSValue fatal = GetProperty(global, process_obj, "_fatalException");
        JSC::CallData fcd = JSC::getCallData(fatal);
        if (fcd.type != JSC::CallData::Type::None) {
          JSC::MarkedArgumentBuffer fargv;
          fargv.append(ex);
          auto fscope = DECLARE_THROW_SCOPE(global->vm());
          JSC::call(global, fatal, fcd, jsUndefined(), JSC::ArgList(fargv));
          if (fscope.exception()) fscope.tryClearException();
        }
      }
    }
  }
  DrainWatchers(global);
}

// ---------------------------------------------------------------------------
// Stats.
// ---------------------------------------------------------------------------
JSValue StatsToJs(JSGlobalObject* global, const uv_stat_t* st, bool bigint, const struct stat* posix_st) {
  VM& vm = global->vm();
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  auto num = [&](const char* k, double v) { SetProperty(global, obj, k, NewNumber(vm, v)); };
  auto integer = [&](const char* k, int64_t v) {
    SetProperty(global, obj, k,
                bigint ? NewInteger(global, v) : NewNumber(vm, static_cast<double>(v)));
  };
  integer("dev", st->st_dev);
  integer("mode", st->st_mode);
  integer("nlink", st->st_nlink);
  integer("uid", st->st_uid);
  integer("gid", st->st_gid);
  integer("rdev", st->st_rdev);
  integer("ino", st->st_ino);
  integer("size", st->st_size);
  integer("blksize", st->st_blksize);
  integer("blocks", st->st_blocks);
#if defined(CORK_ENABLE_RUST)
  CorkRustStatTimes times = cork_rust_fs_compute_stat_times(
      static_cast<int64_t>(st->st_atim.tv_sec), static_cast<int64_t>(st->st_atim.tv_nsec),
      static_cast<int64_t>(st->st_mtim.tv_sec), static_cast<int64_t>(st->st_mtim.tv_nsec),
      static_cast<int64_t>(st->st_ctim.tv_sec), static_cast<int64_t>(st->st_ctim.tv_nsec),
      static_cast<int64_t>(st->st_birthtim.tv_sec), static_cast<int64_t>(st->st_birthtim.tv_nsec),
      posix_st != nullptr ? 1 : 0,
      posix_st ? static_cast<int64_t>(posix_st->st_atim.tv_sec) : 0,
      posix_st ? static_cast<int64_t>(posix_st->st_atim.tv_nsec) : 0,
      posix_st ? static_cast<int64_t>(posix_st->st_mtim.tv_sec) : 0,
      posix_st ? static_cast<int64_t>(posix_st->st_mtim.tv_nsec) : 0,
      posix_st ? static_cast<int64_t>(posix_st->st_ctim.tv_sec) : 0,
      posix_st ? static_cast<int64_t>(posix_st->st_ctim.tv_nsec) : 0);
  num("atimeMs", times.atime_ms);
  num("mtimeMs", times.mtime_ms);
  num("ctimeMs", times.ctime_ms);
  num("birthtimeMs", times.birthtime_ms);
  integer("atimeNs", times.atime_ns);
  integer("mtimeNs", times.mtime_ns);
  integer("ctimeNs", times.ctime_ns);
  integer("birthtimeNs", times.birthtime_ns);
#else
  const int64_t atime_sec = posix_st ? static_cast<int64_t>(posix_st->st_atim.tv_sec) : static_cast<int64_t>(st->st_atim.tv_sec);
  const int64_t atime_nsec = posix_st ? static_cast<int64_t>(posix_st->st_atim.tv_nsec) : static_cast<int64_t>(st->st_atim.tv_nsec);
  const int64_t mtime_sec = posix_st ? static_cast<int64_t>(posix_st->st_mtim.tv_sec) : static_cast<int64_t>(st->st_mtim.tv_sec);
  const int64_t mtime_nsec = posix_st ? static_cast<int64_t>(posix_st->st_mtim.tv_nsec) : static_cast<int64_t>(st->st_mtim.tv_nsec);
  const int64_t ctime_sec = posix_st ? static_cast<int64_t>(posix_st->st_ctim.tv_sec) : static_cast<int64_t>(st->st_ctim.tv_sec);
  const int64_t ctime_nsec = posix_st ? static_cast<int64_t>(posix_st->st_ctim.tv_nsec) : static_cast<int64_t>(st->st_ctim.tv_nsec);
  const bool birth_is_ctime = posix_st && st->st_birthtim.tv_sec == st->st_ctim.tv_sec && st->st_birthtim.tv_nsec == st->st_ctim.tv_nsec;
  const int64_t btime_sec = birth_is_ctime ? ctime_sec : static_cast<int64_t>(st->st_birthtim.tv_sec);
  const int64_t btime_nsec = birth_is_ctime ? ctime_nsec : static_cast<int64_t>(st->st_birthtim.tv_nsec);
  num("atimeMs", atime_sec * 1e3 + atime_nsec / 1e6);
  num("mtimeMs", mtime_sec * 1e3 + mtime_nsec / 1e6);
  num("ctimeMs", ctime_sec * 1e3 + ctime_nsec / 1e6);
  num("birthtimeMs", btime_sec * 1e3 + btime_nsec / 1e6);
  integer("atimeNs", atime_sec * 1000000000LL + atime_nsec);
  integer("mtimeNs", mtime_sec * 1000000000LL + mtime_nsec);
  integer("ctimeNs", ctime_sec * 1000000000LL + ctime_nsec);
  integer("birthtimeNs", btime_sec * 1000000000LL + btime_nsec);
#endif
  return obj;
}

// ---------------------------------------------------------------------------
// Synchronous fs family (lib/fs.js's *Sync functions).
// ---------------------------------------------------------------------------
EncodedJSValue js_statSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  bool bigint = PropBool(global, frame->argument(1), "bigint");
  uv_fs_t req;
  int rc = uv_fs_stat(event_loop(), &req, path.c_str(), nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "stat", path));
    return JSValue::encode(jsUndefined());
  }
  struct stat pst{};
  const struct stat* pst_ptr = (::stat(path.c_str(), &pst) == 0) ? &pst : nullptr;
  JSValue result = StatsToJs(global, &req.statbuf, bigint, pst_ptr);
  uv_fs_req_cleanup(&req);
  return JSValue::encode(result);
}

EncodedJSValue js_lstatSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  bool bigint = PropBool(global, frame->argument(1), "bigint");
  uv_fs_t req;
  int rc = uv_fs_lstat(event_loop(), &req, path.c_str(), nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "lstat", path));
    return JSValue::encode(jsUndefined());
  }
  struct stat pst{};
  const struct stat* pst_ptr = (::lstat(path.c_str(), &pst) == 0) ? &pst : nullptr;
  JSValue result = StatsToJs(global, &req.statbuf, bigint, pst_ptr);
  uv_fs_req_cleanup(&req);
  return JSValue::encode(result);
}

EncodedJSValue js_fstatSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  bool bigint = PropBool(global, frame->argument(1), "bigint");
  uv_fs_t req;
  int rc = uv_fs_fstat(event_loop(), &req, fd, nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "fstat", ""));
    return JSValue::encode(jsUndefined());
  }
  struct stat pst{};
  const struct stat* pst_ptr = (::fstat(fd, &pst) == 0) ? &pst : nullptr;
  JSValue result = StatsToJs(global, &req.statbuf, bigint, pst_ptr);
  uv_fs_req_cleanup(&req);
  return JSValue::encode(result);
}

EncodedJSValue js_readFileSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  FsOptions o = DecodeOptions(global, frame->argument(1));
  int flags = o.has_num_flag ? o.num_flag : ParseOpenFlags(o.flag.empty() ? "r" : o.flag);

  uv_fs_t req;
  uv_file fd = uv_fs_open(event_loop(), &req, path.c_str(), flags, 0666, nullptr);
  if (fd < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, fd, "open", path));
    return JSValue::encode(jsUndefined());
  }
  int fstat_rc = uv_fs_fstat(event_loop(), &req, fd, nullptr);
  int64_t size = (fstat_rc == 0) ? req.statbuf.st_size : 0;
  uv_fs_req_cleanup(&req);

  if (size < 0) size = 0;
  if (size > 0x3FFFFFFF) size = 0x3FFFFFFF;

  std::vector<uint8_t> bytes;
  if (size > 0) bytes.reserve(static_cast<size_t>(size));
  uint8_t chunk[8192];
  int64_t offset = 0;
  while (true) {
    uv_buf_t buf = uv_buf_init(reinterpret_cast<char*>(chunk), sizeof(chunk));
    uv_fs_t rreq;
    int64_t n = uv_fs_read(event_loop(), &rreq, fd, &buf, 1, offset, nullptr);
    uv_fs_req_cleanup(&rreq);
    if (n < 0) {
      uv_fs_t creq;
      uv_fs_close(event_loop(), &creq, fd, nullptr);
      uv_fs_req_cleanup(&creq);
      Throw(global, NewSystemError(global, static_cast<int>(n), "read", path));
      return JSValue::encode(jsUndefined());
    }
    if (n == 0) break;
    bytes.insert(bytes.end(), chunk, chunk + static_cast<size_t>(n));
    offset += n;
  }
  uv_fs_t creq;
  uv_fs_close(event_loop(), &creq, fd, nullptr);
  uv_fs_req_cleanup(&creq);

  if (o.encoding.empty() || o.encoding == "buffer" || o.encoding == "null") {
    return JSValue::encode(NewUint8ArrayFrom(global, bytes.data(), bytes.size()));
  }
  std::string text = EncodedToString(bytes.data(), bytes.size(), o.encoding);
  return JSValue::encode(NewString(global->vm(), text));
}

EncodedJSValue WriteFileSyncImpl(JSGlobalObject* global, JSC::CallFrame* frame, bool append) {
  std::string path = ToUtf8(global, frame->argument(0));
  FsOptions o = DecodeOptions(global, frame->argument(2));
  JSValue data = frame->argument(1);

  std::string str_data;
  uint8_t* buf = nullptr;
  size_t len = 0;
  if (data.isString()) {
    str_data = ToUtf8(global, data);
    buf = reinterpret_cast<uint8_t*>(const_cast<char*>(str_data.data()));
    len = str_data.size();
  } else if (!GetBackingStore(data, &buf, &len)) {
    Throw(global, NewError(global, "data must be a string or Buffer"));
    return JSValue::encode(jsUndefined());
  }

  int flags = o.has_num_flag ? o.num_flag : ParseOpenFlags(o.flag.empty() ? (append ? "a" : "w") : o.flag);
  uv_fs_t req;
  uv_file fd = uv_fs_open(event_loop(), &req, path.c_str(), flags, o.mode, nullptr);
  if (fd < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, fd, "open", path));
    return JSValue::encode(jsUndefined());
  }
  uv_fs_req_cleanup(&req);

  size_t total = 0;
  while (total < len) {
    uv_buf_t uvbuf = uv_buf_init(reinterpret_cast<char*>(buf + total),
                                 static_cast<unsigned int>(len - total));
    uv_fs_t wreq;
    int64_t pos = (flags & UV_FS_O_APPEND) ? -1 : static_cast<int64_t>(total);
    int64_t w = uv_fs_write(event_loop(), &wreq, fd, &uvbuf, 1, pos, nullptr);
    uv_fs_req_cleanup(&wreq);
    if (w < 0) {
      uv_fs_t creq;
      uv_fs_close(event_loop(), &creq, fd, nullptr);
      uv_fs_req_cleanup(&creq);
      Throw(global, NewSystemError(global, static_cast<int>(w), "write", path));
      return JSValue::encode(jsUndefined());
    }
    if (w == 0) break;
    total += static_cast<size_t>(w);
  }
  uv_fs_t creq;
  uv_fs_close(event_loop(), &creq, fd, nullptr);
  uv_fs_req_cleanup(&creq);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_writeFileSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  return WriteFileSyncImpl(global, frame, false);
}

EncodedJSValue js_appendFileSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  return WriteFileSyncImpl(global, frame, true);
}

std::string PathFromJs(JSGlobalObject* global, JSValue v) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (GetBackingStore(v, &data, &len)) {
    return std::string(reinterpret_cast<const char*>(data), len);
  }
  return ToUtf8(global, v);
}

EncodedJSValue js_openSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = PathFromJs(global, frame->argument(0));
  int flags = IntArg(global, frame->argument(1));
  int mode = IntArg(global, frame->argument(2));
  uv_fs_t req;
  int fd = uv_fs_open(event_loop(), &req, path.c_str(), flags, mode, nullptr);
  uv_fs_req_cleanup(&req);
  if (fd < 0) {
    Throw(global, NewSystemError(global, fd, "open", path));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(NewNumber(global->vm(), fd));
}

EncodedJSValue js_closeSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_close(event_loop(), &req, fd, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "close", ""));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_readSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore( frame->argument(1), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  JSValue pos_v = frame->argument(4);
  int64_t pos = -1;
  if (!pos_v.isUndefinedOrNull()) {
    double d = pos_v.toNumber(global);
    if (std::isfinite(d) && d >= 0) pos = static_cast<int64_t>(d);
  }
  if (offset > len) return JSValue::encode(NewNumber(global->vm(), 0));
  if (length > len - offset) length = len - offset;
  uv_buf_t uvbuf = uv_buf_init(reinterpret_cast<char*>(data + offset),
                               static_cast<unsigned int>(length));
  uv_fs_t req;
  int64_t n = uv_fs_read(event_loop(), &req, fd, &uvbuf, 1, pos, nullptr);
  uv_fs_req_cleanup(&req);
  if (n < 0) {
    Throw(global, NewSystemError(global, static_cast<int>(n), "read", ""));
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(n)));
}

EncodedJSValue js_writeSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore( frame->argument(1), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  JSValue pos_v = frame->argument(4);
  int64_t pos = -1;
  if (!pos_v.isUndefinedOrNull()) {
    double d = pos_v.toNumber(global);
    if (std::isfinite(d) && d >= 0) pos = static_cast<int64_t>(d);
  }
  if (offset > len) return JSValue::encode(NewNumber(global->vm(), 0));
  if (length > len - offset) length = len - offset;
  uv_buf_t uvbuf = uv_buf_init(reinterpret_cast<char*>(data + offset),
                               static_cast<unsigned int>(length));
  uv_fs_t req;
  int64_t n = uv_fs_write(event_loop(), &req, fd, &uvbuf, 1, pos, nullptr);
  uv_fs_req_cleanup(&req);
  if (n < 0) {
    auto scope = DECLARE_THROW_SCOPE(global->vm());
    JSValue err = NewSystemError(global, static_cast<int>(n), "write", "");
    if (!scope.exception()) Throw(global, err);
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(n)));
}

EncodedJSValue js_unlinkSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_unlink(event_loop(), &req, path.c_str(), nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "unlink", path));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_rmdirSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_rmdir(event_loop(), &req, path.c_str(), nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "rmdir", path));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_mkdirSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  JSValue opts = frame->argument(1);
  bool recursive = PropBool(global, opts, "recursive");
  int mode = opts.isObject()
                 ? static_cast<int>(PropInt(global, dynamicDowncast<JSC::JSObject>(opts), "mode", 0777))
                 : 0777;
  uv_fs_t req;
  int rc = uv_fs_mkdir(event_loop(), &req, path.c_str(), mode, nullptr);
  if (rc == UV_ENOENT && recursive) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "mkdir", path));
    return JSValue::encode(jsUndefined());
  }
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "mkdir", path));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_renameSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string from = ToUtf8(global, frame->argument(0));
  std::string to = ToUtf8(global, frame->argument(1));
  uv_fs_t req;
  int rc = uv_fs_rename(event_loop(), &req, from.c_str(), to.c_str(), nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "rename", from));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_accessSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  int mode = IntArg(global, frame->argument(1));
  uv_fs_t req;
  int rc = uv_fs_access(event_loop(), &req, path.c_str(), mode, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "access", path));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_chmodSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  int mode = IntArg(global, frame->argument(1));
  uv_fs_t req;
  int rc = uv_fs_chmod(event_loop(), &req, path.c_str(), mode, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "chmod", path));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_realpathSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_realpath(event_loop(), &req, path.c_str(), nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "realpath", path));
    return JSValue::encode(jsUndefined());
  }
  std::string resolved(static_cast<const char*>(req.ptr));
  uv_fs_req_cleanup(&req);
  return JSValue::encode(NewString(global->vm(), resolved));
}

EncodedJSValue js_readlinkSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_readlink(event_loop(), &req, path.c_str(), nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "readlink", path));
    return JSValue::encode(jsUndefined());
  }
  std::string target(static_cast<const char*>(req.ptr));
  uv_fs_req_cleanup(&req);
  return JSValue::encode(NewString(global->vm(), target));
}

EncodedJSValue js_readdirSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  JSValue opts = frame->argument(1);
  bool with_types = PropBool(global, opts, "withFileTypes");
  uv_fs_t req;
  int rc = uv_fs_scandir(event_loop(), &req, path.c_str(), 0, nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "scandir", path));
    return JSValue::encode(jsUndefined());
  }
  VM& vm = global->vm();
  // Real Array so callers can use destructuring / Array.isArray.
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 0);
  uv_dirent_t ent;
  while (uv_fs_scandir_next(&req, &ent) == 0) {
    if (!with_types) {
      arr->putDirectIndex(global, arr->getArrayLength(), NewString(vm, ent.name));
    } else {
      JSObject* d = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
      SetProperty(global, d, "name", NewString(vm, ent.name));
      SetProperty(global, d, "parentPath", NewString(vm, path));
      SetProperty(global, d, "isFile", JSC::jsBoolean(ent.type == UV_DIRENT_FILE));
      SetProperty(global, d, "isDirectory", JSC::jsBoolean(ent.type == UV_DIRENT_DIR));
      SetProperty(global, d, "isSymbolicLink", JSC::jsBoolean(ent.type == UV_DIRENT_LINK));
      SetProperty(global, d, "isBlockDevice", JSC::jsBoolean(ent.type == UV_DIRENT_BLOCK));
      SetProperty(global, d, "isCharacterDevice", JSC::jsBoolean(ent.type == UV_DIRENT_CHAR));
      SetProperty(global, d, "isFIFO", JSC::jsBoolean(ent.type == UV_DIRENT_FIFO));
      SetProperty(global, d, "isSocket", JSC::jsBoolean(ent.type == UV_DIRENT_SOCKET));
      arr->putDirectIndex(global, arr->getArrayLength(), d);
    }
  }
  uv_fs_req_cleanup(&req);
  return JSValue::encode(arr);
}

EncodedJSValue js_parseFlags(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSValue arg = frame->argument(0);
  if (arg.isNumber()) return JSValue::encode(NewNumber(global->vm(), IntArg(global, arg)));
  std::string f = ToUtf8(global, arg);
  return JSValue::encode(NewNumber(global->vm(), ParseOpenFlags(f)));
}

EncodedJSValue js_existsSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_access(event_loop(), &req, path.c_str(), F_OK, nullptr);
  uv_fs_req_cleanup(&req);
  return JSValue::encode(JSC::jsBoolean(rc == 0));
}

EncodedJSValue js_statfsSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_statfs(event_loop(), &req, path.c_str(), nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "statfs", path));
    return JSValue::encode(jsUndefined());
  }
  VM& vm = global->vm();
  // uv_fs_statfs exposes the buffer through the request's `ptr` field.
  const uv_statfs_t* st = static_cast<const uv_statfs_t*>(req.ptr);
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, obj, "type", NewNumber(vm, st ? st->f_type : 0));
  SetProperty(global, obj, "bsize", NewNumber(vm, st ? st->f_bsize : 0));
  SetProperty(global, obj, "blocks", NewNumber(vm, st ? static_cast<double>(st->f_blocks) : 0));
  SetProperty(global, obj, "bfree", NewNumber(vm, st ? static_cast<double>(st->f_bfree) : 0));
  SetProperty(global, obj, "bavail", NewNumber(vm, st ? static_cast<double>(st->f_bavail) : 0));
  SetProperty(global, obj, "files", NewNumber(vm, st ? static_cast<double>(st->f_files) : 0));
  SetProperty(global, obj, "ffree", NewNumber(vm, st ? static_cast<double>(st->f_ffree) : 0));
  uv_fs_req_cleanup(&req);
  return JSValue::encode(obj);
}

// Node's fs.constants (Linux): null-prototype object. The JS layer in
// lib/fs.js validates the key set (test-fs-constants.js).
// Values from Node v24 deps/uv include/uv.h + node_constants.cc.
struct ConstEntry { const char* name; int32_t value; };
#define CORK_CONST(name, val) { name, static_cast<int32_t>(val) }
const ConstEntry kFsConstants[] = {
  CORK_CONST("UV_FS_SYMLINK_DIR", 1),
  CORK_CONST("UV_FS_SYMLINK_JUNCTION", 2),
  CORK_CONST("O_RDONLY", UV_FS_O_RDONLY),
  CORK_CONST("O_WRONLY", UV_FS_O_WRONLY),
  CORK_CONST("O_RDWR", UV_FS_O_RDWR),
  CORK_CONST("UV_DIRENT_UNKNOWN", UV_DIRENT_UNKNOWN),
  CORK_CONST("UV_DIRENT_FILE", UV_DIRENT_FILE),
  CORK_CONST("UV_DIRENT_DIR", UV_DIRENT_DIR),
  CORK_CONST("UV_DIRENT_LINK", UV_DIRENT_LINK),
  CORK_CONST("UV_DIRENT_FIFO", UV_DIRENT_FIFO),
  CORK_CONST("UV_DIRENT_SOCKET", UV_DIRENT_SOCKET),
  CORK_CONST("UV_DIRENT_CHAR", UV_DIRENT_CHAR),
  CORK_CONST("UV_DIRENT_BLOCK", UV_DIRENT_BLOCK),
  CORK_CONST("S_IFMT", 0170000),
  CORK_CONST("S_IFREG", 0100000),
  CORK_CONST("S_IFDIR", 0040000),
  CORK_CONST("S_IFCHR", 0020000),
  CORK_CONST("S_IFBLK", 0060000),
  CORK_CONST("S_IFIFO", 0010000),
  CORK_CONST("S_IFLNK", 0120000),
  CORK_CONST("S_IFSOCK", 0140000),
  CORK_CONST("O_CREAT", UV_FS_O_CREAT),
  CORK_CONST("O_EXCL", UV_FS_O_EXCL),
  CORK_CONST("UV_FS_O_FILEMAP", 0),
  CORK_CONST("UV_FS_O_TEMPORARY", 0),
  CORK_CONST("UV_FS_O_SHORT_LIVED", 0),
  CORK_CONST("UV_FS_O_SEQUENTIAL", 0),
  CORK_CONST("UV_FS_O_RANDOM", 0),
  CORK_CONST("O_NOCTTY", 0400),      // 256
  CORK_CONST("O_TRUNC", UV_FS_O_TRUNC),
  CORK_CONST("O_APPEND", UV_FS_O_APPEND),
  CORK_CONST("O_DIRECTORY", 0200000),  // 65536
  CORK_CONST("O_NOATIME", 01000000),   // 262144
  CORK_CONST("O_NOFOLLOW", 0400000),   // 131072
  CORK_CONST("O_SYNC", 04010000),      // 1052672
  CORK_CONST("O_DSYNC", 010000),       // 4096
  CORK_CONST("O_DIRECT", 040000),      // 16384
  CORK_CONST("O_NONBLOCK", 04000),     // 2048
  CORK_CONST("S_IRWXU", 0700),
  CORK_CONST("S_IRUSR", 0400),
  CORK_CONST("S_IWUSR", 0200),
  CORK_CONST("S_IXUSR", 0100),
  CORK_CONST("S_IRWXG", 070),
  CORK_CONST("S_IRGRP", 040),
  CORK_CONST("S_IWGRP", 020),
  CORK_CONST("S_IXGRP", 010),
  CORK_CONST("S_IRWXO", 07),
  CORK_CONST("S_IROTH", 04),
  CORK_CONST("S_IWOTH", 02),
  CORK_CONST("S_IXOTH", 01),
  CORK_CONST("F_OK", 0),
  CORK_CONST("R_OK", 4),
  CORK_CONST("W_OK", 2),
  CORK_CONST("X_OK", 1),
  CORK_CONST("UV_FS_COPYFILE_EXCL", 1),
  CORK_CONST("COPYFILE_EXCL", 1),
  CORK_CONST("UV_FS_COPYFILE_FICLONE", 2),
  CORK_CONST("COPYFILE_FICLONE", 2),
  CORK_CONST("UV_FS_COPYFILE_FICLONE_FORCE", 4),
  CORK_CONST("COPYFILE_FICLONE_FORCE", 4),
};
#undef CORK_CONST

EncodedJSValue js_constants(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)frame;
  VM& vm = global->vm();
  JSObject* c = JSC::constructEmptyObject(global, global->objectPrototype());
  // Node's constants object has a null prototype.
  c->setPrototypeDirect(vm, JSC::jsNull());
  for (const auto& e : kFsConstants)
    c->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8(e.name)),
                 NewNumber(vm, e.value), 0);
  return JSValue::encode(c);
}

// ---------------------------------------------------------------------------
// Async stat family: (path, opts, callback(err, stats|null)).
// ---------------------------------------------------------------------------
void StartStat(JSGlobalObject* global, JSC::CallFrame* frame, int type, JSValue path_v, JSValue opts,
               JSValue callback, const char* syscall) {
  std::string path = ToUtf8(global, path_v);
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  r->path = path;
  r->kind = 1;
  r->syscall = syscall;
  r->bigint = PropBool(global, opts, "bigint");
  FsRequest* raw = TrackRequest(std::move(r));
  if (type == UV_FS_STAT)
    uv_fs_stat(event_loop(), &raw->req, path.c_str(), FsAfter);
  else
    uv_fs_lstat(event_loop(), &raw->req, path.c_str(), FsAfter);
  (void)syscall;
  (void)opts;
  (void)frame;
}

EncodedJSValue js_stat(JSGlobalObject* global, JSC::CallFrame* frame) {
  StartStat(global, frame, UV_FS_STAT, frame->argument(0), frame->argument(1), frame->argument(2), "stat");
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_lstat(JSGlobalObject* global, JSC::CallFrame* frame) {
  StartStat(global, frame, UV_FS_LSTAT, frame->argument(0), frame->argument(1), frame->argument(2), "lstat");
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_fstat(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), frame->argument(2));
  r->kind = 1;
  r->syscall = "fstat";
  r->bigint = PropBool(global, frame->argument(1), "bigint");
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_fstat(event_loop(), &raw->req, fd, FsAfter);
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// Async simple ops: callback-only completions.
// ---------------------------------------------------------------------------
template <typename StartFn>
EncodedJSValue StartSimple(JSGlobalObject* global, JSValue callback, StartFn start,
                           const std::string& path, int32_t kind, const char* syscall,
                           std::string result_str = {}, std::string encoding = {}) {
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  r->path = path;
  r->kind = kind;
  r->syscall = syscall;
  r->result_str = std::move(result_str);
  r->encoding = std::move(encoding);
  FsRequest* raw = TrackRequest(std::move(r));
  start(&raw->req);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unlink(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  return StartSimple(global, frame->argument(1),
                     [&](uv_fs_t* r) { uv_fs_unlink(event_loop(), r, p.c_str(), FsAfter); }, p, 0, "unlink");
}
EncodedJSValue js_rmdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_rmdir(event_loop(), r, p.c_str(), FsAfter); }, p, 0, "rmdir");
}
EncodedJSValue js_mkdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  JSValue opts = frame->argument(1);
  int mode = opts.isObject()
                 ? static_cast<int>(PropInt(global, dynamicDowncast<JSC::JSObject>(opts), "mode", 0777))
                 : 0777;
  // Node resolves recursive mkdir on the JS side; the callback receives the
  // first path component created (undefined for a plain mkdir).
  std::string result_str = PropBool(global, opts, "recursive") ? p : std::string();
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_mkdir(event_loop(), r, p.c_str(), mode, FsAfter); }, p, 2, "mkdir",
                     std::move(result_str));
}
EncodedJSValue js_rename(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string from = ToUtf8(global, frame->argument(0));
  std::string to = ToUtf8(global, frame->argument(1));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_rename(event_loop(), r, from.c_str(), to.c_str(), FsAfter); }, from, 0, "rename");
}
EncodedJSValue js_access(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int mode = IntArg(global, frame->argument(1));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_access(event_loop(), r, p.c_str(), mode, FsAfter); }, p, 0, "access");
}
EncodedJSValue js_chmod(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int mode = IntArg(global, frame->argument(1));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_chmod(event_loop(), r, p.c_str(), mode, FsAfter); }, p, 0, "chmod");
}
EncodedJSValue js_chown(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int uid = IntArg(global, frame->argument(1));
  int gid = IntArg(global, frame->argument(2));
  return StartSimple(global, frame->argument(3),
                     [&](uv_fs_t* r) { uv_fs_chown(event_loop(), r, p.c_str(), uid, gid, FsAfter); }, p, 0, "chown");
}
EncodedJSValue js_lchown(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int uid = IntArg(global, frame->argument(1));
  int gid = IntArg(global, frame->argument(2));
  return StartSimple(global, frame->argument(3),
                     [&](uv_fs_t* r) { uv_fs_lchown(event_loop(), r, p.c_str(), uid, gid, FsAfter); }, p, 0, "lchown");
}
EncodedJSValue js_lchownSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int uid = IntArg(global, frame->argument(1));
  int gid = IntArg(global, frame->argument(2));
  uv_fs_t req;
  int rc = uv_fs_lchown(event_loop(), &req, p.c_str(), uid, gid, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "lchown", p));
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_lutimes(JSGlobalObject* global, JSC::CallFrame* frame);
EncodedJSValue js_lutimesSync(JSGlobalObject* global, JSC::CallFrame* frame);

EncodedJSValue js_realpath(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  std::string encoding = PropStr(global, frame->argument(1), "encoding");
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_realpath(event_loop(), r, p.c_str(), FsAfter); }, p, 2, "realpath",
                     {}, std::move(encoding));
}
EncodedJSValue js_readlink(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  std::string encoding = PropStr(global, frame->argument(1), "encoding");
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_readlink(event_loop(), r, p.c_str(), FsAfter); }, p, 2, "readlink",
                     {}, std::move(encoding));
}
EncodedJSValue js_close(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  return StartSimple(global, frame->argument(1),
                     [&](uv_fs_t* r) { uv_fs_close(event_loop(), r, fd, FsAfter); }, "", 0, "close");
}
EncodedJSValue js_readdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), frame->argument(2));
  r->path = p;
  r->kind = 6;
  r->syscall = "scandir";
  r->with_file_types = PropBool(global, frame->argument(1), "withFileTypes");
  r->encoding = PropStr(global, dynamicDowncast<JSC::JSObject>(frame->argument(1)), "encoding");
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_scandir(event_loop(), &raw->req, p.c_str(), 0, FsAfter);
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// Async readFile: open -> fstat -> read -> close state machine.
// ---------------------------------------------------------------------------
EncodedJSValue js_readFile(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  FsOptions o = DecodeOptions(global, frame->argument(1));
  JSValue callback = frame->argument(2);
  int flags = o.has_num_flag ? o.num_flag : ParseOpenFlags(o.flag.empty() ? "r" : o.flag);
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  r->path = path;
  r->kind = 7;
  r->syscall = "open";
  r->encoding = std::move(o.encoding);
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_open(event_loop(), &raw->req, path.c_str(), flags, 0666,
             [](uv_fs_t* open_req) {
    auto* self = static_cast<FsRequest*>(open_req->data);
    uv_file fd = open_req->result;
    if (fd < 0) { FsAfter(open_req); return; }
    self->fd = fd;
    uv_fs_t sreq;
    int s_rc = uv_fs_fstat(event_loop(), &sreq, fd, nullptr);
    int64_t size = (s_rc == 0) ? sreq.statbuf.st_size : 0;
    uv_fs_req_cleanup(&sreq);
    if (size < 0) size = 0;
    if (size > 0x3FFFFFFF) size = 0x3FFFFFFF;
    if (size > 0) self->owned_data.reserve(static_cast<size_t>(size));
    uint8_t chunk[8192];
    int64_t offset = -1;
    while (true) {
      uv_buf_t buf = uv_buf_init(reinterpret_cast<char*>(chunk), sizeof(chunk));
      uv_fs_t rreq;
      int64_t n = uv_fs_read(event_loop(), &rreq, fd, &buf, 1, offset, nullptr);
      uv_fs_req_cleanup(&rreq);
      if (n < 0) {
        self->syscall = "read";
        open_req->result = n;
        break;
      }
      if (n == 0) break;
      self->owned_data.insert(self->owned_data.end(), chunk, chunk + static_cast<size_t>(n));
      if (offset >= 0) offset += n;
    }
    uv_fs_t creq;
    uv_fs_close(event_loop(), &creq, fd, nullptr);
    uv_fs_req_cleanup(&creq);
    FsAfter(open_req);
  });
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// Async writeFile/appendFile: open -> write -> close. The JS-visible Buffer
// is pinned across ticks (async I/O memory rule).
// ---------------------------------------------------------------------------
EncodedJSValue StartWrite(JSGlobalObject* global, JSC::CallFrame* frame, bool append) {
  std::string path = ToUtf8(global, frame->argument(0));
  FsOptions o = DecodeOptions(global, frame->argument(2));
  JSValue callback = frame->argument(3);
  JSValue data = frame->argument(1);

  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  r->path = path;
  if (data.isString()) {
    std::string s = ToUtf8(global, data);
    r->owned_data.assign(s.begin(), s.end());
  } else {
    uint8_t* buf = nullptr;
    size_t len = 0;
    if (GetBackingStore(data, &buf, &len)) {
      r->owned_data.assign(buf, buf + len);
      r->pin = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), data);
    }
  }

  int flags = o.has_num_flag ? o.num_flag : ParseOpenFlags(o.flag.empty() ? (append ? "a" : "w") : o.flag);
  r->kind = 0;
  r->syscall = "open";
  r->fd = flags;  // stash open flags so write callback knows UV_FS_O_APPEND
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_open(event_loop(), &raw->req, path.c_str(), flags, o.mode,
             [](uv_fs_t* open_req) {
    auto* self = static_cast<FsRequest*>(open_req->data);
    uv_file fd = open_req->result;
    if (fd < 0) { FsAfter(open_req); return; }
    bool is_append = (self->fd & UV_FS_O_APPEND) != 0;
    size_t total = 0;
    size_t len = self->owned_data.size();
    while (total < len) {
      uv_buf_t buf = uv_buf_init(reinterpret_cast<char*>(self->owned_data.data() + total),
                                 static_cast<unsigned int>(len - total));
      uv_fs_t wreq;
      int64_t pos = is_append ? -1 : static_cast<int64_t>(total);
      int64_t n = uv_fs_write(event_loop(), &wreq, fd, &buf, 1, pos, nullptr);
      uv_fs_req_cleanup(&wreq);
      if (n < 0) {
        self->syscall = "write";
        open_req->result = n;
        break;
      }
      if (n == 0) break;
      total += static_cast<size_t>(n);
    }
    uv_fs_t creq;
    uv_fs_close(event_loop(), &creq, fd, nullptr);
    uv_fs_req_cleanup(&creq);
    FsAfter(open_req);
  });
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_writeFile(JSGlobalObject* global, JSC::CallFrame* frame) { return StartWrite(global, frame, false); }
EncodedJSValue js_appendFile(JSGlobalObject* global, JSC::CallFrame* frame) { return StartWrite(global, frame, true); }

// ---------------------------------------------------------------------------
// Async read/write (fd + Buffer): pin the Buffer's ArrayBuffer across ticks.
// ---------------------------------------------------------------------------
EncodedJSValue js_read(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  JSValue buffer = frame->argument(1);
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  JSValue pos_v = frame->argument(4);
  int64_t pos = -1;
  if (!pos_v.isUndefinedOrNull()) {
    double d = pos_v.toNumber(global);
    if (std::isfinite(d) && d >= 0) pos = static_cast<int64_t>(d);
  }
  JSValue callback = frame->argument(5);

  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  // x32 async I/O memory rule: pin the ArrayBuffer backing store across ticks.
  // PinBuffer uses unsharedBuffer() so a not-yet-materialized view is handled.
  r->buffer_pin = PinBuffer(buffer);
  r->pin = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), buffer);
  uint8_t* data = nullptr;
  size_t len = 0;
  GetBackingStore(buffer, &data, &len);
  if (offset > len) offset = len;
  if (length > len - offset) length = len - offset;
  r->owned_data.clear();
  r->kind = 3;
  r->syscall = "read";
  r->iov = uv_buf_init(reinterpret_cast<char*>(data + offset),
                       static_cast<unsigned int>(length));
  r->result = static_cast<int64_t>(offset);
  r->js_buffers = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), buffer);
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_read(event_loop(), &raw->req, fd, &raw->iov, 1, pos, FsAfter);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_write(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  JSValue buffer = frame->argument(1);
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  JSValue pos_v = frame->argument(4);
  int64_t pos = -1;
  if (!pos_v.isUndefinedOrNull()) {
    double d = pos_v.toNumber(global);
    if (std::isfinite(d) && d >= 0) pos = static_cast<int64_t>(d);
  }
  JSValue callback = frame->argument(5);

  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  r->buffer_pin = PinBuffer(buffer);
  r->pin = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), buffer);
  uint8_t* data = nullptr;
  size_t len = 0;
  GetBackingStore(buffer, &data, &len);
  if (offset > len) offset = len;
  if (length > len - offset) length = len - offset;
  r->kind = 4;
  r->syscall = "write";
  r->iov = uv_buf_init(reinterpret_cast<char*>(data + offset),
                       static_cast<unsigned int>(length));
  r->js_buffers = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), buffer);
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_write(event_loop(), &raw->req, fd, &raw->iov, 1, pos, FsAfter);
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// New async ops (Node v24 binding shapes; lib/fs.js owns validation).
// ---------------------------------------------------------------------------
// Callback = last function argument (Node passes an FSReqAsyncResourceWrap
// `req` object between the positional args and the callback).
JSValue LastFunction(JSC::CallFrame* frame) {
  for (int i = frame->argumentCount() - 1; i >= 0; --i)
    if (frame->argument(i).isCallable()) return frame->argument(i);
  return jsUndefined();
}

EncodedJSValue js_open(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = PathFromJs(global, frame->argument(0));
  int flags = IntArg(global, frame->argument(1));
  int mode = IntArg(global, frame->argument(2));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = p;
  r->kind = 5;
  r->syscall = "open";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_open(event_loop(), &raw->req, p.c_str(), flags, mode, FsAfter);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_copyFile(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string src = ToUtf8(global, frame->argument(0));
  std::string dest = ToUtf8(global, frame->argument(1));
  double d = frame->argument(2).toNumber(global);
  int flags = (d == d) ? static_cast<int>(d) : 0;
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = src;
  r->kind = 0;
  r->syscall = "copyfile";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_copyfile(event_loop(), &raw->req, src.c_str(), dest.c_str(), flags, FsAfter);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_copyFileSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string src = ToUtf8(global, frame->argument(0));
  std::string dest = ToUtf8(global, frame->argument(1));
  double d = frame->argument(2).toNumber(global);
  int flags = (d == d) ? static_cast<int>(d) : 0;
  uv_fs_t req;
  int rc = uv_fs_copyfile(event_loop(), &req, src.c_str(), dest.c_str(), flags, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "copyfile", src));
  return JSValue::encode(jsUndefined());
}

int SymlinkFlags(JSGlobalObject* global, JSValue type) {
  if (type.isString()) {
    std::string t = ToUtf8(global, type);
    if (t == "dir") return UV_FS_SYMLINK_DIR;
    if (t == "junction") return UV_FS_SYMLINK_JUNCTION;
  }
  return 0;
}

EncodedJSValue js_symlink(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string target = ToUtf8(global, frame->argument(0));
  std::string path = ToUtf8(global, frame->argument(1));
  int flags = SymlinkFlags(global, frame->argument(2));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = path;
  r->kind = 0;
  r->syscall = "symlink";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_symlink(event_loop(), &raw->req, target.c_str(), path.c_str(), flags, FsAfter);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_symlinkSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string target = ToUtf8(global, frame->argument(0));
  std::string path = ToUtf8(global, frame->argument(1));
  int flags = SymlinkFlags(global, frame->argument(2));
  uv_fs_t req;
  int rc = uv_fs_symlink(event_loop(), &req, target.c_str(), path.c_str(), flags, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "symlink", path));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_fchmod(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  int mode = IntArg(global, frame->argument(1));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->kind = 0;
  r->syscall = "fchmod";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_fchmod(event_loop(), &raw->req, fd, mode, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_fchmodSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  int mode = IntArg(global, frame->argument(1));
  uv_fs_t req;
  int rc = uv_fs_fchmod(event_loop(), &req, fd, mode, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "fchmod", ""));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_fchown(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  int uid = IntArg(global, frame->argument(1));
  int gid = IntArg(global, frame->argument(2));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->kind = 0;
  r->syscall = "fchown";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_fchown(event_loop(), &raw->req, fd, uid, gid, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_fchownSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  int uid = IntArg(global, frame->argument(1));
  int gid = IntArg(global, frame->argument(2));
  uv_fs_t req;
  int rc = uv_fs_fchown(event_loop(), &req, fd, uid, gid, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "fchown", ""));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_chownSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int uid = IntArg(global, frame->argument(1));
  int gid = IntArg(global, frame->argument(2));
  uv_fs_t req;
  int rc = uv_fs_chown(event_loop(), &req, p.c_str(), uid, gid, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "chown", p));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_link(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string from = ToUtf8(global, frame->argument(0));
  std::string to = ToUtf8(global, frame->argument(1));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = from;
  r->kind = 0;
  r->syscall = "link";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_link(event_loop(), &raw->req, from.c_str(), to.c_str(), FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_linkSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string from = ToUtf8(global, frame->argument(0));
  std::string to = ToUtf8(global, frame->argument(1));
  uv_fs_t req;
  int rc = uv_fs_link(event_loop(), &req, from.c_str(), to.c_str(), nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "link", from));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_truncate(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int64_t len = static_cast<int64_t>(frame->argument(1).toNumber(global));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = p;
  r->kind = 0;
  r->syscall = "open";
  r->truncate_len = len;  // stash 64-bit target size for the ftruncate step
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_open(event_loop(), &raw->req, p.c_str(), UV_FS_O_WRONLY, 0666,
             [](uv_fs_t* open_req) {
    auto* self = static_cast<FsRequest*>(open_req->data);
    uv_file fd = open_req->result;
    if (fd < 0) { FsAfter(open_req); return; }
    uv_fs_t treq;
    int trc = uv_fs_ftruncate(event_loop(), &treq, fd, self->truncate_len, nullptr);
    uv_fs_req_cleanup(&treq);
    if (trc < 0) open_req->result = trc;
    uv_fs_t creq;
    uv_fs_close(event_loop(), &creq, fd, nullptr);
    uv_fs_req_cleanup(&creq);
    FsAfter(open_req);
  });
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_truncateSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int64_t len = static_cast<int64_t>(frame->argument(1).toNumber(global));
  // libuv has no uv_fs_truncate: open + ftruncate + close (Node's approach).
  uv_fs_t oreq;
  uv_file fd = uv_fs_open(event_loop(), &oreq, p.c_str(), UV_FS_O_WRONLY, 0666, nullptr);
  uv_fs_req_cleanup(&oreq);
  if (fd < 0) { Throw(global, NewSystemError(global, fd, "open", p)); return JSValue::encode(jsUndefined()); }
  uv_fs_t req;
  int rc = uv_fs_ftruncate(event_loop(), &req, fd, len, nullptr);
  uv_fs_req_cleanup(&req);
  uv_fs_t creq;
  uv_fs_close(event_loop(), &creq, fd, nullptr);
  uv_fs_req_cleanup(&creq);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "open", p));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_ftruncate(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  int64_t len = static_cast<int64_t>(frame->argument(1).toNumber(global));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->kind = 0;
  r->syscall = "ftruncate";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_ftruncate(event_loop(), &raw->req, fd, len, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_ftruncateSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  int64_t len = static_cast<int64_t>(frame->argument(1).toNumber(global));
  uv_fs_t req;
  int rc = uv_fs_ftruncate(event_loop(), &req, fd, len, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "ftruncate", ""));
  return JSValue::encode(jsUndefined());
}

struct timespec SecondsToTimespec(double sec) {
  int64_t s = 0;
  int64_t ns = 0;
#if defined(CORK_ENABLE_RUST)
  cork_rust_fs_seconds_to_timespec(sec, &s, &ns);
#else
  double ipart = 0.0;
  double fpart = std::modf(sec, &ipart);
  s = static_cast<int64_t>(ipart);
  ns = static_cast<int64_t>(std::llround(fpart * 1e9));
  if (ns < 0) { s -= 1; ns += 1000000000LL; }
  if (ns >= 1000000000LL) { s += 1; ns -= 1000000000LL; }
#endif
  struct timespec ts;
  ts.tv_sec = static_cast<time_t>(s);
  ts.tv_nsec = static_cast<decltype(ts.tv_nsec)>(ns);
  return ts;
}

EncodedJSValue js_utimes(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  double atime = frame->argument(1).toNumber(global);
  double mtime = frame->argument(2).toNumber(global);
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = p;
  r->kind = 0;
  r->syscall = "utime";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_utime(event_loop(), &raw->req, p.c_str(), atime, mtime, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_utimesSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  struct timespec ts[2] = {
    SecondsToTimespec(frame->argument(1).toNumber(global)),
    SecondsToTimespec(frame->argument(2).toNumber(global)),
  };
  if (::utimensat(AT_FDCWD, p.c_str(), ts, 0) < 0) {
    Throw(global, NewSystemError(global, uv_translate_sys_error(errno), "utime", p));
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_lutimes(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  double atime = frame->argument(1).toNumber(global);
  double mtime = frame->argument(2).toNumber(global);
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = p;
  r->kind = 0;
  r->syscall = "lutime";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_lutime(event_loop(), &raw->req, p.c_str(), atime, mtime, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_lutimesSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  struct timespec ts[2] = {
    SecondsToTimespec(frame->argument(1).toNumber(global)),
    SecondsToTimespec(frame->argument(2).toNumber(global)),
  };
  if (::utimensat(AT_FDCWD, p.c_str(), ts, AT_SYMLINK_NOFOLLOW) < 0) {
    Throw(global, NewSystemError(global, uv_translate_sys_error(errno), "lutime", p));
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_futimes(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  double atime = frame->argument(1).toNumber(global);
  double mtime = frame->argument(2).toNumber(global);
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->kind = 0;
  r->syscall = "futime";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_futime(event_loop(), &raw->req, fd, atime, mtime, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_futimesSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  struct timespec ts[2] = {
    SecondsToTimespec(frame->argument(1).toNumber(global)),
    SecondsToTimespec(frame->argument(2).toNumber(global)),
  };
  if (::futimens(fd, ts) < 0) {
    Throw(global, NewSystemError(global, uv_translate_sys_error(errno), "futime", ""));
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_fsync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->kind = 0;
  r->syscall = "fsync";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_fsync(event_loop(), &raw->req, fd, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_fsyncSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_fsync(event_loop(), &req, fd, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "fsync", ""));
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_fdatasync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->kind = 0;
  r->syscall = "fdatasync";
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_fdatasync(event_loop(), &raw->req, fd, FsAfter);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_fdatasyncSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  uv_fs_t req;
  int rc = uv_fs_fdatasync(event_loop(), &req, fd, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "fdatasync", ""));
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// writev(fd, buffers[], position, cb): sequential uv_fs_write chain (libuv
// 1.48 has no uv_fs_writev). The chain accumulates bytes into r->result; the
// final step calls FsAfter on the request's own uv_fs_t.
// ---------------------------------------------------------------------------
struct WritevChain {
  FsRequest* r;
  uv_file fd;
  std::vector<uv_fs_t> reqs;  // fixed-size: stable addresses across steps
  size_t next = 0;
  int64_t pos;
  int64_t total = 0;
};

void WritevStep(WritevChain* c) {
  if (c->next >= c->reqs.size()) {
    uv_fs_t* done_req = &c->r->req;
    done_req->result = static_cast<ssize_t>(c->total);
    c->r->result = c->total;
    delete c;
    FsAfter(done_req);
    return;
  }
  uv_fs_t* req = &c->reqs[c->next];
  req->data = c;
  uv_fs_write(event_loop(), req, c->fd, &c->r->bufs[c->next], 1, c->pos,
              [](uv_fs_t* req) {
    auto* c = static_cast<WritevChain*>(req->data);
    int64_t n = static_cast<int64_t>(req->result);
    uv_fs_req_cleanup(req);
    c->next++;
    if (n < 0) {
      uv_fs_t* done_req = &c->r->req;
      done_req->result = static_cast<ssize_t>(n);
      c->r->result = n;
      delete c;
      FsAfter(done_req);
      return;
    }
    c->total += n;
    if (c->pos >= 0) c->pos += n;
    WritevStep(c);
  });
}

EncodedJSValue js_writev(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  JSValue buffers_v = frame->argument(1);
  JSValue pos_v = frame->argument(2);
  int64_t pos = -1;
  if (!pos_v.isUndefinedOrNull()) {
    double d = pos_v.toNumber(global);
    if (std::isfinite(d) && d >= 0) pos = static_cast<int64_t>(d);
  }
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->kind = 8;
  r->syscall = "writev";
  if (buffers_v.isObject()) {
    JSObject* arr = dynamicDowncast<JSC::JSObject>(buffers_v);
    uint32_t n = static_cast<uint32_t>(GetProperty(global, arr, "length").toNumber(global));
    r->bufs.reserve(n);
    for (uint32_t i = 0; i < n; i++) {
      JSValue b = arr->getIndex(global, i);
      uint8_t* data = nullptr;
      size_t len = 0;
      if (!GetBackingStore(b, &data, &len)) continue;
      r->bufs.push_back(uv_buf_init(reinterpret_cast<char*>(data),
                                    static_cast<unsigned int>(len)));
      r->extra_pins.push_back(PinBuffer(b));
    }
    r->js_buffers = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), buffers_v);
  }
  FsRequest* raw = TrackRequest(std::move(r));
  raw->result = 0;
  if (!raw->bufs.empty()) {
    auto* c = new WritevChain{raw, fd, {}, 0, pos, 0};
    c->reqs.resize(raw->bufs.size());
    WritevStep(c);
  } else {
    FsAfter(&raw->req);  // zero buffers: complete immediately
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_writevSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = IntArg(global, frame->argument(0));
  JSValue buffers_v = frame->argument(1);
  JSValue pos_v = frame->argument(2);
  int64_t pos = -1;
  if (!pos_v.isUndefinedOrNull()) {
    double d = pos_v.toNumber(global);
    if (std::isfinite(d) && d >= 0) pos = static_cast<int64_t>(d);
  }
  int64_t total = 0;
  if (buffers_v.isObject()) {
    JSObject* arr = dynamicDowncast<JSC::JSObject>(buffers_v);
    uint32_t n = static_cast<uint32_t>(GetProperty(global, arr, "length").toNumber(global));
    for (uint32_t i = 0; i < n; i++) {
      JSValue b = arr->getIndex(global, i);
      uint8_t* data = nullptr;
      size_t len = 0;
      if (!GetBackingStore(b, &data, &len)) continue;
      uv_buf_t uvbuf = uv_buf_init(reinterpret_cast<char*>(data),
                                    static_cast<unsigned int>(len));
      uv_fs_t req;
      int64_t w = uv_fs_write(event_loop(), &req, fd, &uvbuf, 1, pos, nullptr);
      uv_fs_req_cleanup(&req);
      if (w < 0) {
        Throw(global, NewSystemError(global, static_cast<int>(w), "writev", ""));
        return JSValue::encode(jsUndefined());
      }
      total += w;
      if (pos >= 0) pos += w;
    }
  }
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(total)));
}

// ---------------------------------------------------------------------------
// Dir / Dirent: opendir/opendirSync + read/readSync/close/closeSync.
// Native state (scandir results + cursor) lives in g_dirs, keyed by id;
// the JS Dir class (lib/fs.js) owns the user-facing shape.
// ---------------------------------------------------------------------------
#if !defined(CORK_ENABLE_RUST)
std::unordered_map<int32_t, DirState> g_dirs;  // main thread only
int32_t g_next_dir_id = 1;
#endif

// The JS Dirent constructor (registered via binding.initialize(DirentClass)).
std::unordered_map<JSGlobalObject*, JSC::Strong<JSC::Unknown>> g_dirent_ctor;

std::string DecodeDirentName(JSGlobalObject* global, const std::string& name,
                             const std::string& encoding) {
  if (encoding.empty() || encoding == "utf8" || encoding == "utf-8")
    return name;
  return EncodedToString(reinterpret_cast<const uint8_t*>(name.data()),
                         name.size(), encoding);
}

JSValue MakeDirent(JSGlobalObject* global, const std::string& name,
                   const std::string& parent_path, int32_t type,
                   const std::string& encoding) {
  auto it = g_dirent_ctor.find(global);
  if (it == g_dirent_ctor.end() || !it->second)
    return DirentToJs(global, name, parent_path, type);  // plain-object fallback
  JSValue ctor_v = it->second.get();
  if (!ctor_v.isObject())
    return DirentToJs(global, name, parent_path, type);
  JSObject* ctor = dynamicDowncast<JSC::JSObject>(ctor_v);
  JSC::CallData cd = JSC::getCallData(ctor);
  if (cd.type == JSC::CallData::Type::None)
    return DirentToJs(global, name, parent_path, type);
  JSC::MarkedArgumentBuffer argv;
  argv.append(NewString(global->vm(), DecodeDirentName(global, name, encoding)));
  argv.append(NewString(global->vm(), parent_path));
  argv.append(NewNumber(global->vm(), type));
  auto scope = DECLARE_THROW_SCOPE(global->vm());
  JSValue d = JSC::construct(global, ctor, cd, argv);
  if (scope.exception()) scope.tryClearException();
  return d;
}

// binding.initialize(DirentClass): called once by lib/fs.js.
EncodedJSValue js_initialize(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSValue ctor = frame->argument(0);
  if (ctor.isObject())
    g_dirent_ctor[global] = JSC::Strong<JSC::Unknown>(global->vm(), ctor);
  return JSValue::encode(jsUndefined());
}

// binding.opendir / opendirSync return the native handle object
// { id, encoding } that the JS Dir class wraps.
EncodedJSValue js_opendir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  std::string encoding = PropStr(global, frame->argument(1), "encoding", "utf8");
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), LastFunction(frame));
  r->path = p;
  r->kind = 10;
  r->syscall = "scandir";
  r->encoding = std::move(encoding);
  FsRequest* raw = TrackRequest(std::move(r));
  uv_fs_scandir(event_loop(), &raw->req, p.c_str(), 0, FsAfter);
  return JSValue::encode(jsUndefined());
}

JSValue BuildDirObject(JSGlobalObject* global, DirState&& st) {
  std::string path = st.path;
  std::string encoding = st.encoding;
#if defined(CORK_ENABLE_RUST)
  int32_t id = cork_rust_fs_dir_open(path.data(), path.size(), encoding.data(), encoding.size());
  for (const auto& [name, type] : st.entries) {
    cork_rust_fs_dir_push_entry(id, name.data(), name.size(), type);
  }
#else
  int32_t id = g_next_dir_id++;
  g_dirs.emplace(id, std::move(st));
#endif
  VM& vm = global->vm();
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, obj, "id", NewNumber(vm, id));
  SetProperty(global, obj, "path", NewString(vm, path));
  SetProperty(global, obj, "encoding", NewString(vm, encoding));
  return obj;
}

EncodedJSValue js_opendirSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  std::string encoding = PropStr(global, frame->argument(1), "encoding", "utf8");
  uv_fs_t req;
  int rc = uv_fs_scandir(event_loop(), &req, p.c_str(), 0, nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "scandir", p));
    return JSValue::encode(jsUndefined());
  }
  DirState st;
  st.path = p;
  st.encoding = std::move(encoding);
  uv_dirent_t ent;
  while (uv_fs_scandir_next(&req, &ent) == 0)
    st.entries.emplace_back(ent.name, static_cast<int32_t>(ent.type));
  uv_fs_req_cleanup(&req);
  return JSValue::encode(BuildDirObject(global, std::move(st)));
}

// binding.readDirSync(id, validate) -> Dirent | null. The JS Dir wrapper
// passes validate=0 (it validated the id slot itself); validate=1 checks the
// native map and throws ERR_DIR_CLOSED (used by fs.promises FileHandle).
EncodedJSValue js_readDirSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  bool validate = frame->argumentCount() > 1 && frame->argument(1).toNumber(global) != 0;
  (void)validate;
#if defined(CORK_ENABLE_RUST)
  CorkRustDirEntry ent{};
  int32_t rc = cork_rust_fs_dir_read_next(id, &ent);
  if (rc < 0) {
    JSValue err = NewError(global, "Directory handle was closed");
    if (err.isObject())
      SetProperty(global, dynamicDowncast<JSC::JSObject>(err), "code",
                  NewString(global->vm(), "ERR_DIR_CLOSED"));
    Throw(global, err);
    return JSValue::encode(jsUndefined());
  }
  if (rc == 0) return JSValue::encode(JSC::jsNull());
  std::string name = ent.name ? ent.name : "";
  std::string parent_path = ent.parent_path ? ent.parent_path : "";
  std::string encoding = ent.encoding ? ent.encoding : "";
  int32_t type = ent.entry_type;
  cork_rust_fs_dir_entry_free(&ent);
  return JSValue::encode(MakeDirent(global, name, parent_path, type, encoding));
#else
  auto it = g_dirs.find(id);
  if (it == g_dirs.end()) {
    JSValue err = NewError(global, "Directory handle was closed");
    if (err.isObject())
      SetProperty(global, dynamicDowncast<JSC::JSObject>(err), "code",
                  NewString(global->vm(), "ERR_DIR_CLOSED"));
    Throw(global, err);
    return JSValue::encode(jsUndefined());
  }
  DirState& st = it->second;
  if (st.index >= st.entries.size()) return JSValue::encode(JSC::jsNull());
  auto& [name, type] = st.entries[st.index++];
  return JSValue::encode(MakeDirent(global, name, st.path, type, st.encoding));
#endif
}

// binding.closeDirSync(id): Node throws ERR_DIR_CLOSED on double close.
EncodedJSValue js_closeDirSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
#if defined(CORK_ENABLE_RUST)
  if (cork_rust_fs_dir_close(id) < 0) {
    JSValue err = NewError(global, "Directory handle was closed");
    if (err.isObject())
      SetProperty(global, dynamicDowncast<JSC::JSObject>(err), "code",
                  NewString(global->vm(), "ERR_DIR_CLOSED"));
    Throw(global, err);
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
#else
  auto it = g_dirs.find(id);
  if (it == g_dirs.end()) {
    JSValue err = NewError(global, "Directory handle was closed");
    if (err.isObject())
      SetProperty(global, dynamicDowncast<JSC::JSObject>(err), "code",
                  NewString(global->vm(), "ERR_DIR_CLOSED"));
    Throw(global, err);
    return JSValue::encode(jsUndefined());
  }
  g_dirs.erase(it);
  return JSValue::encode(jsUndefined());
#endif
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// fs.watchFile: stat-polling like Node. One uv_timer_t per path; listeners
// live in a per-path registry. Each tick uv_fs_stats the path (sync, on the
// loop thread, JSC untouched) and compares mtime/size against the previous
// snapshot. On change (and on the first stat of a path that did not exist
// before) DrainWatchers invokes each listener with (curr, prev) per Node's
// watchFile signature. Returns true, like Node's fs.watchFile.
// ---------------------------------------------------------------------------
struct WatchSlot {
  uv_timer_t timer{};        // fs.watchFile stat-poll handle (is_poll)
  uv_fs_event_t event{};     // fs.watch inotify handle (!is_poll)
  bool is_poll = true;
  std::string filename;
  std::string encoding = "utf8";
  std::vector<JSC::Strong<JSC::Unknown>> listeners;
  uv_stat_t prev{};
  bool has_prev = false;
  bool prev_existed = false;
  bool reported_initial_enoent = false;
  struct Pending {
    uv_stat_t stat{};
    bool has_prev = false;
    bool existed = false;
    uv_stat_t prev{};
    std::string event;   // "rename"/"change" for fs.watch; empty for stat-poll
    std::string fname;   // event filename ("" for stat-poll)
    bool has_fname = false;
  };
  std::vector<Pending> queue;
};
std::vector<std::unique_ptr<WatchSlot>> g_watchers;  // main-thread registry
std::vector<size_t> g_watch_free;                    // recycled slot indices

size_t NewWatchSlot(std::unique_ptr<WatchSlot> slot) {
  if (!g_watch_free.empty()) {
    size_t id = g_watch_free.back();
    g_watch_free.pop_back();
    g_watchers[id] = std::move(slot);
    return id;
  }
  size_t id = g_watchers.size();
  g_watchers.push_back(std::move(slot));
  return id;
}

void UvWatchTick(uv_timer_t* handle) {
  WatchSlot* slot = static_cast<WatchSlot*>(uv_handle_get_data(reinterpret_cast<uv_handle_t*>(handle)));
  if (!slot) return;
  // Snapshot the current stat (sync; timer callbacks run on the loop thread
  // with no JSC access — the snapshot is consumed by DrainWatchers).
  uv_fs_t req;
  int rc = uv_fs_stat(event_loop(), &req, slot->filename.c_str(), nullptr);
  WatchSlot::Pending p;
  bool changed = false;
  if (rc == 0) {
    p.stat = req.statbuf;
    p.has_prev = slot->has_prev;
    p.existed = true;
    p.prev = slot->prev;
    // Node compares mtimeMs/size; a file that did not exist before counts
    // as a change (prev is all-zero).
#if defined(CORK_ENABLE_RUST)
    changed = cork_rust_fs_watch_stat_changed(
        slot->has_prev ? 1 : 0, slot->prev_existed ? 1 : 0,
        static_cast<int64_t>(slot->prev.st_mtim.tv_sec),
        static_cast<int64_t>(slot->prev.st_mtim.tv_nsec),
        static_cast<uint64_t>(slot->prev.st_size),
        static_cast<uint64_t>(slot->prev.st_ino),
        static_cast<int64_t>(p.stat.st_mtim.tv_sec),
        static_cast<int64_t>(p.stat.st_mtim.tv_nsec),
        static_cast<uint64_t>(p.stat.st_size),
        static_cast<uint64_t>(p.stat.st_ino)) != 0;
#else
    changed = !slot->has_prev || !slot->prev_existed ||
              p.stat.st_mtim.tv_sec != slot->prev.st_mtim.tv_sec ||
              p.stat.st_mtim.tv_nsec != slot->prev.st_mtim.tv_nsec ||
              p.stat.st_size != slot->prev.st_size ||
              p.stat.st_ino != slot->prev.st_ino;
#endif
    if (changed) {
      slot->prev = p.stat;
      slot->has_prev = true;
      slot->prev_existed = true;
    }
  } else if (slot->prev_existed) {
    // File disappeared: Node reports an all-zero curr stat.
    p.stat = uv_stat_t{};
    p.has_prev = true;
    p.existed = false;
    p.prev = slot->prev;
    slot->prev = uv_stat_t{};
    slot->has_prev = true;
    slot->prev_existed = false;
    changed = true;
  } else if (!slot->reported_initial_enoent) {
    // Initial poll of a non-existent file: Node invokes listener once with
    // all-zero curr and prev stats.
    slot->reported_initial_enoent = true;
    p.stat = uv_stat_t{};
    p.has_prev = false;
    p.existed = false;
    slot->prev = uv_stat_t{};
    slot->has_prev = true;
    slot->prev_existed = false;
    changed = true;
  }
  uv_fs_req_cleanup(&req);
  if (changed) slot->queue.push_back(std::move(p));
  KickTick();
}

// fs.watch: uv_fs_event fires on the loop thread (JSC lock NOT held, so only
// slot bookkeeping happens here); DrainWatchers invokes the JS listeners.
void UvEventCb(uv_fs_event_t* handle, const char* fname, int events, int status) {
  (void)status;
  WatchSlot* slot =
      static_cast<WatchSlot*>(uv_handle_get_data(reinterpret_cast<uv_handle_t*>(handle)));
  if (!slot) return;
  WatchSlot::Pending p;
  p.event = (events & UV_RENAME) ? "rename" : "change";
  p.has_fname = (fname != nullptr);
  p.fname = fname ? fname : "";
  slot->queue.push_back(std::move(p));
  KickTick();
}

EncodedJSValue js_watchFile(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string filename = ToUtf8(global, frame->argument(0));
  JSValue options = frame->argument(1);
  JSValue listener = frame->argument(2);
  int64_t interval = 5007;  // Node's default stat interval (ms)
  bool persistent = true;
  if (options.isObject()) {
    JSObject* o = dynamicDowncast<JSC::JSObject>(options);
    interval = PropInt(global, o, "interval", 5007);
    if (interval < 0) interval = 5007;
    else if (interval == 0) interval = 1;
    JSValue pv = GetProperty(global, o, "persistent");
    if (pv.isBoolean()) persistent = pv.asBoolean();
  }
  // Node merges listeners for the same path into one watcher.
  for (size_t i = 0; i < g_watchers.size(); i++) {
    auto& slotp = g_watchers[i];
    if (slotp && slotp->is_poll && slotp->filename == filename) {
      if (listener.isCallable())
        slotp->listeners.emplace_back(global->vm(), listener);
      return JSValue::encode(NewNumber(global->vm(), static_cast<double>(i)));
    }
  }
  auto slot = std::make_unique<WatchSlot>();
  slot->is_poll = true;
  slot->filename = filename;
  {
    uv_fs_t init_req;
    if (uv_fs_stat(event_loop(), &init_req, filename.c_str(), nullptr) == 0) {
      slot->has_prev = true;
      slot->prev_existed = true;
      slot->prev = init_req.statbuf;
    }
    uv_fs_req_cleanup(&init_req);
  }
  if (listener.isCallable())
    slot->listeners.emplace_back(global->vm(), listener);
  uv_timer_init(event_loop(), &slot->timer);
  uv_handle_set_data(reinterpret_cast<uv_handle_t*>(&slot->timer), slot.get());
  size_t id = NewWatchSlot(std::move(slot));
  WatchSlot* raw = g_watchers[id].get();
  uv_timer_start(&raw->timer, UvWatchTick, static_cast<uint64_t>(interval),
                 static_cast<uint64_t>(interval));
  if (!persistent) uv_unref(reinterpret_cast<uv_handle_t*>(&raw->timer));
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(id)));
}

// binding.watch(path, persistent, recursive, encoding, listener): starts a
// uv_fs_event (inotify) watch; returns a slot id for binding.unwatch(id).
// The listener is invoked as (eventType, filename) by DrainWatchers.
EncodedJSValue js_watch(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string filename = ToUtf8(global, frame->argument(0));
  bool persistent = IntArg(global, frame->argument(1)) != 0;
  int recursive = IntArg(global, frame->argument(2));
  std::string encoding = frame->argument(3).isUndefinedOrNull() ? "utf8" : ToUtf8(global, frame->argument(3));
  JSValue listener = frame->argument(4);
  auto slot = std::make_unique<WatchSlot>();
  slot->is_poll = false;
  slot->filename = filename;
  slot->encoding = std::move(encoding);
  if (listener.isCallable())
    slot->listeners.emplace_back(global->vm(), listener);
  int rc = uv_fs_event_init(event_loop(), &slot->event);
  if (rc < 0) {
    Throw(global, NewSystemError(global, rc, "watch", filename));
    return JSValue::encode(jsUndefined());
  }
  uv_handle_set_data(reinterpret_cast<uv_handle_t*>(&slot->event), slot.get());
  size_t id = NewWatchSlot(std::move(slot));
  WatchSlot* raw = g_watchers[id].get();
  rc = uv_fs_event_start(&raw->event, UvEventCb, filename.c_str(),
                         recursive ? UV_FS_EVENT_RECURSIVE : 0);
  if (rc < 0) {
    // Hand ownership to the uv_close deleter (reset() here would double-free).
    WatchSlot* dead = g_watchers[id].release();
    g_watch_free.push_back(id);
    uv_close(reinterpret_cast<uv_handle_t*>(&dead->event),
             [](uv_handle_t* h) { delete static_cast<WatchSlot*>(uv_handle_get_data(h)); });
    Throw(global, NewSystemError(global, rc, "watch", filename));
    return JSValue::encode(jsUndefined());
  }
  if (!persistent) uv_unref(reinterpret_cast<uv_handle_t*>(&raw->event));
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(id)));
}

// binding.unwatch(id): stops + closes an fs.watch slot (by id).
EncodedJSValue js_unwatch(JSGlobalObject* global, JSC::CallFrame* frame) {
  int64_t id = IntArg(global, frame->argument(0));
  if (id < 0 || static_cast<size_t>(id) >= g_watchers.size())
    return JSValue::encode(jsUndefined());
  WatchSlot* slot = g_watchers[id].get();
  if (!slot) return JSValue::encode(jsUndefined());
  // Release ownership to the uv_close deleter (see js_unwatchFile).
  WatchSlot* raw = g_watchers[id].release();
  g_watch_free.push_back(static_cast<size_t>(id));
  if (raw->is_poll) {
    uv_close(reinterpret_cast<uv_handle_t*>(&raw->timer),
             [](uv_handle_t* h) { delete static_cast<WatchSlot*>(uv_handle_get_data(h)); });
  } else {
    uv_close(reinterpret_cast<uv_handle_t*>(&raw->event),
             [](uv_handle_t* h) { delete static_cast<WatchSlot*>(uv_handle_get_data(h)); });
  }
  return JSValue::encode(jsUndefined());
}

// binding.watchRef(id) / watchUnref(id): ref/unref the underlying handle.
void WatchRefUnref(JSGlobalObject* global, JSC::CallFrame* frame, bool ref) {
  int64_t id = IntArg(global, frame->argument(0));
  if (id < 0 || static_cast<size_t>(id) >= g_watchers.size()) return;
  WatchSlot* slot = g_watchers[id].get();
  if (!slot) return;
  uv_handle_t* h = slot->is_poll
      ? reinterpret_cast<uv_handle_t*>(&slot->timer)
      : reinterpret_cast<uv_handle_t*>(&slot->event);
  if (ref) uv_ref(h); else uv_unref(h);
}
EncodedJSValue js_watchRef(JSGlobalObject* global, JSC::CallFrame* frame) {
  WatchRefUnref(global, frame, true);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_watchUnref(JSGlobalObject* global, JSC::CallFrame* frame) {
  WatchRefUnref(global, frame, false);
  return JSValue::encode(jsUndefined());
}

// binding.unwatchFile(path, listener?): removes the listener (all listeners
// when omitted) and stops + closes the timer when the path has none left.
EncodedJSValue js_unwatchFile(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string filename = ToUtf8(global, frame->argument(0));
  JSValue listener = frame->argument(1);
  for (size_t i = 0; i < g_watchers.size(); i++) {
    WatchSlot* slot = g_watchers[i].get();
    if (!slot || !slot->is_poll || slot->filename != filename) continue;
    if (listener.isCallable()) {
      auto& ls = slot->listeners;
      for (auto it = ls.begin(); it != ls.end(); ++it) {
        if (it->get() == listener) { ls.erase(it); break; }
      }
    } else {
      slot->listeners.clear();
    }
    if (slot->listeners.empty()) {
      // Release ownership to the uv_close deleter (uv_close callback deletes
      // the slot; reset() would free it immediately and double-free there).
      WatchSlot* raw = g_watchers[i].release();
      g_watch_free.push_back(i);
      uv_close(reinterpret_cast<uv_handle_t*>(&raw->timer),
               [](uv_handle_t* h) { delete static_cast<WatchSlot*>(uv_handle_get_data(h)); });
    }
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}

// DrainWatchers: invoked by DrainFs (loop tick, JSC lock held). Fires each
// queued change at the slot's listeners with (curr, prev) — Node's
// watchFile signature.
void DrainWatchers(JSGlobalObject* global) {
  for (auto& slotp : g_watchers) {
    if (!slotp || slotp->queue.empty() || slotp->listeners.empty()) continue;
    WatchSlot* slot = slotp.get();
    std::vector<WatchSlot::Pending> events;
    events.swap(slot->queue);
    std::vector<JSC::Strong<JSC::Unknown>> listeners = slot->listeners;
    uv_stat_t zero{};
    for (auto& ev : events) {
      JSValue curr, prev;
      bool is_event = !ev.event.empty();
      if (is_event) {
        curr = NewString(global->vm(), ev.event);
        if (!ev.has_fname) {
          prev = JSC::jsNull();
        } else if (slot->encoding == "buffer") {
          prev = NewUint8ArrayFrom(global, reinterpret_cast<const uint8_t*>(ev.fname.data()), ev.fname.size());
        } else if (slot->encoding.empty() || slot->encoding == "utf8" || slot->encoding == "utf-8") {
          prev = NewString(global->vm(), ev.fname);
        } else {
          std::string enc = EncodedToString(reinterpret_cast<const uint8_t*>(ev.fname.data()), ev.fname.size(), slot->encoding);
          prev = NewString(global->vm(), enc);
        }
      } else {
        curr = StatsToJs(global, &ev.stat, false);
        prev = ev.has_prev ? StatsToJs(global, &ev.prev, false)
                           : StatsToJs(global, &zero, false);
      }
      for (auto& listener : listeners) {
        JSValue fn = listener.get();
        JSC::CallData cd = JSC::getCallData(fn);
        if (cd.type == JSC::CallData::Type::None) continue;
        JSC::MarkedArgumentBuffer argv;
        argv.append(curr);
        argv.append(prev);
        auto scope = DECLARE_THROW_SCOPE(global->vm());
        JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
        if (JSValue ex = scope.exception()) {
          scope.tryClearException();
          JSValue process_v = GetProperty(global, global, "process");
          if (process_v.isObject()) {
            JSObject* process_obj = dynamicDowncast<JSObject>(process_v);
            JSValue fatal = GetProperty(global, process_obj, "_fatalException");
            JSC::CallData fcd = JSC::getCallData(fatal);
            if (fcd.type != JSC::CallData::Type::None) {
              JSC::MarkedArgumentBuffer fargv;
              fargv.append(ex);
              auto fscope = DECLARE_THROW_SCOPE(global->vm());
              JSC::call(global, fatal, fcd, jsUndefined(), JSC::ArgList(fargv));
              if (fscope.exception()) fscope.tryClearException();
            }
          }
        }
      }
      if (!is_event) {
        slot->prev = ev.stat;
        slot->has_prev = true;
      }
    }
  }
}

EncodedJSValue ProvideFs(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding =
      JSC::constructEmptyObject(global, global->objectPrototype());

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn, JSC::ImplementationVisibility::Public));
  };

  add("stat", js_stat);
  add("lstat", js_lstat);
  add("fstat", js_fstat);
  add("readFile", js_readFile);
  add("writeFile", js_writeFile);
  add("appendFile", js_appendFile);
  add("unlink", js_unlink);
  add("rmdir", js_rmdir);
  add("mkdir", js_mkdir);
  add("readdir", js_readdir);
  add("readlink", js_readlink);
  add("realpath", js_realpath);
  add("rename", js_rename);
  add("access", js_access);
  add("chmod", js_chmod);
  add("chown", js_chown);
  add("close", js_close);
  add("read", js_read);
  add("write", js_write);

  add("statSync", js_statSync);
  add("lstatSync", js_lstatSync);
  add("fstatSync", js_fstatSync);
  add("readFileSync", js_readFileSync);
  add("writeFileSync", js_writeFileSync);
  add("appendFileSync", js_appendFileSync);
  add("openSync", js_openSync);
  add("closeSync", js_closeSync);
  add("readSync", js_readSync);
  add("writeSync", js_writeSync);
  add("unlinkSync", js_unlinkSync);
  add("rmdirSync", js_rmdirSync);
  add("mkdirSync", js_mkdirSync);
  add("renameSync", js_renameSync);
  add("accessSync", js_accessSync);
  add("chmodSync", js_chmodSync);
  add("realpathSync", js_realpathSync);
  add("readlinkSync", js_readlinkSync);
  add("readdirSync", js_readdirSync);
  add("parseFlags", js_parseFlags);
  add("existsSync", js_existsSync);
  add("statfsSync", js_statfsSync);

  add("open", js_open);
  add("copyFile", js_copyFile);
  add("copyFileSync", js_copyFileSync);
  add("symlink", js_symlink);
  add("symlinkSync", js_symlinkSync);
  add("fchmod", js_fchmod);
  add("fchmodSync", js_fchmodSync);
  add("fchown", js_fchown);
  add("fchownSync", js_fchownSync);
  add("chownSync", js_chownSync);
  add("lchown", js_lchown);
  add("lchownSync", js_lchownSync);
  add("lutimes", js_lutimes);
  add("lutimesSync", js_lutimesSync);
  add("link", js_link);
  add("linkSync", js_linkSync);
  add("truncate", js_truncate);
  add("truncateSync", js_truncateSync);
  add("ftruncate", js_ftruncate);
  add("ftruncateSync", js_ftruncateSync);
  add("utimes", js_utimes);
  add("utimesSync", js_utimesSync);
  add("futimes", js_futimes);
  add("futimesSync", js_futimesSync);
  add("fsync", js_fsync);
  add("fsyncSync", js_fsyncSync);
  add("fdatasync", js_fdatasync);
  add("fdatasyncSync", js_fdatasyncSync);
  add("writev", js_writev);
  add("writevSync", js_writevSync);

  add("initialize", js_initialize);
  add("opendir", js_opendir);
  add("opendirSync", js_opendirSync);
  add("readDirSync", js_readDirSync);
  add("closeDirSync", js_closeDirSync);

  add("watchFile", js_watchFile);
  add("unwatchFile", js_unwatchFile);
  add("watch", js_watch);
  add("unwatch", js_unwatch);
  add("watchRef", js_watchRef);
  add("watchUnref", js_watchUnref);

  // Node's binding.constants (test-fs-constants.js checks the key set).
  SetProperty(global, binding, "constants",
              JSValue::decode(js_constants(global, nullptr)));

  return JSValue::encode(binding);
}


}  // namespace

// Public entry point (declared in binding_common.hpp); forwards to the
// anon-namespace implementation.
void DrainFs(JSC::JSGlobalObject* global) { DrainFsImpl(global); }

const BindingRegistrar kFsRegistrar("fs", ProvideFs);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC