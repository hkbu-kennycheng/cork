/* Cork — pure-C OpenSSL API surface for binding_tls.cpp.
 * Kept in C because GCC 14.3 ICEs on OpenSSL headers in C++ TUs under -mx32.
 * x32 ABI: int32_t/uint32_t/size_t/uint64_t only; no raw `long`. */
#ifndef CORK_TLS_CAPI_H
#define CORK_TLS_CAPI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Opaque ids are allocated by the C layer. */

/* --- SecureContext (SSL_CTX) management --------------------------------- */
int32_t cork_tls_ctx_new(int32_t is_server);
void cork_tls_ctx_free(int32_t id);
/* Protocol version constants (OpenSSL encodings): TLS1=0x0301, 1.1=0x0302,
 * 1.2=0x0303, 1.3=0x0304. 0 = unset/default. */
int32_t cork_tls_ctx_set_min_proto(int32_t id, int32_t ver);
int32_t cork_tls_ctx_set_max_proto(int32_t id, int32_t ver);
int32_t cork_tls_ctx_get_min_proto(int32_t id);
int32_t cork_tls_ctx_get_max_proto(int32_t id);
int32_t cork_tls_ctx_set_cipher_list(int32_t id, const char* list);
int32_t cork_tls_ctx_set_ciphersuites(int32_t id, const char* list);
int32_t cork_tls_ctx_add_ca(int32_t id, const uint8_t* pem, size_t len);
void cork_tls_ctx_add_root_certs(int32_t id);
int32_t cork_tls_ctx_set_cert(int32_t id, const uint8_t* pem, size_t len);
int32_t cork_tls_ctx_set_key(int32_t id, const uint8_t* pem, size_t len,
                             const char* passphrase);
int32_t cork_tls_ctx_set_sigalgs(int32_t id, const char* list);
int32_t cork_tls_ctx_set_ecdh_curve(int32_t id, const char* curve);
int32_t cork_tls_ctx_set_dhparam(int32_t id, const uint8_t* pem, size_t len);
int32_t cork_tls_ctx_set_ticket_keys(int32_t id, const uint8_t* keys,
                                     size_t len);
int32_t cork_tls_ctx_get_ticket_keys(int32_t id, uint8_t* out, size_t out_len);
int32_t cork_tls_ctx_set_session_id_context(int32_t id, const char* ctx_str);
int32_t cork_tls_ctx_set_session_timeout(int32_t id, int32_t seconds);
/* SecureOptions bitmask (OpenSSL SSL_OP_*). */
void cork_tls_ctx_set_options(int32_t id, uint64_t opts);
void cork_tls_ctx_set_verify(int32_t id, int32_t request_cert,
                             int32_t reject_unauthorized);
/* Client-side ALPN wire (length-prefixed). */
int32_t cork_tls_ctx_set_alpn(int32_t id, const uint8_t* wire, size_t len);
/* Server-side ALPN selection callback. cb receives the client protocol list
 * (length-prefixed wire) and writes the selected protocol into out (returns
 * written length, 0 = reject all). */
typedef int (*cork_tls_alpn_select_cb)(int32_t ctx_id, const uint8_t* wire,
                                       size_t wire_len, char* out,
                                       size_t out_cap, void* user);
void cork_tls_ctx_set_alpn_select_cb(int32_t id, cork_tls_alpn_select_cb cb,
                                     void* user);
/* SNI callback invoked with the client hello servername. */
typedef int (*cork_tls_sni_cb)(int32_t ssl_id, const char* servername,
                               void* user);
void cork_tls_ctx_set_sni_cb(int32_t id, cork_tls_sni_cb cb, void* user);
/* newSession/removeSession callbacks (server & client session cache). */
typedef void (*cork_tls_session_cb)(int32_t ctx_id, const uint8_t* session_id,
                                    size_t id_len, const uint8_t* session_pem,
                                    size_t pem_len, void* user);
void cork_tls_ctx_set_new_session_cb(int32_t id, cork_tls_session_cb cb,
                                     void* user);
void cork_tls_ctx_set_remove_session_cb(int32_t id, cork_tls_session_cb cb,
                                        void* user);
/* keylog callback: one line per TLS key secret. */
typedef void (*cork_tls_keylog_cb)(int32_t ssl_id, const char* line,
                                   void* user);
void cork_tls_ctx_set_keylog_cb(int32_t id, cork_tls_keylog_cb cb, void* user);
/* Enable session events (newSession callbacks) on the ctx. */
void cork_tls_ctx_enable_session_callbacks(int32_t id);

