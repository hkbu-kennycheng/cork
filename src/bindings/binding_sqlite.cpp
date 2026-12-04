// Cork internalBinding('sqlite') — JSC bridge to the Rust embedded SQLite engine.

#include "bindings/binding_common.hpp"

#ifdef CORK_HAS_JSC
#include "cork_rust.h"
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>

#include <cstdint>
#include <string>

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::JSGlobalObject;
using JSC::JSObject;
using JSC::JSValue;
using JSC::jsBoolean;
using JSC::jsNull;
using JSC::jsNumber;
using JSC::jsUndefined;

int32_t ArgI32(JSGlobalObject* global, JSC::CallFrame* frame, size_t idx) {
  return static_cast<int32_t>(frame->argument(idx).toNumber(global));
}

JSValue MakeResult(JSGlobalObject* global, bool ok, const char* data_cstr,
                   const char* err_cstr) {
  JSC::VM& vm = global->vm();
  JSObject* obj = JSC::constructEmptyObject(global, global->objectPrototype());
  obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("ok")), jsBoolean(ok));
  if (data_cstr) {
    obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("data")),
                   NewString(vm, data_cstr));
  }
  if (err_cstr) {
    obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("error")),
                   NewString(vm, err_cstr));
  }
  return obj;
}

EncodedJSValue js_open(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string path = ToUtf8(global, frame->argument(0));
  uint8_t readonly = frame->argument(1).toBoolean(global) ? 1 : 0;
  int32_t db_id = 0;
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_open(path.data(), path.size(), readonly,
                                     &db_id, &err_json);
  JSC::VM& vm = global->vm();
  JSObject* obj = JSC::constructEmptyObject(global, global->objectPrototype());
  obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("ok")), jsBoolean(ok != 0));
  obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("id")), jsNumber(db_id));
  if (err_json) {
    obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("error")),
                   NewString(vm, err_json));
    cork_rust_string_free(err_json);
  }
  return JSValue::encode(obj);
}

EncodedJSValue js_close(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t db_id = ArgI32(global, frame, 0);
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_close(db_id, &err_json);
  JSValue res = MakeResult(global, ok != 0, nullptr, err_json);
  if (err_json) cork_rust_string_free(err_json);
  return JSValue::encode(res);
}

EncodedJSValue js_reopen(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t db_id = ArgI32(global, frame, 0);
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_reopen(db_id, &err_json);
  JSValue res = MakeResult(global, ok != 0, nullptr, err_json);
  if (err_json) cork_rust_string_free(err_json);
  return JSValue::encode(res);
}

EncodedJSValue js_isOpen(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(
      jsBoolean(cork_rust_sqlite_is_open(ArgI32(global, frame, 0)) != 0));
}

EncodedJSValue js_isTransaction(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(jsBoolean(
      cork_rust_sqlite_is_transaction(ArgI32(global, frame, 0)) != 0));
}

EncodedJSValue js_location(JSGlobalObject* global, JSC::CallFrame* frame) {
  char* loc = cork_rust_sqlite_location(ArgI32(global, frame, 0));
  if (!loc) return JSValue::encode(jsNull());
  JSValue v = NewString(global->vm(), loc);
  cork_rust_string_free(loc);
  return JSValue::encode(v);
}

EncodedJSValue js_exec(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t db_id = ArgI32(global, frame, 0);
  std::string sql = ToUtf8(global, frame->argument(1));
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_exec(db_id, sql.data(), sql.size(), &err_json);
  JSValue res = MakeResult(global, ok != 0, nullptr, err_json);
  if (err_json) cork_rust_string_free(err_json);
  return JSValue::encode(res);
}

EncodedJSValue js_prepare(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t db_id = ArgI32(global, frame, 0);
  std::string sql = ToUtf8(global, frame->argument(1));
  int32_t stmt_id = 0;
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_prepare(db_id, sql.data(), sql.size(),
                                        &stmt_id, &err_json);
  JSC::VM& vm = global->vm();
  JSObject* obj = JSC::constructEmptyObject(global, global->objectPrototype());
  obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("ok")), jsBoolean(ok != 0));
  obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("id")), jsNumber(stmt_id));
  if (err_json) {
    obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("error")),
                   NewString(vm, err_json));
    cork_rust_string_free(err_json);
  }
  return JSValue::encode(obj);
}

EncodedJSValue js_stmtClose(JSGlobalObject* global, JSC::CallFrame* frame) {
  cork_rust_sqlite_stmt_close(ArgI32(global, frame, 0));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_stmtSourceSql(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t stmt_id = ArgI32(global, frame, 0);
  char* sql = nullptr;
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_stmt_source_sql(stmt_id, &sql, &err_json);
  JSValue res = MakeResult(global, ok != 0, sql, err_json);
  if (sql) cork_rust_string_free(sql);
  if (err_json) cork_rust_string_free(err_json);
  return JSValue::encode(res);
}

EncodedJSValue js_stmtExec(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t stmt_id = ArgI32(global, frame, 0);
  int32_t mode = ArgI32(global, frame, 1);
  std::string params = ToUtf8(global, frame->argument(2));
  uint8_t allow_bare = frame->argument(3).toBoolean(global) ? 1 : 0;
  char* res_json = nullptr;
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_stmt_exec(stmt_id, mode, params.data(),
                                          params.size(), allow_bare, &res_json,
                                          &err_json);
  JSValue res = MakeResult(global, ok != 0, res_json, err_json);
  if (res_json) cork_rust_string_free(res_json);
  if (err_json) cork_rust_string_free(err_json);
  return JSValue::encode(res);
}

EncodedJSValue js_backup(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t db_id = ArgI32(global, frame, 0);
  std::string dest = ToUtf8(global, frame->argument(1));
  int64_t pages = 0;
  char* err_json = nullptr;
  int32_t ok = cork_rust_sqlite_backup(db_id, dest.data(), dest.size(), &pages,
                                       &err_json);
  JSC::VM& vm = global->vm();
  JSObject* obj = JSC::constructEmptyObject(global, global->objectPrototype());
  obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("ok")), jsBoolean(ok != 0));
  obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("pages")),
                 jsNumber(static_cast<double>(pages)));
  if (err_json) {
    obj->putDirect(vm, JSC::Identifier::fromString(vm, WTF::String::fromUTF8("error")),
                   NewString(vm, err_json));
    cork_rust_string_free(err_json);
  }
  return JSValue::encode(obj);
}

EncodedJSValue ProvideSqlite(JSGlobalObject* global, const std::string& name) {
  (void)name;
  JSC::VM& vm = global->vm();
  JSObject* binding =
      JSC::constructEmptyObject(global, global->objectPrototype());
  auto add = [&](const char* fn_name, JSC::NativeFunction fn) {
    WTF::String wname = WTF::String::fromUTF8(fn_name);
    binding->putDirect(
        vm, JSC::Identifier::fromString(vm, wname),
        JSC::JSFunction::create(vm, global, 0, wname, fn,
                                JSC::ImplementationVisibility::Public));
  };
  add("open", js_open);
  add("close", js_close);
  add("reopen", js_reopen);
  add("isOpen", js_isOpen);
  add("isTransaction", js_isTransaction);
  add("location", js_location);
  add("exec", js_exec);
  add("prepare", js_prepare);
  add("stmtClose", js_stmtClose);
  add("stmtSourceSql", js_stmtSourceSql);
  add("stmtExec", js_stmtExec);
  add("backup", js_backup);
  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kSqliteRegistrar("sqlite", ProvideSqlite);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
