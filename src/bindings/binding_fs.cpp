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

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/VM.h>

#include <cerrno>
#include <cstdint>
#include <cstring>
#include <string>
#include <unordered_map>
#include <vector>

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
  int mode = 0666;
};

std::string PropStr(JSGlobalObject* global, JSObject* o, const char* name,
                    const std::string& fallback = "") {
  JSValue v = GetProperty(global, o, name);
  if (v.isUndefined() || v.isNull()) return fallback;
  return ToUtf8(global, v);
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
  out.flag = PropStr(global, o, "flag", "r");
  out.mode = static_cast<int>(PropInt(global, o, "mode", 0666));
  return out;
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
// The uv completion callback (FsAfter) moves the finished request to the
// engine completer (SetFsCompleter) which invokes the JS callback with a
// live ExecState; the request frees itself there.
// ---------------------------------------------------------------------------
struct FsRequest {
  uv_fs_t req;
  std::unique_ptr<JSC::Strong<JSC::Unknown>> callback;
  std::unique_ptr<JSC::Strong<JSC::Unknown>> pin;  // pinned ArrayBuffer (JS wrapper)
  void* buffer_pin = nullptr;                      // PinBuffer (ArrayBuffer ref())
  std::string path;
  std::vector<uint8_t> owned_data;                 // writeFile/appendFile snapshot
  uv_file fd = -1;
  uv_buf_t iov{};  // owned iovec: uv_buf_t must outlive the uv_fs_* call (stack-use-after-return otherwise)
  bool pending_result = false;  // result delivered via FsAfter
};

using FsRequestPtr = std::unique_ptr<FsRequest>;
thread_local std::unordered_map<uv_fs_t*, FsRequestPtr> g_requests;

// Set by the engine bootstrap; runs the JS callback (err, result) with the
// live ExecState and destroys the request.
using FsCompleter = void (*)(FsRequestPtr);
thread_local FsCompleter g_completer = nullptr;
void SetFsCompleter(FsCompleter fn) { g_completer = fn; }

// uv completion: hand off to the engine (uv threads must not touch JSC).
void FsAfter(uv_fs_t* req) {
  auto it = g_requests.find(req);
  if (it == g_requests.end()) return;
  FsRequestPtr owned = std::move(it->second);
  g_requests.erase(it);
  uv_fs_req_cleanup(&owned->req);
  owned->pin.reset();  // async I/O memory rule: release the pin
  if (owned->buffer_pin) {
    UnpinBuffer(owned->buffer_pin);
    owned->buffer_pin = nullptr;
  }
  if (g_completer) g_completer(std::move(owned));
}

// ---------------------------------------------------------------------------
// Stats.
// ---------------------------------------------------------------------------
JSValue StatsToJs(JSGlobalObject* global, const uv_stat_t* st, bool bigint) {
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
  num("atimeMs", st->st_atim.tv_sec * 1e3 + st->st_atim.tv_nsec / 1e6);
  num("mtimeMs", st->st_mtim.tv_sec * 1e3 + st->st_mtim.tv_nsec / 1e6);
  num("ctimeMs", st->st_ctim.tv_sec * 1e3 + st->st_ctim.tv_nsec / 1e6);
  num("birthtimeMs", st->st_birthtim.tv_sec * 1e3 + st->st_birthtim.tv_nsec / 1e6);
  integer("atimeNs", st->st_atim.tv_sec * 1000000000LL + st->st_atim.tv_nsec);
  integer("mtimeNs", st->st_mtim.tv_sec * 1000000000LL + st->st_mtim.tv_nsec);
  integer("ctimeNs", st->st_ctim.tv_sec * 1000000000LL + st->st_ctim.tv_nsec);
  integer("birthtimeNs", st->st_birthtim.tv_sec * 1000000000LL + st->st_birthtim.tv_nsec);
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
  JSValue result = StatsToJs(global, &req.statbuf, bigint);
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
  JSValue result = StatsToJs(global, &req.statbuf, bigint);
  uv_fs_req_cleanup(&req);
  return JSValue::encode(result);
}

EncodedJSValue js_fstatSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  bool bigint = PropBool(global, frame->argument(1), "bigint");
  uv_fs_t req;
  int rc = uv_fs_fstat(event_loop(), &req, fd, nullptr);
  if (rc < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, rc, "fstat", ""));
    return JSValue::encode(jsUndefined());
  }
  JSValue result = StatsToJs(global, &req.statbuf, bigint);
  uv_fs_req_cleanup(&req);
  return JSValue::encode(result);
}

