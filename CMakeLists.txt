cmake_minimum_required(VERSION 3.16)
project(cork LANGUAGES C CXX)

# ---------------------------------------------------------------------------
# Build configuration
# ---------------------------------------------------------------------------
# CORK_ABI selects the target ABI:
#   native  — build with the host compiler (x86_64 LP64, for ASan/UBSan tests)
#   x32     — build with -mx32; requires an x32 multilib toolchain on PATH.
#             Track 2 builds this inside the x32 container via podman.
#
# CORK_ENABLE_JSC gates the engine/ layer. OFF (default) builds only the
# host-shell layers (abi, loop, main.cpp) so Phase 2 can be verified before
# Track 1 finishes JSCOnly.
#
# CORK_JSC_BUILD_DIR   — path to a Track 1 JSCOnly install (build/deps/jsc).
# CORK_LIBUV_BUILD_DIR — path to the libuv static build (build/deps/libuv-<abi>).
#
set(CORK_ABI "native" CACHE STRING "Target ABI: native or x32")
set_property(CACHE CORK_ABI PROPERTY STRINGS native x32)

option(CORK_ENABLE_JSC "Build the JSC engine layer" OFF)
option(CORK_ENABLE_ASAN "Build with ASan/UBSan (host only)" OFF)
option(CORK_STATIC_DEPS "Statically link third-party deps (ICU, OpenSSL, zlib, brotli, zstd, libstdc++, libgcc) while keeping libc dynamic for N-API dlopen" OFF)
option(CORK_FULLY_STATIC "Produce a 100% statically linked ELF binary (-static; disables dynamic .node addon dlopen)" OFF)

if(CORK_FULLY_STATIC)
  set(CORK_STATIC_DEPS ON CACHE BOOL "Forced ON by CORK_FULLY_STATIC" FORCE)
endif()

set(CORK_JSC_BUILD_DIR "" CACHE PATH "Path to a JSCOnly install (build/deps/jsc)")
set(CORK_LIBUV_BUILD_DIR "" CACHE PATH "Path to the libuv static build")

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE RelWithDebInfo CACHE STRING "Build type" FORCE)
endif()

# ---------------------------------------------------------------------------
# ABI setup
# ---------------------------------------------------------------------------
if(CORK_ABI STREQUAL "x32")
  add_compile_options(-mx32)
  add_link_options(-mx32)
  # x32 uses the host glibc's x32 multilib; the system compiler handles it.
  message(STATUS "Cork: targeting x32 ABI (-mx32)")
elseif(CORK_ABI STREQUAL "native")
  message(STATUS "Cork: targeting native ABI")
else()
  message(FATAL_ERROR "Unknown CORK_ABI '${CORK_ABI}' (expected 'native' or 'x32')")
endif()

if(CORK_ENABLE_ASAN AND CORK_ABI STREQUAL "x32")
  message(FATAL_ERROR "ASan is only supported for native builds")
endif()
if(CORK_ENABLE_ASAN)
  add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer -O1 -g)
  add_link_options(-fsanitize=address,undefined)
endif()

# ---------------------------------------------------------------------------
# Sanitizer / warning flags shared by all targets
# ---------------------------------------------------------------------------
add_library(cork_compile_options INTERFACE)
target_compile_options(cork_compile_options INTERFACE
  -Wall -Wextra -Wpedantic
  -Wconversion -Wsign-conversion
  -Wshadow -Wnon-virtual-dtor
  -Wold-style-cast
)

# ---------------------------------------------------------------------------
# ABI layer: x32_guards.hpp + safe_casts.hpp (header-only)
# ---------------------------------------------------------------------------
add_library(cork_abi INTERFACE)
target_include_directories(cork_abi INTERFACE
  $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>
)
target_link_libraries(cork_abi INTERFACE cork_compile_options)

# ---------------------------------------------------------------------------
# Loop layer: event loop + timers + microtask checkpoint + libuv
# ---------------------------------------------------------------------------
add_library(cork_loop STATIC
  src/loop/event_loop.cpp
  src/loop/timers.cpp
  src/loop/microtask_checkpoint.cpp
)
target_include_directories(cork_loop PUBLIC
  $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>
)
target_link_libraries(cork_loop PUBLIC cork_compile_options)

