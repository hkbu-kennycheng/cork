// Engine layer for the Cork host shell.
//
// This layer wraps the JSC VM. It is compiled only when CORK_ENABLE_JSC=ON,
// because Track 1 must first drop a built JSCOnly into
// build/deps/jsc/<abi>.{lib,include}.
//
// The C++ classes here are intentionally thin: they own a JSC VM, subclass
// JSGlobalObject, and translate between the loop's std::function callbacks and
// JSC call frames.

#pragma once

#include <memory>
#include <string>

#include "loop/event_loop.hpp"

namespace cork {

// Owns the JSC VM, the CorkGlobalObject, and the loop. Created once per
// process. The JSC-specific members live in the .cpp so this header stays
// JSC-free and host-only tests can include it without JSCOnly headers.
class CorkVM {
 public:
  CorkVM();
  ~CorkVM();

  CorkVM(const CorkVM&) = delete;
  CorkVM& operator=(const CorkVM&) = delete;

  // Initialise the VM, the global object, and the loop. Returns false on
  // failure (e.g. JSC init error).
  bool Initialise();

  // Run a JS source string as a top-level program. After evaluation the Node
  // turn-model checkpoint is drained.
  bool Evaluate(const std::string& source, const std::string& filename);

  // Run a file from disk.
  bool RunFile(const std::string& path);

  // Expose process.exitCode, process.execPath, etc. on the global object.
  void InstallProcessObject(const std::string& exec_path);

  // Run the event loop until it has no more work. Returns the exit code.
  int Run();

  EventLoop& loop() { return loop_; }

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
  EventLoop loop_;
  bool initialised_ = false;
};

}  // namespace cork