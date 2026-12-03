// Cork — internalBinding('os'). See lib/os.js for the JS contract.
// POSIX syscalls wrapped libuv-style; on the target platform (Linux) the
// binding is thin.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/JSString.h>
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

using JSC::EncodedJSValue;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::jsNull;
using JSC::JSString;
using JSC::JSUint8Array;
using JSC::jsUndefined;
using JSC::VM;
using cork::bindings::SetProperty;
using cork::bindings::NewString;
using cork::bindings::NewNumber;


std::string Utf8FromC(const char* s) {
  return s ? std::string(s) : std::string();
}

EncodedJSValue js_tmpdir(JSGlobalObject* global, JSC::CallFrame* frame) {
  char buf[1024];
  size_t len = sizeof(buf);
  if (uv_os_tmpdir(buf, &len) == 0) return JSValue::encode(NewString(global->vm(), std::string(buf, len)));
  return JSValue::encode(NewString(global->vm(), "/tmp"));
}

EncodedJSValue js_hostname(JSGlobalObject* global, JSC::CallFrame* frame) {
  char buf[256];
  gethostname(buf, sizeof(buf));
  buf[sizeof(buf) - 1] = '\0';
  return JSValue::encode(NewString(global->vm(), buf));
}

EncodedJSValue js_release(JSGlobalObject* global, JSC::CallFrame* frame) {
  struct utsname u;
  if (uname(&u) == 0) return JSValue::encode(NewString(global->vm(), u.release));
  return JSValue::encode(NewString(global->vm(), ""));
}

EncodedJSValue js_type(JSGlobalObject* global, JSC::CallFrame* frame) {
  struct utsname u;
  if (uname(&u) == 0) return JSValue::encode(NewString(global->vm(), u.sysname));
  return JSValue::encode(NewString(global->vm(), "Linux"));
}

EncodedJSValue js_machine(JSGlobalObject* global, JSC::CallFrame* frame) {
  struct utsname u;
  if (uname(&u) == 0) return JSValue::encode(NewString(global->vm(), u.machine));
  return JSValue::encode(NewString(global->vm(), ""));
}

EncodedJSValue js_uptime(JSGlobalObject* global, JSC::CallFrame* frame) {
  // Node returns uptime in seconds as a float.
  double uptime = 0;
  uv_uptime(&uptime);
  return JSValue::encode(NewNumber(global->vm(), uptime));
}

EncodedJSValue js_loadavg(JSGlobalObject* global, JSC::CallFrame* frame) {
  double avg[3];
  uv_loadavg(avg);
  {
    VM& vm = global->vm();
    // Real Array (not plain object) so destructuring / Array.isArray work.
    JSC::JSArray* arr = JSC::constructEmptyArray(
        global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 3);
    for (int i = 0; i < 3; ++i) arr->putDirectIndex(global, i, NewNumber(vm, avg[i]));
    return JSValue::encode(arr);
  }
  return JSValue::encode(NewPlainObject(global));
}

EncodedJSValue js_totalmem(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint64_t mem = uv_get_total_memory();
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(mem)));
}

EncodedJSValue js_freemem(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint64_t mem = uv_get_free_memory();
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(mem)));
}

EncodedJSValue js_cpus(JSGlobalObject* global, JSC::CallFrame* frame) {
  uv_cpu_info_t* infos = nullptr;
  int count = 0;
  if (uv_cpu_info(&infos, &count) != 0) return JSValue::encode(NewPlainObject(global));
  VM& vm = global->vm();
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<uint32_t>(count));
  for (int i = 0; i < count; ++i) {
    JSObject* cpu = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
    SetProperty(global, cpu, "model", NewString(vm, infos[i].model));
    SetProperty(global, cpu, "speed", NewNumber(vm, infos[i].speed));
    // times: { user, nice, sys, idle, irq } (ms)
    JSObject* times = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
    SetProperty(global, times, "user", NewNumber(vm, infos[i].cpu_times.user));
    SetProperty(global, times, "nice", NewNumber(vm, infos[i].cpu_times.nice));
    SetProperty(global, times, "sys", NewNumber(vm, infos[i].cpu_times.sys));
    SetProperty(global, times, "idle", NewNumber(vm, infos[i].cpu_times.idle));
    SetProperty(global, times, "irq", NewNumber(vm, infos[i].cpu_times.irq));
    SetProperty(global, cpu, "times", times);
    arr->putDirectIndex(global, i, cpu);
  }
  uv_free_cpu_info(infos, count);
  return JSValue::encode(arr);
}

EncodedJSValue js_version(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewString(global->vm(), uv_os_getpid() ? "22.11.0" : "22.11.0"));
}