if(CORK_LIBUV_BUILD_DIR)
  set(_libuv_inc "${CORK_LIBUV_BUILD_DIR}/include")
  set(_libuv_lib "${CORK_LIBUV_BUILD_DIR}/libuv.a")
  if(NOT EXISTS "${_libuv_inc}/uv.h")
    message(FATAL_ERROR "CORK_LIBUV_BUILD_DIR does not contain include/uv.h: ${_libuv_inc}")
  endif()
  if(NOT EXISTS "${_libuv_lib}")
    message(FATAL_ERROR "CORK_LIBUV_BUILD_DIR does not contain libuv.a: ${_libuv_lib}")
  endif()
  target_include_directories(cork_loop PUBLIC "${_libuv_inc}")
  target_link_libraries(cork_loop PUBLIC "${_libuv_lib}" pthread dl rt)
  message(STATUS "Cork: linking libuv from ${CORK_LIBUV_BUILD_DIR}")
else()
  # Allow CMake's find_path to locate a system libuv so the loop tests can
  # build before the pinned build has been produced.
  find_path(LIBUV_INCLUDE_DIR uv.h)
  find_library(LIBUV_LIBRARY NAMES uv libuv)
  if(LIBUV_INCLUDE_DIR AND LIBUV_LIBRARY)
    target_include_directories(cork_loop PUBLIC "${LIBUV_INCLUDE_DIR}")
    target_link_libraries(cork_loop PUBLIC "${LIBUV_LIBRARY}" pthread dl rt)
    message(STATUS "Cork: linking system libuv (${LIBUV_LIBRARY})")
  else()
    message(FATAL_ERROR
      "libuv not found. Set -DCORK_LIBUV_BUILD_DIR or install libuv. "
      "See scripts/build-libuv-x32.sh.")
  endif()
endif()

# Regenerate embedded JS stdlib table from lib/**/*.js before building targets
find_package(Python3 COMPONENTS Interpreter REQUIRED)
execute_process(
  COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/scripts/bundle_stdlib.py"
  WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
  RESULT_VARIABLE _cork_bundle_rc
)
if(NOT _cork_bundle_rc EQUAL 0)
  message(FATAL_ERROR "scripts/bundle_stdlib.py failed with exit code ${_cork_bundle_rc}")
endif()

# ---------------------------------------------------------------------------
# Engine layer (gated on CORK_ENABLE_JSC)
# ---------------------------------------------------------------------------
if(CORK_ENABLE_JSC)
  if(NOT CORK_JSC_BUILD_DIR)
    message(FATAL_ERROR "CORK_ENABLE_JSC=ON requires -DCORK_JSC_BUILD_DIR=...")
  endif()
  # Track 1 lays the JSCOnly build out as build/jsc-x32/ with:
  #   JavaScriptCore/{PrivateHeaders,Headers}/JavaScriptCore/*.h
  #   WTF/Headers/wtf/*.h, bmalloc/{,Private}Headers, DerivedSources/
  #   lib/{libJavaScriptCore.a,libWTF.a,libbmalloc.a}
  # The public/private headers are the *parent* dirs of the JavaScriptCore/
  # subdir, so add the parent dirs to the include path.
  set(_jsc_dirs
    "${CORK_JSC_BUILD_DIR}/JavaScriptCore/PrivateHeaders"
    "${CORK_JSC_BUILD_DIR}/JavaScriptCore/Headers"
    "${CORK_JSC_BUILD_DIR}/WTF/Headers"
    "${CORK_JSC_BUILD_DIR}/bmalloc/Headers"
    "${CORK_JSC_BUILD_DIR}/bmalloc/PrivateHeaders"
    "${CORK_JSC_BUILD_DIR}/DerivedSources"
    "${CORK_JSC_BUILD_DIR}/include"
    "${CORK_JSC_BUILD_DIR}/include/wtf"
    "${CORK_JSC_BUILD_DIR}/Source"
    "${CMAKE_CURRENT_SOURCE_DIR}/deps/webkit/Source"
    # Forwarding shims for headers the pinned WebKit lacks (CatchScope).
    "${CMAKE_CURRENT_SOURCE_DIR}/deps/webkit-patches/include"
  )
  # Local copies of JSC private headers whose installed PrivateHeaders are
  # symlinks into the deps checkout (unresolvable in the x32 container).
  list(PREPEND _jsc_incs "${CMAKE_CURRENT_SOURCE_DIR}/src/vendor/jsc-private")
  foreach(_d ${_jsc_dirs})
    if(EXISTS "${_d}")
      list(APPEND _jsc_incs "${_d}")
    endif()
  endforeach()

  set(_jsc_lib "${CORK_JSC_BUILD_DIR}/lib/libJavaScriptCore.a")
  set(_jsc_wtf "${CORK_JSC_BUILD_DIR}/lib/libWTF.a")
  set(_jsc_bmalloc "${CORK_JSC_BUILD_DIR}/lib/libbmalloc.a")
  if(NOT EXISTS "${_jsc_lib}")
    message(FATAL_ERROR "Could not find libJavaScriptCore.a under ${CORK_JSC_BUILD_DIR}/lib")
  endif()

  # The WebKit build uses -fno-rtti and C++23. Match its flags so the ABI
  # (JSCell layout, TypeInfo, exported symbols) lines up exactly.
  add_library(cork_engine STATIC
    src/engine/cork_vm.cpp
    src/engine/cork_vm_esm.cpp
    src/engine/cork_global_object.cpp
    src/loader/builtin_registry.cpp
    src/loader/resolver.cpp
    src/loader/cjs_loader.cpp
    src/loader/esm_loader.cpp
    src/loader/generated/stdlib_data.cpp
    src/bindings/binding_common.cpp
    src/bindings/binding_process.cpp
    src/bindings/binding_buffer.cpp
    src/bindings/binding_fs.cpp
    src/bindings/binding_os.cpp
    src/bindings/binding_timers.cpp
    src/bindings/binding_child_process.cpp
    src/bindings/binding_zlib.cpp
    src/bindings/binding_crypto.cpp
    src/bindings/binding_crypto_key.cpp
    src/bindings/binding_crypto_key_capi.c
    src/bindings/binding_net.cpp
    src/bindings/binding_cares.cpp
    src/bindings/binding_udp.cpp
    src/bindings/binding_tls.cpp
    src/bindings/binding_tls_capi.c
    src/bindings/binding_worker.cpp
    src/bindings/binding_vm.cpp
    src/wasm/wasm_engine.cpp
    src/bindings/binding_wasm.cpp
    src/bindings/binding_sqlite.cpp
    src/napi/napi_jsc.cpp
  )


  target_include_directories(cork_engine PUBLIC
    "$<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>"
    "$<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src/napi>"
  )
  # Mark external WebKit/JSC include trees as SYSTEM so third-party headers
  # do not flood build logs with -Wconversion/-Wexpansion-to-defined warnings.
  target_include_directories(cork_engine SYSTEM PUBLIC ${_jsc_incs})
  set_target_properties(cork_engine PROPERTIES CXX_STANDARD 23)
  target_compile_options(cork_engine PRIVATE
    -fno-rtti
    -DNDEBUG
    -DRELEASE_WITHOUT_OPTIMIZATIONS
    -DUSE_SYSTEM_MALLOC=1
    -fvisibility=hidden
    -Wno-old-style-cast
  )
  function(_cork_find_dep out_var name)
    if(CORK_STATIC_DEPS)
      find_library(_static_lib NAMES "lib${name}.a")
      if(_static_lib)
        set(${out_var} "${_static_lib}" PARENT_SCOPE)
        unset(_static_lib CACHE)
        return()
      endif()
      unset(_static_lib CACHE)
    endif()
    find_library(_dyn_lib NAMES "${name}")
    if(_dyn_lib)
      set(${out_var} "${_dyn_lib}" PARENT_SCOPE)
    else()
      set(${out_var} "${name}" PARENT_SCOPE)
    endif()
    unset(_dyn_lib CACHE)
  endfunction()

  _cork_find_dep(_cork_icui18n icui18n)
  _cork_find_dep(_cork_icuuc icuuc)
  _cork_find_dep(_cork_icudata icudata)
  _cork_find_dep(_cork_ssl ssl)
  _cork_find_dep(_cork_crypto crypto)
  _cork_find_dep(_cork_z z)
  if(CORK_STATIC_DEPS)
    message(STATUS "Cork: static deps enabled — icu=${_cork_icuuc} ssl=${_cork_ssl} z=${_cork_z}")
  endif()

  target_link_libraries(cork_engine PUBLIC
    cork_loop
    "${_jsc_lib}" "${_jsc_wtf}" "${_jsc_bmalloc}"
    "${_cork_icui18n}" "${_cork_icuuc}" "${_cork_icudata}"
    "${_cork_ssl}" "${_cork_crypto}" "${_cork_z}"
    m pthread dl rt
  )
  if(CORK_STATIC_DEPS)
    find_library(_cork_atomic_lib NAMES libatomic.a atomic)
  else()
    find_library(_cork_atomic_lib atomic)
  endif()
  if(_cork_atomic_lib)
    target_link_libraries(cork_engine PUBLIC "${_cork_atomic_lib}")
  endif()
  if(CORK_STATIC_DEPS)
    find_library(_cork_jitterentropy_lib NAMES libjitterentropy.a jitterentropy)
    if(_cork_jitterentropy_lib)
      target_link_libraries(cork_engine PUBLIC "${_cork_jitterentropy_lib}")
      message(STATUS "Cork: linking jitterentropy for static OpenSSL (${_cork_jitterentropy_lib})")
    endif()
  endif()
  find_path(BROTLI_INC_DIR brotli/encode.h)
  if(CORK_STATIC_DEPS)
    find_library(BROTLI_ENC_LIB NAMES libbrotlienc.a brotlienc)
    find_library(BROTLI_DEC_LIB NAMES libbrotlidec.a brotlidec)
    find_library(BROTLI_COMMON_LIB NAMES libbrotlicommon.a brotlicommon)
  else()
    find_library(BROTLI_ENC_LIB brotlienc)
    find_library(BROTLI_DEC_LIB brotlidec)
    find_library(BROTLI_COMMON_LIB brotlicommon)
  endif()
  if(BROTLI_INC_DIR AND BROTLI_ENC_LIB AND BROTLI_DEC_LIB)
    target_include_directories(cork_engine PRIVATE "${BROTLI_INC_DIR}")
    target_link_libraries(cork_engine PUBLIC "${BROTLI_ENC_LIB}" "${BROTLI_DEC_LIB}")
    if(BROTLI_COMMON_LIB)
      target_link_libraries(cork_engine PUBLIC "${BROTLI_COMMON_LIB}")
    endif()
    target_compile_definitions(cork_engine PRIVATE CORK_HAS_BROTLI=1)
    message(STATUS "Cork: brotli enabled (${BROTLI_ENC_LIB}; ${BROTLI_DEC_LIB})")
  endif()
  find_path(ZSTD_INC_DIR zstd.h)
  if(CORK_STATIC_DEPS)
    find_library(ZSTD_LIB NAMES libzstd.a zstd)
  else()
    find_library(ZSTD_LIB zstd)
  endif()
  if(ZSTD_INC_DIR AND ZSTD_LIB)
    target_include_directories(cork_engine PRIVATE "${ZSTD_INC_DIR}")
    target_link_libraries(cork_engine PUBLIC "${ZSTD_LIB}")
    target_compile_definitions(cork_engine PRIVATE CORK_HAS_ZSTD=1)
    message(STATUS "Cork: zstd enabled (${ZSTD_LIB})")
  endif()
  target_compile_definitions(cork_engine PUBLIC CORK_ENABLE_JSC=1)
  if(EXISTS "${CORK_JSC_BUILD_DIR}/cmakeconfig.h")
    target_compile_options(cork_engine PUBLIC
      "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include \"${CORK_JSC_BUILD_DIR}/cmakeconfig.h\">"
    )
  endif()
  # Prebuilt Release JSC disables EXCEPTION_SCOPE_VERIFICATION and
  # SECURITY_ASSERTIONS, which change JSC::VM / RefCountDebugger / ThrowScope
  # layouts; keep ASan host builds aligned unless JSC itself used assertions
  # or ASan.
  if(CORK_ENABLE_ASAN)
    set(_jsc_has_exc_verif FALSE)
    if(EXISTS "${CORK_JSC_BUILD_DIR}/CMakeCache.txt")
      file(READ "${CORK_JSC_BUILD_DIR}/CMakeCache.txt" _jsc_cache)
      if(_jsc_cache MATCHES "ENABLE_ASSERTS:[^=]*=ON" OR _jsc_cache MATCHES "sanitize=address")
        set(_jsc_has_exc_verif TRUE)
      endif()
    endif()
    if(NOT _jsc_has_exc_verif)
      target_compile_options(cork_engine PUBLIC -U__SANITIZE_ADDRESS__)
      target_compile_definitions(cork_engine PUBLIC
        CORK_JSC_DISABLE_ASAN_MACROS=1
        ENABLE_EXCEPTION_SCOPE_VERIFICATION=0
        ENABLE_SECURITY_ASSERTIONS=0
      )
    endif()
  endif()
  # Dual-mode JSC detection (x86_64 JIT vs x32/host CLoop)
  set(_jsc_jit 0)
  set(_jsc_dfg_jit 0)
  set(_jsc_ftl_jit 0)
  set(_jsc_cloop 1)
  if(EXISTS "${CORK_JSC_BUILD_DIR}/CMakeCache.txt")
    file(READ "${CORK_JSC_BUILD_DIR}/CMakeCache.txt" _jsc_mode_cache)
    if(_jsc_mode_cache MATCHES "ENABLE_JIT:[^=]*=ON")
      set(_jsc_jit 1)
      set(_jsc_cloop 0)
    endif()
    if(_jsc_mode_cache MATCHES "ENABLE_DFG_JIT:[^=]*=ON")
      set(_jsc_dfg_jit 1)
    endif()
    if(_jsc_mode_cache MATCHES "ENABLE_FTL_JIT:[^=]*=ON")
      set(_jsc_ftl_jit 1)
    endif()
    if(_jsc_mode_cache MATCHES "ENABLE_C_LOOP:[^=]*=ON")
      set(_jsc_cloop 1)
    endif()
  endif()
  if(CORK_ABI STREQUAL "x32" AND _jsc_jit EQUAL 1)
    message(FATAL_ERROR
      "JSC JIT is not supported on CORK_ABI=x32 (ILP32). "
      "Build x32 JSC with scripts/build-jsc-x32.sh (CLoop), "
      "or use CORK_ABI=native for x86_64 JIT builds.")
  endif()
  target_compile_definitions(cork_engine PUBLIC
    CORK_JSC_JIT=${_jsc_jit}
    CORK_JSC_DFG_JIT=${_jsc_dfg_jit}
    CORK_JSC_FTL_JIT=${_jsc_ftl_jit}
    CORK_JSC_CLOOP=${_jsc_cloop}
  )
  if(_jsc_jit EQUAL 1)
    if(_jsc_ftl_jit EQUAL 1)
      set(_jsc_mode_desc "JIT (LLInt + Baseline + DFG + FTL)")
    elseif(_jsc_dfg_jit EQUAL 1)
      set(_jsc_mode_desc "JIT (LLInt + Baseline + DFG)")
    else()
      set(_jsc_mode_desc "JIT (LLInt + Baseline)")
    endif()
  else()
    set(_jsc_mode_desc "CLoop (portable C++ interpreter)")
  endif()
  message(STATUS "Cork: JSC engine enabled (${_jsc_lib}) — mode: ${_jsc_mode_desc}")
