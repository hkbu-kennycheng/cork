// Cork — key-object crypto primitives (separate TU from binding_crypto.cpp).
//
// OpenSSL's pem.h/x509.h/bio.h family triggers a GCC ICE when included in
// binding_crypto.cpp under -mx32 -O2, so all key parsing / sign / verify /
// asymmetric-crypto code lives here. binding_crypto.cpp's ProvideCrypto calls
// RegisterCryptoKeyFunctions() to attach these to the same binding object.
#pragma once

#if defined(CORK_HAS_JSC)
namespace JSC {
class JSGlobalObject;
class JSObject;
}  // namespace JSC

namespace cork {
namespace bindings {
void RegisterCryptoKeyFunctions(JSC::JSGlobalObject* global, JSC::JSObject* binding);
}  // namespace bindings
}  // namespace cork
#endif  // CORK_HAS_JSC
