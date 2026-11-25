// Forwarding shim so Release non-ASan JavaScriptCore/WTF static archives
// can be linked into ASan-instrumented Cork builds without ODR/poisoning
// mismatches across WTF::Ref, WTF::Vector, or JSC::VM.
#pragma once

#include_next <wtf/Compiler.h>

#if defined(CORK_JSC_DISABLE_ASAN_MACROS)
#undef ASAN_ENABLED
#define ASAN_ENABLED 0
#undef SUPPRESS_ASAN
#define SUPPRESS_ASAN
#endif
