// x32 ABI compile-time guards.
//
// Cork targets the Linux x32 ABI: the x86-64 instruction set with 32-bit
// (ILP32) pointers. The compiler advertises this as both __x86_64__ and
// __ILP32__. Most of the time the two ABIs agree (off_t / time_t are still
// 64-bit, struct stat is 144 bytes on glibc for both), but pointer-sized
// invariants differ drastically and any accidental assumption that
// sizeof(long) == 8 silently corrupts state on x32.
//
// Including this header is mandatory in every translation unit that touches
// pointer-sized types or kernel structs. On non-x32 builds it is a no-op apart
// from a few structural checks so the same code still builds on x86_64 (used
// for ASan/UBSan host testing) and on a plain 64-bit LP64 Linux host.

#pragma once

#include <cstddef>
#include <cstdint>
#include <ctime>
#include <sys/stat.h>
#include <sys/types.h>

namespace cork::abi {

// Detected at compile time. Kept as constexpr constants so the test binary can
// report the same numbers it asserted on at build time.
constexpr bool kIsX32 =
#if defined(__x86_64__) && defined(__ILP32__)
    true;
#else
    false;
#endif

constexpr bool kIsX86_64Lp64 =
#if defined(__x86_64__) && !defined(__ILP32__)
    true;
#else
    false;
#endif

}  // namespace cork::abi

// ---------------------------------------------------------------------------
// Hard requirements on x32
// ---------------------------------------------------------------------------
// Any failure here is a build break, not a runtime error: the entire host shell
// and the JSC/libuv bindings assume these layouts.
#if defined(__x86_64__) && defined(__ILP32__)

static_assert(sizeof(void*) == 4, "x32: sizeof(void*) must be 4");
static_assert(sizeof(long) == 4, "x32: sizeof(long) must be 4");  // no-long: allow
static_assert(sizeof(unsigned long) == 4, "x32: sizeof(unsigned long) must be 4");  // no-long: allow
static_assert(sizeof(size_t) == 4, "x32: sizeof(size_t) must be 4");
static_assert(sizeof(ptrdiff_t) == 4, "x32: sizeof(ptrdiff_t) must be 4");
static_assert(sizeof(intptr_t) == 4, "x32: sizeof(intptr_t) must be 4");

static_assert(sizeof(off_t) == 8, "x32: off_t must be 64-bit (LFS)");
static_assert(sizeof(time_t) == 8, "x32: time_t must be 64-bit (no 2038)");

// Kernel-facing structs keep their 64-bit LP64 layout on x32 glibc.
static_assert(sizeof(struct timespec) == 16, "x32: sizeof(struct timespec) must be 16");
static_assert(offsetof(struct timespec, tv_nsec) == 8,
              "x32: struct timespec.tv_nsec offset must be 8");
static_assert(sizeof(((struct timespec*)nullptr)->tv_nsec) == 8,
              "x32: struct timespec.tv_nsec must be 64-bit");

static_assert(sizeof(struct stat) == 144, "x32: sizeof(struct stat) must be 144");
static_assert(sizeof(((struct stat*)nullptr)->st_size) == 8,
              "x32: struct stat.st_size must be 64-bit");
static_assert(offsetof(struct stat, st_size) == 48,
              "x32: struct stat.st_size offset must be 48");
static_assert(sizeof(((struct stat*)nullptr)->st_atim) == 16,
              "x32: struct stat.st_atim must be a 16-byte timespec");

// Fundamental fixed-width types are exactly as their names claim, on every ABI.
static_assert(sizeof(int8_t) == 1);
static_assert(sizeof(int16_t) == 2);
static_assert(sizeof(int32_t) == 4);
static_assert(sizeof(int64_t) == 8);
static_assert(sizeof(uint64_t) == 8);

// double is the JS Number and must be IEEE-754 binary64.
static_assert(sizeof(double) == 8, "x32: double must be 8 bytes");

#else  // not x32

// On LP64 x86_64 (the ASan/UBSan host test target) we only assert the facts the
// shared code relies on, not x32 specific values.
#if defined(__x86_64__)
static_assert(sizeof(void*) == 8, "x86_64: sizeof(void*) must be 8");
static_assert(sizeof(long) == 8, "x86_64: sizeof(long) must be 8");  // no-long: allow
static_assert(sizeof(off_t) == 8);
static_assert(sizeof(time_t) == 8);
#endif
static_assert(sizeof(double) == 8, "double must be 8 bytes");
static_assert(sizeof(int64_t) == 8);

#endif
