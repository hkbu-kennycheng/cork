// Cork — internalBinding('process'). See lib/process.js for the JS contract.
// Modern WebKit API: JSGlobalObject* + CallFrame* (no ExecState).
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"
#include "napi/napi_jsc.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <openssl/crypto.h>  // OPENSSL_VERSION_STR for process.versions.openssl

#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/VM.h>

#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include <sys/resource.h>
#include <unistd.h>

#include <grp.h>

// POSIX environment block (libc `environ`), declared at global scope.
extern char** environ;

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::JSFunction;
using JSC::JSGlobalObject;
using JSC::JSObject;
using JSC::JSValue;
using JSC::jsUndefined;
using JSC::VM;

JSValue StringArray(JSGlobalObject* global,
                    const std::vector<std::string>& items) {
  VM& vm = global->vm();
  // Real Array (not a plain object) so Array.isArray / destructuring / spread
  // work on the result.
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<uint32_t>(items.size()));
  for (uint32_t i = 0; i < items.size(); ++i) {
    arr->putDirectIndex(global, i, NewString(vm, items[i]));
  }
  return arr;
}

EncodedJSValue js_argv(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(StringArray(global, process_args().argv));
}
EncodedJSValue js_argv0(JSGlobalObject* global, JSC::CallFrame*) {
  const std::vector<std::string>& argv = process_args().argv;
  if (argv.empty()) return JSValue::encode(jsUndefined());
  return JSValue::encode(NewString(global->vm(), argv[0]));
}
EncodedJSValue js_execArgv(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(StringArray(global, process_args().execArgv));
}
EncodedJSValue js_execPath(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewString(global->vm(), process_args().exec_path));
}
EncodedJSValue js_platform(JSGlobalObject* global, JSC::CallFrame*) {
#if defined(_WIN32)
  const char* p = "win32";
#elif defined(__APPLE__)
  const char* p = "darwin";
#else
  const char* p = "linux";
#endif
  return JSValue::encode(NewString(global->vm(), p));
}
EncodedJSValue js_arch(JSGlobalObject* global, JSC::CallFrame*) {
  // x32 ABI reports 'x32' (Phase 4 Tier 1 spec).  CORK_REPORT_ARCH overrides
  // for legacy scripts that expect Node's x32 'x64' label.
  const char* env = std::getenv("CORK_REPORT_ARCH");
  if (env && env[0] != '\0') {
    return JSValue::encode(NewString(global->vm(), env));
  }
#if defined(__x86_64__) && defined(__ILP32__)
  const char* a = "x32";
#elif defined(__x86_64__)
  const char* a = "x64";
#elif defined(__aarch64__)
  const char* a = "arm64";
#else
  const char* a = "ia32";
#endif
  return JSValue::encode(NewString(global->vm(), a));
}
EncodedJSValue js_pid(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewNumber(global->vm(), getpid()));
}
EncodedJSValue js_ppid(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewNumber(global->vm(), getppid()));
}
EncodedJSValue js_getTitle(JSGlobalObject* global, JSC::CallFrame*) {
  char buf[256] = {0};
  size_t len = sizeof(buf);
  uv_get_process_title(buf, sizeof(buf));
  return JSValue::encode(NewString(global->vm(), buf));
}
EncodedJSValue js_setTitle(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string title = ToUtf8(global, frame->argument(0));
  uv_set_process_title(title.c_str());
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_env(JSGlobalObject* global, JSC::CallFrame*) {
  VM& vm = global->vm();
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  // POSIX environment block (libc `environ`). Declared at global scope so
  // the reference resolves to libc's symbol, not an anon-namespace one.
  for (char** it = ::environ; *it; ++it) {
    const char* eq = strchr(*it, '=');
    if (!eq) continue;
    std::string key(*it, static_cast<size_t>(eq - *it));
    SetProperty(global, obj, key.c_str(), NewString(vm, std::string(eq + 1)));
  }
  return JSValue::encode(obj);
}
EncodedJSValue js_setEnv(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string key = ToUtf8(global, frame->argument(0));
  std::string value = ToUtf8(global, frame->argument(1));
  setenv(key.c_str(), value.c_str(), 1);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_deleteEnv(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string key = ToUtf8(global, frame->argument(0));
  unsetenv(key.c_str());
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_cwd(JSGlobalObject* global, JSC::CallFrame*) {
  char buf[4096];
  if (!getcwd(buf, sizeof(buf))) return JSValue::encode(jsUndefined());
  return JSValue::encode(NewString(global->vm(), buf));
}
EncodedJSValue js_chdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string dir = ToUtf8(global, frame->argument(0));
  if (chdir(dir.c_str()) != 0) {
    Throw(global, NewSystemError(global, -ENOENT, "chdir", dir));
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_exit(JSGlobalObject* global, JSC::CallFrame* frame) {
  // process.exit(code): Node's nativeModule._exit — terminate the process
  // synchronously: emit the 'exit' event (JS listeners run), flush stdio,
  // then libc exit(). This must unwind the JS stack the way Node's process
  // does: a skipped test (common.skip) that calls process.exit must NOT keep
  // executing, or its later common.mustCall registrations throw
  // "Cannot use common.mustCall*() in process exit handler" at exit time.
  //
  // Emit the terminal 'exit' event through process.emit so JS listeners run
  // (the embedder's CorkVM::emitExit is idempotent via exit_emitted_, so a
  // later loop-exit emission is a no-op). Workers are excluded: they signal
  // completion via RequestedExitCode(), never libc exit().
  const int code = static_cast<int>(frame->argument(0).toNumber(global));
  cork::bindings::SetRequestedExitCode(code);
  cork::bindings::RequestLoopExit(code);

  // Worker threads: process.exit just ends the worker (its Run() exits and
  // propagates RequestedExitCode()); std::exit here would kill the whole
  // process. The main thread falls through to libc exit below.
  if (!cork::bindings::IsMainThread()) return JSValue::encode(jsUndefined());

  JSC::VM& vm = global->vm();
  JSC::JSValue process =
      global->get(global, JSC::Identifier::fromString(vm, "process"_s));
  if (JSC::JSObject* proc = dynamicDowncast<JSC::JSObject>(process)) {
    JSC::JSValue emit =
        proc->get(global, JSC::Identifier::fromString(vm, "emit"_s));
    JSC::CallData cd = JSC::getCallData(emit);
    if (cd.type != JSC::CallData::Type::None) {
      auto scope = DECLARE_THROW_SCOPE(vm);
      JSC::MarkedArgumentBuffer argv;
      argv.append(NewString(vm, "exit"));
      argv.append(JSC::jsNumber(code));
      JSC::call(global, emit, cd, process, JSC::ArgList(argv));
      if (scope.exception()) scope.tryClearException();
    }
  }

  // Flush stdout/stderr before terminating. Cork's stdout/stderr are
  // synchronous write(2) (no uv stream handles), so JS writes are already
  // flushed at the syscall level; nothing to do here.
  std::exit(code);
  return JSValue::encode(jsUndefined());  // unreachable
}
EncodedJSValue js_abort(JSGlobalObject* global, JSC::CallFrame*) {
  (void)global;
  abort();
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_dlopen(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSC::JSValue mod = frame->argument(0);
  std::string filename = ToUtf8(global, frame->argument(1));
  std::string err;
  if (!cork::napi_impl::Dlopen(global, event_loop(), filename, mod, &err)) {
    JSC::VM& vm = global->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    if (!scope.exception()) {
      JSC::JSObject* e = JSC::createError(global, WTF::String::fromUTF8(err.c_str()));
      e->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s),
                   NewString(vm, "ERR_DLOPEN_FAILED"));
      JSC::throwException(global, scope, e);
    }
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_uvVersion(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewString(global->vm(), uv_version_string()));
}
EncodedJSValue js_umask(JSGlobalObject* global, JSC::CallFrame* frame) {
  // process.umask([mask]): returns the previous mask; no argument = query.
  if (frame->argumentCount() > 0 && frame->argument(0).isNumber()) {
    mode_t m = static_cast<mode_t>(frame->argument(0).toNumber(global));
    mode_t prev = umask(m);
    return JSValue::encode(NewNumber(global->vm(), prev));
  }
  mode_t prev = umask(0);
  umask(prev);
  return JSValue::encode(NewNumber(global->vm(), prev));
}
EncodedJSValue js_kill(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  int sig = static_cast<int>(frame->argument(1).toNumber(global));
  int rc = kill(pid, sig);
  return JSValue::encode(NewNumber(global->vm(), rc == 0 ? 0 : -errno));
}
// --- process id queries (POSIX) -------------------------------------------

EncodedJSValue js_getuid(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewNumber(global->vm(), getuid()));
}
EncodedJSValue js_getgid(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewNumber(global->vm(), getgid()));
}
EncodedJSValue js_geteuid(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewNumber(global->vm(), geteuid()));
}
EncodedJSValue js_getegid(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewNumber(global->vm(), getegid()));
}
EncodedJSValue js_getgroups(JSGlobalObject* global, JSC::CallFrame*) {
  // getgroups(0, NULL) returns the count; size a heap buffer for it. Cap the
  // count defensively (NGROUPS_MAX is typically 65536, far smaller in
  // practice) so a bogus return can't OOM the process.
  int n = getgroups(0, nullptr);
  VM& vm = global->vm();
  if (n < 0) n = 0;
  if (n > 65536) n = 65536;
  std::vector<gid_t> groups(static_cast<size_t>(n));
  int got = n > 0 ? getgroups(n, groups.data()) : 0;
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<uint32_t>(got));
  for (int i = 0; i < got; ++i) {
    arr->putDirectIndex(global, static_cast<uint32_t>(i),
                        NewNumber(vm, static_cast<int32_t>(groups[static_cast<size_t>(i)])));
  }
  return JSValue::encode(arr);
}

