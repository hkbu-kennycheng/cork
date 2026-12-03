#ifndef CORK_RUST_H
#define CORK_RUST_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

uint32_t cork_rust_abi_ptr_size(void);
uint32_t cork_rust_abi_is_x32(void);
uint64_t cork_rust_fnv1a64(const uint8_t* data, size_t len);
int32_t cork_rust_wasm_validate(const uint8_t* bytes, size_t len,
                                char* err_buf, size_t err_buf_len);

#ifdef __cplusplus
}
#endif

#endif  // CORK_RUST_H