else()
  add_library(cork_engine INTERFACE)
  target_link_libraries(cork_engine INTERFACE cork_loop)
  message(STATUS "Cork: JSC engine disabled (host-shell only)")
endif()

# ---------------------------------------------------------------------------
# Main executable
# ---------------------------------------------------------------------------
add_executable(cork src/main.cpp)
if(CORK_FULLY_STATIC)
  set_target_properties(cork PROPERTIES ENABLE_EXPORTS OFF)
  target_link_options(cork PRIVATE -static)
  message(STATUS "Cork: producing 100% statically linked ELF binary (-static)")
else()
  set_target_properties(cork PROPERTIES ENABLE_EXPORTS ON)
  if(CORK_STATIC_DEPS)
    target_link_options(cork PRIVATE -static-libstdc++ -static-libgcc)
  endif()
endif()
target_link_libraries(cork PRIVATE cork_abi cork_engine)
if(CORK_ENABLE_JSC)
  # Binding self-registration relies on static initializers
  # (BindingRegistrar) inside cork_engine's binding_*.cpp objects. The
  # linker dead-strips archive members whose symbols nobody references,
  # which drops the registrars. Force-load the whole engine archive (the
  # second mention on the link line, inside --whole-archive).
  target_link_options(cork PRIVATE
    "LINKER:--whole-archive,$<TARGET_FILE:cork_engine>,--no-whole-archive")
