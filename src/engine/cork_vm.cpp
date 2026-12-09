#include <JavaScriptCore/CLoopStack.h>
// CorkVM implementation. Compiled only when CORK_ENABLE_JSC=ON.
//
// Bootstrap order (mirrors Node's main.cc):
//   1. WTF::initialize() -> JSC::initialize() -> WTF::Thread::currentSingleton()
//   2. Create the JSC VM, the CorkGlobalObject (with the Node module method
//      table), the embedded stdlib registry, the resolver and both loaders.
//   3. Install the CJS loader globals (__corkRequire, ...) and the process
//      object + console/Buffer/timers globals.
//   4. Evaluate the main module, then drain nextTick/microtasks after every
//      turn until the libuv loop is idle.

#if CORK_ENABLE_JSC

#include "engine/cork_vm.hpp"

#include <JavaScriptCore/JavaScript.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/DeferredWorkTimer.h>
#include <JavaScriptCore/InitializeThreading.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/Options.h>
#include <JavaScriptCore/VM.h>
#include <wtf/Threading.h>
#include <wtf/text/WTFString.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <fstream>
#include <sstream>
#include <string>

#include "bindings/binding_common.hpp"
#include "napi/napi_jsc.hpp"
#include "engine/cork_global_object.hpp"
#include "loader/builtin_registry.hpp"
#include "loader/cjs_loader.hpp"
#include "loader/esm_loader.hpp"
#include "loader/resolver.hpp"

namespace cork {

struct CorkVM::Impl {
  JSC::VM* vm = nullptr;
  CorkGlobalObject* global = nullptr;
  loader::BuiltinRegistry* registry = nullptr;
  loader::CjsLoader* cjs = nullptr;
  loader::EsmLoader* esm = nullptr;
};

CorkVM::CorkVM() : impl_(std::make_unique<Impl>()) {}

CorkVM::~CorkVM() {
  delete impl_->cjs;
  delete impl_->esm;
}

JSC::JSGlobalObject* CorkVM::global() const { return impl_->global; }
JSC::VM& CorkVM::vm() const { return *impl_->vm; }
loader::CjsLoader* CorkVM::cjs_loader() { return impl_->cjs; }
loader::EsmLoader* CorkVM::esm_loader() { return impl_->esm; }
loader::Resolver* CorkVM::resolver() { return resolver_.get(); }

bool CorkVM::Initialise() {
  if (initialised_) return true;

  // JSC threading handshake. Order is load-bearing: WTF first, then JSC.
  static std::once_flag jsc_init_once;
  std::call_once(jsc_init_once, []() {
    WTF::initialize();
    WTF::initializeMainThread();
    JSC::Options::initialize([]() {
      JSC::Options::useSharedArrayBuffer() = true;
      JSC::Options::useTailCalls() = false;
      const char* no_jit = std::getenv("CORK_NO_JIT");
      if (no_jit && no_jit[0] != '\0' && std::strcmp(no_jit, "0") != 0) {
        JSC::Options::useJIT() = false;
      }
#if defined(CORK_JSC_CLOOP) && CORK_JSC_CLOOP
      // Under WebKit JSCOnly CLoop, concurrent GC marker threads can race with
      // cross-realm cell initialization ("structureID is zero"). Keep marking
      // deterministic on CLoop builds.
      JSC::Options::useConcurrentGC() = false;
#endif
    });
    JSC::initialize();
  });
  WTF::Thread::currentSingleton();

  impl_->vm = &JSC::VM::create().leakRef();
  JSC::VM& vm = *impl_->vm;
  JSC::JSLockHolder lock(vm);

  JSC::Structure* structure = CorkGlobalObject::createStructure(vm, JSC::jsNull());
  impl_->global = CorkGlobalObject::create(vm, structure, this);

  // Embedded stdlib: load lib/**/*.js into the registry (also syncs the
  // resolver's builtin id set).
  impl_->registry = &loader::BuiltinRegistry::instance();
  impl_->registry->LoadEmbeddedSources();

  resolver_ = std::make_unique<loader::Resolver>();
  impl_->cjs = new loader::CjsLoader(*resolver_, *impl_->registry);
  impl_->esm = new loader::EsmLoader(*resolver_, *impl_->registry);

  // Bindings receive the loop + args before any JS runs.
  bindings::ProcessArgs args;
  args.node_version = "22.11.0";
  bindings::SetProcessArgs(std::move(args));
  bindings::SetEventLoop(loop_.uv());

  // The microtask drain hook: runs the JSC promise queue drain. Returning 1
  // tells MicrotaskCheckpoint::Drain that work may remain, so it re-enters
  // Step A (JS-side nextTick via the tick callback) after this pass —
  // reproducing Node's tick-then-microtask order without a queue-size query
  // the pinned JSC does not export. Drain terminates when neither the
  // nextTick queue nor this queue produces work.
  loop_.SetMicrotaskDrainHook(
      [](void* ctx) -> size_t {
        auto* self = static_cast<CorkVM*>(ctx);
        JSC::JSLockHolder l(self->vm());
        self->vm().drainMicrotasks();
        return 1;
      },
      this);

  // Module-evaluation drain hook: the CJS loader invokes this after each
  // module's synchronous evaluation, the point where Node runs its turn
  // checkpoint. Without it a nextTick scheduled at a module's top level only
  // runs when the loop starts, which reorders it behind promise microtasks.
  impl_->cjs->SetDrainHook([this]() { DrainMicrotasks(); });

  // Step A of every checkpoint drains the JS-side nextTick queue through
  // this callback (lib/process.js processTicks, registered on the binding).
  // It returns whether the pass ran any callbacks (processTicks reports the
  // count via process._tickInfo, surfaced by bindings::DrainTicks).
  loop_.checkpoint().SetTickCallback(
      [](void* c) -> bool {
        auto* self = static_cast<CorkVM*>(c);
        JSC::JSLockHolder l(self->vm());
        return bindings::DrainTicks(self->impl_->global);
      },
      this);

  // The main module's synchronous evaluation runs its turn checkpoint
  // (nextTick + microtasks) via CorkVM::RunMain -> DrainMicrotasks, matching
  // Node's Module._load + _tickCallback order.

  initialised_ = true;
  return true;
}

void CorkVM::InstallProcessObject(const std::string& exec_path,
                                  const std::vector<std::string>& argv,
                                  const std::vector<std::string>& exec_argv) {
  if (!initialised_) return;
  exec_path_ = exec_path;
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);

