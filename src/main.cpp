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
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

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

void PrintUsage(const char* argv0, FILE* out = stderr) {
  std::fprintf(out,
               "Usage: %s [options] <script> [args...]\n"
               "       %s [options] -e \"<code>\" [args...]\n"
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
               argv0, argv0);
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

#if defined(CORK_ENABLE_RUST)
  {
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
#else
  std::vector<std::string> raw_args;
  if (const char* env_opts = std::getenv("NODE_OPTIONS")) {
    std::string cur;
    char quote = 0;
    for (const char* p = env_opts; *p; ++p) {
      char c = *p;
      if (quote) {
        if (c == quote) quote = 0;
        else cur.push_back(c);
      } else if (c == '\'' || c == '"') {
        quote = c;
      } else if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
        if (!cur.empty()) { raw_args.push_back(std::move(cur)); cur.clear(); }
      } else {
        cur.push_back(c);
      }
    }
    if (!cur.empty()) raw_args.push_back(std::move(cur));
  }
  for (int k = 1; k < argc; ++k) raw_args.emplace_back(argv[k]);

  size_t i = 0;
  for (; i < raw_args.size(); ++i) {
    const std::string arg = raw_args[i];
    if (arg == "--") {
      ++i;
      break;
    }
    if (arg == "-h" || arg == "--help") {
      PrintUsage(argv[0], stdout);
      return 0;
    }
    if (arg == "-v" || arg == "--version") {
      std::printf("v22.11.0\n");
      return 0;
    }
    if (arg == "-c" || arg == "--check") {
      check_syntax = true;
      continue;
    }
    if (arg == "-e" || arg == "--eval" || arg == "-p" || arg == "--print" ||
        arg == "-pe" || arg == "-ep") {
      if (i + 1 >= raw_args.size()) {
        std::fprintf(stderr, "%s: %s requires an argument\n", argv[0], arg.c_str());
        return 9;
      }
      eval_mode = true;
      if (arg == "-p" || arg == "--print" || arg == "-pe" || arg == "-ep") {
        print_eval = true;
      }
      if ((arg == "-e" || arg == "--eval") && std::string(argv[i + 1]) == "-p") {
        std::fprintf(stderr, "%s: %s requires an argument\n", argv[0], arg.c_str());
        return 9;
      }
      eval_code = raw_args[++i];
      continue;
    }
    if (arg.rfind("--eval=", 0) == 0) {
      eval_mode = true;
      eval_code = arg.substr(7);
      continue;
    }
    if (arg == "--input-type" || arg.rfind("--input-type=", 0) == 0) {
      std::string val;
      if (arg == "--input-type") {
        if (i + 1 >= raw_args.size()) {
          std::fprintf(stderr, "error: --input-type requires an argument\n");
          return 9;
        }
        val = raw_args[++i];
      } else {
        val = arg.substr(13);
      }
      if (val != "commonjs" && val != "module") {
        std::fprintf(stderr, "--input-type must be \"commonjs\" or \"module\" (got %s)\n",
                     val.c_str());
        return 1;
      }
      input_type = val;
      net_flags.emplace_back("--input-type=" + val);
      continue;
    }
    if (arg == "-i" || arg == "--interactive") {
      interactive_mode = true;
      continue;
    }
    if (arg == "--expose-gc" || arg == "--expose_gc") {
      expose_gc = true;
      continue;
    }
    if (arg == "--jitless") {
      ::setenv("CORK_NO_JIT", "1", 1);
      net_flags.emplace_back("--jitless");
      continue;
    }
    if (arg == "--force-node-api-uncaught-exceptions-policy" ||
        arg == "--no-force-node-api-uncaught-exceptions-policy" ||
        arg == "--no-concurrent-array-buffer-sweeping" ||
        arg.rfind("--gc-interval=", 0) == 0 ||
        arg.rfind("--gc_interval=", 0) == 0 ||
        arg == "--gc-global" ||
        arg == "--napi-modules") {
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg == "--require" || arg == "-r") {
      if (i + 1 >= raw_args.size()) {
        std::fprintf(stderr, "error: %s requires an argument\n", arg.c_str());
        return 1;
      }
      preload_modules.emplace_back(raw_args[++i]);
      continue;
    }
    if (arg == "--import") {
      if (i + 1 >= raw_args.size()) {
        std::fprintf(stderr, "error: --import requires an argument\n");
        return 1;
      }
      preload_esm.emplace_back(raw_args[++i]);
      continue;
    }
    if (arg.rfind("--import=", 0) == 0) {
      preload_esm.emplace_back(arg.substr(9));
      continue;
    }
    if (arg == "--env-file" || arg == "--env-file-if-exists") {
      if (i + 1 >= raw_args.size()) {
        std::fprintf(stderr, "error: %s requires an argument\n", arg.c_str());
        return 9;
      }
      net_flags.emplace_back(arg + "=" + raw_args[++i]);
      continue;
    }
    if (arg.rfind("--env-file=", 0) == 0 || arg.rfind("--env-file-if-exists=", 0) == 0) {
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg == "--experimental-package-map") {
      if (i + 1 >= raw_args.size()) {
        std::fprintf(stderr, "error: --experimental-package-map requires an argument\n");
        return 9;
      }
      package_map_path = raw_args[++i];
      net_flags.emplace_back(arg + "=" + package_map_path);
      continue;
    }
    if (arg.rfind("--experimental-package-map=", 0) == 0) {
      package_map_path = arg.substr(27);
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg == "--experimental-require-module") {
      allow_require_esm = true;
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg == "--no-experimental-require-module") {
      allow_require_esm = false;
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg == "--trace-require-module" ||
        arg.rfind("--trace-require-module=", 0) == 0) {
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg == "--experimental-print-required-tla" ||
        arg == "--no-experimental-print-required-tla" ||
        arg == "--experimental-detect-module" ||
        arg == "--no-experimental-detect-module" ||
        arg == "--experimental-vm-modules" ||
        arg == "--no-experimental-modules" ||
        arg == "--experimental-stream-iter" ||
        arg == "--preserve-symlinks" ||
        arg == "--preserve-symlinks-main" ||
        arg == "--tls-min-v1.0" ||
        arg == "--tls-min-v1.1" ||
        arg == "--tls-min-v1.2" ||
        arg == "--tls-min-v1.3" ||
        arg == "--tls-max-v1.2" ||
        arg == "--tls-max-v1.3" ||
        arg == "--use-bundled-ca" ||
        arg == "--no-use-bundled-ca" ||
        arg == "--use-system-ca" ||
        arg == "--no-use-system-ca" ||
        arg == "--use-openssl-ca" ||
        arg == "--no-use-openssl-ca" ||
        arg == "--test-udp-no-try-send" ||
        arg == "--insecure-http-parser" ||
        arg == "--noconcurrent_recompilation" ||
        arg == "--no-concurrent-recompilation") {
      net_flags.emplace_back(arg);
      continue;
    }
    // Node's network family-autoselection flags (consumed here, surfaced to
    // JS through process.execArgv; lib/net.js reads them at module load).
    if (arg == "--no-network-family-autoselection" ||
        arg == "--no-warnings" || arg == "--no-deprecation" ||
        arg == "--pending-deprecation" || arg == "--throw-deprecation" ||
        arg == "--trace-warnings" || arg == "--trace-deprecation" ||
        arg == "--enable-source-maps" || arg == "--use-strict" ||
        arg == "--abort-on-uncaught-exception" ||
        arg.rfind("--redirect-warnings=", 0) == 0 ||
        arg.rfind("--title=", 0) == 0) {
      if (arg.rfind("--title=", 0) == 0) {
        uv_set_process_title(arg.substr(8).c_str());
      }
      net_flags.emplace_back(arg);
      continue;
    }
    if (arg == "--max-http-header-size" || arg.rfind("--max-http-header-size=", 0) == 0) {
      std::string value;
      if (arg == "--max-http-header-size") {
        if (i + 1 >= raw_args.size()) {
          std::fprintf(stderr, "error: --max-http-header-size requires an argument\n");
          return 9;
        }
        value = raw_args[++i];
      } else {
        value = arg.substr(23);
      }
      bool valid = !value.empty();
      for (char c : value) {
        if (c < '0' || c > '9') { valid = false; break; }
      }
      if (!valid) {
        std::fprintf(stderr, "Error: --max-http-header-size must be a positive integer. Received %s\n", value.c_str());
        return 9;
      }
      net_flags.emplace_back("--max-http-header-size=" + value);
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
  if (i < raw_args.size()) {
    script = raw_args[i++];
  }
  for (; i < raw_args.size(); ++i) script_args.emplace_back(raw_args[i]);
#endif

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
#if defined(CORK_ENABLE_RUST)
    char* raw_chk = cork_rust_cli_build_check_code(script.data(), script.size());
    std::string check_code = raw_chk ? std::string(raw_chk) : std::string();
    cork_rust_string_free(raw_chk);
    ok = vm.EvalModule(check_code, "[check]");
#else
    std::string escaped;
    escaped.reserve(script.size() + 8);
    for (char ch : script) {
      if (ch == '\\' || ch == '\'') escaped.push_back('\\');
      escaped.push_back(ch);
    }
    std::string check_code =
        "const fs = require('fs'), path = require('path');"
        "const f = path.resolve('" + escaped + "');"
        "let src = fs.readFileSync(f, 'utf8');"
        "if (src.startsWith('#!')) src = '//' + src.slice(2);"
        "new Function('exports', 'require', 'module', '__filename', '__dirname', src);";
    ok = vm.EvalModule(check_code, "[check]");
#endif
  } else {
    ok = vm.RunMain(script);
  }
  if (!ok) {
    const int code = vm.RequestedExitCode();
    return code > 0 ? code : 1;
  }

  return vm.Run();
#endif
}