endif()
if(CORK_ENABLE_JSC)
  target_compile_definitions(cork PRIVATE CORK_ENABLE_JSC=1)
else()
  target_compile_definitions(cork PRIVATE CORK_ENABLE_JSC=0)
endif()
# JSC archives are built without RTTI; keep the executable consistent.
if(CORK_ENABLE_JSC)
  set_target_properties(cork PROPERTIES CXX_STANDARD 23)
  target_compile_options(cork PRIVATE -fno-rtti)
endif()


# ---------------------------------------------------------------------------
# Core Rust staticlib (rust/cork_rust)
# ---------------------------------------------------------------------------
set(CORK_RUST_PREBUILT_LIB "" CACHE FILEPATH "Optional prebuilt libcork_rust.a (used for cross-compiled x32 container builds)")
  if(CORK_ABI STREQUAL "x32")
    set(CORK_RUST_TARGET "x86_64-unknown-linux-gnux32")
  else()
    set(CORK_RUST_TARGET "x86_64-unknown-linux-gnu")
  endif()
  add_library(cork_rust STATIC IMPORTED GLOBAL)
  if(CORK_RUST_PREBUILT_LIB)
    if(NOT EXISTS "${CORK_RUST_PREBUILT_LIB}")
      message(FATAL_ERROR "CORK_RUST_PREBUILT_LIB does not exist: ${CORK_RUST_PREBUILT_LIB}")
    endif()
    set(CORK_RUST_LIB "${CORK_RUST_PREBUILT_LIB}")
    message(STATUS "Cork: using prebuilt Rust staticlib (${CORK_RUST_LIB})")
  else()
    find_program(CARGO_EXECUTABLE cargo HINTS "$ENV{HOME}/.cargo/bin" "/usr/local/cargo/bin" REQUIRED)
    set(CORK_RUST_MANIFEST "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/Cargo.toml")
    set(CORK_RUST_TARGET_DIR "${CMAKE_CURRENT_BINARY_DIR}/rust-target")
    set(CORK_RUST_LIB "${CORK_RUST_TARGET_DIR}/${CORK_RUST_TARGET}/release/libcork_rust.a")
    add_custom_command(
      OUTPUT "${CORK_RUST_LIB}"
      COMMAND "${CARGO_EXECUTABLE}" build
        --manifest-path "${CORK_RUST_MANIFEST}"
        --target-dir "${CORK_RUST_TARGET_DIR}"
        --release
        --target "${CORK_RUST_TARGET}"
      DEPENDS "${CORK_RUST_MANIFEST}" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/lib.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/wasm_validator.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/resolver.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/wasm_runtime.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/wasm_x32_bridge.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/esm_loader.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/cjs_lexer.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/cli.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/event_loop.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/buffer.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/worker.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/timers.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/net.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/child_process.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/fs.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/process_os.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/crypto_tls_zlib.rs" "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/src/napi.rs"
      COMMENT "Building Rust cork_rust staticlib (${CORK_RUST_TARGET})"
      VERBATIM
    )
    add_custom_target(cork_rust_build DEPENDS "${CORK_RUST_LIB}")
    add_dependencies(cork_rust cork_rust_build)
  endif()
  set_target_properties(cork_rust PROPERTIES
    IMPORTED_LOCATION "${CORK_RUST_LIB}"
    INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_CURRENT_SOURCE_DIR}/rust/cork_rust/include"
  )
  if(CORK_ENABLE_JSC)
    target_link_libraries(cork_engine PUBLIC cork_rust)
  endif()
  target_link_libraries(cork_loop PUBLIC cork_rust pthread dl m)
  target_link_libraries(cork PRIVATE cork_rust)

  add_executable(test_rust_ffi tests/unit/test_rust_ffi.cpp)
  target_link_libraries(test_rust_ffi PRIVATE cork_abi cork_rust pthread dl m)
  add_test(NAME rust_ffi COMMAND test_rust_ffi)
  message(STATUS "Cork: Rust core enabled (target=${CORK_RUST_TARGET})")

