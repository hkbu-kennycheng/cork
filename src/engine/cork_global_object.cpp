#include <JavaScriptCore/CLoopStack.h>
#include "napi/napi_jsc.hpp"
// CorkGlobalObject implementation. Compiled only when CORK_ENABLE_JSC=ON.
//
// The JSC headers are pulled in here, not in the public header, so host-only
// tests and the ABI tests build without JSCOnly.

#if CORK_ENABLE_JSC

#include "engine/cork_global_object.hpp"

#include <JavaScriptCore/APICast.h>
#include <JavaScriptCore/ArgList.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/Error.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/Identifier.h>
#include <JavaScriptCore/InternalFunction.h>
#include <JavaScriptCore/JSCast.h>
#include <JavaScriptCore/JSCJSValuePropertyInlines.h>
#include <JavaScriptCore/JSCellInlines.h>
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/JSModuleRecord.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/runtime/JSModuleLoader.h>
#include <JavaScriptCore/JSPromise.h>
#include <JavaScriptCore/JSPromiseConstructor.h>
#include <JavaScriptCore/runtime/JSPromisePrototype.h>
#include <JavaScriptCore/JSCell.h>
#include <JavaScriptCore/JSSourceCode.h>
#include <JavaScriptCore/JSStringInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/ScriptFetchParameters.h>
#include <JavaScriptCore/ScriptFetcher.h>
#include <JavaScriptCore/SourceCode.h>
#include <JavaScriptCore/SourceOrigin.h>
#include <JavaScriptCore/SourceTaintedOrigin.h>
#include <JavaScriptCore/StructureInlines.h>
#include <JavaScriptCore/ErrorInstance.h>
#include <JavaScriptCore/Options.h>
#include <JavaScriptCore/NativeCallee.h>
#include <JavaScriptCore/StackVisitor.h>
#include <JavaScriptCore/CodeBlock.h>
#include <JavaScriptCore/FunctionExecutable.h>
#include <JavaScriptCore/Interpreter.h>
#include <JavaScriptCore/JSInternalFieldObjectImpl.h>
#include <JavaScriptCore/StackFrame.h>
#include <JavaScriptCore/VMEntryRecord.h>
#include <JavaScriptCore/LazyClassStructureInlines.h>
#include <JavaScriptCore/CrossTaskToken.h>
#include <JavaScriptCore/MicrotaskQueue.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/VM.h>
#include <wtf/text/MakeString.h>
#include <wtf/text/WTFString.h>

#include <cstdio>
#include <fstream>
#include <filesystem>
#include <string>
#include <mutex>
#include <unordered_set>
#include <unistd.h>
#include <vector>

#include "bindings/binding_common.hpp"
#include "engine/cork_vm.hpp"
#include "loader/builtin_registry.hpp"
#include "loader/cjs_loader.hpp"
#include "loader/esm_loader.hpp"
#include "loader/resolver.hpp"

namespace cork {

// internalBinding(name) — native binding registry lookup (defined below).
JSC::EncodedJSValue InternalBindingTrampoline(JSC::JSGlobalObject* global,
                                              JSC::CallFrame* frame);

namespace {

WTF::String ToWtf(const std::string& s) {
  return WTF::String::fromUTF8(std::span<const char>(s.data(), s.size()));
}

std::string FromWtf(const WTF::String& s) {
  auto utf8 = s.utf8();
  auto span = utf8.span();
  return std::string(span.data(), span.size());
}

// Root parent for builtin requires: bootstrap has no referencing module, so
// resolve builtins directly (they are looked up by id, ignoring the dir).
constexpr const char* kRootParent = "/";

// NOTE: JSValue::toWTFString / JSObject::get need a catchable ExceptionScope
// context; when called from a non-JS host stack (after evaluate() returns)
// they can silently yield an empty string. So this helper clears any pending
// exception first, stringifies on a guarded scope, and always falls back to
// "Error"/"<value>" so the fatal printout is never blank.
std::string SafeGetStringProp(JSC::JSGlobalObject* global, JSC::JSObject* obj,
                              WTF::ASCIILiteral key) {
  JSC::VM& vm = global->vm();
  auto guard = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue v = obj->get(global, JSC::Identifier::fromString(vm, key));
  if (guard.exception()) { guard.tryClearException(); return {}; }
  if (v.isUndefined() || v.isNull()) return {};
  WTF::String ws = v.toWTFString(global);
  if (guard.exception()) { guard.tryClearException(); return {}; }
  return FromWtf(ws);
}

std::string InspectValue(JSC::JSGlobalObject* global, JSC::JSValue value) {
  JSC::VM& vm = global->vm();
  auto guard = DECLARE_THROW_SCOPE(vm);
  guard.tryClearException();
  JSC::JSValue req = global->getDirect(
      vm, JSC::Identifier::fromString(vm, "__corkRequire"_s));
  if (req && req.isCallable()) {
    JSC::MarkedArgumentBuffer req_args;
    req_args.append(JSC::jsString(vm, WTF::String("util"_s)));
    JSC::JSValue util_v = JSC::call(
        global, req, JSC::getCallData(req), JSC::jsUndefined(),
        JSC::ArgList(req_args));
    if (guard.exception()) { (void)guard.tryClearException(); util_v = JSC::jsUndefined(); }
    if (JSC::JSObject* util_obj = dynamicDowncast<JSC::JSObject>(util_v)) {
      JSC::JSValue inspect_fn = util_obj->get(
          global, JSC::Identifier::fromString(vm, "inspect"_s));
      if (guard.exception()) { guard.tryClearException(); inspect_fn = JSC::jsUndefined(); }
      if (inspect_fn.isCallable()) {
        JSC::MarkedArgumentBuffer iargs;
        iargs.append(value);
        JSC::JSValue res = JSC::call(
            global, inspect_fn, JSC::getCallData(inspect_fn),
            util_v, JSC::ArgList(iargs));
        if (!guard.exception() && res.isString()) {
          WTF::String ws = res.toWTFString(global);
          if (!guard.exception()) return FromWtf(ws);
        }
        if (guard.exception()) guard.tryClearException();
      }
    }
  }
  if (value.isObject()) return "[Object]";
  JSC::JSString* s = value.toString(global);
  std::string result = (s && !guard.exception()) ? FromWtf(s->value(global)) : "";
  if (guard.exception()) guard.tryClearException();
  return result.empty() ? std::string("Uncaught exception") : result;
}

std::string LoadSourceContent(JSC::JSGlobalObject* global,
                              const std::string& file) {
  if (file == "[eval]" || (file.size() >= 7 && file.rfind("/[eval]") == file.size() - 7)) {
    if (JSC::JSValue ev = global->getDirect(
            global->vm(), JSC::Identifier::fromString(global->vm(), "__corkEvalSource"_s));
        ev && ev.isString()) {
      return FromWtf(ev.toWTFString(global));
    }
    return {};
  }
  std::string path = file;
  if (path.rfind("file://", 0) == 0) path = path.substr(7);
  std::ifstream ifs(path);
  if (!ifs) return {};
  return std::string(std::istreambuf_iterator<char>(ifs),
                     std::istreambuf_iterator<char>());
}

std::string ReadSourceLine(JSC::JSGlobalObject* global,
                           const std::string& file, unsigned line_1based,
                           unsigned* out_line_1based = nullptr) {
  if (out_line_1based) *out_line_1based = line_1based;
  if (line_1based == 0) return {};
  std::string content = LoadSourceContent(global, file);
  if (content.empty()) return {};
  std::vector<std::string> lines;
  size_t pos = 0;
  for (unsigned cur = 1; cur <= line_1based; ++cur) {
    size_t nl = content.find('\n', pos);
    std::string l = (nl == std::string::npos) ? content.substr(pos)
                                              : content.substr(pos, nl - pos);
    if (!l.empty() && l.back() == '\r') l.pop_back();
    lines.push_back(std::move(l));
    if (nl == std::string::npos) break;
    pos = nl + 1;
  }
  if (lines.size() < line_1based) return {};
  auto starts_with_throw = [](const std::string& s) {
    size_t p = 0;
    while (p < s.size() && (s[p] == ' ' || s[p] == '\t')) ++p;
    if (s.compare(p, 5, "throw") != 0) return false;
    if (p + 5 == s.size()) return true;
    char next = s[p + 5];
    return next == ' ' || next == '\t' || next == '{' || next == '[' || next == '(';
  };
  if (!starts_with_throw(lines[line_1based - 1])) {
    int balance = 0;
    for (size_t idx = line_1based; idx-- > 0;) {
      const std::string& ln = lines[idx];
      for (size_t k = ln.size(); k-- > 0;) {
        char ch = ln[k];
        if (ch == '}' || ch == ']' || ch == ')') ++balance;
        else if (ch == '{' || ch == '[' || ch == '(') --balance;
      }
      if (balance == 0 && starts_with_throw(ln)) {
        if (out_line_1based) *out_line_1based = static_cast<unsigned>(idx + 1);
        return ln;
      }
      if (balance < 0) break;
    }
  }
  return lines[line_1based - 1];
}

static thread_local std::string g_last_esm_specifier;

std::string FormatFatalException(JSC::JSGlobalObject* global,
                                 JSC::Exception* exc_ptr,
                                 JSC::JSValue thrown) {
  JSC::VM& vm = global->vm();
  auto guard = DECLARE_THROW_SCOPE(vm);
  guard.tryClearException();
  if (JSC::JSObject* obj = dynamicDowncast<JSC::JSObject>(thrown)) {
    std::string nm = SafeGetStringProp(global, obj, "name"_s);
    std::string msg = SafeGetStringProp(global, obj, "message"_s);
    std::string stack = SafeGetStringProp(global, obj, "stack"_s);
    const bool is_err =
        obj->inherits<JSC::ErrorInstance>() || !nm.empty() || !msg.empty() ||
        !stack.empty();
    if (is_err) {
      const std::string base_label = nm.empty() ? std::string("Error") : nm;
      std::string code = SafeGetStringProp(global, obj, "code"_s);
      const std::string label =
          (!code.empty() && code.rfind("ERR_", 0) == 0 && base_label.find('[') == std::string::npos)
              ? (base_label + " [" + code + "]")
              : base_label;
      bool msg_rewritten = false;
      std::string orig_msg = msg;
      if (base_label == "SyntaxError" && msg.rfind("Importing binding name '", 0) == 0) {
        size_t q2 = msg.find('\'', 24);
        if (q2 != std::string::npos) {
          std::string binding = msg.substr(24, q2 - 24);
          std::string spec = g_last_esm_specifier.empty() ? std::string("module") : g_last_esm_specifier;
          msg = "The requested module '" + spec + "' does not provide an export named '" + binding + "'";
          msg_rewritten = true;
        }
      }
      std::string tla_prefix;
      std::string req_mod = SafeGetStringProp(global, obj, "requiredModule"_s);
      if (!req_mod.empty()) {
        msg += "\nRequired module: " + req_mod;
      }
      std::string req_stack_str;
      {
        auto rscope = DECLARE_CATCH_SCOPE(vm);
        JSC::JSValue rstack = obj->get(global, JSC::Identifier::fromString(vm, "requireStack"_s));
        if (!rscope.exception() && rstack.isObject()) {
          JSC::JSObject* rarr = rstack.getObject();
          uint64_t rlen = rarr->get(global, vm.propertyNames->length).toUInt32(global);
          if (rlen > 0) {
            req_stack_str += "\nRequire stack:";
            for (uint64_t rk = 0; rk < rlen; ++rk) {
              JSC::JSValue rv = rarr->getIndex(global, static_cast<unsigned>(rk));
              if (rv.isString()) req_stack_str += "\n- " + FromWtf(rv.toWTFString(global));
            }
          }
        }
        if (rscope.exception()) (void)rscope.tryClearException();

        if (msg.find("--experimental-print-required-tla") == std::string::npos) {
          JSC::JSValue tlocs = obj->get(global, JSC::Identifier::fromString(vm, "topLevelAwaitLocations"_s));
          if (!rscope.exception() && tlocs.isObject()) {
            JSC::JSObject* tarr = tlocs.getObject();
            uint64_t tlen = tarr->get(global, vm.propertyNames->length).toUInt32(global);
            if (tlen > 0) {
              JSC::JSValue first = tarr->getIndex(global, 0);
              if (first.isObject()) {
                JSC::JSObject* fo = first.getObject();
                std::string u = SafeGetStringProp(global, fo, "url"_s);
                if (u.rfind("file://", 0) == 0) u = u.substr(7);
                int ln = fo->get(global, JSC::Identifier::fromString(vm, "line"_s)).toInt32(global);
                std::string sl = SafeGetStringProp(global, fo, "sourceLine"_s);
                tla_prefix = u + ":" + std::to_string(ln) + "\n" + sl + "\n^\n\n";
              }
            }
          }
          if (rscope.exception()) (void)rscope.tryClearException();
        }
      }
      std::string suffix = code.empty() ? std::string() : ("\n{\n  code: '" + code + "'\n}");
      if (!stack.empty()) {
        const std::string& header_msg = msg_rewritten ? orig_msg : msg;
        std::string plain_header =
            (nm.empty() ? std::string("Error") : nm) +
            (header_msg.empty() ? std::string() : ": " + header_msg);
        std::string stack_body = stack;
        if (stack == plain_header) {
          stack_body.clear();
        } else if (stack.rfind(plain_header + "\n", 0) == 0) {
          stack_body = stack.substr(plain_header.size() + 1);
        }
        if (msg_rewritten || !req_mod.empty() || !req_stack_str.empty()) {
          return tla_prefix + label + (msg.empty() ? std::string() : ": " + msg) +
                 req_stack_str +
                 (stack_body.empty() ? std::string() : "\n" + stack_body) + suffix;
        }
        if (stack == label || stack.rfind(label + "\n", 0) == 0 ||
            stack.rfind(label + ":", 0) == 0 || stack.rfind(label + " [", 0) == 0)
          return stack + suffix;
        return label + (msg.empty() ? std::string() : ": " + msg) +
               (stack_body.empty() ? std::string() : "\n" + stack_body) + suffix;
      }
      return label + (msg.empty() ? std::string() : ": " + msg) + suffix;
    }
  }
  std::string inspected = InspectValue(global, thrown);
  if (exc_ptr && !exc_ptr->stack().isEmpty()) {
    for (const JSC::StackFrame& frame : exc_ptr->stack()) {
      if (!frame.hasLineAndColumnInfo()) continue;
      std::string url = FromWtf(frame.sourceURL(vm));
      if (url.empty() || url.rfind("node:", 0) == 0 || url == "<bootstrap>") continue;
      JSC::LineColumn lc = frame.computeLineAndColumn();
      std::string path = (url.rfind("file://", 0) == 0) ? url.substr(7) : url;
      unsigned report_line = lc.line;
      std::string src_line = ReadSourceLine(global, path, lc.line, &report_line);
      if (!src_line.empty()) {
        return path + ":" + std::to_string(report_line) + "\n" + src_line +
               "\n^\n" + inspected + "\n\nNode.js v22.11.0";
      }
      break;
    }
  }
  return inspected;
}

}  // namespace


namespace {

JSC::JSValue CallAlsHookMethod(JSC::JSGlobalObject* global,
                               WTF::ASCIILiteral methodName,
                               JSC::JSValue arg,
                               bool hasArg) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  JSC::Symbol* sym = JSC::Symbol::create(
      vm, vm.symbolRegistry().symbolForKey("cork.alsHook"_s));
  JSC::JSValue hookVal = global->get(global, JSC::Identifier::fromUid(sym->uid()));
  if (scope.exception()) {
    (void)scope.tryClearException();
    return JSC::jsUndefined();
  }
  if (!hookVal.isObject()) return JSC::jsUndefined();
  JSC::JSObject* hookObj = hookVal.getObject();
  JSC::JSValue fnVal =
      hookObj->get(global, JSC::Identifier::fromString(vm, methodName));
  if (scope.exception()) {
    (void)scope.tryClearException();
    return JSC::jsUndefined();
  }
  auto callData = JSC::getCallData(fnVal);
  if (callData.type == JSC::CallData::Type::None) return JSC::jsUndefined();
  JSC::MarkedArgumentBuffer args;
  if (hasArg) args.append(arg);
  JSC::JSValue ret = JSC::call(global, fnVal, callData, hookObj, args);
  if (scope.exception()) {
    (void)scope.tryClearException();
    return JSC::jsUndefined();
  }
  return ret;
}

class CorkAlsMicrotaskDispatcher final : public JSC::MicrotaskDispatcher {
 public:
  static WTF::Ref<CorkAlsMicrotaskDispatcher> create(
      JSC::VM& vm, JSC::JSGlobalObject* globalObject, JSC::JSValue snapshot) {
    return WTF::adoptRef(*new CorkAlsMicrotaskDispatcher(vm, globalObject, snapshot));
  }

  JSC::QueuedTaskResult run(JSC::QueuedTask& task) final {
    JSC::JSGlobalObject* globalObject = global_.get();
    if (!globalObject) return JSC::QueuedTask::Result::Discard;
    JSC::VM& vm = globalObject->vm();
    JSC::JSValue prev =
        CallAlsHookMethod(globalObject, "swap"_s, snapshot_.get(), true);
    JSC::Strong<JSC::Unknown> rootedPrev(vm, prev);
    JSC::runMicrotaskWithDebugger(globalObject, vm, task);
    (void)CallAlsHookMethod(globalObject, "swap"_s, rootedPrev.get(), true);
    return JSC::QueuedTask::Result::Executed;
  }

  bool isRunnable() const final { return true; }

 private:
  CorkAlsMicrotaskDispatcher(JSC::VM& vm, JSC::JSGlobalObject* globalObject,
                             JSC::JSValue snapshot)
      : JSC::MicrotaskDispatcher(JSC::MicrotaskDispatcher::Type::JSCDebuggable),
        global_(vm, globalObject),
        snapshot_(vm, snapshot) {}

  JSC::Strong<JSC::JSGlobalObject> global_;
  JSC::Strong<JSC::Unknown> snapshot_;
};

class CorkAlsCrossTaskToken final : public JSC::CrossTaskToken {
 public:
  static WTF::Ref<CorkAlsCrossTaskToken> create() {
    return WTF::adoptRef(*new CorkAlsCrossTaskToken());
  }

  WTF::RefPtr<JSC::MicrotaskDispatcher> createMicrotaskDispatcher(
      JSC::VM& vm, JSC::JSGlobalObject* globalObject) final {
    if (!globalObject) return nullptr;
    JSC::JSValue snap =
        CallAlsHookMethod(globalObject, "capture"_s, JSC::jsUndefined(), false);
    if (snap.isUndefinedOrNull()) return nullptr;
    return CorkAlsMicrotaskDispatcher::create(vm, globalObject, snap);
  }

