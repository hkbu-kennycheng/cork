// Cork — internalBinding('process'). See lib/process.js for the JS contract.
// Modern WebKit API: JSGlobalObject* + CallFrame* (no ExecState).
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/VM.h>

#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include <sys/resource.h>
#include <unistd.h>

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::JSFunction;
using JSC::JSGlobalObject;
using JSC::JSObject;
using JSC::JSValue;
using JSC::VM;

JSValue StringArray(JSGlobalObject* global,
                    const std::vector<std::string>& items) {
  VM& vm = global->vm();
  JSObject* arr = JSC::dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  for (uint32_t i = 0; i < items.size(); ++i) {
    arr->putIndexProperty(global, i, NewString(vm, items[i]));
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
  // x32 ABI reports 'x64' (matches Node's x32 builds).
#if defined(__x86_64__)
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
  uv_get_process_title(buf, &len);
  return JSValue::encode(NewString(global->vm(), buf));
}
EncodedJSValue js_setTitle(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string title = ToUtf8(global, frame->argument(0));
  uv_set_process_title(title.c_str());
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_env(JSGlobalObject* global, JSC::CallFrame*) {
  VM& vm = global->vm();
  JSObject* obj = JSC::dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  extern char** environ;
  for (char** it = environ; *it; ++it) {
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
    throwException(global, NewSystemError(global, -ENOENT, "chdir", dir));
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_exit(JSGlobalObject* global, JSC::CallFrame* frame) {
  // process.exit(code): records the requested code and stops the libuv loop;
  // the bootstrap exits with cork::bindings::RequestedExitCode() after
  // uv_run() returns.
  SetRequestedExitCode(static_cast<int>(frame->argument(0).toNumber(global)));
  if (event_loop()) uv_stop(event_loop());
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_abort(JSGlobalObject* global, JSC::CallFrame*) {
  (void)global;
  abort();
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_uvVersion(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(NewString(global->vm(), uv_version_string()));
}

// --- stdout/stderr/stdin --------------------------------------------------

uv_stream_t* std_stream(int fd) {
  static uv_tty_t tty_out;
  static uv_tty_t tty_err;
  static bool inited[3] = {false, false, false};
  uv_loop_t* loop = event_loop();
  if (!loop) return nullptr;
  uv_tty_t* tty = nullptr;
  if (fd == 1) tty = &tty_out;
  else if (fd == 2) tty = &tty_err;
  else return nullptr;
  if (!inited[fd]) {
    uv_tty_init(loop, tty, fd, 1);
    inited[fd] = true;
  }
  return reinterpret_cast<uv_stream_t*>(tty);
}

void StdWrite(JSGlobalObject* global, JSC::CallFrame* frame, int fd) {
  std::string text = ToUtf8(global, frame->argument(0));
  uv_stream_t* stream = std_stream(fd);
  if (!stream) return;
  // Copy into a heap buffer owned by the write request (freed on completion).
  char* data = new char[text.size() ? text.size() : 1];
  memcpy(data, text.data(), text.size());
  auto* req = new uv_write_t;
  req->data = data;
  uv_buf_t buf = uv_buf_init(data, static_cast<unsigned int>(text.size()));
  int rc = uv_write(
      req, stream, &buf, 1,
      +[](uv_write_t* r, int status) {
        (void)status;
        delete[] static_cast<char*>(r->data);
        delete r;
      });
  if (rc != 0) {
    delete[] data;
    delete req;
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
  return JSValue::encode(jsBoolean(uv_guess_handle(0) == UV_TTY));
}
EncodedJSValue js_stdoutIsTTY(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(jsBoolean(uv_guess_handle(1) == UV_TTY));
}
EncodedJSValue js_stderrIsTTY(JSGlobalObject* global, JSC::CallFrame*) {
  return JSValue::encode(jsBoolean(uv_guess_handle(2) == UV_TTY));
}

EncodedJSValue js_hrtime(JSGlobalObject* global, JSC::CallFrame*) {
  // [seconds, nanoseconds] (lib/process.js destructures the pair).
  VM& vm = global->vm();
  uint64_t ns = uv_hrtime();
  JSObject* arr = JSC::dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  arr->putIndexProperty(global, 0,
                        NewNumber(vm, static_cast<double>(ns / 1000000000ULL)));
  arr->putIndexProperty(global, 1,
                        NewNumber(vm, static_cast<double>(ns % 1000000000ULL)));
  return JSValue::encode(arr);
}

EncodedJSValue js_memoryUsage(JSGlobalObject* global, JSC::CallFrame*) {
  VM& vm = global->vm();
  struct rusage ru;
  getrusage(RUSAGE_SELF, &ru);
  JSObject* obj = JSC::dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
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

JSValueRef ProvideProcess(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding = JSC::dynamicDowncast<JSC::JSObject>(NewPlainObject(global));

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, prop, fn));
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
  add("uvVersion", js_uvVersion);

  // versions object (spread into process.versions by lib/process.js)
  JSObject* versions = JSC::dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, versions, "node",
              NewString(vm, process_args().node_version));
  SetProperty(global, versions, "cork", NewString(vm, "0.1.0"));
  SetProperty(global, versions, "uv", NewString(vm, uv_version_string()));
  SetProperty(global, binding, "versions", versions);

  return JSValue::encode(binding);
}

const BindingRegistrar kProcessRegistrar("process", ProvideProcess);

}  // namespace
}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC