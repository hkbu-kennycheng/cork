#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "cork_rust.h"

int main() {
  uint32_t ptr_size = cork_rust_abi_ptr_size();
  uint32_t is_x32 = cork_rust_abi_is_x32();
  assert(ptr_size == sizeof(void*));
#if defined(__x86_64__) && defined(__ILP32__)
  assert(ptr_size == 4);
  assert(is_x32 == 1);
#else
  assert(ptr_size == 8);
  assert(is_x32 == 0);
#endif
  const char* msg = "cork-rust-ffi";
  uint64_t h1 = cork_rust_fnv1a64(reinterpret_cast<const uint8_t*>(msg), std::strlen(msg));
  uint64_t h2 = cork_rust_fnv1a64(reinterpret_cast<const uint8_t*>(msg), std::strlen(msg));
  uint64_t h0 = cork_rust_fnv1a64(nullptr, 0);
  if (h1 != h2 || h1 == h0 || h0 != 0xcbf29ce484222325ULL) return 1;
  std::printf("test_rust_ffi PASS (ptr_size=%u, is_x32=%u, fnv1a64=0x%016llx)\n",
              ptr_size, is_x32, static_cast<unsigned long long>(h1));
  return 0;
}
