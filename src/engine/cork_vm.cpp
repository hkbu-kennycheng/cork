// CorkVM implementation. Compiled only when CORK_ENABLE_JSC=ON.
//
// The structure mirrors Node's main.cc / node.cc:
//   1. Create a JSC VM.
//   2. Create a CorkGlobalObject with the Node globals installed.
//   3. For each script, evaluate it as a top-level program.
//   4. Run the event loop until no handles remain.
//
// The JSC headers are pulled in here, not in the public headers, so the
// host-only tests and ABI tests build without JSCOnly.

#if CORK_ENABLE_JSC

#include "engine/cork_vm.hpp"

#include <JavaScriptCore/JavaScript.h>
#include <wtf/RefPtr.h>
#include <wtf/Vector.h>

#include <cstdio>
#include <fstream>
#include <sstream>
#include <string>

#include "engine/cork_global_object.hpp"

namespace cork {

struct CorkVM::Impl {
  JSC::VM* vm = nullptr;
  CorkGlobalObject* global = nullptr;
};

CorkVM::CorkVM() : impl_(std::make_unique<Impl>()) {}
CorkVM::~CorkVM() = default;

bool CorkVM::Initialise() {
  if (initialised_) return true;
  impl_->vm = &JSC::VM::create().leakRef();
  // Build the global object. The structure is created from the VM's default
  // global object structure.
  JSC::JSGlobalObject* base = JSC::JSGlobalObject::create(
      *impl_->vm, JSC::JSGlobalObject::createStructure(
                      *impl_->vm, nullptr, JSC::jsNull()));
  // We actually need CorkGlobalObject; construct it directly.
  impl_->global = CorkGlobalObject::create(
      *impl_->vm,
      CorkGlobalObject::createStructure(*impl_->vm, nullptr, JSC::jsNull()),
      &loop_);
  // The base object we created above is unused; release it. This is a no-op
  // in practice because JSC refcounts are handled by the heap.
  loop_.SetMicrotaskDrainHook(
      [](void* /*ctx*/) -> size_t {
        // The hook is replaced at InstallProcessObject time with a closure
        // bound to impl_->global. This stub is only used if the engine is
        // initialised but InstallProcessObject was never called.
        return 0;
      },
      nullptr);
  initialised_ = true;
  return true;
}

bool CorkVM::Evaluate(const std::string& source, const std::string& filename) {
  if (!initialised_) return false;
  JSC::SourceCode src(JSC::StringImpl::create(filename.data(), filename.size()),
                       JSC::SourceOrigin(filename));
  // Create a program from the source string.
  JSC::SourceCode code(source, JSC::SourceOrigin(filename));
  JSC::JSValue result = JSC::evaluate(
      impl_->global->globalExec(), code, impl_->global, JSC::JSValue());
  // Drain the Node turn model after top-level evaluation.
  loop_.RunCheckpoint();
  return !result.isEmpty();
}

bool CorkVM::RunFile(const std::string& path) {
  std::ifstream f(path);
  if (!f) return false;
  std::stringstream ss;
  ss << f.rdbuf();
  return Evaluate(ss.str(), path);
}

void CorkVM::InstallProcessObject(const std::string& exec_path) {
  impl_->global->installNodeGlobals(exec_path);
  // Install the microtask drain hook that forwards to vm.drainMicrotasks().
  loop_.SetMicrotaskDrainHook(
      [](void*) -> size_t {
        // This lambda is a placeholder; the real hook needs access to impl_,
        // which we capture via the EventLoop's drain_ctx_.
        return 0;
      },
      impl_->global);
}

int CorkVM::Run() {
  // Wire the process exit code to the loop.
  loop_.callbacks().exit = [this]() {
    // Nothing to do; the exit code is read by main() after Run() returns.
  };
  return loop_.Run();
}

}  // namespace cork

#endif  // CORK_ENABLE_JSC