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
  std::vector<std::string> preload_modules;
  std::string script;
  std::vector<std::string> script_args;
  // Network-flag tokens forwarded verbatim to process.execArgv.
  std::vector<std::string> net_flags;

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
      preload_modules.emplace_back(argv[++i]);
      continue;
    }
    // Node's network family-autoselection flags (consumed here, surfaced to
    // JS through process.execArgv; lib/net.js reads them at module load).
    if (arg == "--no-network-family-autoselection") {
      net_flags.emplace_back(arg);
      continue;
    }
    // Node's --no-warnings suppresses warning printing; lib/process.js reads
    // it from process.execArgv (the 'warning' event still fires).
    if (arg == "--no-warnings" || arg == "--no-deprecation") {
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg.rfind("--network-family-autoselection-attempt-timeout=", 0) == 0) {
      // Node validates a positive integer and exits 9 on garbage.
      const size_t eq = arg.find('=');
      const std::string value = arg.substr(eq + 1);
      bool valid = !value.empty();
      int64_t parsed = 0;
      for (char c : value) {
        if (c < '0' || c > '9') { valid = false; break; }
        parsed = parsed * 10 + (c - '0');
        if (parsed > 2147483647) { valid = false; break; }
      }
      if (!valid) {
        std::fprintf(stderr,
                     "Error: The value of --network-family-autoselection-attempt-timeout "
                     "must be a positive number. Received %s\n", value.c_str());
        return 9;
      }
      net_flags.emplace_back(arg);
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
    // REPL-less interactive mode is not supported yet.
    PrintUsage(argv[0]);
    return 1;
  }

  // process.argv = [execPath, script|-e, ...script_args]; -e reports as the
  // literal "-e" argv[1] like Node's `node -e`.
  // process.argv mirrors Node: [execPath, <entry>, ...args]. For `-e`,
  // Node reports argv[1] as '-e' (verified against Node v24).
  std::vector<std::string> proc_argv;
  proc_argv.push_back(exec);
  proc_argv.push_back(eval_mode ? std::string("-e") : script);
  for (const auto& a : script_args) proc_argv.push_back(a);

  std::vector<std::string> exec_argv;
  if (expose_gc) exec_argv.push_back("--expose-gc");
  for (const auto& f : net_flags) exec_argv.push_back(f);
  for (const auto& m : preload_modules) {
    exec_argv.push_back("--require");
    exec_argv.push_back(m);
  }

  cork::CorkVM vm;
  if (!vm.Initialise()) {
    std::fprintf(stderr, "error: failed to initialise Cork VM\n");
    return 1;
  }
  if (expose_gc) vm.EnableExposeGc();
  vm.SetMainPath(eval_mode ? std::string() : script);
  vm.InstallProcessObject(exec, proc_argv, exec_argv);

  // Preload --require modules (-r).
  if (!vm.Preload(preload_modules)) {
    return vm.RequestedExitCode() >= 0 ? vm.RequestedExitCode() : 1;
  }

  if (eval_mode) {
    // Node's `node -e` runs the source as a CommonJS module (require,
    // module, __filename, __dirname bound).
    vm.EvalModule(eval_code, "[eval]");
  } else {
    vm.RunMain(script);
  }

  return vm.Run();
#endif
}