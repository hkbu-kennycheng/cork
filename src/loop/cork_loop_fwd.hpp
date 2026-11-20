// cork_loop_fwd.hpp — shared forward declarations for the loop layer.
//
// This header exists so event_loop.hpp, timers.hpp, and
// microtask_checkpoint.hpp can all refer to each other's types without a
// circular include. Each concrete header includes this one and then defines
// its own class; event_loop.hpp includes the other two because it owns
// instances of them.

#pragma once

#include <uv.h>

#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace cork {

// A callback enqueued on the nextTick queue or microtask queue. The type is
// deliberately std::function so the engine layer can wrap JSC call frames
// without this header depending on JSC.
using Callback = std::function<void(void)>;

// Identifiers for timers. Monotonically increasing; never reused.
using TimerId = uint64_t;

// Function pointer type for the JSC-backed microtask drain hook. The engine
// layer installs one that calls vm.drainMicrotasks(). Returns the number of
// callbacks the drain ran (so the checkpoint can detect whether to re-loop).
using MicrotaskDrainHook = size_t (*)(void* engine_ctx);

}  // namespace cork