EncodedJSValue js_readFileSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  FsOptions o = DecodeOptions(global, frame->argument(1));

  uv_fs_t req;
  uv_file fd = uv_fs_open(event_loop(), &req, path.c_str(), UV_FS_O_RDONLY, 0, nullptr);
  if (fd < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, fd, "open", path));
    return JSValue::encode(jsUndefined());
  }
  uv_fs_fstat(event_loop(), &req, fd, nullptr);
  int64_t size = req.statbuf.st_size;
  uv_fs_req_cleanup(&req);

  if (size < 0) size = 0;
  if (size > 0x3FFFFFFF) size = 0x3FFFFFFF;  // x32 MAX_LENGTH cap

  JSValue buffer = NewUint8Array(global, static_cast<size_t>(size));
  uint8_t* data = nullptr;
  size_t len = 0;
  GetBackingStore( buffer, &data, &len);
  int64_t total = 0;
  while (total < size) {
    uv_buf_t buf = uv_buf_init(reinterpret_cast<char*>(data + total),
                               static_cast<unsigned int>(size - total));
    uv_fs_t rreq;
    int64_t n = uv_fs_read(event_loop(), &rreq, fd, &buf, 1, total, nullptr);
    if (n < 0) {
      uv_fs_close(event_loop(), &req, fd, nullptr);
      uv_fs_req_cleanup(&req);
      uv_fs_req_cleanup(&rreq);
      Throw(global, NewSystemError(global, static_cast<int>(n), "read", path));
      return JSValue::encode(jsUndefined());
    }
    uv_fs_req_cleanup(&rreq);
    if (n == 0) break;
    total += n;
  }
  uv_fs_t creq;
  uv_fs_close(event_loop(), &creq, fd, nullptr);
  uv_fs_req_cleanup(&creq);

  if (o.encoding.empty() || o.encoding == "buffer" || o.encoding == "null") {
    return JSValue::encode(buffer);
  }
  std::string text = EncodedToString(data, static_cast<size_t>(total), o.encoding);
  return JSValue::encode(NewString(global->vm(), text));
}

EncodedJSValue js_writeFileSync(JSGlobalObject* global, JSC::CallFrame* frame) {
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
  } else if (!GetBackingStore( data, &buf, &len)) {
    Throw(global, NewError(global, "data must be a string or Buffer"));
    return JSValue::encode(jsUndefined());
  }

  uv_fs_t req;
  uv_file fd = uv_fs_open(event_loop(), &req, path.c_str(),
                          UV_FS_O_WRONLY | UV_FS_O_CREAT | UV_FS_O_TRUNC, o.mode, nullptr);
  if (fd < 0) {
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, fd, "open", path));
    return JSValue::encode(jsUndefined());
  }
  uv_fs_req_cleanup(&req);

  uv_buf_t uvbuf = uv_buf_init(reinterpret_cast<char*>(buf), static_cast<unsigned int>(len));
  uv_fs_t wreq;
  int64_t written = uv_fs_write(event_loop(), &wreq, fd, &uvbuf, 1, 0, nullptr);
  uv_fs_req_cleanup(&wreq);
  if (written < 0) {
    uv_fs_close(event_loop(), &req, fd, nullptr);
    uv_fs_req_cleanup(&req);
    Throw(global, NewSystemError(global, static_cast<int>(written), "write", path));
    return JSValue::encode(jsUndefined());
  }
  uv_fs_t creq;
  uv_fs_close(event_loop(), &creq, fd, nullptr);
  uv_fs_req_cleanup(&creq);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_openSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  int flags = static_cast<int>(frame->argument(1).toNumber(global));
  int mode = static_cast<int>(frame->argument(2).toNumber(global));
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
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  uv_fs_t req;
  int rc = uv_fs_close(event_loop(), &req, fd, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "close", ""));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_readSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore( frame->argument(1), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  double position = frame->argument(4).toNumber(global);
  if (offset > len) return JSValue::encode(NewNumber(global->vm(), 0));
  if (length > len - offset) length = len - offset;
  uv_buf_t uvbuf = uv_buf_init(reinterpret_cast<char*>(data + offset),
                               static_cast<unsigned int>(length));
  uv_fs_t req;
  int64_t n = uv_fs_read(event_loop(), &req, fd, &uvbuf, 1,
                         position >= 0 ? static_cast<int64_t>(position) : -1, nullptr);
  uv_fs_req_cleanup(&req);
  if (n < 0) {
    Throw(global, NewSystemError(global, static_cast<int>(n), "read", ""));
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(n)));
}

