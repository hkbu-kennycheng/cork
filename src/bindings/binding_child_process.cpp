// Cork — internalBinding('child_process'). See lib/child_process.js for the
// JS contract:
//
//   spawn(file, args, options, onexit, ondata) -> pid (negative uv errno on
//     spawn failure)
//   spawnSync(file, args, options) -> {pid, output, status, signal, error?}
//   write(pid, string) -> 1 when queued, negative uv errno on failure
//   kill(pid, signum) -> 0 on success, negative uv errno on failure
//   killSync(pid, signum) -> 0 / negative errno (raw kill(2), for the fork
//     fast path used by spawnSync's detached kill)
//   ref(pid) / unref(pid)
//   errnoName(code) -> 'ENOENT' ... (uv_err_name)
//
// spawnSync uses a raw fork/execv + poll loop (fully synchronous, no uv
// handles — the loop is not running during a synchronous spawn). An
// O_CLOEXEC status pipe reports exec errno from the child so ENOENT on the
// executable is observable as `error.code === 'ENOENT'` like Node.
//
// spawn is libuv-backed: the child's stdio pipes are uv_pipe_t streams; uv
// callbacks only buffer data and flag state (no JSC on the uv stack).
// DrainProcesses (called from the engine's loop tick hook with the JSC lock
// held) is the sole entry point that invokes the JS onexit/ondata callbacks.
//
// options (built by lib/child_process.js):
//   cwd: string ('' = inherit)
//   env: array of "KEY=VALUE" strings (empty = inherit)
//   stdio: array of 'pipe'|'inherit'|'ignore'|'fd:<n>' (normalized on the
//     JS side; a bare string applies to all three)
//   detached: boolean
//   uid/gid: int32 >= 0 to apply in the child
//   timeout/maxBuffer/killSignal/input: spawnSync only
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/Identifier.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/VM.h>

#include <cerrno>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <string>
#include <unordered_map>
#include <vector>

#include <fcntl.h>
#include <poll.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::Identifier;
using JSC::JSFunction;
using JSC::JSGlobalObject;
using JSC::JSObject;
using JSC::JSValue;
using JSC::jsNull;

using JSC::jsUndefined;
using JSC::VM;

// ---------------------------------------------------------------------------
// Option helpers
// ---------------------------------------------------------------------------

std::string OptString(JSGlobalObject* global, JSObject* opts, const char* key) {
  JSValue v = opts->get(
      global, Identifier::fromString(global->vm(), WTF::String::fromUTF8(key)));
  if (v.isUndefined() || v.isNull()) return {};
  return ToUtf8(global, v);
}

int64_t OptInt(JSGlobalObject* global, JSObject* opts, const char* key,
                int64_t fallback) {
  JSValue v = opts->get(
      global, Identifier::fromString(global->vm(), WTF::String::fromUTF8(key)));
  if (v.isUndefined() || v.isNull()) return fallback;
  return static_cast<int64_t>(v.toNumber(global));
}

std::vector<std::string> ToStringArray(JSGlobalObject* global, JSValue value) {
  std::vector<std::string> out;
  if (!value.isObject()) return out;
  JSObject* obj = dynamicDowncast<JSObject>(value);
  if (!obj) return out;
  const uint32_t length = obj->getArrayLength();
  out.reserve(length);
  for (uint32_t i = 0; i < length; ++i)
    out.push_back(ToUtf8(global, obj->getIndex(global, i)));
  return out;
}

// Normalized stdio slot: 0=pipe 1=inherit 2=ignore 3=fd:<n> 4=ipc
struct StdioSlot {
  int kind = 0;  // 0 pipe, 1 inherit, 2 ignore, 3 fd, 4 ipc
  int fd = -1;
};

StdioSlot ParseStdioSlot(JSGlobalObject* global, JSValue v) {
  StdioSlot s;
  if (!v) return s;
  if (v.isNumber()) {
    s.kind = 3;
    s.fd = static_cast<int>(v.toNumber(global));
  } else if (v.isString()) {
    std::string m = ToUtf8(global, v);
#if defined(CORK_ENABLE_RUST)
    CorkRustStdioSlot rs = cork_rust_cp_parse_stdio_str(m.data(), m.size());
    s.kind = rs.kind;
    s.fd = rs.fd;
#else
    if (m == "inherit") s.kind = 1;
    else if (m == "ignore") s.kind = 2;
    else if (m == "ipc") s.kind = 4;
    else if (m.rfind("fd:", 0) == 0) { s.kind = 3; s.fd = std::atoi(m.c_str() + 3); }
    else s.kind = 0;
#endif
  }
  return s;
}

void ParseStdio(JSGlobalObject* global, JSObject* opts, StdioSlot out[3]) {
  JSValue v = opts->get(global, Identifier::fromString(global->vm(), "stdio"_s));
  if (v.isString() || v.isNumber()) {
    StdioSlot s = ParseStdioSlot(global, v);
    out[0] = out[1] = out[2] = s;
  } else if (v.isObject()) {
    JSObject* arr = dynamicDowncast<JSObject>(v);
    if (arr) {
      const uint32_t len = arr->getArrayLength();
      for (uint32_t i = 0; i < 3 && i < len; ++i)
        out[i] = ParseStdioSlot(global, arr->getIndex(global, i));
    }
  }
}

void ParseStdioList(JSGlobalObject* global, JSObject* opts,
                    std::vector<StdioSlot>* out) {
  out->assign(3, StdioSlot{0, -1});
  JSValue v = opts->get(global, Identifier::fromString(global->vm(), "stdio"_s));
  if (v.isString() || v.isNumber()) {
    StdioSlot s = ParseStdioSlot(global, v);
    (*out)[0] = (*out)[1] = (*out)[2] = s;
  } else if (v.isObject()) {
    JSObject* arr = dynamicDowncast<JSObject>(v);
    if (arr) {
      uint32_t len = arr->getArrayLength();
      if (len > 64) len = 64;
      if (len > 3) out->resize(len, StdioSlot{2, -1});
      for (uint32_t i = 0; i < len; ++i)
        (*out)[i] = ParseStdioSlot(global, arr->getIndex(global, i));
    }
  }
}

std::vector<std::string> ToStringArray(JSGlobalObject* global, JSValue value);

// Returns true when the absolute deadline (uv_hrtime-based) has passed.
inline bool DeadlinePassed(int64_t deadline_ns) {
  return deadline_ns > 0 && static_cast<int64_t>(uv_hrtime()) >= deadline_ns;
}

int SignalNumber(const std::string& name) {
#if defined(CORK_ENABLE_RUST)
  return cork_rust_cp_signal_number(name.data(), name.size());
#else
  if (name.empty()) return SIGTERM;
  static const struct { const char* n; int s; } table[] = {
      {"SIGHUP", SIGHUP},   {"SIGINT", SIGINT},     {"SIGQUIT", SIGQUIT},
      {"SIGILL", SIGILL},   {"SIGABRT", SIGABRT},   {"SIGFPE", SIGFPE},
      {"SIGKILL", SIGKILL}, {"SIGSEGV", SIGSEGV},   {"SIGPIPE", SIGPIPE},
      {"SIGALRM", SIGALRM}, {"SIGTERM", SIGTERM},   {"SIGUSR1", SIGUSR1},
      {"SIGUSR2", SIGUSR2}, {"SIGCHLD", SIGCHLD},   {"SIGCONT", SIGCONT},
      {"SIGSTOP", SIGSTOP}, {"SIGTSTP", SIGTSTP},   {"SIGTTIN", SIGTTIN},
      {"SIGTTOU", SIGTTOU}, {"SIGXCPU", SIGXCPU},   {"SIGXFSZ", SIGXFSZ},
      {"SIGVTALRM", SIGVTALRM}, {"SIGPROF", SIGPROF}, {"SIGWINCH", SIGWINCH},
      {"SIGSYS", SIGSYS},
  };
  for (const auto& e : table)
    if (name == e.n) return e.s;
  return SIGTERM;
#endif
}

const char* SignalName(int sig) {
#if defined(CORK_ENABLE_RUST)
  return cork_rust_cp_signal_name(sig);
#else
  switch (sig) {
    case SIGHUP: return "SIGHUP";
    case SIGINT: return "SIGINT";
    case SIGQUIT: return "SIGQUIT";
    case SIGILL: return "SIGILL";
    case SIGABRT: return "SIGABRT";
    case SIGFPE: return "SIGFPE";
    case SIGKILL: return "SIGKILL";
    case SIGSEGV: return "SIGSEGV";
    case SIGPIPE: return "SIGPIPE";
    case SIGALRM: return "SIGALRM";
    case SIGTERM: return "SIGTERM";
    case SIGUSR1: return "SIGUSR1";
    case SIGUSR2: return "SIGUSR2";
    case SIGCHLD: return "SIGCHLD";
    case SIGCONT: return "SIGCONT";
    case SIGSTOP: return "SIGSTOP";
    case SIGTSTP: return "SIGTSTP";
    case SIGTTIN: return "SIGTTIN";
    case SIGTTOU: return "SIGTTOU";
    case SIGXCPU: return "SIGXCPU";
    case SIGXFSZ: return "SIGXFSZ";
    case SIGVTALRM: return "SIGVTALRM";
    case SIGPROF: return "SIGPROF";
    case SIGWINCH: return "SIGWINCH";
    case SIGSYS: return "SYS";
    default: return nullptr;
  }
#endif
}

// ---------------------------------------------------------------------------
// spawnSync — synchronous fork/execv + poll loop.
// ---------------------------------------------------------------------------

struct SyncResult {
  pid_t pid = -1;
  bool ok = false;          // fork succeeded
  int spawn_errno = 0;      // > 0: posix errno (fork/pipe/setup)
  int exec_errno = 0;       // > 0: child's execv errno (via status pipe)
  std::string out, err;     // raw bytes
  bool out_overflow = false, err_overflow = false;
  bool timed_out = false;
  int kill_signal = SIGTERM;
  int exit_status = -1;     // WEXITSTATUS
  int exit_signal = 0;      // WIFSIGNALED signal number
};

int ReadInto(int fd, std::string& sink, size_t max_buffer, bool& overflow) {
  char buf[8192];
  ssize_t n = read(fd, buf, sizeof(buf));
  if (n > 0) {
    if (sink.size() + static_cast<size_t>(n) > max_buffer) {
      overflow = true;
      size_t room = max_buffer > sink.size() ? max_buffer - sink.size() : 0;
      if (room > 0) sink.append(buf, room);
      return 0;
    }
    sink.append(buf, static_cast<size_t>(n));
    return 0;
  }
  if (n == 0) return 1;  // EOF
  if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
  return -1;
}

void ExecWithEnvp(const char* file, char* const argv[], char* const envp[],
                  const std::vector<std::string>& env) {
  if (!file || file[0] == '\0') {
    errno = ENOENT;
    return;
  }
  if (std::strchr(file, '/') != nullptr) {
    execve(file, argv, envp);
    return;
  }
  bool has_path = false;
  std::string path_val;
  for (const auto& entry : env) {
    if (entry.rfind("PATH=", 0) == 0) {
      has_path = true;
      path_val = entry.substr(5);
      break;
    }
  }
  if (!has_path) path_val = "/bin:/usr/bin";
  int last_err = ENOENT;
  size_t start = 0;
  while (start <= path_val.size()) {
    size_t colon = path_val.find(':', start);
    if (colon == std::string::npos) colon = path_val.size();
    std::string dir = path_val.substr(start, colon - start);
    std::string full = (dir.empty() ? "." : dir) + "/" + file;
    execve(full.c_str(), argv, envp);
    if (errno == EACCES) last_err = EACCES;
    else if (errno != ENOENT && errno != ENOTDIR) return;
    if (colon == path_val.size()) break;
    start = colon + 1;
  }
  errno = last_err;
}

SyncResult DoSpawnSync(const std::string& file,
                       const std::vector<std::string>& args,
                       const std::vector<std::string>& env,
                       bool inherit_env,
                       const std::string& cwd, const std::string& input,
                       const StdioSlot stdio[3], int64_t timeout_ms,
                       size_t max_buffer, int kill_signal, int64_t uid,
                       int64_t gid) {
  SyncResult r;
  r.kill_signal = kill_signal;

  // Status pipe: child writes a 4-byte int (0 on success, exec errno on
  // failure) just before execv. O_CLOEXEC so exec closes the child's end.
  int status_pipe[2] = {-1, -1};
  if (pipe2(status_pipe, O_CLOEXEC) != 0) {
    r.spawn_errno = errno;
    return r;
  }

  int in_pipe[2] = {-1, -1}, out_pipe[2] = {-1, -1}, err_pipe[2] = {-1, -1};
  auto make_pipe = [](int fds[2]) -> bool {
    if (pipe2(fds, O_CLOEXEC) != 0) return false;
    fcntl(fds[0], F_SETFL, O_NONBLOCK);
    fcntl(fds[1], F_SETFL, O_NONBLOCK);
    return true;
  };
  const bool pipe_in = stdio[0].kind == 0;
  const bool pipe_out = stdio[1].kind == 0;
  const bool pipe_err = stdio[2].kind == 0;
  bool pipes_ok = true;
  if (pipe_in) pipes_ok &= make_pipe(in_pipe);
  if (pipe_out) pipes_ok &= make_pipe(out_pipe);
  if (pipe_err) pipes_ok &= make_pipe(err_pipe);
  if (!pipes_ok) {
    r.spawn_errno = errno;
    if (pipe_in) { close(in_pipe[0]); close(in_pipe[1]); }
    if (pipe_out) { close(out_pipe[0]); close(out_pipe[1]); }
    if (pipe_err) { close(err_pipe[0]); close(err_pipe[1]); }
    close(status_pipe[0]); close(status_pipe[1]);
    return r;
  }

  pid_t pid = fork();
  if (pid < 0) {
    r.spawn_errno = errno;
    if (pipe_in) { close(in_pipe[0]); close(in_pipe[1]); }
    if (pipe_out) { close(out_pipe[0]); close(out_pipe[1]); }
    if (pipe_err) { close(err_pipe[0]); close(err_pipe[1]); }
    close(status_pipe[0]); close(status_pipe[1]);
    return r;
  }
  r.ok = true;
  r.pid = pid;
  if (pid == 0) {
    // Child. Redirect stdio per slot kind, then exec.
    auto redirect = [&](int idx, const StdioSlot& s) {
      switch (s.kind) {
        case 0: {  // pipe
          int src = idx == 0 ? in_pipe[0] : (idx == 1 ? out_pipe[1] : err_pipe[1]);
          if (src >= 0) dup2(src, idx);
          break;
        }
        case 1:  // inherit: keep fd idx
          break;
        case 2: {  // ignore
          int devnull = open("/dev/null", idx == 0 ? O_RDONLY : O_WRONLY);
          if (devnull >= 0) { dup2(devnull, idx); close(devnull); }
          break;
        }
        case 3:  // fd:<n>
          if (s.fd >= 0) dup2(s.fd, idx);
          break;
      }
    };
    redirect(0, stdio[0]);
    redirect(1, stdio[1]);
    redirect(2, stdio[2]);

    // Close inherited pipe ends (they're O_CLOEXEC so exec'd programs won't
    // see them, but this process must not keep them open across exec).
    if (pipe_in) { close(in_pipe[0]); close(in_pipe[1]); }
    if (pipe_out) { close(out_pipe[0]); close(out_pipe[1]); }
    if (pipe_err) { close(err_pipe[0]); close(err_pipe[1]); }

    if (!cwd.empty() && chdir(cwd.c_str()) != 0) {
      int e = errno;
      write(status_pipe[1], &e, sizeof(e));
      _exit(127);
    }
    if (gid >= 0 && setgid(static_cast<gid_t>(gid)) != 0) {
      int e = errno;
      write(status_pipe[1], &e, sizeof(e));
      _exit(127);
    }
    if (uid >= 0 && setuid(static_cast<uid_t>(uid)) != 0) {
      int e = errno;
      write(status_pipe[1], &e, sizeof(e));
      _exit(127);
    }

    std::vector<std::string> argv_storage;
    argv_storage.reserve(args.size() + 1);
    argv_storage.push_back(file);
    for (const auto& a : args) argv_storage.push_back(a);
    std::vector<char*> argv;
    argv.reserve(argv_storage.size() + 1);
    for (auto& s : argv_storage) argv.push_back(const_cast<char*>(s.c_str()));
    argv.push_back(nullptr);

    std::vector<std::string> env_storage;
    std::vector<char*> envp;
    if (!inherit_env) {
      env_storage = env;
      envp.reserve(env_storage.size() + 1);
      for (auto& s : env_storage) envp.push_back(const_cast<char*>(s.c_str()));
      envp.push_back(nullptr);
    }

    int exec_err = 0;
    if (!inherit_env) {
      ExecWithEnvp(argv[0], argv.data(), envp.data(), env_storage);
      exec_err = errno;
    } else {
      execvp(argv[0], argv.data());
      exec_err = errno;
    }
    write(status_pipe[1], &exec_err, sizeof(exec_err));
    _exit(127);
  }

  // Parent.
  close(status_pipe[1]);
  status_pipe[1] = -1;
  if (pipe_in) close(in_pipe[0]);
  if (pipe_out) close(out_pipe[1]);
  if (pipe_err) close(err_pipe[1]);

  int in_fd = pipe_in ? in_pipe[1] : -1;
  int out_fd = pipe_out ? out_pipe[0] : -1;
  int err_fd = pipe_err ? err_pipe[0] : -1;

  // Read the child's exec errno (0 = exec succeeded, -1 = no data = ok).
  int child_errno = 0;
  {
    struct pollfd pfd = {status_pipe[0], POLLIN, 0};
    while (true) {
      int pr = poll(&pfd, 1, 100);
      if (pr > 0) {
        int n = 0;
        ssize_t got = read(status_pipe[0], &n, sizeof(n));
        if (got == static_cast<ssize_t>(sizeof(n)) && n != 0) {
          r.exec_errno = n;
          break;
        }
        break;
      }
      if (pr < 0 && errno == EINTR) continue;
      break;
    }
  }
  close(status_pipe[0]);
  status_pipe[0] = -1;

  // With exec failed, drain/close pipes and reap.
  if (r.exec_errno != 0) {
    if (in_fd >= 0) close(in_fd);
    if (out_fd >= 0) close(out_fd);
    if (err_fd >= 0) close(err_fd);
    int status = 0;
    int waited;
    do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
    return r;
  }

  size_t in_off = 0;
  if (in_fd >= 0 && input.empty()) {
    close(in_fd);
    in_fd = -1;
  }

  const int64_t deadline_ns =
      timeout_ms > 0 ? static_cast<int64_t>(uv_hrtime()) + timeout_ms * 1000000 : 0;

  bool closed_out = out_fd < 0, closed_err = err_fd < 0;
  while (in_fd >= 0 || !closed_out || !closed_err) {
    struct pollfd pfds[3];
    nfds_t nfds = 0;
    int in_idx = -1, out_idx = -1, err_idx = -1;
    if (in_fd >= 0) { in_idx = nfds++; pfds[in_idx] = {in_fd, POLLOUT, 0}; }
    if (!closed_out) { out_idx = nfds++; pfds[out_idx] = {out_fd, POLLIN, 0}; }
    if (!closed_err) { err_idx = nfds++; pfds[err_idx] = {err_fd, POLLIN, 0}; }
    if (nfds == 0) break;

    int pr = poll(pfds, nfds, 50);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (pr == 0) {
      if (DeadlinePassed(deadline_ns)) {
        r.timed_out = true;
        kill(pid, kill_signal);
        break;
      }
      continue;
    }

    if (out_idx >= 0 && (pfds[out_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
      int t = ReadInto(out_fd, r.out, max_buffer, r.out_overflow);
      if (t != 0) { close(out_fd); out_fd = -1; closed_out = true; }
    }
    if (err_idx >= 0 && (pfds[err_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
      int t = ReadInto(err_fd, r.err, max_buffer, r.err_overflow);
      if (t != 0) { close(err_fd); err_fd = -1; closed_err = true; }
    }
    if (in_idx >= 0 && (pfds[in_idx].revents & (POLLOUT | POLLERR))) {
      ssize_t n = write(in_fd, input.data() + in_off, input.size() - in_off);
      if (n > 0) {
        in_off += static_cast<size_t>(n);
        if (in_off >= input.size()) { close(in_fd); in_fd = -1; }
      } else if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
        close(in_fd); in_fd = -1;
      }
    }
  }
  if (in_fd >= 0) close(in_fd);

  if (r.out_overflow || r.err_overflow) kill(pid, kill_signal);

  int status = 0;
  int waited;
  do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
  if (WIFEXITED(status)) r.exit_status = WEXITSTATUS(status);
  else if (WIFSIGNALED(status)) r.exit_signal = WTERMSIG(status);

  return r;
}

EncodedJSValue js_spawnSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  VM& vm = global->vm();
  std::string file = ToUtf8(global, frame->argument(0));
  std::vector<std::string> args = ToStringArray(global, frame->argument(1));
  JSObject* opts = dynamicDowncast<JSObject>(frame->argument(2));

  std::string cwd, input;
  std::vector<std::string> env;
  bool inherit_env = true;
  int64_t timeout_ms = 0;
  int64_t max_buffer = 1024 * 1024;
  int kill_signal = SIGTERM;
  int64_t uid = -1, gid = -1;
  StdioSlot stdio[3];
  for (int i = 0; i < 3; ++i) stdio[i] = ParseStdioSlot(global, JSC::jsUndefined());  // pipe
  if (opts) {
    cwd = OptString(global, opts, "cwd");
    input = OptString(global, opts, "input");
    JSValue env_val = opts->get(global, Identifier::fromString(vm, "env"_s));
    if (!env_val.isUndefined() && !env_val.isNull()) {
      inherit_env = false;
      env = ToStringArray(global, env_val);
    }
    timeout_ms = OptInt(global, opts, "timeout", 0);
    max_buffer = OptInt(global, opts, "maxBuffer", 1024 * 1024);
    kill_signal = SignalNumber(OptString(global, opts, "killSignal"));
    uid = OptInt(global, opts, "uid", -1);
    gid = OptInt(global, opts, "gid", -1);
    ParseStdio(global, opts, stdio);
  }

  SyncResult r = DoSpawnSync(file, args, env, inherit_env, cwd, input, stdio, timeout_ms,
                             static_cast<size_t>(max_buffer), kill_signal, uid,
                             gid);

  JSObject* result = dynamicDowncast<JSObject>(NewPlainObject(global));
  if (!r.ok) {
    JSValue e = NewError(global, "spawnSync " + file + " " + std::strerror(r.spawn_errno));
    SetProperty(global, dynamicDowncast<JSObject>(e), "code",
                NewString(vm, "ENOENT"));
    SetProperty(global, result, "error", e);
    SetProperty(global, result, "pid", NewNumber(vm, 0));
    SetProperty(global, result, "output", NewPlainObject(global));
    SetProperty(global, result, "status", jsNull());
    SetProperty(global, result, "signal", jsNull());
    return JSValue::encode(result);
  }

  SetProperty(global, result, "pid", NewNumber(vm, static_cast<double>(r.pid)));
  JSObject* output = dynamicDowncast<JSObject>(NewPlainObject(global));
  output->putDirectIndex(global, 0, jsNull());
  auto make_buf = [&](const std::string& s) -> JSValue {
    JSValue buf = NewUint8Array(global, s.size());
    {
      uint8_t* data = nullptr;
      size_t len = 0;
      if (GetBackingStore(buf, &data, &len)) memcpy(data, s.data(), s.size());
    }
    return buf;
  };
  output->putDirectIndex(global, 1, make_buf(r.out));
  output->putDirectIndex(global, 2, make_buf(r.err));
  SetProperty(global, result, "output", output);
  SetProperty(global, result, "signal", jsNull());

  if (r.exec_errno != 0) {
    JSValue e = NewError(global, "spawnSync " + file + " " + std::strerror(r.exec_errno));
    SetProperty(global, dynamicDowncast<JSObject>(e), "code",
                NewString(vm, uv_err_name(uv_translate_sys_error(r.exec_errno))));
    SetProperty(global, result, "error", e);
    SetProperty(global, result, "status", jsNull());
    return JSValue::encode(result);
  }

  if (r.out_overflow || r.err_overflow) {
    JSValue e = NewError(global, "spawnSync " + file + " maxBuffer exceeded");
    SetProperty(global, dynamicDowncast<JSObject>(e), "code",
                NewString(vm, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"));
    SetProperty(global, result, "error", e);
    SetProperty(global, result, "status", jsNull());
    const char* sn = SignalName(kill_signal);
    if (sn) SetProperty(global, result, "signal", NewString(vm, sn));
    return JSValue::encode(result);
  }

  if (r.timed_out) {
    JSValue e = NewError(global, "spawnSync " + file + " ETIMEDOUT");
    SetProperty(global, dynamicDowncast<JSObject>(e), "code",
                NewString(vm, "ETIMEDOUT"));
    SetProperty(global, result, "error", e);
  }
  if (r.exit_signal) {
    SetProperty(global, result, "status", jsNull());
    const char* sn = SignalName(r.exit_signal);
    SetProperty(global, result, "signal",
                sn ? NewString(vm, sn) : NewNumber(vm, r.exit_signal));
  } else {
    SetProperty(global, result, "status", NewNumber(vm, r.exit_status));
  }
  return JSValue::encode(result);
}

// ---------------------------------------------------------------------------
// spawn — libuv-backed async child processes.
// ---------------------------------------------------------------------------

struct StreamSlot {
  struct AsyncChild* child;
  int index;
};

struct AsyncChild {
  uv_process_t proc;
  uv_pipe_t pipes[3];
  uv_stream_t* io[3] = {nullptr, nullptr, nullptr};
  StreamSlot slots[3];
  uv_pipe_t ipc_pipe{};
  uv_shutdown_t shutdown_req;
  std::vector<JSC::Strong<JSC::Unknown>> cb_exit;
  std::vector<JSC::Strong<JSC::Unknown>> cb_data;
  std::vector<JSC::Strong<JSC::Unknown>> cb_ipc;
  std::string out[3];
#if defined(CORK_ENABLE_RUST)
  CorkRustLineBuffer* ipc_in_buf = cork_rust_cp_linebuf_new();
  ~AsyncChild() { cork_rust_cp_linebuf_free(ipc_in_buf); }
#else
  std::string ipc_in_buf;
#endif
  std::vector<std::string> argv_storage;
  std::vector<std::string> env_storage;
  std::vector<char*> argv;
  std::vector<char*> envp;
  int pid = -1;
  int exit_status = -1;
  int exit_signal = 0;
  int ipc_idx = -1;
  bool proc_open = false;
  bool exited = false;
  bool eof[3] = {true, true, true};
  bool ipc_open = false;
  bool ipc_eof = true;
  bool ipc_eof_emitted = false;
  bool in_drain_list = false;
  bool cleaned_up = false;
  bool stdin_ended = false;
};

struct ChildWriteReq {
  uv_write_t req;
  char* buf;
};

struct ProcessIpcChannel {
  int fd = -1;
  uv_pipe_t pipe{};
  bool open = false;
  bool eof = false;
  bool eof_emitted = false;
  bool in_drain = false;
#if defined(CORK_ENABLE_RUST)
  CorkRustLineBuffer* in_buf = cork_rust_cp_linebuf_new();
  ~ProcessIpcChannel() { cork_rust_cp_linebuf_free(in_buf); }
#else
  std::string in_buf;
#endif
  JSC::Strong<JSC::Unknown> on_msg;
  JSC::Strong<JSC::Unknown> on_close;
};

#if defined(CORK_ENABLE_RUST)
AsyncChild* FindChild(int32_t pid) {
  return static_cast<AsyncChild*>(cork_rust_cp_child_get(pid));
}
void RegisterChild(int32_t pid, AsyncChild* c) { cork_rust_cp_child_register(pid, c); }
void EraseChild(int32_t pid) { cork_rust_cp_child_remove(pid); }
ProcessIpcChannel* FindProcIpc(int32_t fd) {
  return static_cast<ProcessIpcChannel*>(cork_rust_cp_proc_ipc_get(fd));
}
void RegisterProcIpc(int32_t fd, ProcessIpcChannel* ch) { cork_rust_cp_proc_ipc_register(fd, ch); }
void EraseProcIpc(int32_t fd) { cork_rust_cp_proc_ipc_remove(fd); }

void ScheduleDrain(AsyncChild* c) {
  if (!c->in_drain_list) {
    c->in_drain_list = true;
    cork_rust_cp_child_schedule_drain(c);
  }
}

void ScheduleProcIpcDrain(ProcessIpcChannel* ch) {
  if (!ch->in_drain) {
    ch->in_drain = true;
    cork_rust_cp_proc_ipc_schedule_drain(ch);
  }
}
#else
thread_local std::unordered_map<int, AsyncChild*> g_children;
thread_local std::vector<AsyncChild*> g_drain_list;
thread_local std::unordered_map<int, ProcessIpcChannel*> g_proc_ipcs;
thread_local std::vector<ProcessIpcChannel*> g_proc_ipc_drain;

AsyncChild* FindChild(int32_t pid) {
  auto it = g_children.find(pid);
  return it == g_children.end() ? nullptr : it->second;
}
void RegisterChild(int32_t pid, AsyncChild* c) { g_children[pid] = c; }
void EraseChild(int32_t pid) { g_children.erase(pid); }
ProcessIpcChannel* FindProcIpc(int32_t fd) {
  auto it = g_proc_ipcs.find(fd);
  return it == g_proc_ipcs.end() ? nullptr : it->second;
}
void RegisterProcIpc(int32_t fd, ProcessIpcChannel* ch) { g_proc_ipcs[fd] = ch; }
void EraseProcIpc(int32_t fd) { g_proc_ipcs.erase(fd); }

void ScheduleDrain(AsyncChild* c) {
  if (!c->in_drain_list) {
    c->in_drain_list = true;
    g_drain_list.push_back(c);
  }
}

void ScheduleProcIpcDrain(ProcessIpcChannel* ch) {
  if (!ch->in_drain) {
    ch->in_drain = true;
    g_proc_ipc_drain.push_back(ch);
  }
}
#endif

void CheckDue(AsyncChild* c) {
  if (c->exited && c->eof[0] && c->eof[1] && c->eof[2] && c->ipc_eof) {
    ScheduleDrain(c);
  }
}

void MaybeDeleteChild(AsyncChild* c) {
  if (c->proc_open || c->ipc_open) return;
  for (int i = 0; i < 3; ++i)
    if (c->io[i]) return;
  if (c->pid > 0) EraseChild(c->pid);
  delete c;
}

void MaybeDeleteProcIpc(ProcessIpcChannel* ch) {
  if (ch->open || ch->in_drain || !ch->eof_emitted) return;
  EraseProcIpc(ch->fd);
  delete ch;
}

// uv callbacks — no JSC access (no VM/heap work).
void AllocCb(uv_handle_t* /*handle*/, size_t suggested, uv_buf_t* buf) {
  buf->base = new char[suggested];
  buf->len = suggested;
}

void OnRead(uv_stream_t* stream, ssize_t nread, const uv_buf_t* buf) {
  auto* slot = static_cast<StreamSlot*>(stream->data);
  AsyncChild* c = slot->child;
  if (nread > 0) {
    c->out[slot->index].append(buf->base, static_cast<size_t>(nread));
    ScheduleDrain(c);
  } else if (nread < 0) {
    uv_read_stop(stream);
    c->eof[slot->index] = true;
    CheckDue(c);
  }
  if (buf->base) delete[] buf->base;
}

void OnIpcClose(uv_handle_t* handle) {
  auto* c = static_cast<AsyncChild*>(handle->data);
  c->ipc_open = false;
  MaybeDeleteChild(c);
}

void OnIpcRead(uv_stream_t* stream, ssize_t nread, const uv_buf_t* buf) {
  auto* c = static_cast<AsyncChild*>(stream->data);
  if (nread > 0) {
#if defined(CORK_ENABLE_RUST)
    cork_rust_cp_linebuf_append(c->ipc_in_buf, reinterpret_cast<const uint8_t*>(buf->base), static_cast<size_t>(nread));
#else
    c->ipc_in_buf.append(buf->base, static_cast<size_t>(nread));
#endif
    ScheduleDrain(c);
  } else if (nread < 0) {
    uv_read_stop(stream);
    c->ipc_eof = true;
    if (c->ipc_open &&
        !uv_is_closing(reinterpret_cast<uv_handle_t*>(&c->ipc_pipe))) {
      uv_close(reinterpret_cast<uv_handle_t*>(&c->ipc_pipe), OnIpcClose);
    }
    ScheduleDrain(c);
  }
  if (buf->base) delete[] buf->base;
}

void OnProcIpcClose(uv_handle_t* handle) {
  auto* ch = static_cast<ProcessIpcChannel*>(handle->data);
  ch->open = false;
  MaybeDeleteProcIpc(ch);
}

void OnProcIpcRead(uv_stream_t* stream, ssize_t nread, const uv_buf_t* buf) {
  auto* ch = static_cast<ProcessIpcChannel*>(stream->data);
  if (nread > 0) {
#if defined(CORK_ENABLE_RUST)
    cork_rust_cp_linebuf_append(ch->in_buf, reinterpret_cast<const uint8_t*>(buf->base), static_cast<size_t>(nread));
#else
    ch->in_buf.append(buf->base, static_cast<size_t>(nread));
#endif
    ScheduleProcIpcDrain(ch);
  } else if (nread < 0) {
    uv_read_stop(stream);
    ch->eof = true;
    if (ch->open &&
        !uv_is_closing(reinterpret_cast<uv_handle_t*>(&ch->pipe))) {
      uv_close(reinterpret_cast<uv_handle_t*>(&ch->pipe), OnProcIpcClose);
    }
    ScheduleProcIpcDrain(ch);
  }
  if (buf->base) delete[] buf->base;
}

void OnExit(uv_process_t* proc, int64_t exit_status, int term_signal) {
  auto* c = static_cast<AsyncChild*>(proc->data);
  c->exit_status = static_cast<int>(exit_status);
  c->exit_signal = term_signal;
  c->exited = true;
  CheckDue(c);
}

void OnStreamClose(uv_handle_t* handle) {
  auto* slot = static_cast<StreamSlot*>(handle->data);
  AsyncChild* c = slot->child;
  c->io[slot->index] = nullptr;
  MaybeDeleteChild(c);
}

void OnProcClose(uv_handle_t* handle) {
  auto* c = static_cast<AsyncChild*>(handle->data);
  c->proc_open = false;
  MaybeDeleteChild(c);
}

void CleanupAsyncChild(AsyncChild* c) {
  if (c->cleaned_up) return;
  c->cleaned_up = true;
  if (c->pid > 0) {
    EraseChild(c->pid);
    c->pid = -1;
  }
  for (int i = 0; i < 3; ++i) {
    if (c->io[i] && !uv_is_closing(reinterpret_cast<uv_handle_t*>(c->io[i]))) {
      uv_close(reinterpret_cast<uv_handle_t*>(c->io[i]), OnStreamClose);
    }
  }
  if (c->ipc_open &&
      !uv_is_closing(reinterpret_cast<uv_handle_t*>(&c->ipc_pipe))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&c->ipc_pipe), OnIpcClose);
  }
  if (c->proc_open && !uv_is_closing(reinterpret_cast<uv_handle_t*>(&c->proc))) {
    uv_close(reinterpret_cast<uv_handle_t*>(&c->proc), OnProcClose);
  } else {
    MaybeDeleteChild(c);
  }
}

// DrainProcessesImpl: fires JS callbacks for due children. Caller holds the
// JSC lock (the engine's loop tick hook).
void DrainProcessesImpl(JSGlobalObject* global) {
  VM& vm = global->vm();
  std::vector<AsyncChild*> due;
#if defined(CORK_ENABLE_RUST)
  void** raw_due = nullptr;
  size_t raw_due_count = 0;
  cork_rust_cp_child_drain(&raw_due, &raw_due_count);
  due.reserve(raw_due_count);
  for (size_t i = 0; i < raw_due_count; ++i)
    due.push_back(static_cast<AsyncChild*>(raw_due[i]));
  cork_rust_ptr_list_free(raw_due, raw_due_count);
#else
  due.swap(g_drain_list);
#endif
  for (AsyncChild* c : due) {
    c->in_drain_list = false;
    // Deliver buffered stdout/stderr chunks incrementally so streaming
    // protocols work before child exit.
    if (!c->cb_data.empty()) {
      JSValue fn = c->cb_data[0].get();
      JSC::CallData cd = JSC::getCallData(fn);
      if (cd.type != JSC::CallData::Type::None) {
        for (int i = 0; i < 3; ++i) {
          if (c->out[i].empty()) continue;
          std::string data;
          data.swap(c->out[i]);
          JSC::MarkedArgumentBuffer argv;
          argv.append(NewNumber(vm, i));
          argv.append(NewString(vm, data));
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
      }
    }
    if (!c->cb_ipc.empty()) {
      JSValue fn = c->cb_ipc[0].get();
      JSC::CallData cd = JSC::getCallData(fn);
      if (cd.type != JSC::CallData::Type::None) {
#if defined(CORK_ENABLE_RUST)
        uint8_t* line_ptr = nullptr;
        size_t line_len = 0;
        while (cork_rust_cp_linebuf_pop_line(c->ipc_in_buf, &line_ptr, &line_len) != 0) {
          std::string line(reinterpret_cast<const char*>(line_ptr), line_len);
          cork_rust_bytes_free(line_ptr, line_len);
          JSC::MarkedArgumentBuffer argv;
          argv.append(NewString(vm, line));
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
#else
        size_t pos;
        while ((pos = c->ipc_in_buf.find('\n')) != std::string::npos) {
          std::string line = c->ipc_in_buf.substr(0, pos);
          c->ipc_in_buf.erase(0, pos + 1);
          JSC::MarkedArgumentBuffer argv;
          argv.append(NewString(vm, line));
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
#endif
        if (c->ipc_eof && !c->ipc_eof_emitted) {
          c->ipc_eof_emitted = true;
          JSC::MarkedArgumentBuffer argv;
          argv.append(jsNull());
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
      }
    }
    if (c->exited && c->eof[0] && c->eof[1] && c->eof[2] && c->ipc_eof) {
      if (!c->cb_exit.empty()) {
        JSValue fn = c->cb_exit[0].get();
        JSC::CallData cd = JSC::getCallData(fn);
        if (cd.type != JSC::CallData::Type::None) {
          JSC::MarkedArgumentBuffer argv;
          argv.append(NewNumber(vm, c->exit_status));
          const char* sn = SignalName(c->exit_signal);
          argv.append(sn ? NewString(vm, sn) : jsNull());
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
      }
      CleanupAsyncChild(c);
    }
  }

  std::vector<ProcessIpcChannel*> ipc_due;
#if defined(CORK_ENABLE_RUST)
  void** raw_ipc = nullptr;
  size_t raw_ipc_count = 0;
  cork_rust_cp_proc_ipc_drain(&raw_ipc, &raw_ipc_count);
  ipc_due.reserve(raw_ipc_count);
  for (size_t i = 0; i < raw_ipc_count; ++i)
    ipc_due.push_back(static_cast<ProcessIpcChannel*>(raw_ipc[i]));
  cork_rust_ptr_list_free(raw_ipc, raw_ipc_count);
#else
  ipc_due.swap(g_proc_ipc_drain);
#endif
  for (ProcessIpcChannel* ch : ipc_due) {
    ch->in_drain = false;
    if (ch->on_msg) {
      JSValue fn = ch->on_msg.get();
      JSC::CallData cd = JSC::getCallData(fn);
      if (cd.type != JSC::CallData::Type::None) {
#if defined(CORK_ENABLE_RUST)
        uint8_t* line_ptr = nullptr;
        size_t line_len = 0;
        while (cork_rust_cp_linebuf_pop_line(ch->in_buf, &line_ptr, &line_len) != 0) {
          std::string line(reinterpret_cast<const char*>(line_ptr), line_len);
          cork_rust_bytes_free(line_ptr, line_len);
          JSC::MarkedArgumentBuffer argv;
          argv.append(NewString(vm, line));
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
#else
        size_t pos;
        while ((pos = ch->in_buf.find('\n')) != std::string::npos) {
          std::string line = ch->in_buf.substr(0, pos);
          ch->in_buf.erase(0, pos + 1);
          JSC::MarkedArgumentBuffer argv;
          argv.append(NewString(vm, line));
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
#endif
      }
    }
    if (ch->eof && !ch->eof_emitted) {
      ch->eof_emitted = true;
      if (ch->on_close) {
        JSValue fn = ch->on_close.get();
        JSC::CallData cd = JSC::getCallData(fn);
        if (cd.type != JSC::CallData::Type::None) {
          JSC::MarkedArgumentBuffer argv;
          JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
          JSC::call(global, fn, cd, jsUndefined(), JSC::ArgList(argv));
          if (scope.exception()) scope.tryClearException();
        }
      }
    }
    MaybeDeleteProcIpc(ch);
  }
}

EncodedJSValue js_spawn(JSGlobalObject* global, JSC::CallFrame* frame) {
  VM& vm = global->vm();
  std::string file = ToUtf8(global, frame->argument(0));
  std::vector<std::string> args = ToStringArray(global, frame->argument(1));
  JSObject* opts = dynamicDowncast<JSObject>(frame->argument(2));
  JSValue cb_exit = frame->argument(3);
  JSValue cb_data = frame->argument(4);
  JSValue cb_ipc = frame->argument(5);

  auto* c = new AsyncChild;
  c->proc.data = c;
  for (int i = 0; i < 3; ++i) {
    c->slots[i] = {c, i};
    c->pipes[i].data = &c->slots[i];
  }
  if (cb_exit.isCallable()) c->cb_exit.emplace_back(vm, cb_exit);
  if (cb_data.isCallable()) c->cb_data.emplace_back(vm, cb_data);
  if (cb_ipc.isCallable()) c->cb_ipc.emplace_back(vm, cb_ipc);

  c->argv_storage.push_back(file);
  for (auto& a : args) c->argv_storage.push_back(a);
  for (auto& s : c->argv_storage) c->argv.push_back(const_cast<char*>(s.c_str()));
  c->argv.push_back(nullptr);

  std::string cwd;
  bool detached = false;
  bool inherit_env = true;
  std::vector<StdioSlot> stdio(3, StdioSlot{0, -1});
  if (opts) {
    cwd = OptString(global, opts, "cwd");
    detached = OptInt(global, opts, "detached", 0) != 0;
    JSValue env_val = opts->get(global, Identifier::fromString(vm, "env"_s));
    if (!env_val.isUndefined() && !env_val.isNull()) {
      inherit_env = false;
      c->env_storage = ToStringArray(global, env_val);
    }
    ParseStdioList(global, opts, &stdio);
  }
  for (size_t i = 0; i < stdio.size(); ++i) {
    if (stdio[i].kind == 4) {
      c->ipc_idx = static_cast<int>(i);
      break;
    }
  }
  if (c->ipc_idx >= 0) {
    if (inherit_env && environ) {
      for (char** p = environ; *p; ++p) {
        c->env_storage.emplace_back(*p);
      }
      inherit_env = false;
    }
    std::vector<std::string> filtered;
    filtered.reserve(c->env_storage.size() + 2);
    for (const auto& kv : c->env_storage) {
      if (kv.rfind("NODE_CHANNEL_FD=", 0) == 0 ||
          kv.rfind("NODE_CHANNEL_SERIALIZATION_MODE=", 0) == 0) {
        continue;
      }
      filtered.push_back(kv);
    }
    filtered.push_back("NODE_CHANNEL_FD=" + std::to_string(c->ipc_idx));
    filtered.push_back("NODE_CHANNEL_SERIALIZATION_MODE=json");
    c->env_storage.swap(filtered);
  }
  if (!inherit_env) {
    for (auto& s : c->env_storage) c->envp.push_back(const_cast<char*>(s.c_str()));
    c->envp.push_back(nullptr);
  }

  uv_process_options_t po{};
  po.exit_cb = OnExit;
  po.file = c->argv_storage[0].c_str();
  po.args = c->argv.data();
  po.env = inherit_env ? nullptr : c->envp.data();
  po.cwd = cwd.empty() ? nullptr : cwd.c_str();
  po.flags = detached ? UV_PROCESS_DETACHED : 0;

  std::vector<uv_stdio_container_t> stdio_containers(stdio.size());
  int devnull = -1;
  for (size_t i = 0; i < stdio.size(); ++i) {
    uv_stdio_container_t& slot = stdio_containers[i];
    if (static_cast<int>(i) == c->ipc_idx) {
      uv_pipe_init(event_loop(), &c->ipc_pipe, 1);
      c->ipc_pipe.data = c;
      c->ipc_open = true;
      c->ipc_eof = false;
      slot.flags = static_cast<uv_stdio_flags>(
          UV_CREATE_PIPE | UV_READABLE_PIPE | UV_WRITABLE_PIPE);
      slot.data.stream = reinterpret_cast<uv_stream_t*>(&c->ipc_pipe);
      continue;
    }
    if (i >= 3) {
      if (stdio[i].kind == 1) {
        slot.flags = UV_INHERIT_FD;
        slot.data.fd = static_cast<int>(i);
      } else if (stdio[i].kind == 3) {
        slot.flags = UV_INHERIT_FD;
        slot.data.fd = stdio[i].fd;
      } else {
        slot.flags = UV_IGNORE;
      }
      continue;
    }
    switch (stdio[i].kind) {
      case 1:  // inherit: pass our own fd i
        slot.flags = UV_INHERIT_FD;
        slot.data.fd = static_cast<int>(i);
        break;
      case 2: {  // ignore: /dev/null
        if (devnull < 0) devnull = open("/dev/null", O_RDWR);
        slot.flags = UV_INHERIT_FD;
        slot.data.fd = devnull >= 0 ? devnull : 0;
        break;
      }
      case 3:  // fd:<n>
        slot.flags = UV_INHERIT_FD;
        slot.data.fd = stdio[i].fd;
        break;
      default: {  // pipe: child-read for stdin, child-write for stdout/stderr
        uv_pipe_init(event_loop(), &c->pipes[i], 0);
        c->io[i] = reinterpret_cast<uv_stream_t*>(&c->pipes[i]);
        slot.flags = static_cast<uv_stdio_flags>(
            UV_CREATE_PIPE | (i == 0 ? UV_READABLE_PIPE : UV_WRITABLE_PIPE));
        slot.data.stream = c->io[i];
        break;
      }
    }
  }
  po.stdio_count = static_cast<int>(stdio_containers.size());
  po.stdio = stdio_containers.data();

  int rc = uv_spawn(event_loop(), &c->proc, &po);
  c->proc_open = true;
  if (devnull >= 0) close(devnull);
  if (rc < 0) {
    CleanupAsyncChild(c);
    return JSValue::encode(NewNumber(vm, rc));
  }
  c->pid = c->proc.pid;
  RegisterChild(c->pid, c);
  for (int i = 1; i < 3; ++i) {
    if (c->io[i]) {
      c->eof[i] = false;
      if (uv_read_start(c->io[i], AllocCb, OnRead) != 0) c->eof[i] = true;
    }
  }
  if (c->ipc_open) {
    if (uv_read_start(reinterpret_cast<uv_stream_t*>(&c->ipc_pipe), AllocCb, OnIpcRead) != 0) {
      c->ipc_eof = true;
    }
  }
  return JSValue::encode(NewNumber(vm, c->pid));
}

EncodedJSValue js_write(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  AsyncChild* c = FindChild(pid);
  if (!c || !c->io[0] ||
      uv_is_closing(reinterpret_cast<uv_handle_t*>(c->io[0])))
    return JSValue::encode(NewNumber(global->vm(), -1));
  std::string data = ToUtf8(global, frame->argument(1));
  char* buf = new char[data.size()];
  if (!data.empty()) memcpy(buf, data.data(), data.size());
  auto* wr = new ChildWriteReq;
  wr->buf = buf;
  wr->req.data = wr;
  uv_buf_t vb = uv_buf_init(buf, static_cast<unsigned int>(data.size()));
  int rc = uv_write(&wr->req, c->io[0], &vb, 1, [](uv_write_t* req, int) {
    auto* w = static_cast<ChildWriteReq*>(req->data);
    delete[] w->buf;
    delete w;
  });
  if (rc < 0) {
    delete[] buf;
    delete wr;
  }
  return JSValue::encode(NewNumber(global->vm(), rc < 0 ? rc : 1));
}

EncodedJSValue js_endStdin(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  AsyncChild* c = FindChild(pid);
  if (!c) return JSValue::encode(jsUndefined());
  if (c->stdin_ended || !c->io[0] ||
      uv_is_closing(reinterpret_cast<uv_handle_t*>(c->io[0])))
    return JSValue::encode(jsUndefined());
  c->stdin_ended = true;
  c->shutdown_req.data = c;
  int rc = uv_shutdown(&c->shutdown_req, c->io[0], [](uv_shutdown_t* req, int) {
    auto* ch = static_cast<AsyncChild*>(req->data);
    if (ch->io[0] && !uv_is_closing(reinterpret_cast<uv_handle_t*>(ch->io[0]))) {
      uv_close(reinterpret_cast<uv_handle_t*>(ch->io[0]), OnStreamClose);
    }
  });
  if (rc != 0 && !uv_is_closing(reinterpret_cast<uv_handle_t*>(c->io[0]))) {
    uv_close(reinterpret_cast<uv_handle_t*>(c->io[0]), OnStreamClose);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_kill(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  int sig = static_cast<int>(frame->argument(1).toNumber(global));
  return JSValue::encode(NewNumber(global->vm(), uv_kill(pid, sig)));
}

EncodedJSValue js_killSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  int sig = static_cast<int>(frame->argument(1).toNumber(global));
  int rc = kill(pid, sig);
  return JSValue::encode(NewNumber(global->vm(), rc == 0 ? 0 : -errno));
}

EncodedJSValue js_ref(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)global;
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  if (AsyncChild* c = FindChild(pid)) uv_ref(reinterpret_cast<uv_handle_t*>(&c->proc));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unref(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)global;
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  if (AsyncChild* c = FindChild(pid)) uv_unref(reinterpret_cast<uv_handle_t*>(&c->proc));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_closeStdio(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  int fd = static_cast<int>(frame->argument(1).toNumber(global));
  AsyncChild* c = FindChild(pid);
  if (!c || fd < 0 || fd >= 3) {
    return JSValue::encode(jsUndefined());
  }
  if (c->io[fd]) {
    if (!uv_is_closing(reinterpret_cast<uv_handle_t*>(c->io[fd]))) {
      uv_read_stop(c->io[fd]);
      uv_close(reinterpret_cast<uv_handle_t*>(c->io[fd]), OnStreamClose);
    }
    c->eof[fd] = true;
    CheckDue(c);
  }
  return JSValue::encode(jsUndefined());
}

int WritePipeLine(uv_stream_t* stream, const std::string& data) {
  if (!stream || uv_is_closing(reinterpret_cast<uv_handle_t*>(stream))) {
    return -EPIPE;
  }
  char* buf = new char[data.size()];
  if (!data.empty()) std::memcpy(buf, data.data(), data.size());
  auto* wr = new ChildWriteReq;
  wr->buf = buf;
  wr->req.data = wr;
  uv_buf_t vb = uv_buf_init(buf, static_cast<unsigned int>(data.size()));
  int rc = uv_write(&wr->req, stream, &vb, 1, [](uv_write_t* req, int) {
    auto* w = static_cast<ChildWriteReq*>(req->data);
    delete[] w->buf;
    delete w;
  });
  if (rc < 0) {
    delete[] buf;
    delete wr;
  }
  return rc;
}

EncodedJSValue js_ipcSend(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  std::string data = ToUtf8(global, frame->argument(1));
  AsyncChild* c = FindChild(pid);
  if (!c || !c->ipc_open) {
    return JSValue::encode(NewNumber(global->vm(), -EPIPE));
  }
  int rc = WritePipeLine(reinterpret_cast<uv_stream_t*>(&c->ipc_pipe), data);
  return JSValue::encode(NewNumber(global->vm(), rc < 0 ? rc : 1));
}

EncodedJSValue js_ipcClose(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  AsyncChild* c = FindChild(pid);
  if (!c) return JSValue::encode(jsUndefined());
  if (c->ipc_open && !uv_is_closing(reinterpret_cast<uv_handle_t*>(&c->ipc_pipe))) {
    uv_read_stop(reinterpret_cast<uv_stream_t*>(&c->ipc_pipe));
    uv_close(reinterpret_cast<uv_handle_t*>(&c->ipc_pipe), OnIpcClose);
    c->ipc_eof = true;
    CheckDue(c);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_ipcRef(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t pid = static_cast<int32_t>(frame->argument(0).toNumber(global));
  bool refed = frame->argument(1).toBoolean(global);
  AsyncChild* c = FindChild(pid);
  if (c && c->ipc_open) {
    auto* h = reinterpret_cast<uv_handle_t*>(&c->ipc_pipe);
    if (refed) uv_ref(h);
    else uv_unref(h);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_openProcessIpc(JSGlobalObject* global, JSC::CallFrame* frame) {
  VM& vm = global->vm();
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  JSValue on_msg = frame->argument(1);
  JSValue on_close = frame->argument(2);
  if (!IsMainThread() || fd < 0 || FindProcIpc(fd) != nullptr) {
    return JSValue::encode(JSC::jsBoolean(false));
  }
  auto* ch = new ProcessIpcChannel;
  ch->fd = fd;
  uv_pipe_init(event_loop(), &ch->pipe, 1);
  ch->pipe.data = ch;
  int rc = uv_pipe_open(&ch->pipe, fd);
  if (rc != 0) {
    delete ch;
    return JSValue::encode(JSC::jsBoolean(false));
  }
  ch->open = true;
  if (on_msg.isCallable()) ch->on_msg.set(vm, on_msg);
  if (on_close.isCallable()) ch->on_close.set(vm, on_close);
  RegisterProcIpc(fd, ch);
  uv_read_start(reinterpret_cast<uv_stream_t*>(&ch->pipe), AllocCb, OnProcIpcRead);
  return JSValue::encode(JSC::jsBoolean(true));
}

EncodedJSValue js_sendProcessIpc(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  std::string data = ToUtf8(global, frame->argument(1));
  ProcessIpcChannel* ch = FindProcIpc(fd);
  if (!ch || !ch->open) {
    return JSValue::encode(NewNumber(global->vm(), -EPIPE));
  }
  int rc = WritePipeLine(reinterpret_cast<uv_stream_t*>(&ch->pipe), data);
  return JSValue::encode(NewNumber(global->vm(), rc < 0 ? rc : 1));
}

EncodedJSValue js_closeProcessIpc(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  ProcessIpcChannel* ch = FindProcIpc(fd);
  if (!ch) return JSValue::encode(jsUndefined());
  ch->eof = true;
  ch->eof_emitted = true;
  if (ch->open && !uv_is_closing(reinterpret_cast<uv_handle_t*>(&ch->pipe))) {
    uv_read_stop(reinterpret_cast<uv_stream_t*>(&ch->pipe));
    uv_close(reinterpret_cast<uv_handle_t*>(&ch->pipe), OnProcIpcClose);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_refProcessIpc(JSGlobalObject* global, JSC::CallFrame* frame) {
  int fd = static_cast<int>(frame->argument(0).toNumber(global));
  bool refed = frame->argument(1).toBoolean(global);
  ProcessIpcChannel* ch = FindProcIpc(fd);
  if (ch && ch->open) {
    auto* h = reinterpret_cast<uv_handle_t*>(&ch->pipe);
    if (refed) uv_ref(h);
    else uv_unref(h);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_errnoName(JSGlobalObject* global, JSC::CallFrame* frame) {
  int code = static_cast<int>(frame->argument(0).toNumber(global));
  return JSValue::encode(NewString(global->vm(), uv_err_name(code)));
}

EncodedJSValue ProvideChildProcess(JSGlobalObject* global, const std::string& /*name*/) {
  VM& vm = global->vm();
  JSObject* binding = dynamicDowncast<JSObject>(NewPlainObject(global));

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };
  add("spawn", js_spawn);
  add("spawnSync", js_spawnSync);
  add("write", js_write);
  add("endStdin", js_endStdin);
  add("closeStdio", js_closeStdio);
  add("ipcSend", js_ipcSend);
  add("ipcClose", js_ipcClose);
  add("ipcRef", js_ipcRef);
  add("openProcessIpc", js_openProcessIpc);
  add("sendProcessIpc", js_sendProcessIpc);
  add("closeProcessIpc", js_closeProcessIpc);
  add("refProcessIpc", js_refProcessIpc);
  add("kill", js_kill);
  add("killSync", js_killSync);
  add("ref", js_ref);
  add("unref", js_unref);
  add("errnoName", js_errnoName);
  return JSValue::encode(binding);
}

}  // namespace

// Engine hook: CorkVM's loop tick callback calls this with the JSC lock held.
void DrainProcesses(JSC::JSGlobalObject* global) { DrainProcessesImpl(global); }

const BindingRegistrar kChildProcessRegistrar("child_process", ProvideChildProcess);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
