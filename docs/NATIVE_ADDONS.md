# Building Native N-API (`.node`) Addons for Cork (`x86_64` & `linux-x32`)

Cork implements **Node-API (N-API) v10** over JavaScriptCore (`src/napi/`) and exports standard public headers under `include/node/`:

- `include/node/node_api.h`
- `include/node/node_api_types.h`
- `include/node/js_native_api.h`
- `include/node/js_native_api_types.h`

All `napi_*` and `node_api_*` symbols are exported with default visibility (`-rdynamic`) directly from the `cork` executable, so `.node` shared libraries load via `require('./addon.node')` or `process.dlopen()` without linking against a separate `libnode.so`.

## x32 ABI Compatibility Rule

On the Linux **x32 ABI** (`__x86_64__ && __ILP32__`, `-mx32`), pointers and `size_t` are **32-bit (4 bytes)** while 64-bit hardware registers and `int64_t` / `uint64_t` are **64-bit (8 bytes)**. Cork's N-API headers strictly use fixed-width integer types (`int32_t`, `uint32_t`, `int64_t`, `uint64_t`) and `size_t`, never `long` or `unsigned long`.

## 1. Compiling a C or C++20 Addon for Linux `x32`

Inside the Gentoo x32 container (or on a multilib host with `-mx32`):

```bash
# C addon (x32)
gcc -mx32 -std=gnu11 -O2 -fPIC -shared \
  -I/path/to/cork/include/node \
  my_addon.c -o my_addon.node

# C++20 addon (x32)
g++ -mx32 -std=c++20 -O2 -fPIC -shared \
  -I/path/to/cork/include/node \
  my_addon.cpp -o my_addon.node
```

Verify the resulting ELF binary:

```bash
file my_addon.node
# my_addon.node: ELF 32-bit LSB shared object, x86-64, version 1 (SYSV), dynamically linked
```

## 2. Compiling a C or C++20 Addon for Native `x86_64`

```bash
g++ -std=c++20 -O2 -fPIC -shared \
  -I/path/to/cork/include/node \
  my_addon.cpp -o my_addon.node
```

## 3. Using `node-addon-api` (Header-Only C++ Wrapper)

To compile a [`node-addon-api`](https://github.com/nodejs/node-addon-api) C++ addon for Cork x32:

```bash
g++ -mx32 -std=c++20 -O2 -fPIC -shared \
  -DNAPI_VERSION=10 \
  -I/path/to/cork/include/node \
  -I./node_modules/node-addon-api \
  addon.cc -o build/Release/addon.node
```

## 4. Reference Addons in the Cork Repository

- `tests/napi/addon_x32_test.c` — C11 N-API addon verifying x32 type sizes (`sizeof(void*) == 4`, `sizeof(size_t) == 4`, `sizeof(int64_t) == 8`), Buffer views, ObjectWrap, and `libuv` async work.
- `tests/napi/addon_cpp_codec.cpp` — C++20 N-API addon implementing streaming CRC32 (`napi_define_class` / `napi_wrap`) and asynchronous RLE compression (`napi_create_async_work` + Promises).
- `tests/napi/addon_cpp_kv.cpp` — C++20 context-aware N-API addon (`NAPI_MODULE_INIT()`) using `napi_set_instance_data` and 64-bit `BigInt` counters.
