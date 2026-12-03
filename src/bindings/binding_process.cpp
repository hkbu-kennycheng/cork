// Cork — internalBinding('process'). See lib/process.js for the JS contract.
// Modern WebKit API: JSGlobalObject* + CallFrame* (no ExecState).
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif
#include "napi/napi_jsc.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <openssl/crypto.h>  // OPENSSL_VERSION_STR for process.versions.openssl

#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/CodeBlock.h>
#include <JavaScriptCore/JSDateMath.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/ScriptExecutable.h>
#include <JavaScriptCore/SourceCode.h>
#include <JavaScriptCore/SourceProvider.h>
#include <JavaScriptCore/StackVisitor.h>
#include <JavaScriptCore/Options.h>
#include <JavaScriptCore/VM.h>
#include <wtf/TimeZone.h>

#include <ctime>
#include <pwd.h>
#include <sys/resource.h>
#include <unistd.h>

#include <grp.h>
#include <map>
#include <string>
#include <unordered_map>
#include <vector>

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
  if (key == "TZ") {
    tzset();
    WTF::timeZoneDidChange();
    global->vm().dateCache.clearForTimeZoneChange();
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_deleteEnv(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string key = ToUtf8(global, frame->argument(0));
  unsetenv(key.c_str());
  if (key == "TZ") {
    tzset();
    WTF::timeZoneDidChange();
    global->vm().dateCache.clearForTimeZoneChange();
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_cwd(JSGlobalObject* global, JSC::CallFrame*) {
  char buf[4096];
  if (!getcwd(buf, sizeof(buf))) return JSValue::encode(jsUndefined());
  return JSValue::encode(NewString(global->vm(), buf));
}
EncodedJSValue js_chdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  char old_buf[4096];
  std::string old_cwd = getcwd(old_buf, sizeof(old_buf)) ? old_buf : "";
  std::string dir = ToUtf8(global, frame->argument(0));
  if (chdir(dir.c_str()) != 0) {
    int err_no = uv_translate_sys_error(errno);
    VM& vm = global->vm();
    const char* code = uv_err_name(err_no);
    std::string msg = std::string(code) + ": " + uv_strerror(err_no) +
                      ", chdir '" + old_cwd + "' -> '" + dir + "'";
    JSC::JSObject* e = JSC::createError(
        global,
        WTF::String::fromUTF8(std::span<const char>(msg.data(), msg.size())));
    SetProperty(global, e, "code", NewString(vm, code));
    SetProperty(global, e, "errno", NewNumber(vm, err_no));
    SetProperty(global, e, "syscall", NewString(vm, "chdir"));
    SetProperty(global, e, "path", NewString(vm, old_cwd));
    SetProperty(global, e, "dest", NewString(vm, dir));
    Throw(global, e);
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
  if (!cork::bindings::IsMainThread()) {
    JSC::VM& vm = global->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSC::JSObject* term = JSC::createError(global, "Worker terminated"_s);
    term->putDirect(vm, JSC::Identifier::fromString(vm, "__corkWorkerExit"_s),
                    JSC::jsBoolean(true),
                    static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
    JSC::throwException(global, scope, term);
    return JSValue::encode(jsUndefined());
  }

  cork::napi_impl::CleanupDefaultEnv();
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
  if (TryWriteWorkerStdio(fd, text.data(), text.size())) return;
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
  uint64_t sec = 0, rem_ns = 0;
#if defined(CORK_ENABLE_RUST)
  cork_rust_proc_hrtime_split(ns, &sec, &rem_ns);
#else
  sec = ns / 1000000000ULL;
  rem_ns = ns % 1000000000ULL;
#endif
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 2);
  arr->putDirectIndex(global, 0,
                      NewNumber(vm, static_cast<double>(sec)));
  arr->putDirectIndex(global, 1,
                      NewNumber(vm, static_cast<double>(rem_ns)));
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

// --- process.cpuUsage / threadCpuUsage (Node node_process_methods.cc) -----

// Converts a timeval to microseconds. x32: timeval::tv_sec is `long` (4 bytes
// on x32, 8 on LP64) — cast through int64_t immediately (no `long` token in
// the code; the `// no-long: allow` marker documents the macro-typed field).
namespace {
inline int64_t TimevalToMicros(const timeval& tv) {
  return static_cast<int64_t>(tv.tv_sec) * 1000000 + tv.tv_usec;  // no-long: allow
}

JSValue CpuUsageObject(JSGlobalObject* global, int64_t user_us, int64_t sys_us) {
  VM& vm = global->vm();
  JSObject* obj = dynamicDowncast<JSObject>(NewPlainObject(global));
  SetProperty(global, obj, "user", NewNumber(vm, static_cast<double>(user_us)));
  SetProperty(global, obj, "system", NewNumber(vm, static_cast<double>(sys_us)));
  return obj;
}

// Reads prevValue.user / prevValue.system as int64 microseconds. The JS layer
// (lib/process.js) validates the object shape first; the native path only
// reads the values.
void ReadPrevCpuUsage(JSGlobalObject* global, JSValue prev, int64_t* user,
                      int64_t* system) {
  VM& vm = global->vm();
  (void)vm;
  JSObject* obj = dynamicDowncast<JSC::JSObject>(prev);
  JSValue uv = obj->getDirect(vm, JSC::Identifier::fromString(vm, "user"_s));
  JSValue sv = obj->getDirect(vm, JSC::Identifier::fromString(vm, "system"_s));
  *user = uv ? static_cast<int64_t>(uv.toNumber(global)) : 0;
  *system = sv ? static_cast<int64_t>(sv.toNumber(global)) : 0;
}
}  // namespace

EncodedJSValue js_cpuUsage(JSGlobalObject* global, JSC::CallFrame* frame) {
  struct rusage ru;
  getrusage(RUSAGE_SELF, &ru);
  int64_t user = 0, system = 0;
  JSValue prev = frame->argument(0);
  int64_t pu = 0, ps = 0;
  bool has_prev = prev.isObject();
  if (has_prev) ReadPrevCpuUsage(global, prev, &pu, &ps);
#if defined(CORK_ENABLE_RUST)
  cork_rust_proc_cpu_usage_delta(
      static_cast<int64_t>(ru.ru_utime.tv_sec), static_cast<int64_t>(ru.ru_utime.tv_usec),
      static_cast<int64_t>(ru.ru_stime.tv_sec), static_cast<int64_t>(ru.ru_stime.tv_usec),
      has_prev ? 1 : 0, pu, ps, &user, &system);
#else
  user = TimevalToMicros(ru.ru_utime);   // no-long: allow (timeval fields)
  system = TimevalToMicros(ru.ru_stime); // no-long: allow
  if (has_prev) {
    user -= pu;
    system -= ps;
  }
#endif
  return JSValue::encode(CpuUsageObject(global, user, system));
}

EncodedJSValue js_threadCpuUsage(JSGlobalObject* global, JSC::CallFrame* frame) {
  // Per-thread CPU time via clock_gettime(CLOCK_THREAD_CPUTIME_ID) — the
  // pthread self-CPU clock (Node uses the same on Linux).
  struct timespec utime{}, stime{};
  // CLOCK_PROCESS_CPUTIME_ID for the process; CLOCK_THREAD_CPUTIME_ID for the
  // calling thread. Node's threadCpuUsage reports the calling thread.
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &utime);
  // No per-thread system-time clock exists on Linux; Node's threadCpuUsage
  // system time is the thread's system time from clock_gettime's... Node uses
  // clock_gettime(CLOCK_THREAD_CPUTIME_ID) for user and 0-offset for system
  // (Linux has no per-thread system clock; Node reports system from
  // getrusage when available — keep system at 0 for the calling thread).
  int64_t user = static_cast<int64_t>(utime.tv_sec) * 1000000 +
                 utime.tv_nsec / 1000;  // no-long: allow (timespec.tv_sec)
  (void)stime;
  JSValue prev = frame->argument(0);
  if (prev.isObject()) {
    int64_t pu = 0, ps = 0;
    ReadPrevCpuUsage(global, prev, &pu, &ps);
    user -= pu;
    (void)ps;
  }
  return JSValue::encode(CpuUsageObject(global, user, 0));
}

// --- process.availableMemory / constrainedMemory (libuv) -------------------

EncodedJSValue js_availableMemory(JSGlobalObject* global, JSC::CallFrame*) {
  // uv_get_available_memory returns 0 when the platform cannot answer.
  uint64_t bytes = uv_get_available_memory();
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(bytes)));
}
EncodedJSValue js_constrainedMemory(JSGlobalObject* global, JSC::CallFrame*) {
  int64_t bytes = static_cast<int64_t>(uv_get_constrained_memory());
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(bytes)));
}

