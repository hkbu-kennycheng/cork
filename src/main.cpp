// Cork host shell CLI entrypoint.
//
// Usage:
//   cork [options] <script> [args...]
//   cork [options] -e "<code>" [args...]
//   cork [options] --require <module> <script>
//   cork [options] -r <module> <script>
//   cork npm [args...]
//   cork npx [args...]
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
#include <csignal>
#include <cstdio>
#include <filesystem>
#include <iostream>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include <unistd.h>
#include <uv.h>

#include "loop/event_loop.hpp"
#include "cork_rust.h"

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

std::string ResolveBundledNpmCli(const std::string& exec_path,
                                 const std::string& tool,
                                 std::string* expected_out) {
  const char* env_name = (tool == "npx") ? "CORK_NPX_CLI" : "CORK_NPM_CLI";
  if (const char* env_cli = std::getenv(env_name); env_cli && env_cli[0]) {
    std::error_code ec;
    if (std::filesystem::is_regular_file(env_cli, ec)) {
      return std::string(env_cli);
    }
  }
  const std::string rel_name = tool + "-cli.js";
  const std::filesystem::path exe_dir =
      exec_path.empty() ? std::filesystem::current_path()
                        : std::filesystem::path(exec_path).parent_path();
  const std::filesystem::path candidates[] = {
      (exe_dir / ".." / "lib" / "node_modules" / "npm" / "bin" / rel_name)
          .lexically_normal(),
      (exe_dir / "lib" / "node_modules" / "npm" / "bin" / rel_name)
          .lexically_normal(),
  };
  if (expected_out) *expected_out = candidates[0].string();
  for (const auto& p : candidates) {
    std::error_code ec;
    if (std::filesystem::is_regular_file(p, ec)) {
      return p.string();
    }
  }
  return {};
}

void PrintUsage(const char* argv0, FILE* out = stderr) {
  std::fprintf(out,
               "Usage: %s [options] <script> [args...]\n"
               "       %s [options] -e \"<code>\" [args...]\n"
               "       %s npm [args...]\n"
               "       %s npx [args...]\n"
               "\nOptions:\n"
               "  -v, --version                Print Cork/Node version and exit.\n"
               "  -h, --help                   Print this help message and exit.\n"
               "  -e, --eval <code>            Evaluate inline JavaScript code.\n"
               "  -p, --print <code>           Evaluate inline code and print result.\n"
               "  -c, --check                  Syntax check script without executing.\n"
               "  --input-type=<commonjs|module> Set module type for eval/stdin.\n"
               "  -r, --require <module>       Preload a CommonJS module.\n"
               "  --import <module>            Preload an ES module.\n"
               "  --env-file=<file>            Load environment variables from file.\n"
               "  --expose-gc                  Install globalThis.gc().\n"
               "  --jitless                    Disable JSC JIT at runtime (x86_64 JIT builds).\n"
               "  --no-warnings                Suppress runtime warnings.\n"
               "  --                           Stop processing options.\n",
               argv0, argv0, argv0, argv0);
}

}  // namespace