# ---------------------------------------------------------------------------
# Loader / bindings unit tests: pure-C++ cores, no JSC needed.
# The generated stdlib table is always compiled in so
# BuiltinRegistry::LoadEmbeddedSources() has data.
# ---------------------------------------------------------------------------
add_library(cork_stdlib STATIC
  src/loader/builtin_registry.cpp
  src/loader/resolver.cpp
  src/loader/cjs_loader.cpp
  src/loader/esm_loader.cpp
  src/loader/generated/stdlib_data.cpp
)
target_include_directories(cork_stdlib PUBLIC
  $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>)
target_link_libraries(cork_stdlib PUBLIC cork_compile_options)
target_link_libraries(cork_stdlib PUBLIC cork_rust pthread dl m)

add_executable(test_resolver tests/unit/test_resolver.cpp)
target_link_libraries(test_resolver PRIVATE cork_stdlib)
add_test(NAME resolver COMMAND test_resolver)

add_executable(test_cjs_loader tests/unit/test_cjs_loader.cpp)
target_link_libraries(test_cjs_loader PRIVATE cork_stdlib)
add_test(NAME cjs_loader COMMAND test_cjs_loader)

add_executable(test_esm_loader tests/unit/test_esm_loader.cpp)
target_link_libraries(test_esm_loader PRIVATE cork_stdlib)
add_test(NAME esm_loader COMMAND test_esm_loader)

add_executable(test_module_matrix tests/unit/test_module_matrix.cpp)
target_link_libraries(test_module_matrix PRIVATE cork_stdlib)
add_test(NAME module_matrix COMMAND test_module_matrix
         WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR})

# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------
enable_testing()

# ABI test: builds on both native and x32.
add_executable(test_x32_abi tests/abi/test_x32_abi.cpp)
target_link_libraries(test_x32_abi PRIVATE cork_abi)
add_test(NAME abi_x32 COMMAND test_x32_abi)

# Loop unit tests (C++): verify the Node.js turn model without JSC.
add_executable(test_event_loop tests/unit/test_event_loop.cpp)
target_link_libraries(test_event_loop PRIVATE cork_loop cork_compile_options)
add_test(NAME event_loop COMMAND test_event_loop)

# no-long lint: run on every build.
add_test(NAME check_no_long
  COMMAND ${Python3_EXECUTABLE}
          ${CMAKE_CURRENT_SOURCE_DIR}/scripts/check-no-long.py
          ${CMAKE_CURRENT_SOURCE_DIR}/src)

# The JS-level event loop ordering test (tests/unit/test_event_loop_order.js)
# needs a running cork with JSC; it is registered only when the engine is on.
if(CORK_ENABLE_JSC)
  add_test(NAME event_loop_order_js
    COMMAND cork ${CMAKE_CURRENT_SOURCE_DIR}/tests/unit/test_event_loop_order.js)
  add_test(NAME wasm_js
    COMMAND cork ${CMAKE_CURRENT_SOURCE_DIR}/tests/unit/test_wasm.js)
  add_test(NAME http2_js
    COMMAND cork ${CMAKE_CURRENT_SOURCE_DIR}/tests/unit/test_http2.js)
  add_test(NAME sqlite_js
    COMMAND cork ${CMAKE_CURRENT_SOURCE_DIR}/tests/unit/test_sqlite.js)
  add_test(NAME quic_js
    COMMAND cork ${CMAKE_CURRENT_SOURCE_DIR}/tests/unit/test_quic.js)
  add_test(NAME jit_mode_js
    COMMAND cork ${CMAKE_CURRENT_SOURCE_DIR}/tests/unit/test_jit_mode.js)
  add_test(NAME stress_large_sparse_file_js
    COMMAND cork ${CMAKE_CURRENT_SOURCE_DIR}/tests/stress/test_stress_large_sparse_file.js)
endif()

# ---------------------------------------------------------------------------
# libuv-on-x32 smoke test: builds only when the x32 libuv build dir is set.
# ---------------------------------------------------------------------------
if(CORK_ABI STREQUAL "x32" AND CORK_LIBUV_BUILD_DIR)
  add_executable(test_uv_on_x32 tests/abi/test_uv_on_x32.cpp)
  target_link_libraries(test_uv_on_x32 PRIVATE
    cork_abi
    "${CORK_LIBUV_BUILD_DIR}/libuv.a"
    pthread dl rt)
  target_include_directories(test_uv_on_x32 PRIVATE "${CORK_LIBUV_BUILD_DIR}/include")
  add_test(NAME uv_on_x32 COMMAND test_uv_on_x32)
endif()