// --- process.getActiveResourcesInfo / _getActiveRequests / _getActiveHandles

EncodedJSValue js_getActiveResourcesInfo(JSGlobalObject* global, JSC::CallFrame*) {
  VM& vm = global->vm();
  std::vector<std::string> types = ActiveResourceTypes();
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<uint32_t>(types.size()));
  for (uint32_t i = 0; i < types.size(); ++i) {
    arr->putDirectIndex(global, i, NewString(vm, types[i]));
  }
  return JSValue::encode(arr);
}

EncodedJSValue js_getActiveRequests(JSGlobalObject* global, JSC::CallFrame*) {
  VM& vm = global->vm();
  // Node returns the request objects (Node's FSReqCallback instances). Cork
  // fs registers a plain JS request object per in-flight async fs request
  // (type 'FSReqCallback', is_handle=false) — the non-handle registry entries.
  std::vector<JSValue> reqs = ActiveRequestObjects(global);
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<uint32_t>(reqs.size()));
  for (uint32_t i = 0; i < reqs.size(); ++i) {
    arr->putDirectIndex(global, i, reqs[i]);
  }
  return JSValue::encode(arr);
}

EncodedJSValue js_getActiveHandles(JSGlobalObject* global, JSC::CallFrame*) {
  VM& vm = global->vm();
  std::vector<JSValue> handles = ActiveHandleObjects(global);
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<uint32_t>(handles.size()));
  for (uint32_t i = 0; i < handles.size(); ++i) {
    arr->putDirectIndex(global, i, handles[i]);
  }
  return JSValue::encode(arr);
}

