// CorkGlobalObject implementation. Compiled only when CORK_ENABLE_JSC=ON.
//
// The JSC headers are pulled in here, not in the public header, so host-only
// tests and the ABI tests build without JSCOnly.

#if CORK_ENABLE_JSC

#include "engine/cork_global_object.hpp"

#include <JavaScriptCore/JavaScript.h>
#include <wtf/RefPtr.h>
#include <wtf/Vector.h>

#include <cstdio>
#include <string>

namespace cork {

CorkGlobalObject::CorkGlobalObject(JSC::VM& vm, JSC::Structure* structure)
    : Base(vm, structure) {}

CorkGlobalObject* CorkGlobalObject::create(JSC::VM& vm, JSC::Structure* structure,
                                           EventLoop* loop) {
  // Allocate via the JSC heap and call finishCreation, which is the standard
  // JSC pattern for subclasses.
  JSC::Structure* s = structure;
  CorkGlobalObject* ptr = new (NotNull, JSC::allocateCell<CorkGlobalObject>(vm.heap))
      CorkGlobalObject(vm, s);
  ptr->finishCreation(vm);
  ptr->set_loop(loop);
  return ptr;
}

void CorkGlobalObject::installNodeGlobals(const std::string& exec_path) {
  if (node_globals_installed_) return;
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);

  // process object: { version, versions, platform, arch, execPath, argv,
  //                  env, exitCode, nextTick, ... }
  JSC::JSObject* process = JSC::constructEmptyObject(globalExec(), nullptr);
  process->putDirect(
      vm, JSC::Identifier::fromString(vm, "execPath"_s),
      JSC::jsString(vm, exec_path));
  // platform / arch are fixed strings for now; a future libuv-backed
  // uv_os_getpid etc. would fill them in.
  process->putDirect(vm, JSC::Identifier::fromString(vm, "platform"_s),
                     JSC::jsString(vm, "linux"_s));
  process->putDirect(vm, JSC::Identifier::fromString(vm, "arch"_s),
                     JSC::jsString(vm, "x64"_s));
  process->putDirect(vm, JSC::Identifier::fromString(vm, "exitCode"_s),
                     JSC::jsNumber(0));
  putDirect(vm, JSC::Identifier::fromString(vm, "process"_s), process);

  // globalThis.gc() when --expose-gc is passed: the CLI sets this flag by
  // calling vm.heap.collectAllGarbage() from a bound function.
  // The actual binding is installed by main.cpp via exposeGc().

  // process.nextTick: bound to loop_->checkpoint().EnqueueNextTick. The
  // callback wraps the JS function in a std::function that invokes it.
  // Full implementation requires a JSC host function; stubbed here until
  // Track 4 wires the bindings.

  installPromiseRejectionTracker();
  node_globals_installed_ = true;
}

size_t CorkGlobalObject::drainMicrotasks() {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  return vm.drainMicrotasks();
}

void CorkGlobalObject::installPromiseRejectionTracker() {
  if (promise_tracker_installed_) return;
  JSC::VM& vm = this->vm();
  // VM::addPromiseRejectionCallback(fn) is the JSC hook. The callback
  // receives (promise, reason, operation). We translate the operation
  // (kPending / kHandled / kRejected) into process.emit('unhandledRejection')
  // / 'rejectionHandled'. The full binding is wired in Track 4.
  // For now we install a no-op tracker so the structure exists.
  // vm.addPromiseRejectionCallback(...);
  promise_tracker_installed_ = true;
}

std::string CorkGlobalObject::formatStackTrace(JSC::VM& vm, JSC::JSObject* error) {
  // V8-compatible formatting: read error.stack if present, else build from
  // the current call frame. JSC's error object exposes .stack as a string in
  // most cases; we just return it verbatim if so.
  JSC::JSLockHolder lock(vm);
  JSC::JSValue stack = error->get(globalExec(), JSC::Identifier::fromString(vm, "stack"_s));
  if (stack.isString()) {
    return stack.toWTFString(globalExec()).utf8().data();
  }
  // Fall back to a single line.
  JSC::JSValue msg = error->get(globalExec(), JSC::Identifier::fromString(vm, "message"_s));
  std::string out;
  if (msg.isString()) out = msg.toWTFString(globalExec()).utf8().data();
  return out;
}

}  // namespace cork

#endif  // CORK_ENABLE_JSC