# =============================================================================
# Cork CMake toolchain file — x32 ABI (x86-64, ILP32)
# =============================================================================
# Use with: cmake -DCMAKE_TOOLCHAIN_FILE=cmake/toolchain-x32.cmake ...
#
# This file is ONLY meant to be consumed inside the cork-x32-builder image
# (docker/Dockerfile.x32), where gcc/g++ natively target
# x86_64-pc-linux-gnux32. On a normal x86_64 (LP64) host, -mx32 alone is
# NOT sufficient: you also need the x32 multilib glibc (libx32), which
# Gentoo stage4 provides natively.
# =============================================================================

set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR x86_64)

set(CORK_X32 ON)
set(CORK_TRIPLE "x86_64-unknown-linux-gnux32")

# --- Compiler / ABI flags ---------------------------------------------------
set(CMAKE_C_COMPILER   gcc)
set(CMAKE_CXX_COMPILER g++)

# -mx32 selects the x32 psABI (ELF 32-bit, x86-64, 32-bit pointers).
set(CMAKE_C_FLAGS_INIT   "-mx32")
set(CMAKE_CXX_FLAGS_INIT "-mx32")
set(CMAKE_EXE_LINKER_FLAGS_INIT "-mx32")
set(CMAKE_SHARED_LINKER_FLAGS_INIT "-mx32")
set(CMAKE_MODULE_LINKER_FLAGS_INIT "-mx32")

# --- Library / include search paths ------------------------------------------
# On Gentoo x32, all ABI objects live in /usr/libx32 (NOT /usr/lib, which
# is for noarch/arch-independent files). On Debian x32, the equivalent is
# /usr/lib/x86_64-linux-gnux32.
if(EXISTS "/usr/libx32")
  set(CORK_X32_LIBDIR "/usr/libx32")
else()
  set(CORK_X32_LIBDIR "/usr/lib/x86_64-linux-gnux32")
endif()

set(CMAKE_FIND_ROOT_PATH "/usr" "${CORK_X32_LIBDIR}")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)

# Guide find_library/find_package to the x32 libdir first.
list(PREPEND CMAKE_LIBRARY_PATH "${CORK_X32_LIBDIR}")
list(PREPEND CMAKE_PREFIX_PATH  "${CORK_X32_LIBDIR}")
list(PREPEND CMAKE_SYSTEM_PREFIX_PATH "${CORK_X32_LIBDIR}")
list(PREPEND CMAKE_SYSTEM_LIBRARY_PATH "${CORK_X32_LIBDIR}")
list(PREPEND CMAKE_SYSTEM_INCLUDE_PATH "/usr/include")

# pkg-config: make sure x32 .pc files are found.
set(ENV{PKG_CONFIG_PATH} "${CORK_X32_LIBDIR}/pkgconfig:/usr/lib/pkgconfig:/usr/share/pkgconfig")

# ABI-specific cache definitions consumers can test with #ifdef-style logic.
add_compile_definitions(CORK_ABI_X32=1)

message(STATUS "Cork x32 toolchain: triple=${CORK_TRIPLE} libdir=${CORK_X32_LIBDIR}")