/* --- Session (SSL) management -------------------------------------------- */
int32_t cork_tls_session_new(int32_t ctx_id, int32_t is_server);
void cork_tls_session_free(int32_t id);
int32_t cork_tls_session_set_servername(int32_t ssl_id, const char* name);
const char* cork_tls_session_get_servername(int32_t ssl_id);
int32_t cork_tls_session_feed(int32_t ssl_id, const uint8_t* data, size_t len);
/* Read all pending bytes from the write BIO into out (up to out_cap). */
int32_t cork_tls_session_drain(int32_t ssl_id, uint8_t* out, size_t out_cap);
int cork_tls_session_pending(int32_t ssl_id);
/* Handshake step. Returns 0 done, 1 want_read, 2 want_write, 3 error.
 * On 3, err_buf receives the error string. */
int32_t cork_tls_session_handshake(int32_t ssl_id, char* err_buf,
                                   size_t err_cap);
/* Read decrypted data into out (up to out_cap). Returns byte count.
 * *eof set to 1 on close_notify, *want_read set to 1 when more input needed. */
int32_t cork_tls_session_read(int32_t ssl_id, uint8_t* out, size_t out_cap,
                              int32_t* eof, int32_t* want_read, char* err_buf,
                              size_t err_cap);
int32_t cork_tls_session_write(int32_t ssl_id, const uint8_t* data,
                               size_t len);
void cork_tls_session_shutdown(int32_t ssl_id);
int32_t cork_tls_session_set_verify(int32_t ssl_id, int32_t request_cert,
                                    int32_t reject_unauthorized);
int32_t cork_tls_session_renegotiate(int32_t ssl_id);
int32_t cork_tls_session_set_ctx(int32_t ssl_id, int32_t ctx_id);
int32_t cork_tls_session_get_handshake_count(int32_t ssl_id);
/* Protocol info. */
const char* cork_tls_session_get_protocol(int32_t ssl_id);
/* Cipher JSON: {"name":..., "version":..., "size":n, "standardName":...} */
int32_t cork_tls_session_get_cipher_json(int32_t ssl_id, char* out,
                                         size_t out_cap);
/* Verify: 0 = X509_V_OK, else returns 1 with code name in out. */
int32_t cork_tls_session_verify_error(int32_t ssl_id, char* out,
                                      size_t out_cap);
int32_t cork_tls_session_has_peer_certificate(int32_t ssl_id);
int32_t cork_tls_session_is_reused(int32_t ssl_id);
const char* cork_tls_session_get_alpn(int32_t ssl_id);
/* Peer certificate serialized as JSON. Returns 1 on success.
 * raw DER is appended as base64 into *raw_b64 (JS side decodes). */
int32_t cork_tls_session_peer_cert_json(int32_t ssl_id, char* out,
                                        size_t out_cap, char** chain_json);
/* Local (own) certificate JSON. */
int32_t cork_tls_session_local_cert_json(int32_t ssl_id, char* out,
                                         size_t out_cap);
/* Session resumption. */
int32_t cork_tls_session_get_session(int32_t ssl_id, uint8_t* out,
                                     size_t out_cap);
int32_t cork_tls_session_set_session(int32_t ssl_id, const uint8_t* pem,
                                     size_t len);
int32_t cork_tls_session_get_ticket(int32_t ssl_id, uint8_t* out,
                                    size_t out_cap);
int32_t cork_tls_session_get_finished(int32_t ssl_id, int32_t peer,
                                      uint8_t* out, size_t out_cap);
int32_t cork_tls_session_get_shared_sigalgs(int32_t ssl_id, char* out,
                                            size_t out_cap);
int32_t cork_tls_session_get_ephemeral_key_info(int32_t ssl_id, char* out,
                                                size_t out_cap);
int32_t cork_tls_session_set_max_send_fragment(int32_t ssl_id, int32_t size);
int32_t cork_tls_session_export_keying_material(int32_t ssl_id, uint32_t len,
                                                const char* label,
                                                const uint8_t* context,
                                                size_t context_len,
                                                uint8_t* out, size_t out_cap);
int32_t cork_tls_session_set_ticket_key_cb(int32_t ssl_id, int32_t on);
void cork_tls_session_enable_keylog(int32_t ssl_id);
/* Returns 1 if ssl belongs to a ctx that has keylog enabled. */
int32_t cork_tls_session_keylog_enabled(int32_t ssl_id);
void cork_tls_session_enable_keylog_callback(int32_t ssl_id);
int32_t cork_tls_session_set_client_alpn(int32_t ssl_id, const uint8_t* wire,
                                         size_t len);
/* List all cipher names (Node tls.getCiphers): comma-separated into out.
 * Returns 1 on success. */
int32_t cork_tls_list_ciphers(char* out, size_t out_cap);

#ifdef __cplusplus
}
#endif

#endif /* CORK_TLS_CAPI_H */
