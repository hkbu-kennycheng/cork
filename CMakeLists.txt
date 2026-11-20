cmake_minimum_required(VERSION 3.16)
project(cork LANGUAGES CXX)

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

# ---------------------------------------------------------------------------
# Engine layer (gated on CORK_ENABLE_JSC)
# ---------------------------------------------------------------------------
if(CORK_ENABLE_JSC)
  if(NOT CORK_JSC_BUILD_DIR)
    message(FATAL_ERROR "CORK_ENABLE_JSC=ON requires -DCORK_JSC_BUILD_DIR=...")
  endif()
  set(_jsc_inc "${CORK_JSC_BUILD_DIR}/include")
  set(_jsc_lib "${CORK_JSC_BUILD_DIR}/lib/libJavaScriptCore.a")
  if(NOT EXISTS "${_jsc_lib}")
    # Some Track 1 builds drop the static lib at the top level.
    set(_jsc_lib "${CORK_JSC_BUILD_DIR}/libJavaScriptCore.a")
  endif()
  if(NOT EXISTS "${_jsc_lib}")
    message(FATAL_ERROR "Could not find libJavaScriptCore.a under ${CORK_JSC_BUILD_DIR}")
  endif()

  add_library(cork_engine STATIC
    src/engine/cork_vm.cpp
    src/engine/cork_global_object.cpp
  )
  target_include_directories(cork_engine PUBLIC
    "$<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>"
    "${_jsc_inc}"
  )
  target_link_libraries(cork_engine PUBLIC cork_loop "${_jsc_lib}")
  target_compile_definitions(cork_engine PUBLIC CORK_ENABLE_JSC=1)
  message(STATUS "Cork: JSC engine enabled (${_jsc_lib})")
else()
  add_library(cork_engine INTERFACE)
  message(STATUS "Cork: JSC engine disabled (host-shell only)")
endif()

# ---------------------------------------------------------------------------
# Main executable
# ---------------------------------------------------------------------------
add_executable(cork src/main.cpp)
target_link_libraries(cork PRIVATE cork_abi cork_engine)
if(CORK_ENABLE_JSC)
  target_compile_definitions(cork PRIVATE CORK_ENABLE_JSC=1)
else()
  target_compile_definitions(cork PRIVATE CORK_ENABLE_JSC=0)
endif()

# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------
enable_testing()
find_package(Python3 COMPONENTS Interpreter)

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