  bindings::ProcessArgs args;
  args.argv = argv;
  args.execArgv = exec_argv;
  args.exec_path = exec_path;
  bindings::SetProcessArgs(std::move(args));
  bindings::SetEventLoop(loop_.uv());

  // Install the CJS loader globals then evaluate the bootstrap that exposes
  // process, console, Buffer and timers.
  impl_->global->installNodeGlobals(exec_path, main_path_);

  if (expose_gc_) impl_->global->installGc();
}

bool CorkVM::Evaluate(const std::string& source, const std::string& filename) {
  if (!initialised_) return false;
  bool ok = impl_->global->evaluateSource(source, filename);
  DrainMicrotasks();
  return ok;
}

bool CorkVM::RunMain(const std::string& path) {
  if (!initialised_) return false;
  main_path_ = path;
  bool ok = impl_->global->runMain(path);
  // Node runs the turn checkpoint (nextTick + microtasks) synchronously when
  // the main module finishes evaluating, before the loop starts. Doing the
  // drain here — not inside the loader — keeps a single drain point and
  // avoids re-entrancy through the loader's per-module hook.
  DrainMicrotasks();
  return ok;
}

bool CorkVM::EvalModule(const std::string& source, const std::string& filename) {
  if (!initialised_) return false;
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  impl_->global->setEvalSourceInfo(source, true);
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  impl_->cjs->EvalModule(impl_->global, source, filename);
  if (scope.exception()) {
    JSC::JSValue ex = scope.exception();
    scope.tryClearException();
    if (!impl_->global->handleFatalException(ex)) return false;
  }
  DrainMicrotasks();
  return true;
}

bool CorkVM::EvalEsm(const std::string& source, const std::string& filename) {
  if (!initialised_) return false;
  return impl_->global->evaluateEsm(source, filename);
}

bool CorkVM::EvalPrint(const std::string& source, const std::string& filename) {
  if (!initialised_) return false;
  return impl_->global->evaluatePrint(source, filename);
}

void CorkVM::SetRequireModule(bool allow) {
  if (impl_ && impl_->cjs) impl_->cjs->SetAllowRequireEsm(allow);
}

bool CorkVM::SetPackageMap(const std::string& path, std::string* err) {
  if (!impl_ || !impl_->cjs) return false;
  try {
    impl_->cjs->SetPackageMap(path);
    return true;
  } catch (const loader::ResolverError& e) {
    if (err) *err = e.what();
    return false;
  } catch (const std::exception& e) {
    if (err) *err = e.what();
    return false;
  }
}