 private:
  CorkAlsCrossTaskToken() { setShouldPropagateToMicroTask(true); }
};

JSC_DEFINE_HOST_FUNCTION(SetAlsActiveTrampoline,
                         (JSC::JSGlobalObject* global, JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  bool active = frame->argument(0).toBoolean(global);
  if (active) {
    if (!vm.crossTaskToken()) {
      vm.setCrossTaskToken(CorkAlsCrossTaskToken::create());
    }
  } else {
    if (vm.crossTaskToken()) {
      vm.setCrossTaskToken(nullptr);
    }
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

}  // namespace

// internalBinding(name) — native binding registry lookup.
JSC_DEFINE_HOST_FUNCTION(InternalBindingTrampoline, (JSC::JSGlobalObject* global,
                                                    JSC::CallFrame* frame)) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  WTF::String name = frame->argument(0).toWTFString(global);
  RETURN_IF_EXCEPTION(scope, JSC::encodedJSUndefined());
  JSC::EncodedJSValue value = loader::BuiltinRegistry::instance().InternalBinding(
      global, FromWtf(name));
  if (!value) {
    JSC::throwTypeError(global, scope,
                        WTF::makeString("No such built-in module: "_s, name));
    return JSC::encodedJSUndefined();
  }
  return value;
}

// Static plumbing -----------------------------------------------------------

// ClassInfo.h's CREATE_METHOD_TABLE macro expands `JSCastingHelpers::...`
// unqualified (WebCore compiles it from inside namespace JSC). Alias it into
// `cork` so the macro expands correctly here.
namespace JSCastingHelpers = JSC::JSCastingHelpers;

namespace {

WTF::SymbolImpl& ErrorFrameTypesUid() {
  static WTF::SymbolImpl& uid =
      WTF::PrivateSymbolImpl::create(*WTF::String("cork.errorFrameTypes"_s).impl()).leakRef();
  return uid;
}

WTF::String ExtractReceiverTypeName(JSC::VM& vm,
                                    JSC::JSGlobalObject* globalObject,
                                    JSC::JSValue thisVal) {
  if (!thisVal || !thisVal.isObject()) return WTF::String();
  JSC::JSObject* recv = thisVal.getObject();
  if (recv == globalObject || recv->isGlobalObject() || recv->isCallable()) {
    return WTF::String();
  }
  JSC::JSObject* cur = recv;
  for (int depth = 0; depth < 8 && cur; ++depth) {
    if (cur->type() == JSC::ProxyObjectType) return WTF::String();
    JSC::PropertyOffset off =
        cur->getDirectOffset(vm, vm.propertyNames->constructor);
    if (off != JSC::invalidOffset) {
      JSC::JSValue ctorVal = cur->getDirect(off);
      if (!ctorVal || ctorVal.isGetterSetter() || !ctorVal.isObject()) {
        return WTF::String();
      }
      JSC::JSObject* ctorObj = ctorVal.getObject();
      WTF::String name;
      if (auto* jsFn = WTF::dynamicDowncast<JSC::JSFunction>(ctorObj)) {
        name = jsFn->nameWithoutGC(vm);
      } else if (auto* intFn =
                     WTF::dynamicDowncast<JSC::InternalFunction>(ctorObj)) {
        name = intFn->name();
      } else {
        JSC::PropertyOffset nameOff =
            ctorObj->getDirectOffset(vm, vm.propertyNames->name);
        if (nameOff != JSC::invalidOffset) {
          JSC::JSValue nameVal = ctorObj->getDirect(nameOff);
          if (auto* s = WTF::dynamicDowncast<JSC::JSString>(nameVal)) {
            name = s->tryGetValue();
          }
        }
      }
      if (name.isEmpty() || name == "Object"_s || name == "Function"_s) {
        return WTF::String();
      }
      return name;
    }
    JSC::JSValue protoVal = cur->getPrototypeDirect();
    if (!protoVal.isObject()) break;
    cur = protoVal.getObject();
  }
  return WTF::String();
}

void AttachFrameTypeNames(JSC::JSGlobalObject* globalObject,
                          JSC::CallFrame* callFrame,
                          JSC::ErrorInstance* errObj,
                          JSC::JSCell* subclassCaller) {
  if (!callFrame || !errObj || errObj->isStackOverflowError() ||
      errObj->isOutOfMemoryError()) {
    return;
  }
  JSC::VM& vm = globalObject->vm();
  size_t maxStackSize = globalObject->stackTraceLimit().value_or(
      JSC::Options::defaultErrorStackTraceLimit());
  if (maxStackSize == 0) return;

  size_t skippedFrames = 0;
  constexpr size_t kFramesToSkip = 1;
  bool foundCaller = (subclassCaller == nullptr);
  size_t recorded = 0;
  bool anyNonEmpty = false;
  WTF::StringBuilder sb;

  JSC::StackVisitor::visit(
      callFrame, vm, [&](JSC::StackVisitor& visitor) -> WTF::IterationStatus {
        if (recorded >= maxStackSize) return WTF::IterationStatus::Done;
        if (skippedFrames < kFramesToSkip) {
          skippedFrames++;
          return WTF::IterationStatus::Continue;
        }
        if (!foundCaller) {
          if (!visitor->callee().isNativeCallee() &&
              visitor->callee().asCell() == subclassCaller) {
            foundCaller = true;
          }
          skippedFrames++;
          return WTF::IterationStatus::Continue;
        }
        if (visitor->isImplementationVisibilityPrivate()) {
          return WTF::IterationStatus::Continue;
        }
        if (visitor->isNativeCalleeFrame()) {
          auto* nc = visitor->callee().asNativeCallee();
          if (nc->category() == JSC::NativeCallee::Category::InlineCache) {
            return WTF::IterationStatus::Continue;
          }
        }
        WTF::String typeName;
        if (!visitor->isInlinedDFGFrame() &&
            visitor->codeType() == JSC::StackVisitor::Frame::Function &&
            visitor->callFrame()) {
          typeName = ExtractReceiverTypeName(
              vm, globalObject, visitor->callFrame()->thisValue());
          if (!typeName.isEmpty()) anyNonEmpty = true;
        }
        if (recorded > 0) sb.append('\n');
        sb.append(typeName);
        recorded++;
        return WTF::IterationStatus::Continue;
      });

  if (anyNonEmpty) {
    errObj->putDirect(
        vm, JSC::Identifier::fromUid(ErrorFrameTypesUid()),
        JSC::jsString(vm, sb.toString()),
        static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
  }
}


// Layout mirror of JSC::JSPromiseReaction (not in PrivateHeaders) for reading
// the target promise of a pending promise's forwarding reaction.
struct PromiseReactionLayout : public JSC::JSCell {
  JSC::WriteBarrier<JSC::Unknown> m_promise;
  WTF::CompactPointerTuple<JSC::JSCell*, uint16_t> m_next;
};

static JSC::JSPromise* GetForwardedPromise(JSC::JSPromise* promise) {
  if (!promise || promise->status() != JSC::JSPromise::Status::Pending) {
    return nullptr;
  }
  const auto* packed = reinterpret_cast<
      const WTF::CompactPointerTuple<JSC::JSCell*, uint16_t>*>(
      reinterpret_cast<const uint8_t*>(promise) +
      JSC::JSPromise::offsetOfPacked());
  JSC::JSCell* payload = packed->pointer();
  if (!payload) return nullptr;

  // JSPromise m_packed flags bits 4-5 encode InlineReactionKind.
  auto reactionKind = static_cast<JSC::JSPromise::InlineReactionKind>(
      (packed->type() >> 4) & 0x3u);
  switch (reactionKind) {
    case JSC::JSPromise::InlineReactionKind::InternalMicrotask:
    case JSC::JSPromise::InlineReactionKind::FulfillHandler:
    case JSC::JSPromise::InlineReactionKind::RejectHandler:
      if (payload->type() == JSC::JSPromiseType) {
        return static_cast<JSC::JSPromise*>(payload);
      }
      return nullptr;
    case JSC::JSPromise::InlineReactionKind::None: {
      JSC::JSCell* cur = payload;
      for (unsigned hops = 0; cur && hops < 8; ++hops) {
        if (cur->type() != JSC::JSSlimPromiseReactionType &&
            cur->type() != JSC::JSFullPromiseReactionType) {
          return nullptr;
        }
        const auto* r = reinterpret_cast<const PromiseReactionLayout*>(cur);
        JSC::JSValue target = r->m_promise.get();
        if (target && target.isCell() && target.asCell()->type() == JSC::JSPromiseType) {
          return static_cast<JSC::JSPromise*>(target.asCell());
        }
        cur = r->m_next.pointer();
      }
      return nullptr;
    }
  }
  return nullptr;
}

static JSC::JSCell* GetDirectParentGeneratorFromPromise(
    JSC::JSPromise* promise) {
  if (!promise) return nullptr;
  JSC::JSValue ctx = promise->asyncStackTraceContext();
  if (!ctx) return nullptr;
  if (ctx.isCell() && ctx.asCell()->type() == JSC::JSAsyncFunctionGeneratorType) {
    return ctx.asCell();
  }
  if (ctx.isCell() && ctx.asCell()->type() == JSC::JSPromiseType) {
    JSC::JSValue parentCtx =
        static_cast<JSC::JSPromise*>(ctx.asCell())->asyncStackTraceContext();
    if (parentCtx && parentCtx.isCell() &&
        parentCtx.asCell()->type() == JSC::JSAsyncFunctionGeneratorType) {
      return parentCtx.asCell();
    }
  }
  return nullptr;
}

static JSC::JSCell* GetForwardedParentGeneratorFromPromise(
    JSC::JSPromise* awaitedPromise) {
  if (!awaitedPromise) return nullptr;
  JSC::JSPromise* visited[16];
  unsigned visitedCount = 0;
  JSC::JSPromise* cur = awaitedPromise;
  for (unsigned hop = 0; hop < 16; ++hop) {
    JSC::JSPromise* next = GetForwardedPromise(cur);
    if (!next || next == cur) return nullptr;
    for (unsigned i = 0; i < visitedCount; ++i) {
      if (visited[i] == next) return nullptr;
    }
    if (visitedCount < 16) visited[visitedCount++] = next;
    if (JSC::JSCell* parentGen = GetDirectParentGeneratorFromPromise(next)) {
      return parentGen;
    }
    cur = next;
  }
  return nullptr;
}

static JSC::JSPromise* GetAwaitedPromiseFromGenerator(JSC::JSCell* genCell) {
  if (!genCell || genCell->type() != JSC::JSAsyncFunctionGeneratorType) {
    return nullptr;
  }
  const auto* gen =
      reinterpret_cast<const JSC::JSInternalFieldObjectImpl<5>*>(genCell);
  // JSAsyncFunctionGenerator::Field::Context == 4
  JSC::JSValue ctxVal = gen->internalField(4).get();
  if (ctxVal && ctxVal.isCell() && ctxVal.asCell()->type() == JSC::JSPromiseType) {
    return static_cast<JSC::JSPromise*>(ctxVal.asCell());
  }
  return nullptr;
}

static JSC::JSFunction* GetAsyncFunctionFromGenerator(JSC::JSCell* genCell) {
  const auto* gen =
      reinterpret_cast<const JSC::JSInternalFieldObjectImpl<5>*>(genCell);
  // JSAsyncFunctionGenerator::Field::Next == 1
  return WTF::dynamicDowncast<JSC::JSFunction>(gen->internalField(1).get());
}

static JSC::BytecodeIndex ComputeAsyncGeneratorBytecodeIndex(
    JSC::CodeBlock* codeBlock, JSC::JSCell* genCell) {
  JSC::BytecodeIndex bytecodeIndex(0);
  const auto* gen =
      reinterpret_cast<const JSC::JSInternalFieldObjectImpl<5>*>(genCell);
  // JSAsyncFunctionGenerator::Field::State == 0
  JSC::JSValue stateValue = gen->internalField(0).get();
  if (stateValue.isInt32()) {
    int32_t state = stateValue.asInt32();
    size_t numberOfJumpTables = codeBlock->numberOfUnlinkedSwitchJumpTables();
    if (state > 0 && numberOfJumpTables > 0) {
      size_t lastTableIndex = numberOfJumpTables - 1;
      const JSC::UnlinkedSimpleJumpTable& jumpTable =
          codeBlock->unlinkedSwitchJumpTable(static_cast<int>(lastTableIndex));
      int32_t offset = jumpTable.offsetForValue(state);
      if (offset > 0) bytecodeIndex = JSC::BytecodeIndex(static_cast<uint32_t>(offset));
    }
  }
  return bytecodeIndex;
}

// JSC's built-in Interpreter::getAsyncStackTrace stops when an async function
// returns a Promise without `await` (e.g. `async function get() { return this.request(); }`),
// because the inner promise's forwarding reaction has `asyncStackTraceContext() == undefined`.
// Walk past such forwarded pending promises to append the missing parent async frames.
static void AppendForwardedAsyncStackFrames(
    JSC::VM& vm, JSC::CallFrame* callFrame, JSC::JSCell* owner,
    WTF::Vector<JSC::StackFrame>& stackTrace, size_t framesToSkip,
    size_t maxStackSize, JSC::JSCell* caller) {
  if (!JSC::Options::useAsyncStackTrace() || !callFrame || maxStackSize == 0) {
    return;
  }

  size_t skippedFrames = 0;
  bool foundCaller = !caller;
  size_t syncCount = 0;
  JSC::JSCell* originGenerator = nullptr;
  size_t asyncInsertPos = 0;
  JSC::EntryFrame* previousEntryFrame = nullptr;
  size_t previousEntryFrameInsertPos = 0;

  auto updateOrigin = [&]() {
    auto* record = JSC::vmEntryRecord(previousEntryFrame);
    if (record && record->m_context &&
        record->m_context->type() == JSC::JSAsyncFunctionGeneratorType) {
      originGenerator = record->m_context;
      asyncInsertPos = previousEntryFrameInsertPos;
    }
  };

  JSC::StackVisitor::visit(
      callFrame, vm, [&](JSC::StackVisitor& visitor) -> WTF::IterationStatus {
        if (syncCount >= maxStackSize) return WTF::IterationStatus::Done;
        if (skippedFrames < framesToSkip) {
          skippedFrames++;
          return WTF::IterationStatus::Continue;
        }
        if (!foundCaller) {
          if (!visitor->callee().isNativeCallee() &&
              visitor->callee().asCell() == caller) {
            foundCaller = true;
          }
          skippedFrames++;
          return WTF::IterationStatus::Continue;
        }
        auto* currentEntryFrame = visitor->entryFrame();
        if (currentEntryFrame != previousEntryFrame && previousEntryFrame) {
          updateOrigin();
        }
        if (!visitor->isImplementationVisibilityPrivate()) {
          bool counted = true;
          if (visitor->isNativeCalleeFrame()) {
            auto* nc = visitor->callee().asNativeCallee();
            if (nc->category() == JSC::NativeCallee::Category::InlineCache) {
              counted = false;
            }
          }
          if (counted) {
            syncCount++;
            previousEntryFrame = currentEntryFrame;
            previousEntryFrameInsertPos = syncCount;
          }
        }
        return WTF::IterationStatus::Continue;
      });

  if (!originGenerator && previousEntryFrame) {
    updateOrigin();
  }
  if (!originGenerator) return;

  // Step 1: Advance through the direct chain already collected by JSC.
  size_t existingAsyncFrames = 0;
  JSC::JSCell* currentGen = originGenerator;
  JSC::JSPromise* gapPromise = nullptr;
  for (unsigned step = 0; currentGen && step < 64; ++step) {
    JSC::JSPromise* awaited = GetAwaitedPromiseFromGenerator(currentGen);
    if (!awaited) return;
    JSC::JSCell* directParent = GetDirectParentGeneratorFromPromise(awaited);
    if (!directParent) {
      gapPromise = awaited;
      break;
    }
    if (auto* fn = GetAsyncFunctionFromGenerator(directParent)) {
      if (!fn->isHostOrBuiltinFunction() && fn->jsExecutable()) {
        existingAsyncFrames++;
      }
    }
    currentGen = directParent;
  }
  if (!gapPromise || existingAsyncFrames >= maxStackSize) return;

  // Step 2: Cross the promise-forwarding gap and collect missing async frames.
  JSC::JSCell* nextGen = GetForwardedParentGeneratorFromPromise(gapPromise);
  if (!nextGen) return;

  WTF::Vector<JSC::StackFrame> extraFrames;
  for (unsigned step = 0;
       nextGen && (existingAsyncFrames + extraFrames.size()) < maxStackSize &&
       step < 64;
       ++step) {
    if (auto* fn = GetAsyncFunctionFromGenerator(nextGen)) {
      if (!fn->isHostOrBuiltinFunction()) {
        if (JSC::FunctionExecutable* executable = fn->jsExecutable()) {
          if (JSC::CodeBlock* codeBlock =
                  reinterpret_cast<JSC::CodeBlock*>(executable->codeBlockForCall())) {
            JSC::BytecodeIndex bytecodeIndex =
                ComputeAsyncGeneratorBytecodeIndex(codeBlock, nextGen);
            extraFrames.append(JSC::StackFrame(vm, owner, fn, codeBlock,
                                               bytecodeIndex,
                                               /* isAsyncFrame */ true));
          } else {
            extraFrames.append(
                JSC::StackFrame(vm, owner, fn, /* isAsyncFrame */ true));
          }
        }
      }
    }
    JSC::JSPromise* awaited = GetAwaitedPromiseFromGenerator(nextGen);
    if (!awaited) break;
    JSC::JSCell* parent = GetDirectParentGeneratorFromPromise(awaited);
    if (!parent) parent = GetForwardedParentGeneratorFromPromise(awaited);
    nextGen = parent;
  }

  if (extraFrames.isEmpty()) return;
  size_t insertPos = std::min(asyncInsertPos + existingAsyncFrames,
                              stackTrace.size());
  stackTrace.insertVector(insertPos, extraFrames);
}

static JSC::EncodedJSValue JSC_HOST_CALL_ATTRIBUTES
CorkErrorCaptureStackTrace(JSC::JSGlobalObject* globalObject,
                           JSC::CallFrame* callFrame) {
  JSC::VM& vm = globalObject->vm();
  auto scope = DECLARE_THROW_SCOPE(vm);
  if (!callFrame->argument(0).isObject()) {
    JSC::throwTypeError(
        globalObject, scope,
        "captureStackTrace expects the first argument to be an object"_s);
    return {};
  }
  JSC::JSObject* object = callFrame->argument(0).getObject();
  JSC::JSValue callerArg = callFrame->argument(1);
  JSC::JSCell* caller = (callerArg && callerArg.isCallable()) ? callerArg.asCell() : nullptr;

  WTF::Vector<JSC::StackFrame> stackTrace;
  constexpr size_t framesToSkip = 1;
  size_t limit = globalObject->stackTraceLimit().value_or(0);
  vm.interpreter.getStackTrace(object, stackTrace, framesToSkip, limit, caller);
  AppendForwardedAsyncStackFrames(vm, callFrame, object, stackTrace,
                                  framesToSkip, limit, caller);

  object->putDirect(
      vm, vm.propertyNames->stack,
      JSC::jsString(vm, JSC::Interpreter::stackTraceAsString(vm, stackTrace)),
      static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
  if (auto* errorInstance = WTF::dynamicDowncast<JSC::ErrorInstance>(object)) {
    errorInstance->setStackPropertyAlreadyMaterialized();
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

constexpr size_t kNumErrorCtors = 9;
std::mutex g_errorCtorHookMutex;
JSC::TaggedNativeFunction g_origErrorCall[kNumErrorCtors];
JSC::TaggedNativeFunction g_origErrorConstruct[kNumErrorCtors];

template <size_t N, bool IsConstruct>
JSC::EncodedJSValue JSC_HOST_CALL_ATTRIBUTES
CorkErrorCtorThunk(JSC::JSGlobalObject* globalObject,
                   JSC::CallFrame* callFrame) {
  auto origFn = IsConstruct ? g_origErrorConstruct[N] : g_origErrorCall[N];
  JSC::EncodedJSValue encoded = origFn(globalObject, callFrame);
  JSC::JSValue val = JSC::JSValue::decode(encoded);
  if (val.isObject()) {
    if (auto* errObj =
            WTF::dynamicDowncast<JSC::ErrorInstance>(val.getObject())) {
      JSC::JSCell* subclassCaller = nullptr;
      if constexpr (IsConstruct) {
        JSC::JSValue nt = callFrame->newTarget();
        if (nt.isObject() && nt.asCell() != callFrame->jsCallee()) {
          subclassCaller = nt.asCell();
        }
      }
      {
        JSC::VM& vm = globalObject->vm();
        bool mutated = false;
        {
          WTF::Locker locker { errObj->cellLock() };
          if (auto* trace = errObj->stackTrace()) {
            size_t beforeSize = trace->size();
            size_t limit = globalObject->stackTraceLimit().value_or(
                JSC::Options::defaultErrorStackTraceLimit());
            AppendForwardedAsyncStackFrames(vm, callFrame, errObj, *trace,
                                            1, limit, subclassCaller);
            mutated = (trace->size() != beforeSize);
          }
        }
        if (mutated) vm.writeBarrier(errObj);
      }
      AttachFrameTypeNames(globalObject, callFrame, errObj, subclassCaller);
    }
  }
  return encoded;
}

template <size_t N>
void HookErrorConstructor(JSC::JSObject* ctorObj) {
  auto* ctor = WTF::dynamicDowncast<JSC::InternalFunction>(ctorObj);
  if (!ctor) return;
  auto callThunk = JSC::toTagged(&CorkErrorCtorThunk<N, false>);
  auto constructThunk = JSC::toTagged(&CorkErrorCtorThunk<N, true>);
  {
    std::lock_guard<std::mutex> lock(g_errorCtorHookMutex);
    auto curCall = ctor->nativeFunctionFor(JSC::CodeSpecializationKind::CodeForCall);
    auto curConstruct =
        ctor->nativeFunctionFor(JSC::CodeSpecializationKind::CodeForConstruct);
    if (!g_origErrorCall[N] && curCall && curCall != callThunk) {
      g_origErrorCall[N] = curCall;
    }
    if (!g_origErrorConstruct[N] && curConstruct &&
        curConstruct != constructThunk) {
      g_origErrorConstruct[N] = curConstruct;
    }
  }
  if (g_origErrorCall[N]) {
    ctor->setNativeFunctionForDebugger(
        JSC::CodeSpecializationKind::CodeForCall, callThunk);
  }
  if (g_origErrorConstruct[N]) {
    ctor->setNativeFunctionForDebugger(
        JSC::CodeSpecializationKind::CodeForConstruct, constructThunk);
  }
}

void FormatMaterializedStack(JSC::ErrorInstance* thisObject,
                             JSC::JSGlobalObject* globalObject) {
  JSC::VM& vm = globalObject->vm();
  JSC::PropertyOffset offset =
      thisObject->getDirectOffset(vm, vm.propertyNames->stack);
  if (offset == JSC::invalidOffset) return;

  JSC::JSValue rawVal = thisObject->getDirect(offset);
  if (!rawVal.isString()) return;

  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  WTF::String rawStack = rawVal.toWTFString(globalObject);
  if (scope.exception()) {
    (void)scope.tryClearException();
    return;
  }

  static thread_local bool in_prepare_stack = false;
  if (!in_prepare_stack && !thisObject->isStackOverflowError() &&
      !thisObject->isOutOfMemoryError() && !vm.hasPendingTerminationException()) {
    JSC::JSValue errCtor = globalObject->getDirect(vm, vm.propertyNames->Error);
    if (JSC::JSObject* errCtorObj = errCtor.isObject() ? errCtor.getObject() : nullptr) {
      JSC::JSValue prep = errCtorObj->getDirect(
          vm, JSC::Identifier::fromString(vm, "prepareStackTrace"_s));
      if (prep && prep.isCallable()) {
        auto symUid = vm.symbolRegistry().symbolForKey("cork.formatPreparedStack"_s);
        JSC::JSValue helper = globalObject->getDirect(
            vm, JSC::Identifier::fromUid(symUid));
        if (helper && helper.isCallable()) {
          in_prepare_stack = true;
          JSC::CallData cd = JSC::getCallData(helper);
          JSC::MarkedArgumentBuffer args;
          args.append(thisObject);
          args.append(JSC::jsString(vm, rawStack));
          JSC::JSValue prepared = JSC::call(globalObject, helper, cd, JSC::jsUndefined(), args);
          in_prepare_stack = false;
          if (scope.exception()) {
            (void)scope.tryClearException();
          } else {
            JSC::PropertyDescriptor desc;
            bool hasOwn = thisObject->getOwnPropertyDescriptor(
                globalObject, vm.propertyNames->stack, desc);
            if (scope.exception()) (void)scope.tryClearException();
            if (!hasOwn || (!desc.isAccessorDescriptor() && desc.writable())) {
              thisObject->putDirect(
                  vm, vm.propertyNames->stack, prepared,
                  static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
            }
            return;
          }
        }
      }
    }
  }

  WTF::String header;
  if (thisObject->isStackOverflowError() || thisObject->isOutOfMemoryError() ||
      vm.hasPendingTerminationException()) {
    header = thisObject->sanitizedToString(globalObject);
    if (scope.exception()) (void)scope.tryClearException();
  } else {
    WTF::String nameStr = "Error"_s;
    JSC::JSValue nameVal =
        thisObject->get(globalObject, vm.propertyNames->name);
    if (scope.exception()) {
      (void)scope.tryClearException();
    } else if (!nameVal.isUndefined()) {
      WTF::String s = nameVal.toWTFString(globalObject);
      if (scope.exception()) {
        (void)scope.tryClearException();
      } else {
        nameStr = WTF::move(s);
      }
    }

    WTF::String msgStr;
    JSC::JSValue msgVal =
        thisObject->get(globalObject, vm.propertyNames->message);
    if (scope.exception()) {
      (void)scope.tryClearException();
    } else if (!msgVal.isUndefined()) {
      WTF::String s = msgVal.toWTFString(globalObject);
      if (scope.exception()) {
        (void)scope.tryClearException();
      } else {
        msgStr = WTF::move(s);
      }
    }

    if (nameStr.isEmpty()) {
      header = msgStr;
    } else if (msgStr.isEmpty()) {
      header = nameStr;
    } else {
      header = WTF::makeString(nameStr, ": "_s, msgStr);
    }
  }

  if (header.isEmpty()) return;

  WTF::String formatted;
  if (rawStack.isEmpty()) {
    formatted = header;
  } else if (rawStack == header ||
             (rawStack.startsWith(header) &&
              rawStack.length() > header.length() &&
              rawStack[header.length()] == '\n')) {
    return;
  } else {
    WTF::String frameTypes;
    JSC::PropertyOffset ftOff = thisObject->getDirectOffset(
        vm, JSC::Identifier::fromUid(ErrorFrameTypesUid()));
    if (ftOff != JSC::invalidOffset) {
      JSC::JSValue ftVal = thisObject->getDirect(ftOff);
      if (auto* ftStr = WTF::dynamicDowncast<JSC::JSString>(ftVal)) {
        frameTypes = ftStr->tryGetValue();
      }
    }
    unsigned ftPos = 0;
    const unsigned ftLen = frameTypes.length();

    WTF::StringBuilder sb;
    sb.append(header);
    unsigned pos = 0;
    const unsigned len = rawStack.length();
    while (pos < len) {
      size_t nlFound = rawStack.find('\n', pos);
      unsigned nl = (nlFound == WTF::notFound) ? len : static_cast<unsigned>(nlFound);
      auto line = rawStack.substring(pos, nl - pos);
      pos = nl + 1;
      if (line.isEmpty()) continue;
      WTF::String typeName;
      if (ftPos <= ftLen && !frameTypes.isEmpty()) {
        size_t ftNlFound = frameTypes.find('\n', ftPos);
        unsigned ftNl = (ftNlFound == WTF::notFound) ? ftLen : static_cast<unsigned>(ftNlFound);
        typeName = frameTypes.substring(ftPos, ftNl - ftPos);
        ftPos = ftNl + 1;
      }
      sb.append('\n');
      if (line.startsWith("    at "_s) || line.startsWith("at "_s)) {
        sb.append(line);
        continue;
      }
      size_t atFound = line.find('@');
      if (atFound == WTF::notFound) {
        sb.append(line);
        continue;
      }
      unsigned atIdx = static_cast<unsigned>(atFound);
      auto fnName = line.left(atIdx);
      auto loc = line.substring(atIdx + 1);
      bool isToplevel = fnName.isEmpty() || fnName == "global code"_s ||
                        fnName == "module code"_s || fnName == "eval code"_s;
      WTF::String locStr = (loc == "[native code]"_s)
                               ? "native"_s
                               : (loc.isEmpty() ? "<anonymous>"_s : loc);
      if (isToplevel) {
        sb.append("    at "_s, locStr);
      } else if (!typeName.isEmpty() && fnName != typeName &&
                 !fnName.startsWith("async "_s) &&
                 fnName.find('.') == WTF::notFound) {
        sb.append("    at "_s, typeName, '.', fnName, " ("_s, locStr, ')');
      } else {
        sb.append("    at "_s, fnName, " ("_s, locStr, ')');
      }
    }
    formatted = sb.toString();
  }

  thisObject->putDirect(
      vm, vm.propertyNames->stack, JSC::jsString(vm, WTF::move(formatted)),
      static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
}

void RewriteReadonlyPropertyErrorMessage(JSC::ErrorInstance* thisObject,
                                         JSC::VM& vm) {
  if (thisObject->errorType() != JSC::ErrorType::TypeError) return;
  auto* trace = thisObject->stackTrace();
  if (!trace || trace->isEmpty()) return;

  JSC::PropertyOffset msgOff =
      thisObject->getDirectOffset(vm, vm.propertyNames->message);
  if (msgOff == JSC::invalidOffset) return;
  JSC::JSValue msgVal = thisObject->getDirect(msgOff);
  auto* msgStr = WTF::dynamicDowncast<JSC::JSString>(msgVal);
  if (!msgStr) return;
  WTF::String curMsg = msgStr->tryGetValue();
  if (curMsg != "Attempted to assign to readonly property."_s) return;

  const auto& topFrame = trace->at(0);
  JSC::CodeBlock* cb = topFrame.codeBlock();
  if (!cb) return;
  JSC::LineColumn lc = topFrame.computeLineAndColumn();
  if (lc.line == 0) return;

  WTF::StringView sv = cb->source().provider()->source();
  auto utf8 = sv.utf8();
  const char* data = utf8.span().data();
  size_t totalLen = utf8.span().size();

  // Locate 1-based lc.line in source.
  size_t lineStart = 0;
  unsigned curLine = 1;
  while (lineStart < totalLen && curLine < lc.line) {
    if (data[lineStart] == '\n') curLine++;
    lineStart++;
  }
  if (curLine != lc.line) return;
  size_t lineEnd = lineStart;
  while (lineEnd < totalLen && data[lineEnd] != '\n' && data[lineEnd] != '\r') {
    lineEnd++;
  }
  size_t lineLen = lineEnd - lineStart;
  if (lineLen == 0) return;

  const char* line = data + lineStart;
  size_t col = (lc.column > 0) ? static_cast<size_t>(lc.column - 1) : 0;
  if (col >= lineLen) col = lineLen - 1;

  auto isIdentChar = [](char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
           (c >= '0' && c <= '9') || c == '_' || c == '$';
  };
  auto isIdentStart = [](char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
           c == '_' || c == '$';
  };

  // Find assignment '=' near col (skipping ==, ===, !=, <=, >=, =>).
  size_t eqPos = lineLen;
  for (size_t i = col; i < lineLen; ++i) {
    if (line[i] == '=') {
      char prev = (i > 0) ? line[i - 1] : '\0';
      char next = (i + 1 < lineLen) ? line[i + 1] : '\0';
      if (next == '=' || next == '>') {
        i++;
        continue;
      }
      if (prev == '!' || prev == '<' || prev == '>' || prev == '=') continue;
      eqPos = i;
      break;
    }
  }
  if (eqPos == lineLen) {
    for (size_t i = col; i > 0; --i) {
      size_t idx = i - 1;
      if (line[idx] == '=') {
        char prev = (idx > 0) ? line[idx - 1] : '\0';
        char next = (idx + 1 < lineLen) ? line[idx + 1] : '\0';
        if (next == '=' || next == '>' || prev == '!' || prev == '<' ||
            prev == '>' || prev == '=') {
          continue;
        }
        eqPos = idx;
        break;
      }
    }
  }
  if (eqPos == lineLen || eqPos == 0) return;

  // Step left past compound assignment op (+, -, *, /, %, |, &, ^) and spaces.
  size_t end = eqPos;
  if (end > 0 && (line[end - 1] == '+' || line[end - 1] == '-' ||
                  line[end - 1] == '*' || line[end - 1] == '/' ||
                  line[end - 1] == '%' || line[end - 1] == '|' ||
                  line[end - 1] == '&' || line[end - 1] == '^')) {
    end--;
  }
  while (end > 0 && (line[end - 1] == ' ' || line[end - 1] == '\t')) end--;
  size_t start = end;
  while (start > 0 && isIdentChar(line[start - 1])) start--;
  if (start == end || !isIdentStart(line[start])) return;
  // Require preceding '.' so we only rewrite member property assignments.
  size_t dotPos = start;
  while (dotPos > 0 && (line[dotPos - 1] == ' ' || line[dotPos - 1] == '\t')) {
    dotPos--;
  }
  if (dotPos == 0 || line[dotPos - 1] != '.') return;

  WTF::String propName = WTF::String::fromUTF8(
      std::span<const char>(line + start, end - start));
  if (propName.isEmpty()) return;

  WTF::String v8Msg = WTF::makeString(
      "Cannot assign to read only property '"_s, propName,
      "' of object '#<Object>'"_s);
  thisObject->putDirect(
      vm, vm.propertyNames->message, JSC::jsString(vm, WTF::move(v8Msg)),
      static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
}

// Zero-overhead JSC::ErrorInstance subclass whose ClassInfo MethodTable hooks
// stack materialization to prepend Node/V8's "${name}: ${message}\n" header
// for all JS-constructed and engine-thrown Error instances.
class CorkErrorInstance final : public JSC::ErrorInstance {
 public:
  using Base = JSC::ErrorInstance;
  static constexpr unsigned StructureFlags = Base::StructureFlags | JSC::GetOwnPropertySlotIsImpure;
  static constexpr JSC::DestructionMode needsDestruction = Base::needsDestruction;

  DECLARE_INFO;

  static JSC::Structure* createStructure(JSC::VM& vm,
                                         JSC::JSGlobalObject* globalObject,
                                         JSC::JSValue prototype) {
    return JSC::Structure::create(
        vm, globalObject, prototype,
        JSC::TypeInfo(JSC::ErrorInstanceType, StructureFlags), info());
  }

  static bool getOwnPropertySlot(JSC::JSObject* object,
                                 JSC::JSGlobalObject* globalObject,
                                 JSC::PropertyName propertyName,
                                 JSC::PropertySlot& slot) {
    JSC::VM& vm = globalObject->vm();
    auto* thisObject = static_cast<JSC::ErrorInstance*>(object);
    RewriteReadonlyPropertyErrorMessage(thisObject, vm);
    if (thisObject->materializeErrorInfoIfNeeded(vm, propertyName)) {
      FormatMaterializedStack(thisObject, globalObject);
    }
    return Base::getOwnPropertySlot(object, globalObject, propertyName, slot);
  }

  static void getOwnSpecialPropertyNames(
      JSC::JSObject* object, JSC::JSGlobalObject* globalObject,
      JSC::PropertyNameArrayBuilder& propertyNames,
      JSC::DontEnumPropertiesMode mode) {
    JSC::VM& vm = globalObject->vm();
    auto* thisObject = static_cast<JSC::ErrorInstance*>(object);
    RewriteReadonlyPropertyErrorMessage(thisObject, vm);
    if (mode == JSC::DontEnumPropertiesMode::Include &&
        thisObject->materializeErrorInfoIfNeeded(vm)) {
      FormatMaterializedStack(thisObject, globalObject);
    }
    Base::getOwnSpecialPropertyNames(object, globalObject, propertyNames, mode);
  }

  static bool defineOwnProperty(JSC::JSObject* object,
                                JSC::JSGlobalObject* globalObject,
                                JSC::PropertyName propertyName,
                                const JSC::PropertyDescriptor& descriptor,
                                bool shouldThrow) {
    JSC::VM& vm = globalObject->vm();
    auto* thisObject = static_cast<JSC::ErrorInstance*>(object);
    RewriteReadonlyPropertyErrorMessage(thisObject, vm);
    if (thisObject->materializeErrorInfoIfNeeded(vm, propertyName)) {
      FormatMaterializedStack(thisObject, globalObject);
    }
    return Base::defineOwnProperty(object, globalObject, propertyName,
                                   descriptor, shouldThrow);
  }

  static bool put(JSC::JSCell* cell, JSC::JSGlobalObject* globalObject,
                  JSC::PropertyName propertyName, JSC::JSValue value,
                  JSC::PutPropertySlot& slot) {
    JSC::VM& vm = globalObject->vm();
    auto* thisObject = static_cast<JSC::ErrorInstance*>(cell);
    RewriteReadonlyPropertyErrorMessage(thisObject, vm);
    if (thisObject->materializeErrorInfoIfNeeded(vm, propertyName)) {
      if (propertyName != vm.propertyNames->stack) {
        FormatMaterializedStack(thisObject, globalObject);
      }
      slot.disableCaching();
    }
    return Base::put(cell, globalObject, propertyName, value, slot);
  }

  static bool deleteProperty(JSC::JSCell* cell,
                             JSC::JSGlobalObject* globalObject,
                             JSC::PropertyName propertyName,
                             JSC::DeletePropertySlot& slot) {
    JSC::VM& vm = globalObject->vm();
    auto* thisObject = static_cast<JSC::ErrorInstance*>(cell);
    RewriteReadonlyPropertyErrorMessage(thisObject, vm);
    if (thisObject->materializeErrorInfoIfNeeded(vm, propertyName)) {
      if (propertyName != vm.propertyNames->stack) {
        FormatMaterializedStack(thisObject, globalObject);
      }
      slot.disableCaching();
    }
    return Base::deleteProperty(cell, globalObject, propertyName, slot);
  }
};

static_assert(sizeof(CorkErrorInstance) == sizeof(JSC::ErrorInstance),
              "CorkErrorInstance must not add data members");

const JSC::ClassInfo CorkErrorInstance::s_info = {
    "Error"_s,
    &JSC::ErrorInstance::s_info,
    nullptr,
    nullptr,
    CREATE_METHOD_TABLE(CorkErrorInstance)};

}  // namespace

// className "global" (lowercase, matching JSC's JSGlobalObject) so
// Object.prototype.toString.call(globalThis) yields '[object global]' like
// Node/V8.
const JSC::ClassInfo CorkGlobalObject::s_info = {
    "global"_s, &Base::s_info, nullptr, nullptr,
    CREATE_METHOD_TABLE(CorkGlobalObject)};

CorkGlobalObject::CorkGlobalObject(JSC::VM& vm, JSC::Structure* structure)
    : Base(vm, structure, globalObjectMethodTable()) {}

CorkGlobalObject* CorkGlobalObject::create(JSC::VM& vm,
                                           JSC::Structure* structure,
                                           CorkVM* cork) {
  auto* cell = new (NotNull, JSC::allocateCell<CorkGlobalObject>(vm))
      CorkGlobalObject(vm, structure);
  cell->cork_ = cork;
  cell->finishCreation(vm);
  cell->installErrorStackFormatting(vm);
  return cell;
}

void CorkGlobalObject::installErrorStackFormatting(JSC::VM& vm) {
  auto installFor = [&](JSC::LazyClassStructure& lcs) {
    if (!lcs.get(this)) return;
    JSC::JSObject* proto = lcs.prototype(this);
    if (!proto) return;
    JSC::Strong<JSC::JSObject> rootedProto(vm, proto);
    pending_error_proto_ = proto;
    lcs.initLater([](JSC::LazyClassStructure::Initializer& init) {
      auto* self = static_cast<CorkGlobalObject*>(init.global);
      init.setPrototype(self->pending_error_proto_);
      init.setStructure(CorkErrorInstance::createStructure(
          init.vm, init.global, self->pending_error_proto_));
    });
    (void)lcs.get(this);
    pending_error_proto_ = nullptr;
  };

  auto installAndHook = [&](JSC::LazyClassStructure& lcs, auto hookFn) {
    if (!lcs.get(this)) return;
    JSC::JSObject* ctor = lcs.constructor(this);
    installFor(lcs);
    if (ctor) hookFn(ctor);
  };

  installAndHook(m_errorStructure, HookErrorConstructor<0>);
  if (JSC::JSObject* errCtor = m_errorStructure.constructor(this)) {
    errCtor->putDirect(
        vm, vm.propertyNames->captureStackTrace,
        JSC::JSFunction::create(
            vm, this, 2, "captureStackTrace"_s, CorkErrorCaptureStackTrace,
            JSC::ImplementationVisibility::Public, JSC::NoIntrinsic),
        static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
  }
  installAndHook(m_evalErrorStructure, HookErrorConstructor<1>);
  installAndHook(m_rangeErrorStructure, HookErrorConstructor<2>);
  installAndHook(m_referenceErrorStructure, HookErrorConstructor<3>);
  installAndHook(m_syntaxErrorStructure, HookErrorConstructor<4>);
  installAndHook(m_typeErrorStructure, HookErrorConstructor<5>);
  installAndHook(m_URIErrorStructure, HookErrorConstructor<6>);
  installAndHook(m_aggregateErrorStructure, HookErrorConstructor<7>);
  installAndHook(m_suppressedErrorStructure, HookErrorConstructor<8>);
}

JSC::Structure* CorkGlobalObject::createStructure(JSC::VM& vm,
                                                  JSC::JSValue prototype) {
  JSC::Structure* result = JSC::Structure::create(
      vm, nullptr, prototype,
      JSC::TypeInfo(JSC::GlobalObjectType, StructureFlags), info());
  result->setTransitionWatchpointIsLikelyToBeFired(true);
  return result;
}

const JSC::GlobalObjectMethodTable* CorkGlobalObject::globalObjectMethodTable() {
  static constexpr JSC::GlobalObjectMethodTable table{
      &supportsRichSourceInfo,
      &shouldInterruptScript,
      &javaScriptRuntimeFlags,
      &shouldInterruptScriptBeforeTimeout,
      &moduleLoaderImportModule,
      &moduleLoaderResolve,
      &moduleLoaderFetch,
      &moduleLoaderCreateImportMetaProperties,
      &moduleLoaderEvaluate,
      &promiseRejectionTracker,
      &reportUncaughtExceptionAtEventLoop,
      &currentScriptExecutionOwner,
      &scriptExecutionStatus,
      &reportViolationForUnsafeEval,
      nullptr,  // defaultLanguage
      nullptr,  // compileStreaming
      nullptr,  // instantiateStreaming
      &deriveShadowRealmGlobalObject,
      &codeForEval,
      &canCompileStrings,
      &trustedScriptStructure,
  };
  return &table;
}

// ESM module loader hooks ----------------------------------------------------
static thread_local std::unordered_set<std::string> g_loaded_esm_urls;

JSC::JSPromise* CorkGlobalObject::moduleLoaderImportModule(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader*,
    JSC::JSString* moduleNameValue,
    WTF::RefPtr<JSC::ScriptFetchParameters> parameters,
    const JSC::SourceOrigin& sourceOrigin, bool deferred) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  WTF::String specifier = moduleNameValue->value(globalObject);
  RETURN_IF_EXCEPTION(scope, nullptr);
  if (sourceOrigin.isNull() || sourceOrigin.string().isEmpty() ||
      sourceOrigin.string() == "node:module"_s) {
    JSC::JSObject* errObj = JSC::createTypeError(
        globalObject, "A dynamic import callback was not specified."_s);
    errObj->putDirect(vm, JSC::Identifier::fromString(vm, "code"_s),
                      JSC::jsString(vm, WTF::String("ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING"_s)));
    return JSC::JSPromise::rejectedPromise(globalObject, errObj);
  }
  WTF::String referrer_str = sourceOrigin.string();
  std::string resolved_url;
  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();
  if (cork && cork->cjs_loader()) {
    std::string resolve_err;
    if (cork->EsmResolve(FromWtf(specifier), FromWtf(referrer_str), &resolved_url, &resolve_err)) {
      if (resolved_url.rfind("file://", 0) == 0) {
        cork->cjs_loader()->MarkAsyncImportInFlight(resolved_url);
      }
    }
  }
  JSC::JSPromise* raw_promise = JSC::importModule(
      globalObject, JSC::Identifier::fromString(vm, specifier),
      JSC::Identifier::fromString(vm, referrer_str), WTF::move(parameters),
      sourceOrigin.fetcher(), deferred);
  RETURN_IF_EXCEPTION(scope, nullptr);
  if (!raw_promise) return nullptr;

  // Wrap rejection to normalize JSC ESM error messages to Node.js conventions.
  auto cscope = DECLARE_CATCH_SCOPE(vm);
  JSC::Identifier wrap_id = JSC::Identifier::fromString(vm, "__corkWrapImportPromise"_s);
  JSC::JSValue wrap_fn = globalObject->get(globalObject, wrap_id);
  if (cscope.exception()) (void)cscope.tryClearException();
  if (!wrap_fn.isCallable()) {
    static const char* kWrapHelperSrc = R"JS(
      (function(p, spec, url) {
        return p.catch(function(err) {
          if (err && typeof err === 'object' && typeof err.message === 'string') {
            if (err.name === 'SyntaxError') {
              var m = /^Importing binding name '([^']+)' /.exec(err.message);
              if (m) {
                err.message = "The requested module '" + spec + "' does not provide an export named '" + m[1] + "'";
              }
            } else if (err.name === 'ReferenceError') {
              var r = /^Can't find variable: (require|exports|module|__filename|__dirname)$/.exec(err.message);
              if (r) {
                var v = r[1];
                var msg = v + ' is not defined in ES module scope';
                if (v === 'require') msg += ', you can use import instead';
                if (typeof url === 'string' && url.startsWith('file://')) {
                  var pth = url.slice(7).split(/[?#]/)[0];
                  if (pth.endsWith('.js')) {
                    msg += "\nThis file is being treated as an ES module because it has a '.js' file extension and its nearest package.json has \"type\": \"module\". To treat it as a CommonJS script, rename it to use the '.cjs' file extension.";
                  }
                }
                err.message = msg;
              }
            }
          }
          throw err;
        });
      })
    )JS";
    WTF::NakedPtr<JSC::Exception> eval_ex;
    wrap_fn = JSC::evaluate(
        globalObject,
        JSC::makeSource(WTF::String::fromUTF8(kWrapHelperSrc),
                        JSC::SourceOrigin{WTF::URL("node:internal/esm_wrap"_s)},
                        JSC::SourceTaintedOrigin::Untainted),
        JSC::jsUndefined(), eval_ex);
    if (!eval_ex && wrap_fn.isCallable()) {
      globalObject->putDirect(vm, wrap_id, wrap_fn,
                              static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
    } else {
      if (cscope.exception()) (void)cscope.tryClearException();
      return raw_promise;
    }
  }
  JSC::MarkedArgumentBuffer args;
  args.append(raw_promise);
  args.append(JSC::jsString(vm, specifier));
  args.append(JSC::jsString(vm, ToWtf(resolved_url.empty() ? FromWtf(specifier) : resolved_url)));
  JSC::JSValue wrapped = JSC::call(globalObject, wrap_fn, JSC::getCallData(wrap_fn),
                                   JSC::jsUndefined(), args);
  if (cscope.exception()) {
    (void)cscope.tryClearException();
    return raw_promise;
  }
  if (auto* wp = dynamicDowncast<JSC::JSPromise>(wrapped)) {
    return wp;
  }
  return raw_promise;
}

JSC::Identifier CorkGlobalObject::moduleLoaderResolve(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader*, JSC::JSValue name,
    JSC::JSValue referrer, WTF::RefPtr<JSC::ScriptFetcher>, bool) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);

  std::string specifier = FromWtf(name.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, {});

  std::string referrer_url;
  if (referrer.isString())
    referrer_url = FromWtf(referrer.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, {});

  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();
  std::string url;
  std::string error;
  auto makeCodedError = [&](const std::string& raw) -> JSC::JSObject* {
    std::string code;
    std::string msg = raw;
    if (raw.size() > 3 && raw[0] == '[') {
      size_t nl = raw.find("]\n");
      if (nl != std::string::npos) {
        code = raw.substr(1, nl - 1);
        msg = raw.substr(nl + 2);
      }
    }
    JSC::JSObject* errObj = (code == "ERR_IMPORT_ATTRIBUTE_MISSING" || code == "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE")
        ? JSC::createTypeError(globalObject, ToWtf(msg))
        : JSC::createError(globalObject, ToWtf(msg));
    if (!code.empty()) {
      errObj->putDirect(vm, JSC::Identifier::fromString(vm, "code"),
                        JSC::jsString(vm, ToWtf(code)));
    }
    return errObj;
  };
  if (!cork->EsmResolve(specifier, referrer_url, &url, &error)) {
    JSC::throwVMError(globalObject, scope, makeCodedError(error));
    return {};
  }
  if (url.rfind("file://", 0) == 0 && !g_loaded_esm_urls.count(url)) {
    std::string fpath = url.substr(7);
    size_t q = fpath.find_first_of("?#");
    if (q != std::string::npos) fpath = fpath.substr(0, q);
    std::error_code ec;
    if (!std::filesystem::exists(fpath, ec)) {
      JSC::throwVMError(globalObject, scope,
                        makeCodedError("[ERR_MODULE_NOT_FOUND]\nCannot find module '" + url + "' imported from " + referrer_url));
      return {};
    }
  }
  g_last_esm_specifier = specifier;
  return JSC::Identifier::fromString(vm, ToWtf(url));
}

JSC::JSPromise* CorkGlobalObject::moduleLoaderFetch(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader*, JSC::JSValue key,
    WTF::RefPtr<JSC::ScriptFetchParameters> parameters, WTF::RefPtr<JSC::ScriptFetcher>) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);

  std::string url = FromWtf(key.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, nullptr);

  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();

  // JSPromise::create needs a Structure; the promise prototype cell owns the
  // canonical promise instance type. JSPromisePrototype.h lives in the WebKit
  // source tree (deps/webkit/Source, on the include path) — including it
  // completes the type so the JSCell* upcast compiles.
  JSC::JSCell* promise_proto_cell = globalObject->promisePrototype();
  JSC::JSPromise* promise =
      JSC::JSPromise::create(vm, promise_proto_cell->structure());

  std::string source;
  std::string error;
  bool expect_json = parameters && parameters->type() == JSC::ScriptFetchParameters::Type::JSON;
  if (!cork->EsmFetch(url, &source, &error, expect_json)) {
    std::string code;
    std::string msg = error;
    if (error.size() > 3 && error[0] == '[') {
      size_t nl = error.find("]\n");
      if (nl != std::string::npos) {
        code = error.substr(1, nl - 1);
        msg = error.substr(nl + 2);
      }
    }
    JSC::JSObject* errObj = JSC::createError(globalObject, ToWtf(msg));
    if (!code.empty()) {
      errObj->putDirect(vm, JSC::Identifier::fromString(vm, "code"),
                        JSC::jsString(vm, ToWtf(code)));
    }
    promise->reject(vm, errObj);
    return promise;
  }

  JSC::SourceOrigin origin{WTF::URL(ToWtf(url))};
  JSC::SourceCode code = JSC::makeSource(
      ToWtf(source), origin, JSC::SourceTaintedOrigin::Untainted, ToWtf(url),
      WTF::TextPosition(), JSC::SourceProviderSourceType::Module);
  JSC::JSSourceCode* sourceCodeJs =
      JSC::JSSourceCode::create(vm, std::move(code));
  g_loaded_esm_urls.insert(url);
  promise->resolve(globalObject, vm, sourceCodeJs);
  return promise;
}

JSC::JSObject* CorkGlobalObject::moduleLoaderCreateImportMetaProperties(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader*, JSC::JSValue key,
    JSC::JSModuleRecord*, WTF::RefPtr<JSC::ScriptFetcher>) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);

  JSC::JSObject* meta =
      JSC::JSFinalObject::create(vm, globalObject->nullPrototypeObjectStructure());
  RETURN_IF_EXCEPTION(scope, nullptr);

  std::string url = FromWtf(key.toWTFString(globalObject));
  RETURN_IF_EXCEPTION(scope, nullptr);

  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();
  std::string filename;
  std::string dirname;
  cork->EsmImportMeta(url, &filename, &dirname);

  meta->putDirect(vm, JSC::Identifier::fromString(vm, "url"_s),
                  JSC::jsString(vm, ToWtf(url)));
  meta->putDirect(vm, JSC::Identifier::fromString(vm, "filename"_s),
                  JSC::jsString(vm, ToWtf(filename)));
  meta->putDirect(vm, JSC::Identifier::fromString(vm, "dirname"_s),
                  JSC::jsString(vm, ToWtf(dirname)));
  return meta;
}


JSC::JSValue CorkGlobalObject::moduleLoaderEvaluate(
    JSC::JSGlobalObject* globalObject, JSC::JSModuleLoader* loader,
    JSC::JSValue key, JSC::JSValue moduleRecordValue,
    WTF::RefPtr<JSC::ScriptFetcher> scriptFetcher,
    JSC::JSValue sentValue, JSC::JSValue resumeMode) {
  JSC::VM& vm = globalObject->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  std::string url;
  if (key.isString()) {
    url = FromWtf(key.toWTFString(globalObject));
    RETURN_IF_EXCEPTION(scope, JSC::jsUndefined());
  }
  CorkVM* cork = static_cast<CorkGlobalObject*>(globalObject)->cork_vm();
  loader::CjsLoader* cjs = cork ? cork->cjs_loader() : nullptr;
  if (cjs && !url.empty()) cjs->EnterEsmEval(url);
  struct Guard {
    loader::CjsLoader* cjs;
    std::string url;
    ~Guard() { if (cjs && !url.empty()) cjs->LeaveEsmEval(url); }
  } guard{cjs, url};
  RELEASE_AND_RETURN(scope, loader->evaluateNonVirtual(
      globalObject, key, moduleRecordValue, WTF::move(scriptFetcher),
      sentValue, resumeMode));
}

// Promise rejection tracking -------------------------------------------------

void CorkGlobalObject::promiseRejectionTracker(
    JSC::JSGlobalObject* globalObject, JSC::JSPromise* promise,
    JSC::JSPromiseRejectionOperation operation) {
  auto* self = dynamicDowncast<CorkGlobalObject>(globalObject);
  if (!self || !promise) return;
  JSC::VM& vm = self->vm();
  if (operation == JSC::JSPromiseRejectionOperation::Reject) {
    for (const auto& entry : self->pending_rejections_) {
      if (entry.promise.get() == promise) return;
    }
    self->pending_rejections_.push_back({JSC::Strong<JSC::JSPromise>(vm, promise), false});
  } else if (operation == JSC::JSPromiseRejectionOperation::Handle) {
    for (auto it = self->pending_rejections_.begin(); it != self->pending_rejections_.end(); ++it) {
      if (it->promise.get() == promise) {
        const bool was_emitted = it->emitted_unhandled;
        self->pending_rejections_.erase(it);
        if (was_emitted) {
          JSC::JSValue pv = self->get(self, JSC::Identifier::fromString(vm, "process"_s));
          if (auto* proc = dynamicDowncast<JSC::JSObject>(pv)) {
            JSC::JSValue emit_fn = proc->get(self, JSC::Identifier::fromString(vm, "emit"_s));
            if (emit_fn.isCallable()) {
              auto guard = DECLARE_THROW_SCOPE(vm);
              JSC::MarkedArgumentBuffer args;
              args.append(JSC::jsString(vm, WTF::String("rejectionHandled"_s)));
              args.append(promise);
              JSC::call(self, emit_fn, JSC::getCallData(emit_fn), pv, JSC::ArgList(args));
              if (guard.exception()) (void)guard.tryClearException();
            }
          }
        }
        break;
      }
    }
  }
}

void CorkGlobalObject::flushPromiseRejections() {
  if (pending_rejections_.empty()) return;
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  auto guard = DECLARE_THROW_SCOPE(vm);
  JSC::JSValue pv = get(this, JSC::Identifier::fromString(vm, "process"_s));
  if (guard.exception()) { (void)guard.tryClearException(); return; }
  JSC::JSObject* proc = dynamicDowncast<JSC::JSObject>(pv);
  if (!proc) return;
  JSC::JSValue lc_fn = proc->get(this, JSC::Identifier::fromString(vm, "listenerCount"_s));
  JSC::JSValue emit_fn = proc->get(this, JSC::Identifier::fromString(vm, "emit"_s));
  if (guard.exception()) { (void)guard.tryClearException(); return; }
  if (!lc_fn.isCallable() || !emit_fn.isCallable()) return;
  JSC::MarkedArgumentBuffer lca;
  lca.append(JSC::jsString(vm, WTF::String("unhandledRejection"_s)));
  JSC::JSValue count_val = JSC::call(this, lc_fn, JSC::getCallData(lc_fn), pv, JSC::ArgList(lca));
  if (guard.exception()) { (void)guard.tryClearException(); return; }
  if (!count_val.isNumber() || count_val.toNumber(this) <= 0) {
    pending_rejections_.clear();
    return;
  }
  for (size_t i = 0; i < pending_rejections_.size(); ++i) {
    if (pending_rejections_[i].emitted_unhandled) continue;
    JSC::JSPromise* p = pending_rejections_[i].promise.get();
    if (!p || p->status() != JSC::JSPromise::Status::Rejected) continue;
    pending_rejections_[i].emitted_unhandled = true;
    JSC::MarkedArgumentBuffer args;
    args.append(JSC::jsString(vm, WTF::String("unhandledRejection"_s)));
    args.append(p->result());
    args.append(p);
    JSC::call(this, emit_fn, JSC::getCallData(emit_fn), pv, JSC::ArgList(args));
    if (guard.exception()) (void)guard.tryClearException();
  }
}

void CorkGlobalObject::reportUncaughtExceptionAtEventLoop(
    JSC::JSGlobalObject* globalObject, JSC::Exception* exception) {
  Base::reportUncaughtExceptionAtEventLoop(globalObject, exception);
}

// Bootstrap helpers ----------------------------------------------------------

void CorkGlobalObject::installNodeGlobals(const std::string& exec_path,
                                          const std::string& main_path) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);

  CorkVM* cork = cork_;

  // internalBinding(name)
  putDirect(vm, JSC::Identifier::fromString(vm, "internalBinding"_s),
            JSC::JSFunction::create(
                vm, this, 1, "internalBinding"_s,
                InternalBindingTrampoline,
                JSC::ImplementationVisibility::Public));
  putDirect(vm, JSC::Identifier::fromString(vm, "__corkSetAlsActive"_s),
            JSC::JSFunction::create(vm, this, 1, "__corkSetAlsActive"_s,
                                    SetAlsActiveTrampoline,
                                    JSC::ImplementationVisibility::Public),
            static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));