int main(int argc, char** argv) {
  std::signal(SIGPIPE, SIG_IGN);
#ifdef SIGXFSZ
  std::signal(SIGXFSZ, SIG_IGN);
#endif
  argv = uv_setup_args(argc, argv);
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
  bool allow_require_esm = true;
  std::string package_map_path;
  bool eval_mode = false;
  bool interactive_mode = false;
  bool print_eval = false;
  bool check_syntax = false;
  std::string input_type;
  std::string eval_code;
  std::vector<std::string> preload_modules;
  std::vector<std::string> preload_esm;
  std::string script;
  std::vector<std::string> script_args;
  // Runtime flags forwarded verbatim to process.execArgv.
  std::vector<std::string> net_flags;

  bool handled_subcommand = false;
  if (argc >= 2 &&
      (std::strcmp(argv[1], "npm") == 0 || std::strcmp(argv[1], "npx") == 0)) {
    std::error_code ec;
    if (!std::filesystem::is_regular_file(argv[1], ec)) {
      const std::string tool(argv[1]);
      std::string expected_path;
      const std::string cli_path =
          ResolveBundledNpmCli(exec, tool, &expected_path);
      if (cli_path.empty()) {
        std::fprintf(
            stderr,
            "error: bundled %s CLI not found (expected %s).\n"
            "hint: use a Cork release archive (which bundles npm), run "
            "scripts/bundle-npm.sh, or set %s to %s-cli.js.\n",
            tool.c_str(), expected_path.c_str(),
            tool == "npx" ? "CORK_NPX_CLI" : "CORK_NPM_CLI", tool.c_str());
        return 1;
      }
      script = cli_path;
      for (int k = 2; k < argc; ++k) {
        script_args.emplace_back(argv[k]);
      }
      handled_subcommand = true;
    }
  }

  if (!handled_subcommand) {
    std::vector<const char*> a_ptrs;
    std::vector<size_t> a_lens;
    a_ptrs.reserve(argc > 1 ? static_cast<size_t>(argc - 1) : 0);
    a_lens.reserve(argc > 1 ? static_cast<size_t>(argc - 1) : 0);
    for (int k = 1; k < argc; ++k) {
      a_ptrs.push_back(argv[k]);
      a_lens.push_back(std::strlen(argv[k]));
    }
    const char* env_opts = std::getenv("NODE_OPTIONS");
    CorkRustCliConfig rc{};
    cork_rust_cli_parse(argv[0], std::strlen(argv[0]),
                        a_ptrs.data(), a_lens.data(), a_ptrs.size(),
                        env_opts, env_opts ? std::strlen(env_opts) : 0, &rc);
    struct CliGuard {
      CorkRustCliConfig* p;
      ~CliGuard() { cork_rust_cli_config_free(p); }
    } cli_guard{&rc};

    if (rc.action == 1) {
      PrintUsage(argv[0], stdout);
      return 0;
    }
    if (rc.action == 2) {
      std::printf("v22.11.0\n");
      return 0;
    }
    if (rc.action == 3) {
      if (rc.error_message && rc.error_message[0]) {
        std::fprintf(stderr, "%s", rc.error_message);
      }
      return rc.exit_code;
    }

    expose_gc = rc.expose_gc != 0;
    allow_require_esm = rc.allow_require_esm != 0;
    if (rc.jitless) ::setenv("CORK_NO_JIT", "1", 1);
    eval_mode = rc.eval_mode != 0;
    interactive_mode = rc.interactive_mode != 0;
    print_eval = rc.print_eval != 0;
    check_syntax = rc.check_syntax != 0;
    if (rc.package_map_path) package_map_path = rc.package_map_path;
    if (rc.input_type) input_type = rc.input_type;
    if (rc.eval_code) eval_code = rc.eval_code;
    if (rc.process_title && rc.process_title[0]) {
      uv_set_process_title(rc.process_title);
    }
    if (rc.script) script = rc.script;
    for (size_t k = 0; k < rc.num_preload_modules; ++k) {
      preload_modules.emplace_back(rc.preload_modules[k]);
    }
    for (size_t k = 0; k < rc.num_preload_esm; ++k) {
      preload_esm.emplace_back(rc.preload_esm[k]);
    }
    for (size_t k = 0; k < rc.num_script_args; ++k) {
      script_args.emplace_back(rc.script_args[k]);
    }
    for (size_t k = 0; k < rc.num_net_flags; ++k) {
      net_flags.emplace_back(rc.net_flags[k]);
    }
  }

  if (!eval_mode && script.empty()) {
    if (interactive_mode) {
      std::string repl_src((std::istreambuf_iterator<char>(std::cin)),
                           std::istreambuf_iterator<char>());
      eval_mode = true;
      eval_code = "(async () => {\n" + repl_src + "\n})();";
    } else {
      // REPL-less interactive mode is not supported yet.
      PrintUsage(argv[0]);
      return 1;
    }
  }

  // process.argv = [execPath, script|-e, ...script_args]; -e reports as the
  // literal "-e" argv[1] like Node's `node -e`.
  // process.argv mirrors Node: [execPath, <entry>, ...args]. For `-e`,
  // Node reports argv[1] as '-e' (verified against Node v24).
  std::vector<std::string> proc_argv;
  proc_argv.push_back(exec);
  proc_argv.push_back(eval_mode ? std::string(print_eval ? "-p" : "-e") : script);
  for (const auto& a : script_args) proc_argv.push_back(a);

  std::vector<std::string> exec_argv;
  if (expose_gc) exec_argv.push_back("--expose-gc");
  for (const auto& f : net_flags) exec_argv.push_back(f);
  for (const auto& m : preload_modules) {
    exec_argv.push_back("--require");
    exec_argv.push_back(m);
  }
  for (const auto& m : preload_esm) {
    exec_argv.push_back("--import");
    exec_argv.push_back(m);
  }

  cork::CorkVM vm;
  if (!vm.Initialise()) {
    std::fprintf(stderr, "error: failed to initialise Cork VM\n");
    return 1;
  }
  if (expose_gc) vm.EnableExposeGc();
  vm.SetRequireModule(allow_require_esm);
  if (!package_map_path.empty()) {
    std::string pm_err;
    if (!vm.SetPackageMap(package_map_path, &pm_err)) {
      std::fprintf(stderr, "Error [ERR_PACKAGE_MAP_INVALID]: %s\n", pm_err.c_str());
      return 1;
    }
  }
  vm.SetMainPath(eval_mode ? std::string() : script);
  vm.InstallProcessObject(exec, proc_argv, exec_argv);

  // Preload --require modules (-r) and --import ESM modules.
  if (!vm.Preload(preload_modules)) {
    return vm.RequestedExitCode() >= 0 ? vm.RequestedExitCode() : 1;
  }
  if (!vm.PreloadEsm(preload_esm)) {
    return vm.RequestedExitCode() >= 0 ? vm.RequestedExitCode() : 1;
  }

  bool ok = true;
  if (!eval_mode && !script.empty() && !input_type.empty()) {
    std::fprintf(stderr,
                 "Error [ERR_INPUT_TYPE_NOT_ALLOWED]: --input-type can only be "
                 "used with string input via --eval, --print, or STDIN\n");
    return 1;
  }
  if (eval_mode) {
    if (input_type == "module") {
      ok = vm.EvalEsm(eval_code, "[eval]");
    } else if (print_eval) {
      ok = vm.EvalPrint(eval_code, "[eval]");
    } else {
      // Node's `node -e` runs the source as a CommonJS module.
      std::string eval_fname = "[eval]";
      if (interactive_mode) {
        std::error_code ec;
        eval_fname = std::filesystem::current_path(ec).string() + "/repl.js";
      }
      ok = vm.EvalModule(eval_code, eval_fname);
    }
  } else if (check_syntax) {
    char* raw_chk = cork_rust_cli_build_check_code(script.data(), script.size());
    std::string check_code = raw_chk ? std::string(raw_chk) : std::string();
    cork_rust_string_free(raw_chk);
    ok = vm.EvalModule(check_code, "[check]");
  } else {
    ok = vm.RunMain(script);
  }
  if (!ok) {
    const int code = vm.RequestedExitCode();
    std::fflush(nullptr);
    std::_Exit(code > 0 ? code : 1);
  }

  const int rc = vm.Run();
  std::fflush(nullptr);
  std::_Exit(rc);
#endif
}