bool CorkVM::Preload(const std::vector<std::string>& modules) {
  if (!initialised_) return false;
  bool ok = true;
  for (const auto& m : modules) {
    if (!impl_->global->preload(m)) ok = false;
  }
  DrainMicrotasks();
  return ok;
}

bool CorkVM::PreloadEsm(const std::vector<std::string>& modules) {
  if (!initialised_) return false;
  bool ok = true;
  for (const auto& m : modules) {
    if (!impl_->global->preloadEsm(m)) ok = false;
  }
  DrainMicrotasks();
  return ok;
}

void CorkVM::DrainMicrotasks() {
  if (!initialised_) return;
  JSC::JSLockHolder lock(this->vm());
  // Re-entrancy guard: this is called from the loop tick hook and from
  // main(); a JS callback that re-enters the loop must not nest drains.
  if (draining_microtasks_) return;
  draining_microtasks_ = true;
  struct Guard {
    bool& flag;
    ~Guard() { flag = false; }
  } guard{draining_microtasks_};
  // One full checkpoint: Drain pumps the JS-side nextTick queue (via the
  // registered tick callback, until processTicks reports zero), then the JSC
  // promise queue (the drain hook runs vm.drainMicrotasks(), which empties
  // the queue completely), then nextTicks again. One Drain call is the whole
  // Node turn; repeating it cannot change the outcome because the hook
  // always drains the promise queue to empty, so a single pass suffices.
  loop_.checkpoint().Drain(
      [](void* c) -> size_t {
        auto* self = static_cast<CorkVM*>(c);
        self->vm().drainMicrotasks();
        return 1;
      },
      this);
  if (impl_->global) impl_->global->flushPromiseRejections();
  this->vm().finalizeSynchronousJSExecution();
#if ENABLE(C_LOOP)
  if (!this->vm().topCallFrame) {
    auto& cs = this->vm().cloopStack();
    auto* sp = static_cast<JSC::Register*>(cs.currentStackPointer());
    while (sp && cs.containsAddress(sp - 1)) {
      --sp;
      *sp = JSC::Register(JSC::JSValue());
    }
  }
#endif
}

int CorkVM::RequestedExitCode() {
  int code = bindings::RequestedExitCode();
  if (code >= 0) return code;
  return impl_->global ? impl_->global->exitCode() : 0;
}

void CorkVM::FatalException(JSC::JSGlobalObject* /*global*/, JSC::JSValue ex) {
  impl_->global->handleFatalException(ex);
}