  // __corkRequire / __corkResolveFilename / __corkResolvePaths /
  // __corkBuiltinIds / __corkIsBuiltin / __corkCompileWrapper.
  loader::CjsLoader* cjs = cork->cjs_loader();
  cjs->InstallGlobalPrimitives(vm, this);

  // --- process -------------------------------------------------------------
  JSC::JSValue process_exports = cjs->Require(this, "process", kRootParent);
  putDirect(vm, JSC::Identifier::fromString(vm, "process"_s), process_exports);

  // --- console -------------------------------------------------------------
  JSC::JSValue console_exports = cjs->Require(this, "console", kRootParent);
  putDirect(vm, JSC::Identifier::fromString(vm, "console"_s), console_exports);

  // --- Buffer + timers globals --------------------------------------------
  const char* globals_expr =
      "(function() {"
      "  const __require = globalThis.__corkRequire;"
      "  globalThis.__corkMakeRequire = function(parent, mod) {"
      "    if (mod && globalThis.process && globalThis.process.pendingDeprecation) {"
      "      let _p = mod.parent; let _warned = false;"
      "      const _w = () => { if (!_warned) { _warned = true; globalThis.process.emitWarning('module.parent is deprecated due to accuracy issues. Please use require.main to find program entry point instead.', 'DeprecationWarning', 'DEP0144'); } };"
      "      Object.defineProperty(mod, 'parent', { configurable: true, enumerable: true, get() { _w(); return _p; }, set(v) { _w(); _p = v; } });"
      "    }"
      "    const req = function require(id) {"
      "      if (typeof id !== 'string') { const e = new TypeError('The \"id\" argument must be of type string. Received ' + id); e.code = 'ERR_INVALID_ARG_TYPE'; throw e; }"
      "      if (id === '') { const e = new TypeError(\`The argument 'id' must be a non-empty string. Received ''\`); e.code = 'ERR_INVALID_ARG_VALUE'; throw e; }"
      "      const __M = globalThis[Symbol.for('cork.Module')]; if (id !== 'module' && __M && __M._hasCustomHooks && __M._hasCustomHooks()) return __M._load(id, mod || { id: parent, filename: parent }, false);\n"
      "      return __require(id, parent, false);"
      "    };"
      "    req.resolve = function resolve(id, options) {"
      "      if (typeof id !== 'string' || options !== undefined) {"
      "        const M = require('module');"
      "        return M._resolveFilename(id, { id: parent, filename: parent, paths: M._nodeModulePaths(parent) }, false, options);"
      "      }"
      "      return globalThis.__corkResolveFilename(id, parent);"
      "    };"
      "    req.resolve.paths = function paths(id) {"
      "      const M = require('module');"
      "      const p = parent ? require('path').dirname(parent) : process.cwd();"
      "      return M._resolveLookupPaths(id, { filename: parent, paths: M._nodeModulePaths(p) });"
      "    };"
      "    Object.defineProperties(req, {"
      "      main: { get() { return typeof process !== 'undefined' ? process.mainModule : undefined; }, enumerable: true, configurable: true },"
      "      cache: { get() { try { return __require('module', parent, false)._cache; } catch (_) { return undefined; } }, set(v) { Object.defineProperty(this, 'cache', { value: v, writable: true, enumerable: true, configurable: true }); }, enumerable: true, configurable: true },"
      "      extensions: { get() { try { return __require('module', parent, false)._extensions; } catch (_) { return undefined; } }, enumerable: true, configurable: true },"
      "    });"
      "    return req;"
      "  };"
      "  globalThis.__corkWrapCircularExports = function(entryObj) {"
      "    if (!entryObj || entryObj.loaded) return;"
      "    const exp = entryObj.exports;"
      "    if (!exp || typeof exp !== 'object' || entryObj._corkCircularWrapped) return;"
      "    if (Object.getOwnPropertyDescriptor(exp, '__esModule')) return;"
      "    if (Object.getPrototypeOf(exp) !== Object.prototype) return;"
      "    const warned = new Set();"
      "    const proxy = new Proxy(Object.prototype, {"
      "      get(target, prop, receiver) {"
      "        if (prop === '__esModule') return Reflect.get(target, prop, receiver);"
      "        if ((typeof prop === 'string' || typeof prop === 'symbol') && !entryObj.loaded && !warned.has(prop)) {"
      "          warned.add(prop);"
      "          const key = typeof prop === 'symbol' ? prop.toString() : prop;"
      "          globalThis.process.emitWarning(`Accessing non-existent property '${key}' of module exports inside circular dependency`);"
      "        }"
      "        return Reflect.get(target, prop, receiver);"
      "      }"
      "    });"
      "    Object.setPrototypeOf(exp, proxy);"
      "    entryObj._corkCircularWrapped = proxy;"
      "    entryObj._corkCircularExports = exp;"
      "  };"
      "  globalThis.__corkUnwrapCircularExports = function(entryObj) {"
      "    if (!entryObj || !entryObj._corkCircularWrapped) return;"
      "    const exp = entryObj._corkCircularExports;"
      "    const proxy = entryObj._corkCircularWrapped;"
      "    delete entryObj._corkCircularWrapped;"
      "    delete entryObj._corkCircularExports;"
      "    if (exp && typeof exp === 'object' && Object.getPrototypeOf(exp) === proxy) {"
      "      Object.setPrototypeOf(exp, Object.prototype);"
      "    }"
      "  };"
      "  const require = __corkMakeRequire('');"
      "  const b = require('buffer');"
      "  const __process = require('process');"
      // Node exposes `process` and `Buffer` as accessor globals (get/set,
      // enumerable, configurable) so user code can assign to them:
      // `process = 'asdf'` replaces the global. The C++ side pre-installed
      // plain value properties via putDirect; replace them with accessor
      // descriptors backed by closure variables (mirrors Node's
      // setupGlobalVars + ESM global setters).
      // Named function expressions cannot be named `get`/`set` (the parser
      // reads them as getter syntax), so name them after the accessor role
      // the test expects (`get process`, `set process`, ...).
      "  let _process = __process;"
      "  delete globalThis.process;"
      "  Object.defineProperty(globalThis, 'process', {"
      "    get() { return _process; },"
      "    set(v) { _process = v; },"
      "    enumerable: false, configurable: true,"
      "  });"
      "  Object.defineProperty(Object.getOwnPropertyDescriptor(globalThis, 'process').get, 'name', { value: 'get process', configurable: true });"
      "  Object.defineProperty(Object.getOwnPropertyDescriptor(globalThis, 'process').set, 'name', { value: 'set process', configurable: true });"
      "  let _Buffer = b.Buffer;"
      "  delete globalThis.Buffer;"
      "  Object.defineProperty(globalThis, 'Buffer', {"
      "    get() { return _Buffer; },"
      "    set(v) { _Buffer = v; },"
      "    enumerable: false, configurable: true,"
      "  });"
      "  Object.defineProperty(Object.getOwnPropertyDescriptor(globalThis, 'Buffer').get, 'name', { value: 'get Buffer', configurable: true });"
      "  Object.defineProperty(Object.getOwnPropertyDescriptor(globalThis, 'Buffer').set, 'name', { value: 'set Buffer', configurable: true });"
      "  globalThis.Module = require('module');"
      "  globalThis.console = require('console');"
      "  const t = require('timers');"
      "  globalThis.setTimeout = t.setTimeout;"
      "  globalThis.clearTimeout = t.clearTimeout;"
      "  globalThis.setInterval = t.setInterval;"
      "  globalThis.clearInterval = t.clearInterval;"
      "  globalThis.setImmediate = t.setImmediate;"
      "  globalThis.clearImmediate = t.clearImmediate;"
      "  globalThis.queueMicrotask = t.queueMicrotask;"
      "  const url = require('url');"
      "  globalThis.URL = url.URL;"
      "  globalThis.URLSearchParams = url.URLSearchParams;"
      "  globalThis.global = globalThis;"
      // Web-platform globals (EventTarget, AbortController, TextEncoder/Decoder,
      // WHATWG streams, fetch, structuredClone, performance, MessagePort, etc.)
      "  try {"
      "    const { installGlobals } = require('internal/globals');"
      "    installGlobals(require);"
      "  } catch (e) {"
      "    if (typeof console !== 'undefined' && console.error) console.error(e);"
      "  }"
      "  for (const k of ['internalBinding','__corkRequire',"
      "      '__corkResolveFilename','__corkIsBuiltin','__corkBuiltinIds',"
      "      '__corkResolvePaths','__corkCompileWrapper','__corkMakeRequire',"
      "      '__corkWrapCircularExports','__corkUnwrapCircularExports',"
      "      '__corkSetModuleHooks','__corkRunMain',"
      "      'console','Module','URL','URLSearchParams']) {"
      "    if (k in globalThis) {"
      "      const v = globalThis[k];"
      "      try {"
      "        delete globalThis[k];"
      "        Object.defineProperty(globalThis, k, {"
      "          value: v, writable: true, configurable: true, enumerable: false,"
      "        });"
      "      } catch (_e) { /* leave enumerable if non-configurable */ }"
      "    }"
      "  }"
      "})();";
  WTF::NakedPtr<JSC::Exception> ex;
  JSC::evaluate(this,
                JSC::makeSource(ToWtf(globals_expr),
                                JSC::SourceOrigin{WTF::URL(ToWtf("<bootstrap>"))},
                                JSC::SourceTaintedOrigin::Untainted,
                                ToWtf("<bootstrap>")),
                JSC::JSValue(), ex);
  if (ex) {
    handleFatalException(ex->value());
    return;
  }