EncodedJSValue js_writeSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore( frame->argument(1), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  double position = frame->argument(4).toNumber(global);
  if (offset > len) return JSValue::encode(NewNumber(global->vm(), 0));
  if (length > len - offset) length = len - offset;
  uv_buf_t uvbuf = uv_buf_init(reinterpret_cast<char*>(data + offset),
                               static_cast<unsigned int>(length));
  uv_fs_t req;
  int64_t n = uv_fs_write(event_loop(), &req, fd, &uvbuf, 1,
                          position >= 0 ? static_cast<int64_t>(position) : -1, nullptr);
  uv_fs_req_cleanup(&req);
  if (n < 0) {
    Throw(global, NewSystemError(global, static_cast<int>(n), "write", ""));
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
  int mode = static_cast<int>(frame->argument(1).toNumber(global));
  uv_fs_t req;
  int rc = uv_fs_access(event_loop(), &req, path.c_str(), mode, nullptr);
  uv_fs_req_cleanup(&req);
  if (rc < 0) Throw(global, NewSystemError(global, rc, "access", path));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_chmodSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  int mode = static_cast<int>(frame->argument(1).toNumber(global));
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
  std::string f = ToUtf8(global, frame->argument(0));
  if (f == "r") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_RDONLY));
  if (f == "rs" || f == "sr") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_RDONLY | UV_FS_O_SYNC));
  if (f == "r+") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_RDWR));
  if (f == "rs+" || f == "sr+") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_RDWR | UV_FS_O_SYNC));
  if (f == "w") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_WRONLY));
  if (f == "wx" || f == "xw") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_WRONLY | UV_FS_O_EXCL));
  if (f == "w+") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_RDWR));
  if (f == "wx+" || f == "xw+") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_RDWR | UV_FS_O_EXCL));
  if (f == "a") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_WRONLY));
  if (f == "ax" || f == "xa") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_WRONLY | UV_FS_O_EXCL));
  if (f == "a+") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_RDWR));
  if (f == "ax+" || f == "xa+") return JSValue::encode(NewNumber(global->vm(), UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_RDWR | UV_FS_O_EXCL));
  return JSValue::encode(NewNumber(global->vm(), UV_FS_O_RDONLY));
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

