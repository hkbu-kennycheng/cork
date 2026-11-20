// Cork — internalBinding('os'). See lib/os.js for the JS contract.
// POSIX syscalls wrapped libuv-style; on the target platform (Linux) the
// binding is thin.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/VM.h>

#include <cstring>
#include <string>
#include <vector>

#include <pwd.h>
#include <sys/resource.h>
#include <sys/utsname.h>
#include <unistd.h>

namespace cork {
namespace bindings {
namespace {

using JSC::CallFrameTrampoline;
using JSC::ConstructMode;
using JSC::EncodedJSValue;
using JSC::ExecState;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::VM;

std::string Utf8FromC(const char* s) {
  return s ? std::string(s) : std::string();
}

EncodedJSValue js_tmpdir(ExecState* exec) {
  char buf[1024];
  size_t len = sizeof(buf);
  if (uv_os_tmpdir(buf, &len) == 0) return JSValue::encode(NewString(exec->vm(), std::string(buf, len)));
  return JSValue::encode(NewString(exec->vm(), "/tmp"));
}

EncodedJSValue js_hostname(ExecState* exec) {
  char buf[256];
  gethostname(buf, sizeof(buf));
  buf[sizeof(buf) - 1] = '\0';
  return JSValue::encode(NewString(exec->vm(), buf));
}

EncodedJSValue js_release(ExecState* exec) {
  struct utsname u;
  if (uname(&u) == 0) return JSValue::encode(NewString(exec->vm(), u.release));
  return JSValue::encode(NewString(exec->vm(), ""));
}

EncodedJSValue js_type(ExecState* exec) {
  struct utsname u;
  if (uname(&u) == 0) return JSValue::encode(NewString(exec->vm(), u.sysname));
  return JSValue::encode(NewString(exec->vm(), "Linux"));
}

EncodedJSValue js_machine(ExecState* exec) {
  struct utsname u;
  if (uname(&u) == 0) return JSValue::encode(NewString(exec->vm(), u.machine));
  return JSValue::encode(NewString(exec->vm(), ""));
}

EncodedJSValue js_uptime(ExecState* exec) {
  // Node returns uptime in seconds as a float.
  return JSValue::encode(NewNumber(exec->vm(), static_cast<double>(uv_uptime())));
}

EncodedJSValue js_loadavg(ExecState* exec) {
  double avg[3];
  if (uv_loadavg(avg) == 0) {
    VM& vm = exec->vm();
    JSObject* arr = jsCast<JSObject*>(NewPlainObject(exec));
    for (int i = 0; i < 3; ++i) arr->putIndexProperty(exec, i, NewNumber(vm, avg[i]));
    return JSValue::encode(arr);
  }
  return JSValue::encode(NewPlainObject(exec));
}

EncodedJSValue js_totalmem(ExecState* exec) {
  uint64_t mem = uv_get_total_memory();
  return JSValue::encode(NewNumber(exec->vm(), static_cast<double>(mem)));
}

EncodedJSValue js_freemem(ExecState* exec) {
  uint64_t mem = uv_get_free_memory();
  return JSValue::encode(NewNumber(exec->vm(), static_cast<double>(mem)));
}

EncodedJSValue js_cpus(ExecState* exec) {
  uv_cpu_info_t* infos = nullptr;
  int count = 0;
  if (uv_cpu_info(&infos, &count) != 0) return JSValue::encode(NewPlainObject(exec));
  VM& vm = exec->vm();
  JSObject* arr = jsCast<JSObject*>(NewPlainObject(exec));
  for (int i = 0; i < count; ++i) {
    JSObject* cpu = jsCast<JSObject*>(NewPlainObject(exec));
    SetProperty(exec, cpu, "model", NewString(vm, infos[i].model));
    SetProperty(exec, cpu, "speed", NewNumber(vm, infos[i].speed));
    // times: { user, nice, sys, idle, irq } (ms)
    JSObject* times = jsCast<JSObject*>(NewPlainObject(exec));
    SetProperty(exec, times, "user", NewNumber(vm, infos[i].cpu_times.user));
    SetProperty(exec, times, "nice", NewNumber(vm, infos[i].cpu_times.nice));
    SetProperty(exec, times, "sys", NewNumber(vm, infos[i].cpu_times.sys));
    SetProperty(exec, times, "idle", NewNumber(vm, infos[i].cpu_times.idle));
    SetProperty(exec, times, "irq", NewNumber(vm, infos[i].cpu_times.irq));
    SetProperty(exec, cpu, "times", times);
    arr->putIndexProperty(exec, i, cpu);
  }
  uv_free_cpu_info(infos, count);
  return JSValue::encode(arr);
}

EncodedJSValue js_version(ExecState* exec) {
  return JSValue::encode(NewString(exec->vm(), uv_os_getpid() ? "22.11.0" : "22.11.0"));
}

// Parses a sockaddr into a JS object { address, netmask, family, internal,
// cidr, mac } (lib/os.js passes it through mostly unchanged).
JSValue InterfaceToJs(ExecState* exec, const uv_interface_address_t* iface) {
  VM& vm = exec->vm();
  JSObject* obj = jsCast<JSObject*>(NewPlainObject(exec));
  char host[NI_MAXHOST];
  socklen_t len = sizeof(host);

  SetProperty(exec, obj, "name", NewString(vm, iface->name));
  SetProperty(exec, obj, "internal", jsBoolean(iface->is_internal));

  if (iface->address.address4.sin_family == AF_INET) {
    if (uv_ip4_name(&iface->address.address4, host, len) == 0) {
      SetProperty(exec, obj, "address", NewString(vm, host));
    }
    SetProperty(exec, obj, "family", NewString(vm, "IPv4"));
  } else if (iface->address.address4.sin_family == AF_INET6) {
    if (uv_ip6_name(&iface->address.address6, host, len) == 0) {
      SetProperty(exec, obj, "address", NewString(vm, host));
    }
    SetProperty(exec, obj, "family", NewString(vm, "IPv6"));
  } else {
    SetProperty(exec, obj, "address", NewString(vm, ""));
    SetProperty(exec, obj, "family", NewString(vm, ""));
  }

  char mac[18] = {0};
  if (iface->phys_addr_len > 0) {
    snprintf(mac, sizeof(mac), "%02x:%02x:%02x:%02x:%02x:%02x",
             iface->phys_addr[0], iface->phys_addr[1], iface->phys_addr[2],
             iface->phys_addr[3], iface->phys_addr[4], iface->phys_addr[5]);
  }
  SetProperty(exec, obj, "mac", NewString(vm, mac));
  return obj;
}

EncodedJSValue js_networkInterfaces(ExecState* exec) {
  uv_interface_address_t* infos = nullptr;
  int count = 0;
  if (uv_interface_addresses(&infos, &count) != 0) {
    return JSValue::encode(NewPlainObject(exec));
  }
  VM& vm = exec->vm();
  JSObject* result = jsCast<JSObject*>(NewPlainObject(exec));
  for (int i = 0; i < count; ++i) {
    std::string name(infos[i].name);
    JSValue addr = InterfaceToJs(exec, &infos[i]);
    JSValue list = GetProperty(exec, jsCast<JSObject*>(result), name.c_str());
    JSObject* arr;
    if (list.isUndefined()) {
      arr = jsCast<JSObject*>(NewPlainObject(exec));
      SetProperty(exec, jsCast<JSObject*>(result), name.c_str(), arr);
    } else {
      arr = jsCast<JSObject*>(list);
    }
    arr->putIndexProperty(exec, arr->getArrayLength(), addr);
  }
  uv_free_interface_addresses(infos, count);
  return JSValue::encode(result);
}

EncodedJSValue js_userInfo(ExecState* exec) {
  // options: { uid, gid, encoding } — uid/gid lookups or the current user.
  int64_t uid_q = -1;
  int64_t gid_q = -1;
  JSValue uid_v = exec->argument(0);
  JSValue gid_v = exec->argument(1);
  if (!uid_v.isUndefined()) uid_q = static_cast<int64_t>(uid_v.toNumber(exec));
  if (!gid_v.isUndefined()) gid_q = static_cast<int64_t>(gid_v.toNumber(exec));

  passwd pwd;
  passwd* result = nullptr;
  char buf[1024];
  if (getpwuid_r(static_cast<uid_t>(uid_q < 0 ? getuid() : uid_q), &pwd, buf,
                 sizeof(buf), &result) != 0 || result == nullptr) {
    return JSValue::encode(jsNull());
  }
  VM& vm = exec->vm();
  JSObject* obj = jsCast<JSObject*>(NewPlainObject(exec));
  SetProperty(exec, obj, "username", NewString(vm, Utf8FromC(pwd.pw_name)));
  SetProperty(exec, obj, "uid", NewNumber(vm, pwd.pw_uid));
  SetProperty(exec, obj, "gid", NewNumber(vm, pwd.pw_gid));
  SetProperty(exec, obj, "shell", NewString(vm, Utf8FromC(pwd.pw_shell)));
  SetProperty(exec, obj, "homedir", NewString(vm, Utf8FromC(pwd.pw_dir)));
  return JSValue::encode(obj);
}

EncodedJSValue js_homeDir(ExecState* exec) {
  const char* home = getenv("HOME");
  if (!home) {
    passwd pwd;
    if (getpwuid(getuid(), &pwd) == &pwd && pwd.pw_dir) home = pwd.pw_dir;
  }
  return JSValue::encode(NewString(exec->vm(), home ? home : "/"));
}

EncodedJSValue js_getPriority(ExecState* exec) {
  pid_t pid = static_cast<pid_t>(exec->argument(0).toNumber(exec));
  errno = 0;
  int prio = getpriority(PRIO_PROCESS, pid);
  if (errno != 0) {
    exec->throwException(exec, NewSystemError(exec, -errno, "getpriority", ""));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(NewNumber(exec->vm(), prio));
}

EncodedJSValue js_setPriority(ExecState* exec) {
  pid_t pid = static_cast<pid_t>(exec->argument(0).toNumber(exec));
  int prio = static_cast<int>(exec->argument(1).toNumber(exec));
  if (setpriority(PRIO_PROCESS, pid, prio) != 0) {
    exec->throwException(exec, NewSystemError(exec, -errno, "setpriority", ""));
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_getuid(ExecState* exec) {
  return JSValue::encode(NewNumber(exec->vm(), getuid()));
}
EncodedJSValue js_getgid(ExecState* exec) {
  return JSValue::encode(NewNumber(exec->vm(), getgid()));
}
EncodedJSValue js_geteuid(ExecState* exec) {
  return JSValue::encode(NewNumber(exec->vm(), geteuid()));
}
EncodedJSValue js_getegid(ExecState* exec) {
  return JSValue::encode(NewNumber(exec->vm(), getegid()));
}

EncodedJSValue js_groups(ExecState* exec) {
  // gid_t groups[NGROUPS_MAX] is small; getgroups(0, NULL) then fill.
  int ngroups = getgroups(0, nullptr);
  if (ngroups <= 0) return JSValue::encode(NewPlainObject(exec));
  std::vector<gid_t> gids(static_cast<size_t>(ngroups));
  if (getgroups(ngroups, gids.data()) < 0) return JSValue::encode(NewPlainObject(exec));
  VM& vm = exec->vm();
  JSObject* arr = jsCast<JSObject*>(NewPlainObject(exec));
  for (size_t i = 0; i < gids.size(); ++i) {
    arr->putIndexProperty(exec, i, NewNumber(vm, gids[i]));
  }
  return JSValue::encode(arr);
}

JSValueRef ProvideOs(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  CallFrameTrampoline frame(global);
  ExecState* exec = &frame;
  VM& vm = global->vm();
  JSObject* binding =
      jsCast<JSObject*>(JSC::constructWithoutArguments(exec, global->objectStructure(),
                                                       ConstructMode::NonCustom));

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(exec, binding, prop,
                JSFunction::create(vm, global, 0, prop, fn));
  };

  add("tmpdir", js_tmpdir);
  add("hostname", js_hostname);
  add("release", js_release);
  add("type", js_type);
  add("machine", js_machine);
  add("uptime", js_uptime);
  add("loadavg", js_loadavg);
  add("totalmem", js_totalmem);
  add("freemem", js_freemem);
  add("cpus", js_cpus);
  add("version", js_version);
  add("networkInterfaces", js_networkInterfaces);
  add("userInfo", js_userInfo);
  add("getPriority", js_getPriority);
  add("setPriority", js_setPriority);
  add("homeDir", js_homeDir);
  add("getuid", js_getuid);
  add("getgid", js_getgid);
  add("geteuid", js_geteuid);
  add("getegid", js_getegid);
  add("groups", js_groups);

  return JSValue::encode(binding);
}

const BindingRegistrar kOsRegistrar("os", ProvideOs);

}  // namespace
}  // namespace cork

#endif  // CORK_HAS_JSC