// Parses a sockaddr into a JS object { address, netmask, family, internal,
// cidr, mac } (lib/os.js passes it through mostly unchanged).
JSValue InterfaceToJs(JSGlobalObject* global, const uv_interface_address_t* iface) {
  VM& vm = global->vm();
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  char host[NI_MAXHOST];
  socklen_t len = sizeof(host);

  SetProperty(global, obj, "internal", JSC::jsBoolean(iface->is_internal));

#if !defined(CORK_ENABLE_RUST)
  auto count_prefix = [](const uint8_t* bytes, size_t n) -> int {
    int bits = 0;
    for (size_t i = 0; i < n; ++i) {
      bits += __builtin_popcount(static_cast<unsigned int>(bytes[i]));
    }
    return bits;
  };
#endif
  if (iface->address.address4.sin_family == AF_INET) {
    bool has_addr = (uv_ip4_name(&iface->address.address4, host, len) == 0);
    if (has_addr) SetProperty(global, obj, "address", NewString(vm, host));
    SetProperty(global, obj, "family", NewString(vm, "IPv4"));
    char mask[NI_MAXHOST] = {0};
    if (iface->netmask.netmask4.sin_family == AF_INET &&
        uv_ip4_name(&iface->netmask.netmask4, mask, sizeof(mask)) == 0) {
      SetProperty(global, obj, "netmask", NewString(vm, mask));
      if (has_addr) {
#if defined(CORK_ENABLE_RUST)
        char* cidr = cork_rust_os_format_cidr(
            host, std::strlen(host),
            reinterpret_cast<const uint8_t*>(&iface->netmask.netmask4.sin_addr), 4);
        SetProperty(global, obj, "cidr", NewString(vm, cidr ? cidr : ""));
        cork_rust_string_free(cidr);
#else
        int prefix = count_prefix(
            reinterpret_cast<const uint8_t*>(&iface->netmask.netmask4.sin_addr), 4);
        SetProperty(global, obj, "cidr",
                    NewString(vm, std::string(host) + "/" + std::to_string(prefix)));
#endif
      }
    }
  } else if (iface->address.address4.sin_family == AF_INET6) {
    bool has_addr = (uv_ip6_name(&iface->address.address6, host, len) == 0);
    if (has_addr) SetProperty(global, obj, "address", NewString(vm, host));
    SetProperty(global, obj, "family", NewString(vm, "IPv6"));
    SetProperty(global, obj, "scopeid",
                JSC::jsNumber(iface->address.address6.sin6_scope_id));
    char mask[NI_MAXHOST] = {0};
    if (iface->netmask.netmask6.sin6_family == AF_INET6 &&
        uv_ip6_name(&iface->netmask.netmask6, mask, sizeof(mask)) == 0) {
      SetProperty(global, obj, "netmask", NewString(vm, mask));
      if (has_addr) {
#if defined(CORK_ENABLE_RUST)
        char* cidr = cork_rust_os_format_cidr(
            host, std::strlen(host),
            iface->netmask.netmask6.sin6_addr.s6_addr, 16);
        SetProperty(global, obj, "cidr", NewString(vm, cidr ? cidr : ""));
        cork_rust_string_free(cidr);
#else
        int prefix = count_prefix(iface->netmask.netmask6.sin6_addr.s6_addr, 16);
        SetProperty(global, obj, "cidr",
                    NewString(vm, std::string(host) + "/" + std::to_string(prefix)));
#endif
      }
    }
  } else {
    SetProperty(global, obj, "address", NewString(vm, ""));
    SetProperty(global, obj, "family", NewString(vm, ""));
  }

  char mac[18] = {0};
#if defined(CORK_ENABLE_RUST)
  cork_rust_os_format_mac(reinterpret_cast<const uint8_t*>(iface->phys_addr), mac);
#else
  {
    snprintf(mac, sizeof(mac), "%02x:%02x:%02x:%02x:%02x:%02x",
             static_cast<unsigned char>(iface->phys_addr[0]),
             static_cast<unsigned char>(iface->phys_addr[1]),
             static_cast<unsigned char>(iface->phys_addr[2]),
             static_cast<unsigned char>(iface->phys_addr[3]),
             static_cast<unsigned char>(iface->phys_addr[4]),
             static_cast<unsigned char>(iface->phys_addr[5]));
  }
#endif
  SetProperty(global, obj, "mac", NewString(vm, mac));
  return obj;
}

EncodedJSValue js_networkInterfaces(JSGlobalObject* global, JSC::CallFrame* frame) {
  uv_interface_address_t* infos = nullptr;
  int count = 0;
  if (uv_interface_addresses(&infos, &count) != 0) {
    return JSValue::encode(NewPlainObject(global));
  }
  VM& vm = global->vm();
  JSObject* result = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  for (int i = 0; i < count; ++i) {
    std::string name(infos[i].name);
    JSValue addr = InterfaceToJs(global, &infos[i]);
    JSValue list = GetProperty(global, result, name.c_str());
    JSC::JSArray* arr;
    if (list.isUndefined()) {
      arr = JSC::constructEmptyArray(
          global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 0);
      SetProperty(global, result, name.c_str(), arr);
    } else {
      arr = dynamicDowncast<JSC::JSArray>(list);
    }
    arr->putDirectIndex(global, arr->getArrayLength(), addr);
  }
  uv_free_interface_addresses(infos, count);
  return JSValue::encode(result);
}

EncodedJSValue js_userInfo(JSGlobalObject* global, JSC::CallFrame* frame) {
  // options: { uid, gid, encoding } — uid/gid lookups or the current user.
  int64_t uid_q = -1;
  int64_t gid_q = -1;
  JSValue uid_v = frame->argument(0);
  JSValue gid_v = frame->argument(1);
  if (!uid_v.isUndefined()) uid_q = static_cast<int64_t>(uid_v.toNumber(global));
  if (!gid_v.isUndefined()) gid_q = static_cast<int64_t>(gid_v.toNumber(global));

  passwd pwd;
  passwd* result = nullptr;
  char buf[1024];
  if (getpwuid_r(static_cast<uid_t>(uid_q < 0 ? getuid() : uid_q), &pwd, buf,
                 sizeof(buf), &result) != 0 || result == nullptr) {
    return JSValue::encode(jsNull());
  }
  VM& vm = global->vm();
  JSObject* obj = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, obj, "username", NewString(vm, Utf8FromC(pwd.pw_name)));
  SetProperty(global, obj, "uid", NewNumber(vm, pwd.pw_uid));
  SetProperty(global, obj, "gid", NewNumber(vm, pwd.pw_gid));
  SetProperty(global, obj, "shell", NewString(vm, Utf8FromC(pwd.pw_shell)));
  SetProperty(global, obj, "homedir", NewString(vm, Utf8FromC(pwd.pw_dir)));
  return JSValue::encode(obj);
}

EncodedJSValue js_homeDir(JSGlobalObject* global, JSC::CallFrame* frame) {
  const char* home = getenv("HOME");
  if (!home) {
    passwd* pwd = getpwuid(getuid());
    if (pwd && pwd->pw_dir) home = pwd->pw_dir;
  }
  return JSValue::encode(NewString(global->vm(), home ? home : "/"));
}

EncodedJSValue js_getPriority(JSGlobalObject* global, JSC::CallFrame* frame) {
  pid_t pid = static_cast<pid_t>(frame->argument(0).toNumber(global));
  errno = 0;
  int prio = getpriority(PRIO_PROCESS, pid);
  if (errno != 0) {
    Throw(global, NewSystemError(global, -errno, "getpriority", ""));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(NewNumber(global->vm(), prio));
}

EncodedJSValue js_setPriority(JSGlobalObject* global, JSC::CallFrame* frame) {
  pid_t pid = static_cast<pid_t>(frame->argument(0).toNumber(global));
  int prio = static_cast<int>(frame->argument(1).toNumber(global));
  if (setpriority(PRIO_PROCESS, pid, prio) != 0) {
    Throw(global, NewSystemError(global, -errno, "setpriority", ""));
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_getuid(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), getuid()));
}
EncodedJSValue js_getgid(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), getgid()));
}
EncodedJSValue js_geteuid(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), geteuid()));
}
EncodedJSValue js_getegid(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), getegid()));
}

EncodedJSValue js_groups(JSGlobalObject* global, JSC::CallFrame* frame) {
  // gid_t groups[NGROUPS_MAX] is small; getgroups(0, NULL) then fill.
  int ngroups = getgroups(0, nullptr);
  if (ngroups <= 0) {
    return JSValue::encode(JSC::constructEmptyArray(
        global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 0));
  }
  std::vector<gid_t> gids(static_cast<size_t>(ngroups));
  if (getgroups(ngroups, gids.data()) < 0) {
    return JSValue::encode(JSC::constructEmptyArray(
        global, static_cast<JSC::ArrayAllocationProfile*>(nullptr), 0));
  }
  VM& vm = global->vm();
  JSC::JSArray* arr = JSC::constructEmptyArray(
      global, static_cast<JSC::ArrayAllocationProfile*>(nullptr),
      static_cast<uint32_t>(gids.size()));
  for (size_t i = 0; i < gids.size(); ++i) {
    arr->putDirectIndex(global, i, NewNumber(vm, gids[i]));
  }
  return JSValue::encode(arr);
}

EncodedJSValue ProvideOs(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding =
      JSC::constructEmptyObject(global, global->objectPrototype());

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn, JSC::ImplementationVisibility::Public));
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


}  // namespace

const BindingRegistrar kOsRegistrar("os", ProvideOs);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC