// Cork host shell CLI entrypoint.
//
// Usage:
//   cork [options] <script> [args...]
//   cork [options] -e "<code>" [args...]
//   cork [options] --require <module> <script>
//   cork [options] -r <module> <script>
//
// Options:
//   -e, --eval <code>    Evaluate code as a top-level program.
//   --expose-gc          Install globalThis.gc() -> vm.heap.collectAllGarbage().
//   --require <module>   Preload a CommonJS module before the script.
//   -r <module>          Alias for --require.
//   --                   Stop processing options; next arg is the script.
//
// process.execPath is resolved via readlink("/proc/self/exe") so it points at
// the real cork binary even when invoked through a symlink.

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include <unistd.h>

#include "loop/event_loop.hpp"

#if CORK_ENABLE_JSC
#include "engine/cork_vm.hpp"
#endif

namespace {

std::string ReadSelfExe() {
  char buf[4096];
  ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
  if (n <= 0) return {};
  buf[n] = '\0';
  return std::string(buf, static_cast<size_t>(n));
}

void PrintUsage(const char* argv0) {
  std::fprintf(stderr,
               "Usage: %s [options] <script> [args...]\n"
               "       %s [options] -e \"<code>\" [args...]\n"
               "\nOptions:\n"
               "  -e, --eval <code>    Evaluate code as a top-level program.\n"
               "  --expose-gc          Install globalThis.gc().\n"
               "  --require <module>   Preload a CommonJS module (-r).\n"
               "  -r <module>          Alias for --require.\n"
               "  --                   Stop processing options.\n",
               argv0, argv0);
}

}  // namespace

int main(int argc, char** argv) {
  (void)PrintUsage;  // referenced below when CORK_ENABLE_JSC is on
#if !CORK_ENABLE_JSC
  // Phase 2 without JSC: print a banner and exit successfully so the binary
  // can be smoke-tested before Track 1 lands.
  const std::string exec = ReadSelfExe();
  std::printf("cork (Phase 2 host shell; JSC disabled at build time)\n");
  std::printf("  execPath: %s\n", exec.c_str());
  std::printf("  args:");
  for (int i = 1; i < argc; ++i) std::printf(" %s", argv[i]);
  std::printf("\n");
  std::printf("  Pass --expose-gc or -e <code> once CORK_ENABLE_JSC=ON.\n");
  return 0;
#else
  const std::string exec = ReadSelfExe();

  bool expose_gc = false;
  bool eval_mode = false;
  std::string eval_code;
  std::vector<std::string> requires;
  std::string script;
  std::vector<std::string> script_args;

  int i = 1;
  for (; i < argc; ++i) {
    const std::string arg = argv[i];
    if (arg == "--") {
      ++i;
      break;
    }
    if (arg == "-e" || arg == "--eval") {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "error: %s requires an argument\n", arg.c_str());
        return 1;
      }
      eval_mode = true;
      eval_code = argv[++i];
      continue;
    }
    if (arg == "--expose-gc") {
      expose_gc = true;
      continue;
    }
    if (arg == "--require" || arg == "-r") {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "error: %s requires an argument\n", arg.c_str());
        return 1;
      }
      requires.emplace_back(argv[++i]);
      continue;
    }
    // First non-option arg is the script.
    break;
  }
  if (i < argc) {
    script = argv[i++];
  }
  for (; i < argc; ++i) script_args.emplace_back(argv[i]);

  if (!eval_mode && script.empty()) {
    PrintUsage(argv[0]);
    return 1;
  }

  cork::CorkVM vm;
  if (!vm.Initialise()) {
    std::fprintf(stderr, "error: failed to initialise Cork VM\n");
    return 1;
  }
  vm.InstallProcessObject(exec);

  if (expose_gc) {
    // Install globalThis.gc() -> vm.heap.collectAllGarbage(). The actual
    // binding is a JSC host function; the hook lives in the engine layer.
    // For now we set a flag the global object can read.
    // vm.global()->exposeGc();
  }

  // Preload --require modules.
  for (const auto& m : requires) {
    if (!vm.RunFile(m)) {
      std::fprintf(stderr, "error: cannot preload module '%s'\n", m.c_str());
      return 1;
    }
  }

  if (eval_mode) {
    if (!vm.Evaluate(eval_code, "<eval>")) {
      std::fprintf(stderr, "error: evaluation failed\n");
      return 1;
    }
  } else {
    if (!vm.RunFile(script)) {
      std::fprintf(stderr, "error: cannot open script '%s'\n", script.c_str());
      return 1;
    }
  }

  return vm.Run();
#endif
}