// --- POSIX credential setters (Node node_process_methods.cc) --------------

// Parses a uid/gid argument: number (must be integer) or string. For a
// string, getpwnam/getgrnam resolve names; numeric strings parse as base-10.
// Returns false + sets *err_msg when the name is unknown (Node's
// ERR_UNKNOWN_CREDENTIAL path is raised JS-side: the native returns -1 with
// the resolution status in *resolved).
namespace {
bool ResolveUid(JSGlobalObject* global, JSC::JSValue value, uid_t* out) {
  if (value.isNumber()) {
    double d = value.toNumber(global);
    if (d != static_cast<double>(static_cast<int32_t>(d))) return false;
    *out = static_cast<uid_t>(static_cast<int32_t>(d));
    return true;
  }
  std::string s = ToUtf8(global, value);
  struct passwd* pw = getpwnam(s.c_str());
  if (pw) {
    *out = pw->pw_uid;
    return true;
  }
  // Numeric string?
#if defined(CORK_ENABLE_RUST)
  uint32_t parsed_id = 0;
  if (cork_rust_proc_parse_cred_int(s.data(), s.size(), &parsed_id) != 0) {
    *out = static_cast<uid_t>(parsed_id);
    return true;
  }
#else
  char* end = nullptr;
  long parsed = strtol(s.c_str(), &end, 10);  // no-long: allow (strtol)
  if (end && *end == '\0' && end != s.c_str()) {
    *out = static_cast<uid_t>(parsed);         // no-long: allow
    return true;
  }
#endif
  return false;
}
bool ResolveGid(JSGlobalObject* global, JSC::JSValue value, gid_t* out) {
  if (value.isNumber()) {
    double d = value.toNumber(global);
    if (d != static_cast<double>(static_cast<int32_t>(d))) return false;
    *out = static_cast<gid_t>(static_cast<int32_t>(d));
    return true;
  }
  std::string s = ToUtf8(global, value);
  struct group* gr = getgrnam(s.c_str());
  if (gr) {
    *out = gr->gr_gid;
    return true;
  }
#if defined(CORK_ENABLE_RUST)
  uint32_t parsed_id = 0;
  if (cork_rust_proc_parse_cred_int(s.data(), s.size(), &parsed_id) != 0) {
    *out = static_cast<gid_t>(parsed_id);
    return true;
  }
#else
  char* end = nullptr;
  long parsed = strtol(s.c_str(), &end, 10);  // no-long: allow (strtol)
  if (end && *end == '\0' && end != s.c_str()) {
    *out = static_cast<gid_t>(parsed);        // no-long: allow
    return true;
  }
#endif
  return false;
}
}  // namespace

// Node's credentials-binding protocol (lib/internal/bootstrap/switches/
// does_own_process_state.js): the native returns 0 on success, 1 when the
// credential (user/group name) cannot be resolved — Node's JS wrapper maps
// that to ERR_UNKNOWN_CREDENTIAL with the EXACT message the tests assert —
// and -errno when the syscall itself fails (JS maps that to a SystemError
// with code/errno/syscall). Throwing natively loses that distinction.
//
// Numbers arrive uint32-validated JS-side (validateId → validateUint32); the
// native truncates via a uint32 cast exactly like Node's Uint32Value().
EncodedJSValue js_setuid(JSGlobalObject* global, JSC::CallFrame* frame) {
  uid_t id = 0;
  JSValue v = frame->argument(0);
  if (v.isNumber()) {
    id = static_cast<uid_t>(static_cast<uint32_t>(v.toNumber(global)));
  } else if (!ResolveUid(global, v, &id)) {
    return JSValue::encode(NewNumber(global->vm(), 1));  // unknown credential
  }
  if (setuid(id) != 0) {
    return JSValue::encode(NewNumber(global->vm(), -errno));
  }
  return JSValue::encode(NewNumber(global->vm(), 0));
}
EncodedJSValue js_setgid(JSGlobalObject* global, JSC::CallFrame* frame) {
  gid_t id = 0;
  JSValue v = frame->argument(0);
  if (v.isNumber()) {
    id = static_cast<gid_t>(static_cast<uint32_t>(v.toNumber(global)));
  } else if (!ResolveGid(global, v, &id)) {
    return JSValue::encode(NewNumber(global->vm(), 1));
  }
  if (setgid(id) != 0) {
    return JSValue::encode(NewNumber(global->vm(), -errno));
  }
  return JSValue::encode(NewNumber(global->vm(), 0));
}
EncodedJSValue js_seteuid(JSGlobalObject* global, JSC::CallFrame* frame) {
  uid_t id = 0;
  JSValue v = frame->argument(0);
  if (v.isNumber()) {
    id = static_cast<uid_t>(static_cast<uint32_t>(v.toNumber(global)));
  } else if (!ResolveUid(global, v, &id)) {
    return JSValue::encode(NewNumber(global->vm(), 1));
  }
  if (seteuid(id) != 0) {
    return JSValue::encode(NewNumber(global->vm(), -errno));
  }
  return JSValue::encode(NewNumber(global->vm(), 0));
}
EncodedJSValue js_setegid(JSGlobalObject* global, JSC::CallFrame* frame) {
  gid_t id = 0;
  JSValue v = frame->argument(0);
  if (v.isNumber()) {
    id = static_cast<gid_t>(static_cast<uint32_t>(v.toNumber(global)));
  } else if (!ResolveGid(global, v, &id)) {
    return JSValue::encode(NewNumber(global->vm(), 1));
  }
  if (setegid(id) != 0) {
    return JSValue::encode(NewNumber(global->vm(), -errno));
  }
  return JSValue::encode(NewNumber(global->vm(), 0));
}
// Node protocol: 0 success; a positive return is the 1-based index of the
// first unresolvable group (JS: groups[result - 1]); -errno = setgroups(2)
// failure.
EncodedJSValue js_setgroups(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSValue groups = frame->argument(0);
  JSObject* arr = dynamicDowncast<JSC::JSObject>(groups);
  if (!arr) {
    return JSValue::encode(NewNumber(global->vm(), -EINVAL));  // defensive
  }
  uint32_t n = arr->getArrayLength();
  if (n > 65536) n = 65536;
  std::vector<gid_t> ids;
  ids.reserve(n);
  for (uint32_t i = 0; i < n; ++i) {
    JSValue item = arr->getDirectIndex(global, i);
    if (!item) item = jsUndefined();
    gid_t g = 0;
    if (item.isNumber()) {
      g = static_cast<gid_t>(static_cast<uint32_t>(item.toNumber(global)));
    } else if (!ResolveGid(global, item, &g)) {
      return JSValue::encode(NewNumber(global->vm(), i + 1));
    }
    ids.push_back(g);
  }
  if (setgroups(ids.size(), ids.data()) != 0) {
    return JSValue::encode(NewNumber(global->vm(), -errno));
  }
  return JSValue::encode(NewNumber(global->vm(), 0));
}
// Node protocol: 0 success, 1 unknown user, 2 unknown group, -errno syscall
// failure. Node passes a string user straight to initgroups(3); a numeric uid
// is resolved to a name via getpwuid.
EncodedJSValue js_initgroups(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string user;
  JSValue user_arg = frame->argument(0);
  if (user_arg.isNumber()) {
    uid_t uid =
        static_cast<uid_t>(static_cast<uint32_t>(user_arg.toNumber(global)));
    struct passwd* pw = getpwuid(uid);
    if (!pw) {
      return JSValue::encode(NewNumber(global->vm(), 1));  // unknown user
    }
    user = pw->pw_name;
  } else {
    user = ToUtf8(global, user_arg);
  }
  JSValue extra_arg = frame->argument(1);
  gid_t extra = 0;
  if (extra_arg.isNumber()) {
    extra =
        static_cast<gid_t>(static_cast<uint32_t>(extra_arg.toNumber(global)));
  } else {
    std::string name = ToUtf8(global, extra_arg);
    struct group* gr = getgrnam(name.c_str());
    if (!gr) {
      return JSValue::encode(NewNumber(global->vm(), 2));  // unknown group
    }
    extra = gr->gr_gid;
  }
  if (initgroups(user.c_str(), extra) != 0) {
    return JSValue::encode(NewNumber(global->vm(), -errno));
  }
  return JSValue::encode(NewNumber(global->vm(), 0));
}

// --- process.kill (validation happens JS-side; this is the raw syscall) ---
// (js_kill already exists above.)

// --- process.execve --------------------------------------------------------
// Builds argv/envp from JS values (the JS layer has already validated types
// and null bytes), calls execve. On failure returns the negative errno; the
// JS layer prints Node's message and exits 1.
EncodedJSValue js_execve(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  JSValue args = frame->argument(1);
  JSValue env = frame->argument(2);

  // Node's binding.execve(execPath, args, env): the process image is
  // execve(path, argv, envp) with argv taken VERBATIM from args (Node
  // passes argv[0] through; test-process-execve asserts process.argv[0] ===
  // execPath, supplied by the caller as args[0]). The `path` argument — NOT
  // args[0] — selects the program to execute.
  std::vector<std::string> argv_storage;
  std::vector<char*> argv;
  if (args.isObject()) {
    JSObject* arr = dynamicDowncast<JSC::JSObject>(args);
    uint32_t n = arr->getArrayLength();
    for (uint32_t i = 0; i < n; ++i) {
      JSValue item = arr->getDirectIndex(global, i);
      argv_storage.push_back(ToUtf8(global, item ? item : jsUndefined()));
    }
  }
  for (std::string& s : argv_storage) argv.push_back(s.data());
  argv.push_back(nullptr);

  // Node's per_thread.js builds envArray = ["KEY=VALUE", ...] in JS (after
  // validating every key/value) and passes it here as the third argument.
  std::vector<std::string> env_storage;
  std::vector<char*> envp;
  if (env.isObject()) {
    JSObject* arr = dynamicDowncast<JSC::JSObject>(env);
    if (arr) {
      uint32_t n = arr->getArrayLength();
      for (uint32_t i = 0; i < n; ++i) {
        JSValue item = arr->getDirectIndex(global, i);
        env_storage.push_back(ToUtf8(global, item ? item : jsUndefined()));
      }
    }
  }
  for (std::string& s : env_storage) envp.push_back(s.data());
  envp.push_back(nullptr);

  // The program path is the `execPath` argument (Node's
  // ExecuteProcess(env, execPath, args)); argv[0] is supplied by the caller.
  int rc = execve(path.c_str(), argv.data(), envp.data());
  return JSValue::encode(NewNumber(global->vm(), rc == 0 ? 0 : -errno));
}

// --- active-resource registry (JS-callable: lib/timers.js, lib/net.js) ----
EncodedJSValue js_registerActiveResource(JSGlobalObject* global,
                                         JSC::CallFrame* frame) {
  JSValue obj = frame->argument(0);
  std::string type = ToUtf8(global, frame->argument(1));
  bool is_handle = frame->argument(2).toBoolean(global);
  int64_t id = RegisterActiveResource(global, obj, type.c_str(), is_handle);
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(id)));
}
EncodedJSValue js_unregisterActiveResource(JSGlobalObject* global,
                                           JSC::CallFrame* frame) {
  int64_t id = static_cast<int64_t>(frame->argument(0).toNumber(global));
  UnregisterActiveResource(id);
  return JSValue::encode(jsUndefined());
}

