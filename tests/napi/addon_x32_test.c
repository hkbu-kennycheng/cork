#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static napi_value Add(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t a = 0;
  int32_t b = 0;
  napi_get_value_int32(env, argv[0], &a);
  napi_get_value_int32(env, argv[1], &b);
  napi_value out;
  napi_create_int32(env, a + b, &out);
  return out;
}

static napi_value AbiSizes(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value obj;
  napi_create_object(env, &obj);
  napi_value v_ptr, v_size, v_i64;
  napi_create_uint32(env, (uint32_t)sizeof(void*), &v_ptr);
  napi_create_uint32(env, (uint32_t)sizeof(size_t), &v_size);
  napi_create_uint32(env, (uint32_t)sizeof(int64_t), &v_i64);
  napi_set_named_property(env, obj, "sizeofPtr", v_ptr);
  napi_set_named_property(env, obj, "sizeofSizeT", v_size);
  napi_set_named_property(env, obj, "sizeofInt64", v_i64);
  return obj;
}

static napi_value MakeGreeting(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  char name[64];
  size_t len = 0;
  napi_get_value_string_utf8(env, argv[0], name, sizeof(name), &len);
  char buf[128];
  const char* prefix = "Hello, ";
  strcpy(buf, prefix);
  strcat(buf, name);
  strcat(buf, " from x32 N-API!");
  napi_value out;
  napi_create_string_utf8(env, buf, NAPI_AUTO_LENGTH, &out);
  return out;
}

static napi_value XorBuffer(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  void* data = NULL;
  size_t len = 0;
  napi_get_buffer_info(env, argv[0], &data, &len);
  uint32_t mask = 0;
  napi_get_value_uint32(env, argv[1], &mask);
  void* out_data = NULL;
  napi_value out_buf;
  napi_create_buffer(env, len, &out_data, &out_buf);
  const uint8_t* src = (const uint8_t*)data;
  uint8_t* dst = (uint8_t*)out_data;
  for (size_t i = 0; i < len; ++i) {
    dst[i] = (uint8_t)(src[i] ^ (mask & 0xFF));
  }
  return out_buf;
}

static napi_value ThrowCustomError(napi_env env, napi_callback_info info) {
  (void)info;
  napi_throw_type_error(env, "ERR_X32_ADDON", "intentional x32 addon type error");
  return NULL;
}

typedef struct {
  int32_t value;
} Counter;

static void CounterDestructor(napi_env env, void* data, void* hint) {
  (void)env;
  (void)hint;
  free(data);
}

static napi_value CounterCtor(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value this_arg;
  napi_get_cb_info(env, info, &argc, argv, &this_arg, NULL);
  Counter* c = (Counter*)malloc(sizeof(Counter));
  c->value = 0;
  if (argc >= 1) napi_get_value_int32(env, argv[0], &c->value);
  napi_wrap(env, this_arg, c, CounterDestructor, NULL, NULL);
  return this_arg;
}

static napi_value CounterInc(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value this_arg;
  napi_get_cb_info(env, info, &argc, argv, &this_arg, NULL);
  Counter* c = NULL;
  napi_unwrap(env, this_arg, (void**)&c);
  int32_t delta = 1;
  if (argc >= 1) napi_get_value_int32(env, argv[0], &delta);
  c->value += delta;
  napi_value out;
  napi_create_int32(env, c->value, &out);
  return out;
}

typedef struct {
  int32_t input;
  int32_t output;
  napi_deferred deferred;
  napi_async_work work;
} AsyncSquareJob;

static void ExecuteSquare(napi_env env, void* data) {
  (void)env;
  AsyncSquareJob* job = (AsyncSquareJob*)data;
  job->output = job->input * job->input;
}

static void CompleteSquare(napi_env env, napi_status status, void* data) {
  AsyncSquareJob* job = (AsyncSquareJob*)data;
  if (status == napi_ok) {
    napi_value res;
    napi_create_int32(env, job->output, &res);
    napi_resolve_deferred(env, job->deferred, res);
  } else {
    napi_value err;
    napi_create_string_utf8(env, "async work failed", NAPI_AUTO_LENGTH, &err);
    napi_reject_deferred(env, job->deferred, err);
  }
  napi_delete_async_work(env, job->work);
  free(job);
}

static napi_value AsyncSquare(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  AsyncSquareJob* job = (AsyncSquareJob*)malloc(sizeof(AsyncSquareJob));
  napi_get_value_int32(env, argv[0], &job->input);
  napi_value promise;
  napi_create_promise(env, &job->deferred, &promise);
  napi_value rname;
  napi_create_string_utf8(env, "AsyncSquare", NAPI_AUTO_LENGTH, &rname);
  napi_create_async_work(env, NULL, rname, ExecuteSquare, CompleteSquare, job, &job->work);
  napi_queue_async_work(env, job->work);
  return promise;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
      {"add", NULL, Add, NULL, NULL, NULL, napi_default, NULL},
      {"abiSizes", NULL, AbiSizes, NULL, NULL, NULL, napi_default, NULL},
      {"makeGreeting", NULL, MakeGreeting, NULL, NULL, NULL, napi_default, NULL},
      {"xorBuffer", NULL, XorBuffer, NULL, NULL, NULL, napi_default, NULL},
      {"throwCustomError", NULL, ThrowCustomError, NULL, NULL, NULL, napi_default, NULL},
      {"asyncSquare", NULL, AsyncSquare, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);

  napi_property_descriptor cprops[] = {
      {"inc", NULL, CounterInc, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_value counter_ctor;
  napi_define_class(env, "Counter", NAPI_AUTO_LENGTH, CounterCtor, NULL, 1, cprops, &counter_ctor);
  napi_set_named_property(env, exports, "Counter", counter_ctor);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
