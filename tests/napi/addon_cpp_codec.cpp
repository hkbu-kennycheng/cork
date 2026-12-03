// Cork Phase 6 (M6.3) — Real-world C++20 N-API Addon #1:
// Streaming CRC32 + RLE Codec with ObjectWrap (napi_define_class / napi_wrap),
// external Buffer views, and libuv async work (napi_create_async_work).
#include <node_api.h>
#include <cstdint>
#include <cstring>
#include <vector>

namespace {

uint32_t ComputeCrc32(const uint8_t* data, size_t len, uint32_t seed = 0xFFFFFFFFu) {
  uint32_t crc = seed;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int b = 0; b < 8; ++b) {
      crc = (crc >> 1) ^ (0xEDB88320u & (-(crc & 1u)));
    }
  }
  return ~crc;
}

class Crc32Stream {
 public:
  uint32_t state = 0xFFFFFFFFu;
  size_t total_bytes = 0;

  static void Destructor(napi_env /*env*/, void* native_obj, void* /*hint*/) {
    delete static_cast<Crc32Stream*>(native_obj);
  }

  static napi_value New(napi_env env, napi_callback_info info) {
    napi_value this_val;
    napi_get_cb_info(env, info, nullptr, nullptr, &this_val, nullptr);
    auto* self = new Crc32Stream();
    napi_wrap(env, this_val, self, Destructor, nullptr, nullptr);
    return this_val;
  }

  static napi_value Update(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    napi_value this_val;
    napi_get_cb_info(env, info, &argc, argv, &this_val, nullptr);
    Crc32Stream* self = nullptr;
    napi_unwrap(env, this_val, reinterpret_cast<void**>(&self));
    void* data = nullptr;
    size_t len = 0;
    napi_get_buffer_info(env, argv[0], &data, &len);
    const auto* bytes = static_cast<const uint8_t*>(data);
    uint32_t crc = self->state;
    for (size_t i = 0; i < len; ++i) {
      crc ^= bytes[i];
      for (int b = 0; b < 8; ++b) {
        crc = (crc >> 1) ^ (0xEDB88320u & (-(crc & 1u)));
      }
    }
    self->state = crc;
    self->total_bytes += len;
    return this_val;
  }

  static napi_value Digest(napi_env env, napi_callback_info info) {
    napi_value this_val;
    napi_get_cb_info(env, info, nullptr, nullptr, &this_val, nullptr);
    Crc32Stream* self = nullptr;
    napi_unwrap(env, this_val, reinterpret_cast<void**>(&self));
    napi_value out;
    napi_create_uint32(env, ~self->state, &out);
    return out;
  }
};

struct AsyncRleJob {
  std::vector<uint8_t> input;
  std::vector<uint8_t> output;
  uint32_t crc = 0;
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

void ExecuteRle(napi_env /*env*/, void* data) {
  auto* job = static_cast<AsyncRleJob*>(data);
  job->crc = ComputeCrc32(job->input.data(), job->input.size());
  const size_t n = job->input.size();
  size_t i = 0;
  while (i < n) {
    uint8_t b = job->input[i];
    size_t run = 1;
    while (i + run < n && job->input[i + run] == b && run < 255) {
      ++run;
    }
    job->output.push_back(static_cast<uint8_t>(run));
    job->output.push_back(b);
    i += run;
  }
}

void CompleteRle(napi_env env, napi_status status, void* data) {
  auto* job = static_cast<AsyncRleJob*>(data);
  if (status == napi_ok) {
    napi_value obj, buf, crc_val;
    napi_create_object(env, &obj);
    void* dst = nullptr;
    napi_create_buffer_copy(env, job->output.size(), job->output.data(), &dst, &buf);
    napi_create_uint32(env, job->crc, &crc_val);
    napi_set_named_property(env, obj, "compressed", buf);
    napi_set_named_property(env, obj, "crc32", crc_val);
    napi_resolve_deferred(env, job->deferred, obj);
  } else {
    napi_value err_msg, err;
    napi_create_string_utf8(env, "RLE job cancelled", NAPI_AUTO_LENGTH, &err_msg);
    napi_create_error(env, nullptr, err_msg, &err);
    napi_reject_deferred(env, job->deferred, err);
  }
  napi_delete_async_work(env, job->work);
  delete job;
}

napi_value CompressRleAsync(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  void* data = nullptr;
  size_t len = 0;
  napi_get_buffer_info(env, argv[0], &data, &len);

  auto* job = new AsyncRleJob();
  job->input.assign(static_cast<const uint8_t*>(data),
                    static_cast<const uint8_t*>(data) + len);
  napi_value promise, resource_name;
  napi_create_promise(env, &job->deferred, &promise);
  napi_create_string_utf8(env, "CompressRleAsync", NAPI_AUTO_LENGTH, &resource_name);
  napi_create_async_work(env, nullptr, resource_name, ExecuteRle, CompleteRle, job, &job->work);
  napi_queue_async_work(env, job->work);
  return promise;
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
      {"update", nullptr, Crc32Stream::Update, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"digest", nullptr, Crc32Stream::Digest, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_value ctor;
  napi_define_class(env, "Crc32Stream", NAPI_AUTO_LENGTH, Crc32Stream::New, nullptr,
                    sizeof(methods) / sizeof(methods[0]), methods, &ctor);
  napi_set_named_property(env, exports, "Crc32Stream", ctor);

  napi_value compress_fn;
  napi_create_function(env, "compressRleAsync", NAPI_AUTO_LENGTH, CompressRleAsync, nullptr, &compress_fn);
  napi_set_named_property(env, exports, "compressRleAsync", compress_fn);
  return exports;
}
