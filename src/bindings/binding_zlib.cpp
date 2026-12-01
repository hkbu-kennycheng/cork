// Cork — internalBinding('zlib'). See lib/zlib.js for the JS contract.
//
// Thin wrapper around the x32 system zlib (link: -lz, container:
// /usr/libx32/libz.so). Exposes a single low-level surface the JS layer
// builds Node's zlib on:
//
//   constants                     — zlib numeric constants (Z_*)
//   createContext(opts) -> id     — init a z_stream (mode/level/strategy/…)
//   process(id, data, flush, cb)  — one deflate/inflate step; cb is invoked
//                                   synchronously with (err|null, Buffer)
//   reset(id)                     — deflateReset/inflateReset
//   destroy(id)                   — release the z_stream
//   compressSync(data, opts) -> Buffer   — one-shot init+Z_FINISH+destroy
//   uncompressSync(data, opts) -> Buffer
//
// zlib steps are pure CPU work on the input bytes, so `process` completes
// synchronously — no libuv request, no ArrayBuffer pinning needed (the
// backing store is read and copied into a fresh output buffer before the
// call returns; no raw uint8_t* crosses a tick).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`. zlib's uInt is
// `unsigned int` (4 bytes on x32) and matches the system libz build.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <zlib.h>

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/VM.h>

#include <cstdint>
#include <cstring>
#include <memory>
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
// Context registry.
//
// mode: 0=deflate, 1=inflate, 2=gzip, 3=gunzip, 4=deflateRaw, 5=inflateRaw,
//       6=unzip (auto-detect gzip/zlib header).
// ---------------------------------------------------------------------------
struct ZlibContext {
  z_stream stream{};
  int mode = 0;
  bool stream_end = false;
  bool trailing_input = false;
  int level = Z_DEFAULT_COMPRESSION;
  int strategy = Z_DEFAULT_STRATEGY;
  int memLevel = 8;
  // 0 = "not specified": WindowBitsForMode picks the mode default.
  int windowBits = 0;
  bool is_deflate = false;
};

thread_local std::unordered_map<int32_t, std::unique_ptr<ZlibContext>> g_zlib;
thread_local int32_t g_zlib_next_id = 1;

int32_t WindowBitsForMode(int mode, int32_t override_bits) {
  if (override_bits != 0) return override_bits;
  switch (mode) {
    case 0: return 15;
    case 1: return 15;
    case 2: return 31;   // 15+16: gzip wrapper
    case 3: return 31;
    case 4: return -15;  // raw deflate
    case 5: return -15;
    case 6: return 47;   // 15+32: auto gzip/zlib
    default: return 15;
  }
}

bool InitDeflate(ZlibContext* ctx) {
  ctx->stream.zalloc = Z_NULL;
  ctx->stream.zfree = Z_NULL;
  ctx->stream.opaque = Z_NULL;
  int rc = deflateInit2(&ctx->stream, ctx->level, Z_DEFLATED, ctx->windowBits,
                        ctx->memLevel, ctx->strategy);
  return rc == Z_OK;
}

bool InitInflate(ZlibContext* ctx) {
  ctx->stream.zalloc = Z_NULL;
  ctx->stream.zfree = Z_NULL;
  ctx->stream.opaque = Z_NULL;
  ctx->stream.next_in = Z_NULL;
  ctx->stream.avail_in = 0;
  int rc = inflateInit2(&ctx->stream, ctx->windowBits);
  return rc == Z_OK;
}

bool ContextInit(ZlibContext* ctx) {
  ctx->is_deflate = (ctx->mode == 0 || ctx->mode == 2 || ctx->mode == 4);
  memset(&ctx->stream, 0, sizeof(ctx->stream));
  ctx->stream.avail_in = 0;
  ctx->stream.next_in = Z_NULL;
  ctx->stream.avail_out = 0;
  ctx->stream.next_out = Z_NULL;
  if (ctx->is_deflate) return InitDeflate(ctx);
  return InitInflate(ctx);
}

// Runs one compression/decompression step. Appends produced bytes to `out`.
// Returns true on success; on a zlib error, sets *err_code to the zlib code.
bool StepStream(ZlibContext* ctx, const uint8_t* in, size_t in_len, int flush,
                std::vector<uint8_t>* out, int* err_code, int* err_op) {
  z_stream* s = &ctx->stream;
  s->next_in = const_cast<Bytef*>(in);
  s->avail_in = in_len > 0xFFFFFFFFu ? 0xFFFFFFFFu : static_cast<uInt>(in_len);

  size_t out_base = out->size();
  size_t capacity = 65536;
  out->resize(out_base + capacity);
  s->next_out = out->data() + out_base;
  s->avail_out = static_cast<uInt>(capacity);

  int rc = Z_OK;
  for (int iterations = 0; iterations < 100000; ++iterations) {
    if (ctx->is_deflate)
      rc = deflate(s, flush);
    else
      rc = inflate(s, flush);

    if (rc == Z_STREAM_ERROR || rc == Z_DATA_ERROR || rc == Z_NEED_DICT ||
        rc == Z_ERRNO || rc == Z_MEM_ERROR) {
      out->resize(out_base);
      *err_code = rc;
      *err_op = ctx->is_deflate ? 1 : 2;  // 1=deflate, 2=inflate
      return false;
    }
    if (rc == Z_STREAM_END) {
      ctx->stream_end = true;
      if (s->avail_in > 0) ctx->trailing_input = true;
      break;
    }
    bool consumed = (s->avail_in == 0);
    bool produced_full = (s->avail_out == 0);
    if (!consumed || (produced_full && rc == Z_OK)) {
      // Output buffer full: grow and continue (Z_BUF_ERROR prevention).
      size_t used = out->size() - out_base - s->avail_out;
      capacity *= 2;
      if (capacity > (64u << 20)) capacity = 64u << 20;  // 64 MiB output cap
      out->resize(out_base + capacity);
      s->next_out = out->data() + out_base + used;
      s->avail_out = static_cast<uInt>(capacity - used);
      continue;
    }
    if (flush == Z_NO_FLUSH) break;  // consumed all input, deflate/inflate done
    if (consumed && (rc == Z_OK || rc == Z_BUF_ERROR)) break;
  }
  out->resize(out_base + (out->size() - out_base - s->avail_out));
  return true;
}

// Reads (data, opts) arguments for the *Sync functions. Returns false (and
// throws) when `data` is neither a string nor byte-addressable.
bool ReadSyncInput(JSGlobalObject* global, JSC::CallFrame* frame,
                   std::vector<uint8_t>* input, ZlibContext* opts) {
  JSValue data = frame->argument(0);
  uint8_t* buf = nullptr;
  size_t len = 0;
  std::string str_data;
  if (data.isString()) {
    str_data = ToUtf8(global, data);
    input->assign(str_data.begin(), str_data.end());
  } else if (GetBackingStore(data, &buf, &len)) {
    input->assign(buf, buf + len);
  } else {
    Throw(global, NewError(global, "zlib: data must be a string, Buffer, TypedArray, or ArrayBuffer"));
    return false;
  }

  JSValue opts_v = frame->argument(1);
  if (opts_v.isObject()) {
    JSObject* o = dynamicDowncast<JSC::JSObject>(opts_v);
    JSValue level = GetProperty(global, o, "level");
    if (level.isNumber()) opts->level = static_cast<int32_t>(level.toNumber(global));
    JSValue strategy = GetProperty(global, o, "strategy");
    if (strategy.isNumber()) opts->strategy = static_cast<int32_t>(strategy.toNumber(global));
    JSValue mem_level = GetProperty(global, o, "memLevel");
    if (mem_level.isNumber()) opts->memLevel = static_cast<int32_t>(mem_level.toNumber(global));
    JSValue window_bits = GetProperty(global, o, "windowBits");
    if (window_bits.isNumber()) opts->windowBits = static_cast<int32_t>(window_bits.toNumber(global));
  }
  return JSValue::encode(jsUndefined());
}

JSValue WrapOutput(JSGlobalObject* global, const std::vector<uint8_t>& out) {
  JSValue buf = NewUint8Array(global, out.size());
  uint8_t* data = nullptr;
  size_t len = 0;
  if (GetBackingStore(buf, &data, &len) && len == out.size()) {
    if (!out.empty()) memcpy(data, out.data(), out.size());
  }
  return buf;
}

// ---------------------------------------------------------------------------
// One-shot sync family.
// ---------------------------------------------------------------------------
EncodedJSValue RunSync(JSGlobalObject* global, JSC::CallFrame* frame, int32_t mode) {
  std::vector<uint8_t> input;
  ZlibContext opts;
  opts.mode = mode;
  if (!ReadSyncInput(global, frame, &input, &opts)) {
    return JSValue::encode(jsUndefined());
  }

  ZlibContext ctx;
  ctx.mode = mode;
  ctx.level = opts.level;
  ctx.strategy = opts.strategy;
  ctx.memLevel = opts.memLevel;
  ctx.windowBits = WindowBitsForMode(mode, opts.windowBits);
  if (!ContextInit(&ctx)) {
    Throw(global, NewError(global, "zlib: init failed"));
    return JSValue::encode(jsUndefined());
  }

  std::vector<uint8_t> out;
  int err_code = 0;
  int err_op = 0;
  bool ok = StepStream(&ctx, input.data(), input.size(), Z_FINISH, &out, &err_code, &err_op);
  if (ctx.is_deflate) {
    deflateEnd(&ctx.stream);
  } else {
    inflateEnd(&ctx.stream);
  }
  if (!ok) {
    const char* op = err_op == 1 ? "deflate" : "inflate";
    std::string m = std::string(op) + " failed with zlib code " + std::to_string(err_code);
    Throw(global, NewError(global, m));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(WrapOutput(global, out));
}

EncodedJSValue js_deflateSync(JSGlobalObject* g, JSC::CallFrame* f) { return RunSync(g, f, 0); }
EncodedJSValue js_inflateSync(JSGlobalObject* g, JSC::CallFrame* f) { return RunSync(g, f, 1); }
EncodedJSValue js_gzipSync(JSGlobalObject* g, JSC::CallFrame* f) { return RunSync(g, f, 2); }
EncodedJSValue js_gunzipSync(JSGlobalObject* g, JSC::CallFrame* f) { return RunSync(g, f, 3); }
EncodedJSValue js_deflateRawSync(JSGlobalObject* g, JSC::CallFrame* f) { return RunSync(g, f, 4); }
EncodedJSValue js_inflateRawSync(JSGlobalObject* g, JSC::CallFrame* f) { return RunSync(g, f, 5); }
EncodedJSValue js_unzipSync(JSGlobalObject* g, JSC::CallFrame* f) { return RunSync(g, f, 6); }

// ---------------------------------------------------------------------------
// Streaming family (backing lib/zlib.js Transform streams).
// ---------------------------------------------------------------------------
EncodedJSValue js_createContext(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSValue opts_v = frame->argument(0);
  int32_t mode = 0;
  ZlibContext opts;
  if (opts_v.isObject()) {
    JSObject* o = dynamicDowncast<JSC::JSObject>(opts_v);
    JSValue mode_v = GetProperty(global, o, "mode");
    if (mode_v.isNumber()) mode = static_cast<int32_t>(mode_v.toNumber(global));
    JSValue level = GetProperty(global, o, "level");
    if (level.isNumber()) opts.level = static_cast<int32_t>(level.toNumber(global));
    JSValue strategy = GetProperty(global, o, "strategy");
    if (strategy.isNumber()) opts.strategy = static_cast<int32_t>(strategy.toNumber(global));
    JSValue mem_level = GetProperty(global, o, "memLevel");
    if (mem_level.isNumber()) opts.memLevel = static_cast<int32_t>(mem_level.toNumber(global));
    JSValue window_bits = GetProperty(global, o, "windowBits");
    if (window_bits.isNumber()) opts.windowBits = static_cast<int32_t>(window_bits.toNumber(global));
  }

  auto ctx = std::make_unique<ZlibContext>();
  ctx->mode = mode;
  ctx->level = opts.level;
  ctx->strategy = opts.strategy;
  ctx->memLevel = opts.memLevel;
  ctx->windowBits = WindowBitsForMode(mode, opts.windowBits);
  if (!ContextInit(ctx.get())) {
    Throw(global, NewError(global, "zlib: context init failed"));
    return JSValue::encode(jsUndefined());
  }
  int32_t id = g_zlib_next_id++;
  g_zlib.emplace(id, std::move(ctx));
  return JSValue::encode(JSC::jsNumber(id));
}

EncodedJSValue js_process(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  JSValue data = frame->argument(1);
  int32_t flush = static_cast<int32_t>(frame->argument(2).toNumber(global));
  JSValue callback = frame->argument(3);

  auto it = g_zlib.find(id);
  if (it == g_zlib.end()) {
    InvokeCallback(global, callback,
                   {NewError(global, "zlib: context destroyed"), jsUndefined()});
    return JSValue::encode(jsUndefined());
  }
  ZlibContext* ctx = it->second.get();

  uint8_t* in = nullptr;
  size_t in_len = 0;
  std::string str_data;
  const uint8_t* in_ptr = nullptr;
  size_t in_size = 0;
  if (data.isString()) {
    str_data = ToUtf8(global, data);
    in_ptr = reinterpret_cast<const uint8_t*>(str_data.data());
    in_size = str_data.size();
  } else if (GetBackingStore(data, &in, &in_len)) {
    in_ptr = in;
    in_size = in_len;
  } else {
    InvokeCallback(global, callback,
                   {NewError(global, "zlib: chunk must be a string, Buffer, TypedArray, or ArrayBuffer"),
                    jsUndefined()});
    return JSValue::encode(jsUndefined());
  }

  std::vector<uint8_t> out;
  int err_code = 0;
  int err_op = 0;
  bool ok = StepStream(ctx, in_ptr, in_size, flush, &out, &err_code, &err_op);
  if (!ok) {
    const char* op = err_op == 1 ? "deflate" : "inflate";
    std::string m = std::string(op) + " failed with zlib code " + std::to_string(err_code);
    InvokeCallback(global, callback, {NewError(global, m), jsUndefined()});
    return JSValue::encode(jsUndefined());
  }
  InvokeCallback(global, callback,
                 {jsUndefined(), WrapOutput(global, out),
                  JSC::jsBoolean(ctx->stream_end),
                  JSC::jsBoolean(ctx->trailing_input)});
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_reset(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  auto it = g_zlib.find(id);
  if (it != g_zlib.end()) {
    if (it->second->is_deflate)
      deflateReset(&it->second->stream);
    else
      inflateReset(&it->second->stream);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_destroy(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  auto it = g_zlib.find(id);
  if (it == g_zlib.end()) return JSValue::encode(jsUndefined());
  if (it->second->is_deflate)
    deflateEnd(&it->second->stream);
  else
    inflateEnd(&it->second->stream);
  g_zlib.erase(it);
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// Constants.
// ---------------------------------------------------------------------------
EncodedJSValue ProvideConstants(JSGlobalObject* global) {
  VM& vm = global->vm();
  JSObject* c = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  auto set = [&](const char* name, int32_t v) {
    SetProperty(global, c, name, NewNumber(vm, static_cast<double>(v)));
  };
  set("Z_NO_FLUSH", Z_NO_FLUSH);
  set("Z_PARTIAL_FLUSH", Z_PARTIAL_FLUSH);
  set("Z_SYNC_FLUSH", Z_SYNC_FLUSH);
  set("Z_FULL_FLUSH", Z_FULL_FLUSH);
  set("Z_FINISH", Z_FINISH);
  set("Z_BLOCK", Z_BLOCK);
  set("Z_TREES", Z_TREES);
  set("Z_NO_COMPRESSION", Z_NO_COMPRESSION);
  set("Z_BEST_SPEED", Z_BEST_SPEED);
  set("Z_BEST_COMPRESSION", Z_BEST_COMPRESSION);
  set("Z_DEFAULT_COMPRESSION", Z_DEFAULT_COMPRESSION);
  set("Z_FILTERED", Z_FILTERED);
  set("Z_HUFFMAN_ONLY", Z_HUFFMAN_ONLY);
  set("Z_RLE", Z_RLE);
  set("Z_FIXED", Z_FIXED);
  set("Z_DEFAULT_STRATEGY", Z_DEFAULT_STRATEGY);
  set("Z_DEFAULT_LEVEL", 6);
  set("Z_DEFAULT_CHUNK", 65536);
  set("Z_DEFAULT_WINDOWBITS", 15);
  set("Z_DEFAULT_MEMLEVEL", 8);
  set("Z_MIN_LEVEL", Z_NO_COMPRESSION);
  set("Z_MAX_LEVEL", Z_BEST_COMPRESSION);
  set("Z_MIN_CHUNK", 64);
  set("Z_MAX_CHUNK", 0x3FFFFFFF);
  set("Z_MIN_WINDOWBITS", 8);
  set("Z_MAX_WINDOWBITS", 15);
  set("Z_MIN_MEMLEVEL", 1);
  set("Z_MAX_MEMLEVEL", 9);
  // zlib status codes (node exposes these as zlib.constants members).
  set("Z_OK", Z_OK);
  set("Z_STREAM_END", Z_STREAM_END);
  set("Z_ERRNO", Z_ERRNO);
  set("Z_STREAM_ERROR", Z_STREAM_ERROR);
  set("Z_DATA_ERROR", Z_DATA_ERROR);
  set("Z_MEM_ERROR", Z_MEM_ERROR);
  set("Z_BUF_ERROR", Z_BUF_ERROR);
  set("Z_VERSION_ERROR", Z_VERSION_ERROR);
  set("Z_BINARY", 0);
  set("Z_TEXT", 1);
  set("Z_ASCII", 1);
  set("Z_UNKNOWN", 2);
  set("Z_DEFLATED", Z_DEFLATED);
  return JSValue::encode(c);
}

EncodedJSValue ProvideZlib(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding =
      JSC::constructEmptyObject(global, global->objectPrototype());

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };

  add("createContext", js_createContext);
  add("process", js_process);
  add("reset", js_reset);
  add("destroy", js_destroy);
  add("deflateSync", js_deflateSync);
  add("inflateSync", js_inflateSync);
  add("gzipSync", js_gzipSync);
  add("gunzipSync", js_gunzipSync);
  add("deflateRawSync", js_deflateRawSync);
  add("inflateRawSync", js_inflateRawSync);
  add("unzipSync", js_unzipSync);

  SetProperty(global, binding, "constants",
              JSValue::decode(ProvideConstants(global)));

  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kZlibRegistrar("zlib", ProvideZlib);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
