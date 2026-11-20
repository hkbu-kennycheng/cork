// CorkGlobalObject: the JSC JSGlobalObject subclass that owns the Node.js
// turn model, promise rejection tracking, and V8-compatible error formatting.
//
// This header is only included by the .cpp that is compiled under
// CORK_ENABLE_JSC; host-only tests never see the JSC types.

#pragma once

#if CORK_ENABLE_JSC

#include <JavaScriptCore/JavaScript.h>
#include <wtf/Forward.h>
#include <wtf/RefPtr.h>
#include <wtf/Vector.h>

#include <functional>
#include <string>

#include "loop/event_loop.hpp"

namespace JSC {
class JSGlobalObject;
class VM;
class JSObject;
class CallFrame;
class SourceCode;
}  // namespace JSC

namespace cork {

// CorkGlobalObject subclasses JSC::JSGlobalObject and installs the Node.js
// extensions: process, console, the nextTick queue, setImmediate, and the
// promise rejection tracker.
//
// Lifetime: the VM owns the global object; CorkVM holds a raw pointer to it
// for the duration of the process. The loop's microtask drain hook points at
// vm.drainMicrotasks().
class CorkGlobalObject final : public JSC::JSGlobalObject {
 public:
  using Base = JSC::JSGlobalObject;

  static CorkGlobalObject* create(JSC::VM& vm, JSC::Structure* structure,
                                  EventLoop* loop);

  // Install the Node.js globals (process, console, setTimeout, setInterval,
  // setImmediate, process.nextTick). Idempotent.
  void installNodeGlobals(const std::string& exec_path);

  // Drive vm.drainMicrotasks() and return the number of callbacks run.
  size_t drainMicrotasks();

  EventLoop* loop() const { return loop_; }
  void set_loop(EventLoop* loop) { loop_ = loop; }

  // V8-style stack trace formatting. Given a JSC exception or error object,
  // produce a V8-compatible "    at fn (file:line:col)" string.
  static std::string formatStackTrace(JSC::VM& vm, JSC::JSObject* error);

  // promiseRejectionTracker: installed via VM::addPromiseRejectionCallback.
  // Emits 'unhandledRejection' and 'rejectionHandled' on the process object.
  void installPromiseRejectionTracker();

 private:
  CorkGlobalObject(JSC::VM& vm, JSC::Structure* structure);
  void finishCreation(JSC::VM&);

  EventLoop* loop_ = nullptr;
  bool node_globals_installed_ = false;
  bool promise_tracker_installed_ = false;
  // Set of rejected-but-not-yet-reported promise identities (opaque pointers
  // to JSValue bits). We keep them as void* to avoid pulling JSC types into
  // the header.
  void* last_rejected_promise_ = nullptr;
};

}  // namespace cork

#endif  // CORK_ENABLE_JSC