  // --- module builtin (Module.runMain etc.) -------------------------------
  cjs->Require(this, "module", kRootParent);

  (void)exec_path;
  (void)main_path;
}

[[gnu::noinline]] static void ScrubNativeStack() {
  volatile uint64_t scrub[2048];
  for (size_t i = 0; i < 2048; ++i) scrub[i] = 0;
}

static void ScrubDeadCLoopRegisters(JSC::VM& vm) {
#if ENABLE(C_LOOP)
  auto& cs = vm.cloopStack();
  auto* sp = static_cast<JSC::Register*>(cs.currentStackPointer());
  if (!sp) return;
  while (cs.containsAddress(sp - 1)) {
    --sp;
    *sp = JSC::Register();
  }
#else
  (void)vm;
#endif
}

void CorkGlobalObject::installGc() {
  auto fn = JSC::JSNativeStdFunction::create(
      vm(), this, 0, "gc"_s,
      [](JSC::JSGlobalObject* g, JSC::CallFrame*) -> JSC::EncodedJSValue {
        JSC::VM& vm = g->vm();
        ScrubNativeStack();
        ScrubDeadCLoopRegisters(vm);
        JSC::sanitizeStackForVM(vm);
        vm.finalizeSynchronousJSExecution();
        vm.heap.collectNow(JSC::Synchronousness::Sync,
                           JSC::GCRequest(JSC::CollectionScope::Full));
        ScrubNativeStack();
        ScrubDeadCLoopRegisters(vm);
        JSC::sanitizeStackForVM(vm);
        vm.heap.collectNow(JSC::Synchronousness::Sync,
                           JSC::GCRequest(JSC::CollectionScope::Full));
        cork::napi_impl::DrainPendingFinalizers(g);
        return JSC::encodedJSUndefined();
      });
  putDirect(vm(), JSC::Identifier::fromString(vm(), "gc"_s), fn);
}

void CorkGlobalObject::setEvalSourceInfo(const std::string& source,
                                         bool is_cjs) {
  JSC::VM& vm = this->vm();
  putDirect(vm, JSC::Identifier::fromString(vm, "__corkEvalSource"_s),
            JSC::jsString(vm, ToWtf(source)));
  putDirect(vm, JSC::Identifier::fromString(vm, "__corkEvalIsCjs"_s),
            JSC::jsBoolean(is_cjs));
}

bool CorkGlobalObject::evaluateSource(const std::string& source,
                                      const std::string& filename) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  setEvalSourceInfo(source, true);

  JSC::SourceOrigin origin{WTF::URL(ToWtf(filename))};
  JSC::SourceCode code = JSC::makeSource(
      ToWtf(source), origin, JSC::SourceTaintedOrigin::Untainted,
      ToWtf(filename));
  WTF::NakedPtr<JSC::Exception> exception;
  JSC::evaluate(this, code, JSC::JSValue(), exception);
  if (exception) {
    return handleFatalException(exception.get());
  }
  return true;
}

bool CorkGlobalObject::evaluateEsm(const std::string& source,
                                   const std::string& filename) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  setEvalSourceInfo(source, false);

  char cwd_buf[4096];
  std::string cwd;
  if (::getcwd(cwd_buf, sizeof(cwd_buf))) cwd = cwd_buf;
  std::string origin_url = (filename.rfind("file://", 0) == 0)
                               ? filename
                               : ("file://" + cwd + "/" + filename);
  JSC::SourceOrigin origin{WTF::URL(ToWtf(origin_url))};
  JSC::SourceCode code = JSC::makeSource(
      ToWtf(source), origin, JSC::SourceTaintedOrigin::Untainted,
      ToWtf(filename), WTF::TextPosition(),
      JSC::SourceProviderSourceType::Module);
  JSC::JSPromise* promise = nullptr;
  {
    JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
    promise = JSC::loadAndEvaluateModule(this, std::move(code), nullptr);
    if (scope.exception()) {
      JSC::JSValue ex = scope.exception();
      scope.tryClearException();
      if (!handleFatalException(ex)) return false;
    }
  }
  cork_->DrainMicrotasks();
  if (promise && promise->status() == JSC::JSPromise::Status::Rejected) {
    JSC::JSValue reason = promise->settlementValue();
    if (!handleFatalException(reason)) return false;
  }
  return true;
}

bool CorkGlobalObject::evaluatePrint(const std::string& source,
                                     const std::string& filename) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  setEvalSourceInfo(source, true);
  std::string esc;
  esc.reserve(source.size() + 16);
  for (char ch : source) {
    switch (ch) {
      case '\\': esc += "\\\\"; break;
      case '"': esc += "\\\""; break;
      case '\n': esc += "\\n"; break;
      case '\r': esc += "\\r"; break;
      case '\t': esc += "\\t"; break;
      default: esc += ch; break;
    }
  }
  std::string wrapper =
      "const __corkPrintVal = eval(\"" + esc + "\");\n"
      "if (typeof __corkPrintVal === 'string') console.log(__corkPrintVal);\n"
      "else console.log(require('util').inspect(__corkPrintVal));\n";
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  cork_->cjs_loader()->EvalModule(this, wrapper, filename);
  if (scope.exception()) {
    JSC::JSValue ex = scope.exception();
    scope.tryClearException();
    if (!handleFatalException(ex)) return false;
  }
  cork_->DrainMicrotasks();
  return true;
}

bool CorkGlobalObject::runMain(const std::string& path) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  try {
    if (JSC::JSObject* run_fn = cork_->cjs_loader()->run_main_fn(); run_fn && JSC::JSValue(run_fn).isCallable()) {
      JSC::MarkedArgumentBuffer args;
      args.append(JSC::jsString(vm, ToWtf(path)));
      JSC::call(this, run_fn, JSC::getCallData(run_fn), JSC::jsUndefined(), JSC::ArgList(args));
    } else {
      cork_->cjs_loader()->RequireMain(this, path);
    }
    if (scope.exception()) {
      JSC::JSValue ex = scope.exception();
      scope.tryClearException();
      return handleFatalException(ex);
    }
    return true;
  } catch (const loader::ResolverError& err) {
    std::fprintf(stderr, "Error: %s\n", err.what());
    bindings::SetRequestedExitCode(1);
    return false;
  }
}

bool CorkGlobalObject::preloadEsm(const std::string& request) {
  char cwd_buf[4096];
  std::string cwd = ".";
  if (::getcwd(cwd_buf, sizeof(cwd_buf))) cwd = cwd_buf;
  std::string ref = "file://" + cwd + "/noop.js";
  std::string url;
  std::string error;
  if (!cork_->EsmResolve(request, ref, &url, &error)) {
    std::fprintf(stderr, "Error: %s\n", error.c_str());
    bindings::SetRequestedExitCode(1);
    return false;
  }
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSPromise* promise = nullptr;
  {
    JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
    promise = JSC::importModule(
        this, JSC::Identifier::fromString(vm, ToWtf(url)),
        JSC::Identifier::fromString(vm, ToWtf(ref)), nullptr, nullptr);
    if (scope.exception()) {
      JSC::JSValue ex = scope.exception();
      scope.tryClearException();
      return handleFatalException(ex);
    }
  }
  cork_->DrainMicrotasks();
  if (promise && promise->status() == JSC::JSPromise::Status::Rejected) {
    return handleFatalException(promise->result());
  }
  return true;
}

bool CorkGlobalObject::preload(const std::string& request) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  try {
    cork_->cjs_loader()->Require(this, request, "");
    if (scope.exception()) {
      JSC::JSValue ex = scope.exception();
      scope.tryClearException();
      return handleFatalException(ex);
    }
    return true;
  } catch (const loader::ResolverError&) {
    std::fprintf(stderr, "Error: Cannot find module '%s'\n  code: 'MODULE_NOT_FOUND'\n", request.c_str());
    bindings::SetRequestedExitCode(1);
    return false;
  }
}

bool CorkGlobalObject::runBeforeExit() {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue process =
      get(this, JSC::Identifier::fromString(vm, "process"_s));
  if (!process.isObject()) return false;
  JSC::JSObject* obj = dynamicDowncast<JSC::JSObject>(process);
  JSC::JSValue fn =
      obj->get(this, JSC::Identifier::fromString(vm, "_runBeforeExit"_s));
  {
    auto catchScope = DECLARE_CATCH_SCOPE(vm);
    if (!fn.isCallable()) return false;
  }
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  JSC::CallData call_data = JSC::getCallData(fn);
  JSC::MarkedArgumentBuffer argv;
  JSC::ArgList args(argv);
  JSC::call(this, fn, call_data, process, args);
  if (scope.exception()) {
    JSC::JSValue ex = scope.exception();
    (void)scope.tryClearException();
    return handleFatalException(ex);
  }
  return true;
}

bool CorkGlobalObject::handleFatalException(JSC::JSValue exception) {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::Exception* exc_ptr = nullptr;
  JSC::JSValue thrown = exception;
  if (exception.isCell() && !exception.isObject()) {
    if (auto* cell = exception.asCell();
        cell->classInfo() != nullptr &&
        cell->classInfo()->className == "Exception"_s) {
      exc_ptr = static_cast<JSC::Exception*>(cell);
      thrown = exc_ptr->value();
    }
  }
  if (thrown.isObject()) {
    auto cs = DECLARE_CATCH_SCOPE(vm);
    JSC::JSValue we = thrown.getObject()->getDirect(
        vm, JSC::Identifier::fromString(vm, "__corkWorkerExit"_s));
    if (cs.exception()) (void)cs.tryClearException();
    if (we && we.isBoolean() && we.asBoolean()) {
      return true;
    }
  }
  // Consult JS process._fatalException when user handlers or
  // uncaughtExceptionMonitor / capture callback / abort flag are registered.
  {
    auto guard = DECLARE_THROW_SCOPE(vm);
    guard.tryClearException();
    JSC::JSValue pv = get(this, JSC::Identifier::fromString(vm, "process"_s));
    if (JSC::JSObject* proc = dynamicDowncast<JSC::JSObject>(pv)) {
      auto getBoolMethod = [&](WTF::ASCIILiteral m, WTF::ASCIILiteral arg) -> bool {
        JSC::JSValue fn = proc->get(this, JSC::Identifier::fromString(vm, m));
        if (!fn.isCallable()) return false;
        JSC::MarkedArgumentBuffer a;
        if (!arg.isEmpty()) a.append(JSC::jsString(vm, WTF::String(arg)));
        JSC::JSValue r = JSC::call(
            this, fn, JSC::getCallData(fn), pv, JSC::ArgList(a));
        if (guard.exception()) { guard.tryClearException(); return false; }
        return r.isNumber() ? (r.toNumber(this) > 0) : r.toBoolean(this);
      };
      const bool has_uncaught = getBoolMethod("listenerCount"_s, "uncaughtException"_s);
      const bool has_monitor = getBoolMethod("listenerCount"_s, "uncaughtExceptionMonitor"_s);
      const bool has_capture = getBoolMethod("hasUncaughtExceptionCaptureCallback"_s, ""_s);
      JSC::JSValue abort_v = proc->get(
          this, JSC::Identifier::fromString(vm, "_abortOnUncaughtException"_s));
      if (guard.exception()) guard.tryClearException();
      const bool abort_on_uncaught = abort_v.toBoolean(this);
      JSC::JSValue dom_v = proc->get(
          this, JSC::Identifier::fromString(vm, "domain"_s));
      if (guard.exception()) guard.tryClearException();
      const bool has_domain = !dom_v.isUndefinedOrNull();
      if (has_domain || has_uncaught || has_monitor || has_capture || abort_on_uncaught) {
        JSC::JSValue fatal_fn = proc->get(
            this, JSC::Identifier::fromString(vm, "_fatalException"_s));
        if (fatal_fn.isCallable()) {
          JSC::MarkedArgumentBuffer fargs;
          fargs.append(thrown);
          JSC::call(this, fatal_fn, JSC::getCallData(fatal_fn), pv,
                    JSC::ArgList(fargs));
          if (guard.exception()) {
            JSC::JSValue inner = guard.exception();
            guard.tryClearException();
            return handleFatalException(inner);
          }
          return bindings::RequestedExitCode() < 0;
        }
      }
    }
    if (guard.exception()) guard.tryClearException();
  }
  std::string message = FormatFatalException(this, exc_ptr, thrown);
  std::string out = message.empty() ? std::string("Uncaught exception") : message;
  out += "\n";
  bindings::StderrWrite(out);
  {
    auto ec_guard = DECLARE_CATCH_SCOPE(vm);
    JSC::JSValue pv = get(this, JSC::Identifier::fromString(vm, "process"_s));
    if (!ec_guard.exception() && pv.isObject()) {
      JSC::PutPropertySlot slot(pv);
      pv.getObject()->methodTable()->put(
          pv.getObject(), this, JSC::Identifier::fromString(vm, "exitCode"_s),
          JSC::jsNumber(1), slot);
    }
    if (ec_guard.exception()) (void)ec_guard.tryClearException();
  }
  bindings::SetRequestedExitCode(1);
  cork_->loop().SetExitCode(1);
  return false;
}

int CorkGlobalObject::exitCode() {
  JSC::VM& vm = this->vm();
  JSC::JSLockHolder lock(vm);
  JSC::JSValue process =
      get(this, JSC::Identifier::fromString(vm, "process"_s));
  if (!process.isObject()) return 0;
  JSC::JSValue code = dynamicDowncast<JSC::JSObject>(process)->get(
      this, JSC::Identifier::fromString(vm, "exitCode"_s));
  if (code.isNumber()) return static_cast<int>(code.toNumber(this));
  return 0;
}

}  // namespace cork

#endif  // CORK_ENABLE_JSC