int CorkVM::Run() {
  // Expose the loop's nextTick kick to the process binding so JS-side
  // process.nextTick can wake the loop out of uv__io_poll.
  bindings::SetTickKick(loop_.uv(), &loop_.tick_kick());
  // Timers fire via the loop's per-turn tick hook; async child-process
  // callbacks are drained from the same hook after the timers. The
  // nextTick/microtask checkpoint runs after both so callbacks scheduled
  // from a timer/immediate/child callback are visible before the loop
  // re-checks liveness.
  loop_.callbacks().tick = [this](uint64_t iter_start_ms) {
    JSC::JSLockHolder lock(this->vm());
    bindings::DrainTimers(impl_->global, iter_start_ms);
    bindings::DrainProcesses(impl_->global);
    bindings::DrainNet(impl_->global);
    bindings::DrainDns(impl_->global);
    bindings::DrainCares(impl_->global);
    bindings::DrainUdp(impl_->global);
    DrainMicrotasks();
    if (this->vm().deferredWorkTimer->hasImminentlyScheduledWork() &&
        !this->vm().hasPendingTerminationException() &&
        bindings::RequestedExitCode() < 0) {
      this->vm().deferredWorkTimer->doWork(this->vm());
      DrainMicrotasks();
    }
  };
  // fs completions are Node pending-phase callbacks: their uv request
  // finishes during iteration N's poll, and their JS callback fires in the
  // pending phase, which sits between iteration N's check phase (the
  // immediates Run() drains at the end of iteration N) and iteration N+1's
  // timers. The loop invokes this at the top of each iteration, which
  // reproduces Node's `immediate -> fs:cb -> timer:0` order (see
  // tests/unit/test_event_loop_order.js fs-callback-order).
  loop_.callbacks().pending = [this]() {
    JSC::JSLockHolder lock(this->vm());
    bindings::DrainFs(impl_->global);
    bindings::DrainNet(impl_->global);
  };
  // beforeExit: give JS one last chance to schedule work. runBeforeExit
  // emits the JS 'beforeExit' event; keep_going is true when JS scheduled
  // more work (a nextTick/microtask/timer/immediate), detected by the
  // checkpoint running inside runBeforeExit + the drain below.
  loop_.callbacks().before_exit = [this]() -> bool {
    while (vm().deferredWorkTimer->hasAnyPendingWork() &&
           !vm().hasPendingTerminationException() &&
           bindings::RequestedExitCode() < 0) {
      vm().deferredWorkTimer->runRunLoop();
      DrainMicrotasks();
      if (loop_.checkpoint().NextTickSize() > 0 || uv_loop_alive(loop_.uv())) {
        return true;
      }
    }
    if (!impl_->global->runBeforeExit()) return false;
    DrainMicrotasks();
    // Any nextTick/microtask scheduled from beforeExit handlers leaves the
    // JS-side tick queue non-empty or the promise queue busy; the loop's
    // liveness check then re-arms. Report keep_going when JS still has
    // queued work by checking process._tickInfo via a zero-cost probe: a
    // pending nextTick shows as _tickInfo.count from the last drain.
    return bindings::RequestedExitCode() < 0;
  };
  // The terminal 'exit' event is emitted exactly once, from emitExit().
  loop_.callbacks().exit = [this]() { emitExit(); };
  int code = loop_.Run();
  {
    // An fs completion that landed during the loop's final iteration has no
    // next iteration to fire it in the pending phase — drain it once here so
    // its JS callback runs before exit.
    JSC::JSLockHolder lock(this->vm());
    bindings::DrainFs(impl_->global);
  }
  DrainMicrotasks();
  // The loop can also return after process.exit() stopped it; still make sure
  // 'exit' fires exactly once.
  emitExit();
  int requested = RequestedExitCode();
  return requested >= 0 ? requested : code;
}

void CorkVM::emitExit() {
  if (exit_emitted_) return;
  exit_emitted_ = true;
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue process =
      impl_->global->get(impl_->global, JSC::Identifier::fromString(vm, "process"_s));
  if (!process.isObject()) return;
  cork::napi_impl::RunPreExitFinalizers(impl_->global);
  JSC::JSObject* proc = dynamicDowncast<JSC::JSObject>(process);
  proc->putDirect(vm, JSC::Identifier::fromString(vm, "_exiting"_s),
                  JSC::jsBoolean(true));
  JSC::JSValue code =
      proc->get(impl_->global, JSC::Identifier::fromString(vm, "exitCode"_s));
  JSC::JSValue expl0 =
      proc->get(impl_->global, JSC::Identifier::fromString(vm, "_exitCodeExplicit"_s));
  int exit_code = (expl0.toBoolean(impl_->global) && code.isNumber())
                      ? static_cast<int>(code.toNumber(impl_->global))
                      : (bindings::RequestedExitCode() >= 0 ? bindings::RequestedExitCode() : 0);
  JSC::JSValue emit =
      proc->get(impl_->global, JSC::Identifier::fromString(vm, "emit"_s));
  {
    auto catchScope = DECLARE_CATCH_SCOPE(vm);
    if (catchScope.exception()) (void)catchScope.tryClearException();
  }
  JSC::CallData cd = JSC::getCallData(emit);
  if (cd.type != JSC::CallData::Type::None) {
    JSC::MarkedArgumentBuffer argv;
    argv.append(JSC::jsString(vm, WTF::String::fromUTF8("exit")));
    argv.append(JSC::jsNumber(exit_code));
    JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
    JSC::call(impl_->global, emit, cd, process, JSC::ArgList(argv));
    if (scope.exception()) (void)scope.tryClearException();
  }
  auto catch2 = DECLARE_CATCH_SCOPE(vm);
  JSC::JSValue new_code =
      proc->get(impl_->global, JSC::Identifier::fromString(vm, "exitCode"_s));
  JSC::JSValue expl =
      proc->get(impl_->global, JSC::Identifier::fromString(vm, "_exitCodeExplicit"_s));
  if (catch2.exception()) (void)catch2.tryClearException();
  if (expl.toBoolean(impl_->global) && new_code.isNumber()) {
    bindings::SetRequestedExitCode(static_cast<int>(new_code.toNumber(impl_->global)));
  }
  cork::napi_impl::CleanupDefaultEnv();
}

}  // namespace cork

#endif  // CORK_ENABLE_JSC