EncodedJSValue js_constants(JSGlobalObject* global, JSC::CallFrame* frame) {
  VM& vm = global->vm();
  JSObject* c = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, c, "F_OK", NewNumber(vm, 0));
  SetProperty(global, c, "R_OK", NewNumber(vm, 4));
  SetProperty(global, c, "W_OK", NewNumber(vm, 2));
  SetProperty(global, c, "X_OK", NewNumber(vm, 1));
  SetProperty(global, c, "O_RDONLY", NewNumber(vm, UV_FS_O_RDONLY));
  SetProperty(global, c, "O_WRONLY", NewNumber(vm, UV_FS_O_WRONLY));
  SetProperty(global, c, "O_RDWR", NewNumber(vm, UV_FS_O_RDWR));
  SetProperty(global, c, "O_CREAT", NewNumber(vm, UV_FS_O_CREAT));
  SetProperty(global, c, "O_EXCL", NewNumber(vm, UV_FS_O_EXCL));
  SetProperty(global, c, "O_TRUNC", NewNumber(vm, UV_FS_O_TRUNC));
  SetProperty(global, c, "O_APPEND", NewNumber(vm, UV_FS_O_APPEND));
  SetProperty(global, c, "COPYFILE_EXCL", NewNumber(vm, 1));
  SetProperty(global, c, "COPYFILE_FICLONE", NewNumber(vm, 2));
  SetProperty(global, c, "COPYFILE_FICLONE_FORCE", NewNumber(vm, 4));
  SetProperty(global, c, "UV_FS_SYMLINK_DIR", NewNumber(vm, 1));
  SetProperty(global, c, "UV_FS_SYMLINK_JUNCTION", NewNumber(vm, 2));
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
  uv_fs_t* req = &r->req;
  req->data = r.get();
  g_requests.emplace(req, std::move(r));
  if (type == UV_FS_STAT)
    uv_fs_stat(event_loop(), req, path.c_str(), FsAfter);
  else
    uv_fs_lstat(event_loop(), req, path.c_str(), FsAfter);
  (void)syscall;
  (void)opts;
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
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), frame->argument(2));
  uv_fs_t* req = &r->req;
  req->data = r.get();
  g_requests.emplace(req, std::move(r));
  uv_fs_fstat(event_loop(), req, fd, FsAfter);
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// Async simple ops: callback-only completions.
// ---------------------------------------------------------------------------
template <typename StartFn>
EncodedJSValue StartSimple(JSGlobalObject* global, JSValue callback, StartFn start,
                           const std::string& path) {
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  r->path = path;
  uv_fs_t* req = &r->req;
  req->data = r.get();
  g_requests.emplace(req, std::move(r));
  start(req);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unlink(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  return StartSimple(global, frame->argument(1),
                     [&](uv_fs_t* r) { uv_fs_unlink(event_loop(), r, p.c_str(), FsAfter); }, p);
}
EncodedJSValue js_rmdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_rmdir(event_loop(), r, p.c_str(), FsAfter); }, p);
}
EncodedJSValue js_mkdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  JSValue opts = frame->argument(1);
  int mode = opts.isObject()
                 ? static_cast<int>(PropInt(global, dynamicDowncast<JSC::JSObject>(opts), "mode", 0777))
                 : 0777;
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_mkdir(event_loop(), r, p.c_str(), mode, FsAfter); }, p);
}
EncodedJSValue js_rename(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string from = ToUtf8(global, frame->argument(0));
  std::string to = ToUtf8(global, frame->argument(1));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_rename(event_loop(), r, from.c_str(), to.c_str(), FsAfter); }, from);
}
EncodedJSValue js_access(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int mode = static_cast<int>(frame->argument(1).toNumber(global));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_access(event_loop(), r, p.c_str(), mode, FsAfter); }, p);
}
EncodedJSValue js_chmod(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int mode = static_cast<int>(frame->argument(1).toNumber(global));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_chmod(event_loop(), r, p.c_str(), mode, FsAfter); }, p);
}
EncodedJSValue js_chown(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  int uid = static_cast<int>(frame->argument(1).toNumber(global));
  int gid = static_cast<int>(frame->argument(2).toNumber(global));
  return StartSimple(global, frame->argument(3),
                     [&](uv_fs_t* r) { uv_fs_chown(event_loop(), r, p.c_str(), uid, gid, FsAfter); }, p);
}
EncodedJSValue js_realpath(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_realpath(event_loop(), r, p.c_str(), FsAfter); }, p);
}
EncodedJSValue js_readlink(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_readlink(event_loop(), r, p.c_str(), FsAfter); }, p);
}
EncodedJSValue js_close(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  return StartSimple(global, frame->argument(1),
                     [&](uv_fs_t* r) { uv_fs_close(event_loop(), r, fd, FsAfter); }, "");
}
EncodedJSValue js_readdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string p = ToUtf8(global, frame->argument(0));
  return StartSimple(global, frame->argument(2),
                     [&](uv_fs_t* r) { uv_fs_scandir(event_loop(), r, p.c_str(), 0, FsAfter); }, p);
}

