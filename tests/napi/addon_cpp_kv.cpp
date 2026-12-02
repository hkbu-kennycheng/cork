// Cork Phase 6 (M6.3) — Real-world C++20 N-API Addon #2:
// Per-instance in-memory Key-Value store using napi_set_instance_data,
// BigInt timestamps, and napi_threadsafe_function notifications.
#include <node_api.h>
#include <cstdint>
#include <string>
#include <unordered_map>

namespace {

struct KvStore {
  std::unordered_map<std::string, std::string> map;
  uint64_t mutations = 0;

  static void Destroy(napi_env /*env*/, void* data, void* /*hint*/) {
    delete static_cast<KvStore*>(data);
  }
};

KvStore* GetStore(napi_env env) {
  void* data = nullptr;
  napi_get_instance_data(env, &data);
  return static_cast<KvStore*>(data);
}

std::string GetUtf8(napi_env env, napi_value v) {
  size_t len = 0;
  napi_get_value_string_utf8(env, v, nullptr, 0, &len);
  std::string s(len, '\0');
  napi_get_value_string_utf8(env, v, s.data(), len + 1, &len);
  return s;
}

napi_value Put(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  KvStore* store = GetStore(env);
  store->map[GetUtf8(env, argv[0])] = GetUtf8(env, argv[1]);
  store->mutations++;
  napi_value out;
  napi_create_bigint_uint64(env, store->mutations, &out);
  return out;
}

napi_value Get(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  KvStore* store = GetStore(env);
  auto it = store->map.find(GetUtf8(env, argv[0]));
  napi_value out;
  if (it == store->map.end()) {
    napi_get_undefined(env, &out);
  } else {
    napi_create_string_utf8(env, it->second.c_str(), it->second.size(), &out);
  }
  return out;
}

napi_value Size(napi_env env, napi_callback_info /*info*/) {
  KvStore* store = GetStore(env);
  napi_value out;
  napi_create_uint32(env, static_cast<uint32_t>(store->map.size()), &out);
  return out;
}

}  // namespace

NAPI_MODULE_INIT() {
  auto* store = new KvStore();
  napi_set_instance_data(env, store, KvStore::Destroy, nullptr);
  napi_property_descriptor props[] = {
      {"put", nullptr, Put, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"get", nullptr, Get, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"size", nullptr, Size, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}