// --- process.getLoadAverage (libuv) ----------------------------------------
EncodedJSValue js_getLoadAverage(JSGlobalObject* global, JSC::CallFrame* frame) {
  double loadavg[3] = {0, 0, 0};
  // libuv's uv_loadavg is void on Linux (getloadavg(2) always succeeds;
  // see binding_os.cpp).
  uv_loadavg(loadavg);
  VM& vm = global->vm();
  JSC::JSArray* a = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 3);
  a->putDirectIndex(global, 0, NewNumber(vm, loadavg[0]));
  a->putDirectIndex(global, 1, NewNumber(vm, loadavg[1]));
  a->putDirectIndex(global, 2, NewNumber(vm, loadavg[2]));
  (void)frame;
  return JSValue::encode(a);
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

EncodedJSValue js_getErrorSourcePosition(JSGlobalObject* global,
                                         JSC::CallFrame* frame) {
  VM& vm = global->vm();
  std::string out_source;
  unsigned out_line = 0;
  unsigned out_col = 0;
  std::string out_url;
  bool found = false;
  JSC::StackVisitor::visit(
      frame, vm, [&](JSC::StackVisitor& visitor) -> WTF::IterationStatus {
        JSC::CodeBlock* cb = visitor->codeBlock();
        if (!cb) return WTF::IterationStatus::Continue;
        auto utf8_url = visitor->sourceURL().utf8();
        std::string url(utf8_url.span().data(), utf8_url.span().size());
        if (url == "<bootstrap>" || url.rfind("node:", 0) == 0) {
          return WTF::IterationStatus::Continue;
        }
        JSC::LineColumn lc = visitor->computeLineAndColumn();
        if (lc.line == 0) return WTF::IterationStatus::Continue;
        WTF::StringView sv = cb->source().provider()->source();
        auto src_utf8 = sv.utf8();
        out_source.assign(src_utf8.span().data(), src_utf8.span().size());
        out_line = lc.line;
        out_col = lc.column;
        out_url = std::move(url);
        found = true;
        return WTF::IterationStatus::Done;
      });
  if (!found) return JSValue::encode(jsUndefined());
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, obj, "source", NewString(vm, out_source));
  SetProperty(global, obj, "line", NewNumber(vm, static_cast<double>(out_line)));
  SetProperty(global, obj, "column", NewNumber(vm, static_cast<double>(out_col)));
  SetProperty(global, obj, "url", NewString(vm, out_url));
  return JSValue::encode(obj);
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
  add("cpuUsage", js_cpuUsage);
  add("threadCpuUsage", js_threadCpuUsage);
  add("availableMemory", js_availableMemory);
  add("constrainedMemory", js_constrainedMemory);
  add("getActiveResourcesInfo", js_getActiveResourcesInfo);
  add("getActiveRequests", js_getActiveRequests);
  add("getActiveHandles", js_getActiveHandles);
  add("setuid", js_setuid);
  add("setgid", js_setgid);
  add("seteuid", js_seteuid);
  add("setegid", js_setegid);
  add("setgroups", js_setgroups);
  add("initgroups", js_initgroups);
  add("execve", js_execve);
  add("getLoadAverage", js_getLoadAverage);
  add("registerActiveResource", js_registerActiveResource);
  add("unregisterActiveResource", js_unregisterActiveResource);
  add("getErrorSourcePosition", js_getErrorSourcePosition);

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

  // Dual-mode JSC execution metadata (x86_64 JIT vs x32/host CLoop)
  bool jsc_jit_active = false;
  const char* jsc_exec_mode = "cloop";
#if defined(CORK_JSC_JIT) && CORK_JSC_JIT
  if (JSC::Options::useJIT()) {
    jsc_jit_active = true;
#if defined(CORK_JSC_FTL_JIT) && CORK_JSC_FTL_JIT
    jsc_exec_mode = "jit-ftl";
#elif defined(CORK_JSC_DFG_JIT) && CORK_JSC_DFG_JIT
    jsc_exec_mode = "jit-dfg";
#else
    jsc_exec_mode = "jit-baseline";
#endif
  } else {
    jsc_exec_mode = "jitless";
  }
#endif
  SetProperty(global, binding, "jscJit", JSC::jsBoolean(jsc_jit_active));
  SetProperty(global, binding, "jscExecutionMode", NewString(vm, jsc_exec_mode));

  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kProcessRegistrar("process", ProvideProcess);

// Synchronous write(2) to fd 2: fatal-exception printing; safe post-loop.
void StderrWrite(const std::string& text) {
  if (text.empty()) return;
  if (TryWriteWorkerStdio(2, text.data(), text.size())) return;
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