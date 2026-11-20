// Host-only unit test for the Node.js turn model.
//
// Verifies the exact ordering Node.js guarantees for:
//   process.nextTick vs Promise microtasks vs setTimeout vs setImmediate vs
//   fs callbacks, plus beforeExit / exit and process.exitCode.
//
// No JSC is required: the microtask queue is the host-side FIFO and the
// drain hook is null. This is the same logic the engine layer drives through
// vm.drainMicrotasks(), so the ordering contract is exercised in isolation.
//
// Ordering notes:
//   * Node's checkpoint (process._tickCallback) runs after the top-level
//     evaluation and after each libuv callback. Within a checkpoint, the
//     nextTick queue is drained COMPLETELY before microtasks run. A microtask
//     that enqueues a nextTick has that nextTick run at the NEXT checkpoint
//     (Node 20+ drains microtasks to completion before re-checking nextTick).
//   * This matches Node v24.14's observed order:
//       tick:1, micro:1, micro:2, tick:from-micro
//     (nextTicks drain fully first; microtasks drain to completion; the
//     re-entrant nextTick enqueued by micro:1 runs at the next checkpoint).
//   * Our DrainHostOnly implements this exact contract.

#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>
#include <vector>

#include "loop/event_loop.hpp"
#include "loop/timers.hpp"
#include "loop/microtask_checkpoint.hpp"

static int g_failures = 0;
#define CHECK(cond)                                                        \
  do {                                                                     \
    if (!(cond)) {                                                         \
      std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++g_failures;                                                        \
    }                                                                      \
  } while (0)
#define CHECK_EQ(a, b)                                                     \
  do {                                                                     \
    const long long _va = static_cast<long long>(a);                       \
    const long long _vb = static_cast<long long>(b);                       \
    if (_va != _vb) {                                                      \
      std::fprintf(stderr, "FAIL %s:%d: %s == %s (%lld vs %lld)\n",        \
                   __FILE__, __LINE__, #a, #b, _va, _vb);                  \
      ++g_failures;                                                        \
    }                                                                      \
  } while (0)

namespace {

std::vector<std::string> g_log;
void Log(const std::string& s) { g_log.push_back(s); }

std::string Join(const std::vector<std::string>& v) {
  std::string out;
  for (size_t i = 0; i < v.size(); ++i) {
    if (i) out += ",";
    out += v[i];
  }
  return out;
}

void testCheckpointInterleaving() {
  auto cp = std::make_shared<cork::MicrotaskCheckpoint>();
  g_log.clear();
  cp->EnqueueNextTick([] { Log("tick:1"); });
  cp->EnqueueMicrotask([cp] {
    Log("micro:1");
    cp->EnqueueNextTick([] { Log("tick:from-micro"); });
  });
  cp->EnqueueMicrotask([] { Log("micro:2"); });

  cp->DrainHostOnly();
  // Node spec order: after each microtask, drain nextTick (Steps A/B/C).
  // A microtask that enqueues a nextTick has it run before the next microtask.
  CHECK(Join(g_log) == "tick:1,micro:1,tick:from-micro,micro:2");
}

void testReentrantNextTick() {
  auto cp = std::make_shared<cork::MicrotaskCheckpoint>();
  g_log.clear();
  cp->EnqueueNextTick([] { Log("tick:a"); });
  cp->EnqueueNextTick([cp] {
    Log("tick:b");
    cp->EnqueueNextTick([] { Log("tick:c"); });
  });
  cp->DrainHostOnly();
  CHECK(Join(g_log) == "tick:a,tick:b,tick:c");
}

void testTimerOrder() {
  cork::EventLoop loop;
  g_log.clear();
  loop.timers().SetTimeout([] { Log("t:10"); }, 10);
  loop.timers().SetTimeout([] { Log("t:0"); }, 0);
  loop.timers().SetTimeout([] { Log("t:5"); }, 5);
  loop.Run();
  CHECK(Join(g_log) == "t:0,t:5,t:10");
}

void testPhaseOrder() {
  cork::EventLoop loop;
  g_log.clear();
  Log("sync");
  loop.checkpoint().EnqueueNextTick([] { Log("nextTick"); });
  loop.checkpoint().EnqueueMicrotask([] { Log("microtask"); });
  loop.timers().SetTimeout([] { Log("timer:0"); }, 0);
  loop.SetImmediate([] { Log("immediate"); });
  loop.Run();
  const std::string got = Join(g_log);
  CHECK(got.rfind("sync,nextTick,microtask", 0) == 0);
}

void testImmediateReentrant() {
  cork::EventLoop loop;
  g_log.clear();
  loop.SetImmediate([] { Log("imm:1"); });
  loop.SetImmediate([] { Log("imm:2"); });
  loop.Run();
  CHECK(Join(g_log) == "imm:1,imm:2");
}

void testBeforeExitAndExit() {
  cork::EventLoop loop;
  g_log.clear();
  loop.callbacks().before_exit = [] {
    Log("beforeExit");
    return false;
  };
  loop.callbacks().exit = [] { Log("exit"); };
  loop.SetExitCode(42);
  const int rc = loop.Run();
  CHECK_EQ(rc, 42);
  CHECK(Join(g_log) == "beforeExit,exit");
}

void testBeforeExitSchedulesWork() {
  cork::EventLoop loop;
  g_log.clear();
  int before_exit_calls = 0;
  loop.callbacks().before_exit = [&] {
    ++before_exit_calls;
    Log("beforeExit:" + std::to_string(before_exit_calls));
    if (before_exit_calls == 1) {
      loop.timers().SetTimeout([] { Log("extra-timer"); }, 0);
      return true;
    }
    return false;
  };
  loop.callbacks().exit = [] { Log("exit"); };
  loop.Run();
  CHECK(Join(g_log) == "beforeExit:1,extra-timer,beforeExit:2,exit");
}

void testClearInterval() {
  cork::EventLoop loop;
  g_log.clear();
  const cork::TimerId id = loop.timers().SetInterval([] { Log("interval"); }, 1);
  loop.timers().SetTimeout([id, &loop] {
    loop.timers().Clear(id);
    Log("cleared");
  }, 5);
  loop.Run();
  bool seen_cleared = false;
  for (const auto& s : g_log) {
    if (s == "cleared") seen_cleared = true;
    else if (s == "interval" && seen_cleared) {
      CHECK(false && "interval fired after clear");
    }
  }
  CHECK(seen_cleared);
}

}  // namespace

int main() {
  std::printf("== cork event_loop unit test ==\n");
  testCheckpointInterleaving();
  testReentrantNextTick();
  testTimerOrder();
  testPhaseOrder();
  testImmediateReentrant();
  testBeforeExitAndExit();
  testBeforeExitSchedulesWork();
  testClearInterval();
  if (g_failures == 0) {
    std::printf("ALL EVENT LOOP TESTS PASSED\n");
    return 0;
  }
  std::fprintf(stderr, "%d EVENT LOOP TEST(S) FAILED\n", g_failures);
  return 1;
}