EncodedJSValue js_rawDebug(JSGlobalObject* global, JSC::CallFrame* frame) {
  if (frame->argumentCount() > 0) StderrWrite(ToUtf8(global, frame->argument(0)));
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_uvErrName(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t code = static_cast<int32_t>(frame->argument(0).toNumber(global));
  return JSValue::encode(NewString(global->vm(), uv_err_name(code)));
}

// --- stdout/stderr/stdin --------------------------------------------------

// Synchronous write(2) for stdout/stderr. On POSIX, Node's stdout/stderr to
// pipes, files, and TTYs are synchronous, so we bypass libuv entirely. The
// earlier uv_stream design was fatal: uv_tty_init(fd, readable=1) registered
// fd 1/2 for EPOLLIN — an active, ref'd handle that never fires on stdout, so
// uv_loop_alive() stayed true forever and uv_run(UV_RUN_ONCE) blocked in
// epoll_wait for the life of the process. (Regular-file fds additionally
// cannot be registered with epoll, and async uv_write can drop output when
// the loop exits first.)
void StdWrite(JSGlobalObject* global, JSC::CallFrame* frame, int fd) {
  std::string text = ToUtf8(global, frame->argument(0));
  const char* p = text.data();
  size_t remaining = text.size();
  while (remaining > 0) {
    ssize_t n = ::write(fd, p, remaining);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    p += n;
    remaining -= static_cast<size_t>(n);
  }
}

EncodedJSValue js_stdoutWrite(JSGlobalObject* global, JSC::CallFrame* frame) {
  StdWrite(global, frame, 1);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_stderrWrite(JSGlobalObject* global, JSC::CallFrame* frame) {
  StdWrite(global, frame, 2);
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_stdinIsTTY(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(JSC::jsBoolean(uv_guess_handle(0) == UV_TTY));
}
EncodedJSValue js_stdoutIsTTY(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(JSC::jsBoolean(uv_guess_handle(1) == UV_TTY));
}
EncodedJSValue js_stderrIsTTY(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(JSC::jsBoolean(uv_guess_handle(2) == UV_TTY));
}

EncodedJSValue js_hrtime(JSGlobalObject* global, JSC::CallFrame*) {
  // [seconds, nanoseconds] as a real JSArray (lib/process.js destructures).
  VM& vm = global->vm();
  uint64_t ns = uv_hrtime();
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 2);
  arr->putDirectIndex(global, 0,
                      NewNumber(vm, static_cast<double>(ns / 1000000000ULL)));
  arr->putDirectIndex(global, 1,
                      NewNumber(vm, static_cast<double>(ns % 1000000000ULL)));
  return JSValue::encode(arr);
}

EncodedJSValue js_memoryUsage(JSGlobalObject* global, JSC::CallFrame*) {
  VM& vm = global->vm();
  struct rusage ru;
  getrusage(RUSAGE_SELF, &ru);
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, obj, "rss",
              NewNumber(vm, static_cast<double>(ru.ru_maxrss) * 1024.0));
  SetProperty(global, obj, "heapTotal", NewNumber(vm, 0));
  SetProperty(global, obj, "heapUsed", NewNumber(vm, 0));
  SetProperty(global, obj, "external", NewNumber(vm, 0));
  SetProperty(global, obj, "arrayBuffers", NewNumber(vm, 0));
  return JSValue::encode(obj);
}

EncodedJSValue js_setTickCallback(JSGlobalObject* global, JSC::CallFrame* frame) {
  // lib/process.js passes the JS function that drains its tick queue; the
  // engine loop invokes DrainTicks each turn, which calls it.
  SetTickCallbackFn(global->vm(), frame->argument(0));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_requestTick(JSGlobalObject* global, JSC::CallFrame*) {
  // Wake the loop out of uv__io_poll so the nextTick checkpoint runs
  // promptly (lib/process.js requestTick).
  KickTick();
  return JSValue::encode(jsUndefined());
}

EncodedJSValue ProvideProcess(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };

  add("argv", js_argv);
  add("argv0", js_argv0);
  add("execArgv", js_execArgv);
  add("execPath", js_execPath);
  add("platform", js_platform);
  add("arch", js_arch);
  add("pid", js_pid);
  add("ppid", js_ppid);
  add("getTitle", js_getTitle);
  add("setTitle", js_setTitle);
  add("env", js_env);
  add("setEnv", js_setEnv);
  add("deleteEnv", js_deleteEnv);
  add("cwd", js_cwd);
  add("chdir", js_chdir);
  add("exit", js_exit);
  add("abort", js_abort);
  add("stdoutWrite", js_stdoutWrite);
  add("stderrWrite", js_stderrWrite);
  add("stdinIsTTY", js_stdinIsTTY);
  add("stdoutIsTTY", js_stdoutIsTTY);
  add("stderrIsTTY", js_stderrIsTTY);
  add("hrtime", js_hrtime);
  add("memoryUsage", js_memoryUsage);
  add("setTickCallback", js_setTickCallback);
  add("requestTick", js_requestTick);
  add("umask", js_umask);
  add("kill", js_kill);
  add("getuid", js_getuid);
  add("getgid", js_getgid);
  add("geteuid", js_geteuid);
  add("getegid", js_getegid);
  add("getgroups", js_getgroups);
  add("rawDebug", js_rawDebug);
  add("uvErrName", js_uvErrName);
  add("uvVersion", js_uvVersion);
  add("dlopen", js_dlopen);

  // versions object (spread into process.versions by lib/process.js)
  JSObject* versions = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, versions, "node",
              NewString(vm, process_args().node_version));
  // test/common/index.js derives hasCrypto from process.versions.openssl.
  // Cork links the system OpenSSL 3 (see CMakeLists: -lcrypto).
  SetProperty(global, versions, "openssl", NewString(vm, OPENSSL_VERSION_STR));
  SetProperty(global, versions, "cork", NewString(vm, "0.1.0"));
  SetProperty(global, versions, "uv", NewString(vm, uv_version_string()));
  SetProperty(global, versions, "napi", NewString(vm, "8"));
  SetProperty(global, versions, "modules", NewString(vm, "127"));
  SetProperty(global, binding, "versions", versions);

  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kProcessRegistrar("process", ProvideProcess);

// Synchronous write(2) to fd 2: fatal-exception printing; safe post-loop.
void StderrWrite(const std::string& text) {
  if (text.empty()) return;
  const char* p = text.data();
  size_t remaining = text.size();
  while (remaining > 0) {
    ssize_t n = ::write(2, p, remaining);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    p += n;
    remaining -= static_cast<size_t>(n);
  }
}

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC