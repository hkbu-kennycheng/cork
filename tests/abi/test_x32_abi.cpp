// x32 ABI verification.
//
// This binary is compiled twice: once as a native x86_64 LP64 host build
// (ASan/UBSan) and once with -mx32 inside the x32 container. It checks:
//   * pointer / long / size_t / off_t / time_t widths (via x32_guards.hpp),
//   * struct stat / timespec layout,
//   * > 2 GiB file offsets actually work through lseek/ftruncate/stat on x32,
//   * time_t survives past 2038 (compile-time + runtime representation),
//   * a virtual address-space probe: the mmap-able extent of a 32-bit process,
//   * the safe_casts helpers at their boundaries.
//
// No external test framework is used so the same file builds in the bare x32
// container with nothing but libc + libstdc++.

#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>

#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "abi/safe_casts.hpp"
#include "abi/x32_guards.hpp"

namespace {

int g_failures = 0;

#define CHECK(cond)                                                       \
  do {                                                                    \
    if (!(cond)) {                                                        \
      std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++g_failures;                                                       \
    }                                                                     \
  } while (0)

#define CHECK_EQ(a, b)                                                       \
  do {                                                                       \
    const auto _va = (a);                                                    \
    const auto _vb = (b);                                                    \
    if (!(_va == _vb)) {                                                     \
      std::fprintf(stderr, "FAIL %s:%d: %s == %s (%lld vs %lld)\n", __FILE__, \
                   __LINE__, #a, #b, static_cast<long long>(_va),             \
                   static_cast<long long>(_vb));                             \
      ++g_failures;                                                          \
    }                                                                        \
  } while (0)

void testTypeWidths() {
  std::printf("abi x32=%d x86_64_lp64=%d\n", cork::abi::kIsX32 ? 1 : 0,
              cork::abi::kIsX86_64Lp64 ? 1 : 0);
  std::printf("  sizeof(void*)=%zu size_t=%zu off_t=%zu time_t=%zu struct stat=%zu\n",
              sizeof(void*), sizeof(size_t), sizeof(off_t), sizeof(time_t),
              sizeof(struct stat));
  CHECK_EQ(sizeof(size_t), sizeof(void*));
#if defined(__x86_64__) && defined(__ILP32__)
  CHECK_EQ(sizeof(void*), 4u);
  CHECK_EQ(sizeof(size_t), 4u);
  CHECK_EQ(sizeof(ptrdiff_t), 4u);
#elif defined(__x86_64__)
  CHECK_EQ(sizeof(void*), 8u);
  CHECK_EQ(sizeof(size_t), 8u);
#endif
  CHECK_EQ(sizeof(off_t), 8u);
  CHECK_EQ(sizeof(time_t), 8u);
}

void testStructLayouts() {
  // Offsets here are identical between x32 and x86_64 glibc for struct stat, but
  // we verify the fields we actually read so a future glibc change is caught.
  CHECK_EQ(offsetof(struct stat, st_size), 48u);
  CHECK_EQ(sizeof(((struct stat*)nullptr)->st_size), 8u);
  CHECK_EQ(sizeof(struct timespec), 16u);
  CHECK_EQ(offsetof(struct timespec, tv_nsec), 8u);
  // st_atim is a full timespec embedded in stat.
  CHECK_EQ(sizeof(((struct stat*)nullptr)->st_atim), sizeof(struct timespec));
}

// Write a sparse file whose logical size exceeds 2^31, then seek/stat it.
void testLargeFileOffsets() {
  char tmpl[] = "/tmp/cork_abi_XXXXXX";
  int fd = mkstemp(tmpl);
  if (fd < 0) {
    std::perror("mkstemp");
    ++g_failures;
    return;
  }
  const char* tmpdir = std::getenv("TMPDIR");
  (void)tmpdir;

  // 5 GiB + 12345 bytes: comfortably past the signed-32-bit limit.
  const off_t kHuge = (off_t(5) << 30) + 12345;
  if (ftruncate(fd, kHuge) != 0) {
    std::fprintf(stderr, "ftruncate(%lld) failed: %s\n", (long long)kHuge, std::strerror(errno));
    ++g_failures;
    close(fd);
    unlink(tmpl);
    return;
  }

  off_t end = lseek(fd, 0, SEEK_END);
  CHECK_EQ(end, kHuge);

  // Seek back into the high 32-bit range and write one byte; then read it back.
  const off_t kPos = (off_t(4) << 30) + 7;  // 4 GiB + 7
  CHECK(lseek(fd, kPos, SEEK_SET) == kPos);
  const char marker = 'X';
  CHECK_EQ(write(fd, &marker, 1), 1);
  CHECK(lseek(fd, kPos, SEEK_SET) == kPos);
  char got = 0;
  CHECK_EQ(read(fd, &got, 1), 1);
  CHECK_EQ(got, marker);
  close(fd);

  struct stat st {};
  if (stat(tmpl, &st) != 0) {
    std::perror("stat");
    ++g_failures;
  } else {
    CHECK_EQ(st.st_size, kHuge);
    CHECK(st.st_atim.tv_sec > 0);
    std::printf("  large-file: size=%lld atim.sec=%lld atim.nsec=%lld\n", (long long)st.st_size,
                (long long)st.st_atim.tv_sec, (long long)st.st_atim.tv_nsec);
  }
  unlink(tmpl);
}

void testTimePast2038() {
  // 2040-01-01T00:00:00Z as broken-down time, normalized via timegm-like math.
  // We avoid timegm (non-portable) by using gmtime() on an explicit epoch value.
  const time_t y2040 = 2208988800;  // 2040-01-01 00:00:00 UTC
  CHECK(y2040 > (time_t)0x7fffffff);  // beyond signed 32-bit range
  struct tm out {};
  struct tm* r = gmtime_r(&y2040, &out);
  CHECK(r != nullptr);
  if (r) {
    CHECK_EQ(out.tm_year + 1900, 2040);
    std::printf("  time: epoch 2208988800 -> %04d-%02d-%02d\n", out.tm_year + 1900, out.tm_mon + 1,
                out.tm_mday);
  }

  // Also validate a timespec with tv_sec past 2038 survives stat round-trip on
  // an actual file via futimens.
  char tmpl[] = "/tmp/cork_abi_t_XXXXXX";
  int fd = mkstemp(tmpl);
  if (fd >= 0) {
    struct timespec ts[2] = {{y2040, 500000000}, {y2040, 250000000}};
    if (futimens(fd, ts) == 0) {
      struct stat st {};
      if (fstat(fd, &st) == 0) {
        CHECK_EQ(st.st_mtim.tv_sec, y2040);
        CHECK_EQ(st.st_mtim.tv_nsec, 250000000);
      }
    } else {
      std::fprintf(stderr, "futimens failed: %s\n", std::strerror(errno));
    }
    close(fd);
    unlink(tmpl);
  }
}

// Probe the virtual address space. On x32 the user VA is at most ~3 GiB (the
// top GiB is a kernel/userspace split hole), so a single 2 GiB reservation
// succeeds but a second concurrent 2 GiB reservation must fail. On LP64 both
// succeed (31 GiB RAM, MAP_NORESERVE PROT_NONE).
void testAddressSpaceProbe() {
  const long pagesz = sysconf(_SC_PAGESIZE);
  CHECK(pagesz > 0);
  void* p = mmap(nullptr, 1u << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  CHECK(p != MAP_FAILED);
  if (p != MAP_FAILED) {
    std::memset(p, 0xAB, 1u << 20);
    munmap(p, 1u << 20);
  }

  // A length of (size_t)-1 can never be satisfied on any ABI.
  void* impossible = mmap(nullptr, (size_t)-1, PROT_NONE,
                          MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  CHECK(impossible == MAP_FAILED);
  if (impossible != MAP_FAILED) {
    munmap(impossible, (size_t)-1);
  }

  const size_t kTwoGiB = (size_t)2 << 30;
  const int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE;
  void* first = mmap(nullptr, kTwoGiB, PROT_NONE, flags, -1, 0);
  const bool first_ok = (first != MAP_FAILED);
  void* second = nullptr;
  bool second_ok = false;
  if (first_ok) {
    // Ask right after; the allocator will place it elsewhere in the VA.
    second = mmap(nullptr, kTwoGiB, PROT_NONE, flags, -1, 0);
    second_ok = (second != MAP_FAILED);
  }
  std::printf("  vas: pagesz=%ld map_2GiB=%s map_+2GiB=%s\n", pagesz, first_ok ? "ok" : "fail",
              second_ok ? "ok" : "fail");
#if defined(__x86_64__) && defined(__ILP32__)
  // x32 signature: two 2 GiB reservations cannot coexist under the ~3 GiB VA.
  CHECK(first_ok);
  CHECK(!second_ok);
#else
  CHECK(first_ok);
  CHECK(second_ok);
#endif
  if (first_ok) munmap(first, kTwoGiB);
  if (second_ok) munmap(second, kTwoGiB);
}

void testSafeCasts() {
  using namespace cork::abi;
  double d = 0;
  CastError err = CastError::kOk;

  // Exact integers within the safe range convert cleanly.
  CHECK(toJSNumber(12345, d, err));
  CHECK_EQ(d, 12345.0);

  // MAX_SAFE_INTEGER is exact and in range.
  CHECK(toJSNumber((int64_t)kMaxSafeInteger, d, err));
  CHECK_EQ(d, kMaxSafeInteger);

  // One past MAX_SAFE_INTEGER must be rejected for a JS number.
  CHECK(!toJSNumber((int64_t)kMaxSafeInteger + 1, d, err));
  CHECK(err == CastError::kOutOfSafeRange);
  CHECK(!toJSNumber(INT64_MIN, d, err));

  // Double -> int64 round trips within range; rejects fractions and NaN.
  int64_t iv = 0;
  CHECK(fromJSNumber(-42.0, iv, err));
  CHECK_EQ(iv, (int64_t)-42);
  CHECK(!fromJSNumber(1.5, iv, err));
  CHECK(err == CastError::kNotInteger);
  CHECK(!fromJSNumber(std::numeric_limits<double>::quiet_NaN(), iv, err));
  CHECK(!fromJSNumber(std::numeric_limits<double>::infinity(), iv, err));

  // int64 -> size_t: negative rejected, > SIZE_MAX rejected.
  size_t sz = 0;
  CHECK(!toSize(-1, sz, err));
  CHECK(err == CastError::kNegative);
  CHECK(toSize(4096, sz, err));
  CHECK_EQ(sz, (size_t)4096);
#if SIZE_MAX < UINT64_MAX
  // On x32 size_t is 32-bit: anything above SIZE_MAX must be refused rather
  // than silently truncated.
  CHECK(!toSize((int64_t)SIZE_MAX + 1, sz, err));
  CHECK(err == CastError::kOutOfSize);
#endif

  // size_t -> double reports when BigInt is required.
  double sd = 0;
  bool big = false;
  CHECK(sizeToJSNumber(1024, sd, big));
  CHECK(!big);
  CHECK_EQ(sd, 1024.0);
}

}  // namespace

int main() {
  std::printf("== cork x32 ABI test ==\n");
  testTypeWidths();
  testStructLayouts();
  testLargeFileOffsets();
  testTimePast2038();
  testAddressSpaceProbe();
  testSafeCasts();

  if (g_failures == 0) {
    std::printf("ALL ABI CHECKS PASSED\n");
    return 0;
  }
  std::fprintf(stderr, "%d ABI check(s) FAILED\n", g_failures);
  return 1;
}
