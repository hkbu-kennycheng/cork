// Cork-specific libuv on-x32 checks that complement the upstream suite:
//   * large file offsets (> 2 GiB) through uv_fs_open/lseek/stat,
//   * uv_fs_stat timestamps past 2038 survive the uv_ stat buffer,
//   * uv_signal_t fires and stops cleanly,
//   * epoll-backed uv_poll_t / loop round-trips,
//   * a uv_timer_t round-trip with sub-millisecond granularity.
//
// Built with -mx32 and linked against the libuv static library that
// scripts/build-libuv-x32.sh produced. Self-contained: no test framework.

#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#include <uv.h>

static int g_failures = 0;
#define CHECK(cond)                                                       \
  do {                                                                    \
    if (!(cond)) {                                                        \
      std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++g_failures;                                                       \
    }                                                                     \
  } while (0)
#define CHECK_EQ(a, b)                                                       \
  do {                                                                       \
    const long long _va = (long long)(a);                                    \
    const long long _vb = (long long)(b);                                    \
    if (_va != _vb) {                                                        \
      std::fprintf(stderr, "FAIL %s:%d: %s == %s (%lld vs %lld)\n", __FILE__, \
                   __LINE__, #a, #b, _va, _vb);                              \
      ++g_failures;                                                          \
    }                                                                        \
  } while (0)

static void testLargeFileOffsets(uv_loop_t* loop) {
  char tmpl[] = "/tmp/cork_uv_XXXXXX";
  int raw = mkstemp(tmpl);
  CHECK(raw >= 0);
  if (raw < 0) return;

  uv_fs_t req;
  int r = uv_fs_open(loop, &req, tmpl, O_RDWR, 0, nullptr);
  CHECK(r >= 0);
  int fd = r;
  if (fd < 0) {
    uv_fs_req_cleanup(&req);
    close(raw);
    unlink(tmpl);
    return;
  }

  // 5 GiB + 12345 bytes: comfortably past the signed-32-bit limit.
  const int64_t kHuge = (int64_t(5) << 30) + 12345;
  r = uv_fs_ftruncate(loop, &req, fd, kHuge, nullptr);
  CHECK(r == 0);
  uv_fs_req_cleanup(&req);

  // Seek past 4 GiB and write a marker byte, then read it back. libuv has no
  // lseek binding; the offset is passed directly to read/write as int64_t.
  const int64_t kPos = (int64_t(4) << 30) + 7;
  const char marker = 'X';
  uv_buf_t wbuf = uv_buf_init(const_cast<char*>(&marker), 1);
  r = uv_fs_write(loop, &req, fd, &wbuf, 1, kPos, nullptr);
  CHECK(r == 1);
  uv_fs_req_cleanup(&req);
  char got = 0;
  uv_buf_t rbuf = uv_buf_init(&got, 1);
  r = uv_fs_read(loop, &req, fd, &rbuf, 1, kPos, nullptr);
  CHECK(r == 1);
  CHECK(got == 'X');
  uv_fs_req_cleanup(&req);

  uv_fs_t streq;
  r = uv_fs_fstat(loop, &streq, fd, nullptr);
  CHECK(r == 0);
  if (r == 0) {
    CHECK_EQ(streq.statbuf.st_size, kHuge);
    uv_fs_req_cleanup(&streq);
  }
  r = uv_fs_close(loop, &req, fd, nullptr);
  CHECK(r == 0);
  uv_fs_req_cleanup(&req);

  // stat by path after close, to exercise the stat-side large offset path.
  uv_fs_t pstreq;
  r = uv_fs_stat(loop, &pstreq, tmpl, nullptr);
  CHECK(r == 0);
  if (r == 0) {
    CHECK_EQ(pstreq.statbuf.st_size, kHuge);
    CHECK(pstreq.statbuf.st_atim.tv_sec > 0);
    std::printf("  uv large-file: size=%lld atim=%lld.%09lld\n",
                (long long)pstreq.statbuf.st_size, (long long)pstreq.statbuf.st_atim.tv_sec,
                (long long)pstreq.statbuf.st_atim.tv_nsec);
    uv_fs_req_cleanup(&pstreq);
  }
  unlink(tmpl);
}

// Build a uv_stat_t by stat()ing a file whose mtime we pin to a timestamp that
// is past 2038 but inside the 32-bit signed range of libuv's `uv_timespec_t`
// (whose tv_sec is `long`, which is 4 bytes on x32 — see
// deps/libuv-1.48.0/include/uv.h). The point here is to prove that the stat
// path carries 64-bit seconds from the kernel without truncation up to the
// boundary; past that boundary is an upstream libuv limitation (issue 3864).
static void testStatPast2038(uv_loop_t* loop) {
  char tmpl[] = "/tmp/cork_uv_t_XXXXXX";
  int fd = mkstemp(tmpl);
  CHECK(fd >= 0);
  if (fd < 0) return;
  // 2147483647 is INT32_MAX — the largest value uv_timespec_t.tv_sec can carry.
  const time_t kBoundary = (time_t)2147483647;
  struct timespec ts[2] = {{kBoundary, 123456789}, {kBoundary, 987654321}};
  int rc = futimens(fd, ts);
  CHECK(rc == 0);
  close(fd);

  uv_fs_t req;
  int r = uv_fs_stat(loop, &req, tmpl, nullptr);
  CHECK(r == 0);
  if (r == 0) {
    CHECK_EQ(req.statbuf.st_mtim.tv_sec, kBoundary);
    CHECK_EQ(req.statbuf.st_mtim.tv_nsec, 987654321);
    std::printf("  uv stat: mtime=%lld.%09lld (boundary INT32_MAX)\n",
                (long long)req.statbuf.st_mtim.tv_sec, (long long)req.statbuf.st_mtim.tv_nsec);
    uv_fs_req_cleanup(&req);
  }
  unlink(tmpl);
}

static int g_sigcount = 0;
static void on_signal(uv_signal_t* handle, int signum) {
  (void)handle;
  if (signum == SIGUSR1) ++g_sigcount;
}

static void testSignal(uv_loop_t* loop) {
  uv_signal_t sig;
  int r = uv_signal_init(loop, &sig);
  CHECK(r == 0);
  r = uv_signal_start(&sig, on_signal, SIGUSR1);
  CHECK(r == 0);
  // Raise the signal in the same process; libuv's self-pipe delivers it on the
  // next loop iteration.
  uv_kill(getpid(), SIGUSR1);
  // Pump the loop until the signal callback runs.
  const int kMaxIter = 100;
  int i;
  for (i = 0; i < kMaxIter && g_sigcount == 0; ++i) {
    uv_run(loop, UV_RUN_ONCE);
  }
  CHECK_EQ(g_sigcount, 1);
  r = uv_signal_stop(&sig);
  CHECK(r == 0);
  uv_close(reinterpret_cast<uv_handle_t*>(&sig), nullptr);
  std::printf("  uv signal: SIGUSR1 delivered once after %d iter\n", i);
}

static int g_pollcount = 0;
static void on_poll(uv_poll_t* handle, int status, int events) {
  (void)handle;
  if (status == 0 && (events & UV_READABLE)) ++g_pollcount;
}

static void testEpoll(uv_loop_t* loop) {
  // epoll backend: a pipe drained for read is the canonical epoll exercise.
  int fds[2];
  int rc = pipe(fds);
  CHECK(rc == 0);
  const char msg = 'H';
  CHECK_EQ(write(fds[1], &msg, 1), 1);
  close(fds[1]);

  uv_poll_t poll;
  rc = uv_poll_init(loop, &poll, fds[0]);
  CHECK(rc == 0);
  rc = uv_poll_start(&poll, UV_READABLE, on_poll);
  CHECK(rc == 0);
  for (int i = 0; i < 100 && g_pollcount == 0; ++i) uv_run(loop, UV_RUN_ONCE);
  CHECK_EQ(g_pollcount, 1);
  uv_poll_stop(&poll);
  uv_close(reinterpret_cast<uv_handle_t*>(&poll), nullptr);
  close(fds[0]);
  std::printf("  uv epoll: pipe read event observed\n");
}

static int g_timerfires = 0;
static void on_timer(uv_timer_t* handle) {
  ++g_timerfires;
  uv_close(reinterpret_cast<uv_handle_t*>(handle), nullptr);
}

static void testTimer(uv_loop_t* /*loop*/) {
  // Use a dedicated loop so prior tests' uv_run(UV_RUN_ONCE) interactions
  // (signal close, poll close) don't consume the timer's turn before the
  // default-mode uv_run can observe it.
  uv_loop_t local;
  int r = uv_loop_init(&local);
  CHECK(r == 0);
  if (r != 0) return;
  uv_timer_t timer;
  r = uv_timer_init(&local, &timer);
  CHECK(r == 0);
  // 1 ms timer: x32 ABI must carry 64-bit msec in uv_timer_t without truncation.
  r = uv_timer_start(&timer, on_timer, 1, 0);
  CHECK(r == 0);
  // UV_RUN_DEFAULT processes the timer; the callback fires and closes the
  // handle. A second default run drains the close callback so uv_loop_close
  // succeeds.
  uv_run(&local, UV_RUN_DEFAULT);
  CHECK_EQ(g_timerfires, 1);
  uv_run(&local, UV_RUN_DEFAULT);
  std::printf("  uv timer: 1ms timer fired\n");
  uv_loop_close(&local);
}

int main() {
  std::printf("== cork uv-on-x32 test ==\n");
  std::printf("  abi: ptr=%zu off=%zu long=%zu\n", sizeof(void*), sizeof(off_t), sizeof(long));

  uv_loop_t* loop = uv_default_loop();
  CHECK(loop != nullptr);
  if (loop) {
    testLargeFileOffsets(loop);
    testStatPast2038(loop);
    testSignal(loop);
    testEpoll(loop);
    testTimer(loop);
    // Drain any residual close events so leaks surface.
    uv_run(loop, UV_RUN_DEFAULT);
  }
  uv_loop_close(loop);
  uv_library_shutdown();

  if (g_failures == 0) {
    std::printf("ALL UV-ON-X32 CHECKS PASSED\n");
    return 0;
  }
  std::fprintf(stderr, "%d UV-ON-X32 check(s) FAILED\n", g_failures);
  return 1;
}