// ---------------------------------------------------------------------------
// Async readFile: open -> fstat -> read -> close state machine.
// ---------------------------------------------------------------------------
EncodedJSValue js_readFile(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  JSValue opts = frame->argument(1);
  JSValue callback = frame->argument(2);
  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  r->path = path;
  uv_fs_t* req = &r->req;
  FsRequest* raw = r.get();
  req->data = raw;
  g_requests.emplace(req, std::move(r));
  uv_fs_open(event_loop(), req, path.c_str(), UV_FS_O_RDONLY, 0,
             [](uv_fs_t* open_req) {
    auto* self = static_cast<FsRequest*>(open_req->data);
    uv_file fd = open_req->result;
    if (fd < 0) { FsAfter(open_req); return; }
    // Chain: fstat via a second request is not possible on the same uv_fs_t;
    // read with a large buffer sized by the stat (fstat needs its own req).
    // The engine completer reads open_req->result; we stash the fd.
    self->fd = fd;
    // Stat through a fresh synchronous call is safe in the uv callback (the
    // uv thread pool is not involved for fstat of an open fd), but JSC must
    // not be touched here — decode the size into owned_data's capacity via
    // a plain uv_fs_fstat with a NULL callback (blocking).
    uv_fs_t sreq;
    uv_fs_fstat(event_loop(), &sreq, fd, nullptr);
    int64_t size = sreq.statbuf.st_size;
    uv_fs_req_cleanup(&sreq);
    if (size < 0) size = 0;
    if (size > 0x3FFFFFFF) size = 0x3FFFFFFF;
    self->owned_data.resize(static_cast<size_t>(size));
    uv_buf_t buf = uv_buf_init(reinterpret_cast<char*>(self->owned_data.data()),
                               static_cast<unsigned int>(size));
    uv_fs_t rreq;
    int64_t n = uv_fs_read(event_loop(), &rreq, fd, &buf, 1, 0, nullptr);
    uv_fs_req_cleanup(&rreq);
    if (n < 0) { FsAfter(open_req); return; }
    self->owned_data.resize(static_cast<size_t>(n));
    uv_fs_t creq;
    uv_fs_close(event_loop(), &creq, fd, nullptr);
    uv_fs_req_cleanup(&creq);
    FsAfter(open_req);
  });
  (void)raw;
  (void)opts;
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
      // Copy the bytes out; the pin keeps the store alive until the write
      // completes (x32 async I/O memory rule).
      r->owned_data.assign(buf, buf + len);
      r->pin = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), data);
    }
  }

  uv_fs_t* req = &r->req;
  req->data = r.get();
  g_requests.emplace(req, std::move(r));
  int flags = append ? (UV_FS_O_APPEND | UV_FS_O_CREAT | UV_FS_O_WRONLY)
                     : (UV_FS_O_TRUNC | UV_FS_O_CREAT | UV_FS_O_WRONLY);
  uv_fs_open(event_loop(), req, path.c_str(), flags, o.mode,
             [](uv_fs_t* open_req) {
    auto* self = static_cast<FsRequest*>(open_req->data);
    uv_file fd = open_req->result;
    if (fd < 0) { FsAfter(open_req); return; }
    self->fd = fd;
    uv_buf_t buf = uv_buf_init(reinterpret_cast<char*>(self->owned_data.data()),
                               static_cast<unsigned int>(self->owned_data.size()));
    uv_fs_t wreq;
    int64_t n = uv_fs_write(event_loop(), &wreq, fd, &buf, 1, 0, nullptr);
    uv_fs_req_cleanup(&wreq);
    uv_fs_t creq;
    uv_fs_close(event_loop(), &creq, fd, nullptr);
    uv_fs_req_cleanup(&creq);
    FsAfter(open_req);
    (void)n;
  });
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_writeFile(JSGlobalObject* global, JSC::CallFrame* frame) { return StartWrite(global, frame, false); }
EncodedJSValue js_appendFile(JSGlobalObject* global, JSC::CallFrame* frame) { return StartWrite(global, frame, true); }

// ---------------------------------------------------------------------------
// Async read/write (fd + Buffer): pin the Buffer's ArrayBuffer across ticks.
// ---------------------------------------------------------------------------
EncodedJSValue js_read(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  JSValue buffer = frame->argument(1);
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  double position = frame->argument(4).toNumber(global);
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
  uv_fs_t* req = &r->req;
  req->data = r.get();
  // uv_buf_t must be owned by the request: libuv's threadpool reads
  // req->bufs asynchronously (stack-use-after-return otherwise).
  r->iov = uv_buf_init(reinterpret_cast<char*>(data + offset),
                       static_cast<unsigned int>(length));
  g_requests.emplace(req, std::move(r));
  uv_fs_read(event_loop(), req, fd, &r->iov, 1,
             position >= 0 ? static_cast<int64_t>(position) : -1, FsAfter);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_write(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  JSValue buffer = frame->argument(1);
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  double position = frame->argument(4).toNumber(global);
  JSValue callback = frame->argument(5);

  auto r = std::make_unique<FsRequest>();
  r->callback = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), callback);
  // x32 async I/O memory rule: pin the ArrayBuffer backing store across ticks.
  r->buffer_pin = PinBuffer(buffer);
  r->pin = std::make_unique<JSC::Strong<JSC::Unknown>>(global->vm(), buffer);
  uint8_t* data = nullptr;
  size_t len = 0;
  GetBackingStore(buffer, &data, &len);
  if (offset > len) offset = len;
  if (length > len - offset) length = len - offset;
  uv_fs_t* req = &r->req;
  req->data = r.get();
  // uv_buf_t must be owned by the request: libuv's threadpool reads
  // req->bufs asynchronously (stack-use-after-return otherwise).
  r->iov = uv_buf_init(reinterpret_cast<char*>(data + offset),
                       static_cast<unsigned int>(length));
  g_requests.emplace(req, std::move(r));
  uv_fs_write(event_loop(), req, fd, &r->iov, 1,
              position >= 0 ? static_cast<int64_t>(position) : -1, FsAfter);
  return JSValue::encode(jsUndefined());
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
  add("appendFileSync", js_writeFileSync);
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

  SetProperty(global, binding, "constants",
              JSValue::decode(js_constants(global, nullptr)));

  return JSValue::encode(binding);
}


}  // namespace

const BindingRegistrar kFsRegistrar("fs", ProvideFs);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC