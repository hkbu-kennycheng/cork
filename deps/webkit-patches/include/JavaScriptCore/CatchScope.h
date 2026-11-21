// Cork shim: the pinned WebKit (deps/webkit.pin) predates the CatchScope API.
// CatchScope is a ThrowScope alias in newer WebKit; map it onto the pinned
// ThrowScope so engine/binding code can use the forward-compatible name.
#pragma once

#include <JavaScriptCore/ThrowScope.h>

namespace JSC {

using CatchScope = ThrowScope;

}  // namespace JSC

#define DECLARE_CATCH_SCOPE(vm__) DECLARE_THROW_SCOPE(vm__)
