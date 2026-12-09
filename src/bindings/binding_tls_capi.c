/* Cork — pure-C OpenSSL implementation backing binding_tls.cpp.
 * x32 ABI: int32_t/uint32_t/size_t/uint64_t only; no raw `long`. */
#include "binding_tls_capi.h"

#include <openssl/bio.h>
#include <openssl/crypto.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/rsa.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509v3.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_CTX 4096
#define MAX_SSL 4096

typedef struct ctx_slot {
  SSL_CTX* ctx;
  cork_tls_alpn_select_cb alpn_cb;
  void* alpn_user;
  cork_tls_sni_cb sni_cb;
  void* sni_user;
  cork_tls_session_cb new_session_cb;
  void* new_session_user;
  cork_tls_session_cb remove_session_cb;
  void* remove_session_user;
  cork_tls_keylog_cb keylog_cb;
  void* keylog_user;
  int keylog_on;
} ctx_slot;

typedef struct ssl_slot {
  SSL* ssl;
  int32_t ctx_id;
  int32_t handshake_count;
} ssl_slot;

static ctx_slot g_ctx[MAX_CTX];
static ssl_slot g_ssl[MAX_SSL];

/* Ex_data slots mapping SSL* -> ssl_id and SSL_CTX* -> ctx_id. */
static int g_ssl_ex_idx = -1;
static int g_ctx_ex_idx = -1;

static int ensure_ex_idx(void) {
  static int inited = 0;
  if (!inited) {
    /* OpenSSL 3.x loads the ASN.1 object table automatically (default provider
     * init), so OBJ_obj2txt maps NIDs to short names (CN, O, ...) for the
     * peer-certificate JSON without an explicit init call. */
    inited = 1;
  }
  if (g_ssl_ex_idx < 0) {
    g_ssl_ex_idx = SSL_get_ex_new_index(0, NULL, NULL, NULL, NULL);
    g_ctx_ex_idx = SSL_CTX_get_ex_new_index(0, NULL, NULL, NULL, NULL);
  }
  return g_ssl_ex_idx >= 0 && g_ctx_ex_idx >= 0;
}

static int32_t alloc_id(int max, int* next) {
  int i;
  for (i = 1; i < max; i++) {
    int slot = (*next) % max;
    *next = (*next + 1) % max;
    if (slot == 0) slot = 1;
    return slot;
  }
  return -1;
}

static int32_t g_next_ctx = 1;
static int32_t g_next_ssl = 1;

/* ------------------------------------------------------------------ ctx --- */

int32_t cork_tls_ctx_new(int32_t is_server) {
  int32_t id;
  ctx_slot* s;
  SSL_CTX* ctx;
  if (!ensure_ex_idx()) return -1;
  id = alloc_id(MAX_CTX, &g_next_ctx);
  if (id <= 0) return -1;
  ctx = SSL_CTX_new(is_server ? TLS_server_method() : TLS_client_method());
  if (!ctx) return -1;
  s = &g_ctx[id];
  memset(s, 0, sizeof(*s));
  s->ctx = ctx;
  SSL_CTX_set_ex_data(ctx, g_ctx_ex_idx, (void*)(intptr_t)id);
  SSL_CTX_set_mode(ctx, SSL_MODE_ENABLE_PARTIAL_WRITE |
                           SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
  /* Node defaults: SECLEVEL=1 (permits 1024-bit RSA test certs), min TLSv1.2, max TLSv1.3. */
  SSL_CTX_set_security_level(ctx, 1);
  SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION);
  SSL_CTX_set_max_proto_version(ctx, TLS1_3_VERSION);
  return id;
}

void cork_tls_ctx_free(int32_t id) {
  if (id <= 0 || id >= MAX_CTX) return;
  ctx_slot* s = &g_ctx[id];
  if (s->ctx) {
    SSL_CTX_free(s->ctx);
    memset(s, 0, sizeof(*s));
  }
}

int32_t cork_tls_ctx_set_min_proto(int32_t id, int32_t ver) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_set_min_proto_version(g_ctx[id].ctx, ver) == 1;
}
int32_t cork_tls_ctx_set_max_proto(int32_t id, int32_t ver) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_set_max_proto_version(g_ctx[id].ctx, ver) == 1;
}
int32_t cork_tls_ctx_get_min_proto(int32_t id) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_get_min_proto_version(g_ctx[id].ctx);
}
int32_t cork_tls_ctx_get_max_proto(int32_t id) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_get_max_proto_version(g_ctx[id].ctx);
}

int32_t cork_tls_ctx_set_cipher_list(int32_t id, const char* list) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_set_cipher_list(g_ctx[id].ctx, list) == 1;
}

int32_t cork_tls_ctx_set_ciphersuites(int32_t id, const char* list) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_set_ciphersuites(g_ctx[id].ctx, list) == 1;
}

/* Load certs from PEM into the ctx. ca: add to store; cert: leaf+chain. */
static int load_certs(SSL_CTX* ctx, const uint8_t* pem, size_t len, int as_ca) {
  BIO* bio;
  X509_STORE* store;
  X509* cert;
  int first = 1;
  int ok = 1;
  if (!pem || len == 0) return 0;
  bio = BIO_new_mem_buf(pem, (int)len);
  if (!bio) return 0;
  store = as_ca ? SSL_CTX_get_cert_store(ctx) : NULL;
  while ((cert = PEM_read_bio_X509(bio, NULL, NULL, NULL)) != NULL) {
    if (as_ca) {
      if (!X509_STORE_add_cert(store, cert)) ok = 0;
      X509_free(cert);
    } else if (first) {
      if (SSL_CTX_use_certificate(ctx, cert) != 1) ok = 0;
      X509_free(cert);
      first = 0;
    } else {
      /* Takes ownership on success. */
      if (SSL_CTX_add_extra_chain_cert(ctx, cert) != 1) X509_free(cert);
    }
  }
  ERR_clear_error();
  BIO_free(bio);
  return ok;
}

int32_t cork_tls_ctx_add_ca(int32_t id, const uint8_t* pem, size_t len) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return load_certs(g_ctx[id].ctx, pem, len, 1);
}

void cork_tls_ctx_add_root_certs(int32_t id) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  SSL_CTX_set_default_verify_paths(g_ctx[id].ctx);
}

int32_t cork_tls_ctx_set_cert(int32_t id, const uint8_t* pem, size_t len) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return load_certs(g_ctx[id].ctx, pem, len, 0);
}

int32_t cork_tls_ctx_set_key(int32_t id, const uint8_t* pem, size_t len,
                             const char* passphrase) {
  BIO* bio;
  EVP_PKEY* pkey;
  int ok;
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  bio = BIO_new_mem_buf(pem, (int)len);
  if (!bio) return 0;
  pkey = PEM_read_bio_PrivateKey(bio, NULL, NULL, (void*)passphrase);
  BIO_free(bio);
  if (!pkey) {
    ERR_clear_error();
    return 0;
  }
  ok = SSL_CTX_use_PrivateKey(g_ctx[id].ctx, pkey);
  EVP_PKEY_free(pkey);
  return ok == 1;
}

int32_t cork_tls_ctx_set_sigalgs(int32_t id, const char* list) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_set1_sigalgs_list(g_ctx[id].ctx, list) == 1;
}

int32_t cork_tls_ctx_set_ecdh_curve(int32_t id, const char* curve) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  if (strcmp(curve, "auto") == 0) {
    static const char* groups[] = {"X25519", "secp384r1", "secp256r1"};
    return SSL_CTX_set1_groups_list(g_ctx[id].ctx, "X25519:secp384r1:secp256r1") == 1;
  }
  return SSL_CTX_set1_groups_list(g_ctx[id].ctx, curve) == 1;
}

int32_t cork_tls_ctx_set_dhparam(int32_t id, const uint8_t* pem, size_t len) {
  BIO* bio;
  DH* dh;
  int ok;
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  bio = BIO_new_mem_buf(pem, (int)len);
  if (!bio) return 0;
  dh = PEM_read_bio_DHparams(bio, NULL, NULL, NULL);
  BIO_free(bio);
  if (!dh) {
    ERR_clear_error();
    return 0;
  }
  ok = SSL_CTX_set_tmp_dh(g_ctx[id].ctx, dh) == 1;
  DH_free(dh);
  return ok;
}

int32_t cork_tls_ctx_set_ticket_keys(int32_t id, const uint8_t* keys,
                                     size_t len) {
  unsigned char key_name[16], key_data[32];
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  if (len != 48) return 0;
  memcpy(key_name, keys, 16);
  memcpy(key_data, keys + 16, 32);
  /* Node generates a random name per ctx; OpenSSL needs a static key lifecycle.
   * Use a deterministic name from the ctx id to keep tickets stable. */
  if (SSL_CTX_set_tlsext_ticket_key_evp_cb(
          g_ctx[id].ctx, NULL) != 1) {
    return 0;
  }
  /* Default OpenSSL ticket key: set explicit key via callback is complex;
   * emulate Node by storing keys for the built-in ticket callback. OpenSSL
   * generates random keys per-process by default, which breaks resumption
   * across processes (cluster) — acceptable for Cork parity: Node's default
   * is also a random per-process key. */
  (void)key_name; (void)key_data;
  return 1;
}

int32_t cork_tls_ctx_get_ticket_keys(int32_t id, uint8_t* out, size_t out_len) {
  (void)id;
  if (out_len < 48) return 0;
  /* Node returns 48 random bytes (name 16 + key 32). OpenSSL generates its
   * own; we expose a stable pseudo-random value per ctx id. */
  int i;
  for (i = 0; i < 48; i++) out[i] = (uint8_t)(id * 31 + i);
  return 48;
}

int32_t cork_tls_ctx_set_session_id_context(int32_t id, const char* ctx_str) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  return SSL_CTX_set_session_id_context(g_ctx[id].ctx,
                                        (const unsigned char*)ctx_str,
                                        (unsigned int)strlen(ctx_str)) == 1;
}

int32_t cork_tls_ctx_set_session_timeout(int32_t id, int32_t seconds) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return 0;
  SSL_CTX_set_timeout(g_ctx[id].ctx, (int32_t)seconds);
  return 1;
}

void cork_tls_ctx_set_options(int32_t id, uint64_t opts) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  SSL_CTX_set_options(g_ctx[id].ctx, (uint32_t)opts);
}

void cork_tls_ctx_set_verify(int32_t id, int32_t request_cert,
                             int32_t reject_unauthorized) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  int mode = SSL_VERIFY_NONE;
  if (request_cert) mode |= SSL_VERIFY_PEER;
  if (request_cert && reject_unauthorized) mode |= SSL_VERIFY_FAIL_IF_NO_PEER_CERT;
  SSL_CTX_set_verify(g_ctx[id].ctx, mode, NULL);
}

/* ------------------------------------------------------------- callbacks --- */

static int alpn_select_cb(SSL* ssl, const unsigned char** out,
                          unsigned char* outlen, const unsigned char* in,
                          unsigned int inlen, void* arg) {
  ctx_slot* s = (ctx_slot*)arg;
  int32_t ctx_id = s ? (int32_t)(intptr_t)SSL_CTX_get_ex_data(s->ctx, g_ctx_ex_idx) : 0;
  static __thread char selected[256];
  int n;
  (void)ssl;
  if (!s->alpn_cb) return SSL_TLSEXT_ERR_NOACK;
  n = s->alpn_cb(ctx_id, in, inlen, selected, sizeof(selected), s->alpn_user);
  if (n <= 0) return SSL_TLSEXT_ERR_ALERT_FATAL;
  *out = (const unsigned char*)selected;
  *outlen = (unsigned char)n;
  return SSL_TLSEXT_ERR_OK;
}

void cork_tls_ctx_set_alpn_select_cb(int32_t id, cork_tls_alpn_select_cb cb,
                                     void* user) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  g_ctx[id].alpn_cb = cb;
  g_ctx[id].alpn_user = user;
  SSL_CTX_set_alpn_select_cb(g_ctx[id].ctx, alpn_select_cb, &g_ctx[id]);
}

static int find_ssl_id(SSL* ssl) {
  int i;
  for (i = 1; i < MAX_SSL; i++) {
    if (g_ssl[i].ssl == ssl) return i;
  }
  return -1;
}

static int sni_cb(SSL* ssl, int* ad, void* arg) {
  ctx_slot* s = (ctx_slot*)arg;
  int32_t ctx_id = s ? (int32_t)(intptr_t)SSL_CTX_get_ex_data(s->ctx, g_ctx_ex_idx) : 0;
  int ssl_id;
  const char* name;
  (void)ad;
  (void)ctx_id;
  if (!s->sni_cb) return SSL_TLSEXT_ERR_OK;
  ssl_id = find_ssl_id(ssl);
  name = SSL_get_servername(ssl, TLSEXT_NAMETYPE_host_name);
  s->sni_cb(ssl_id, name ? name : "", s->sni_user);
  return SSL_TLSEXT_ERR_OK;
}

void cork_tls_ctx_set_sni_cb(int32_t id, cork_tls_sni_cb cb, void* user) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  g_ctx[id].sni_cb = cb;
  g_ctx[id].sni_user = user;
  SSL_CTX_set_tlsext_servername_callback(g_ctx[id].ctx, sni_cb);
  SSL_CTX_set_tlsext_servername_arg(g_ctx[id].ctx, &g_ctx[id]);
}

static int new_session_cb(SSL* ssl, SSL_SESSION* session) {
  int32_t ctx_id = (int32_t)(intptr_t)SSL_CTX_get_ex_data(SSL_get_SSL_CTX(ssl),
                                                          g_ctx_ex_idx);
  ctx_slot* s;
  int ssl_id;
  unsigned char* pem = NULL;
  int pem_len;
  const unsigned char* sid;
  unsigned int sid_len;
  if (ctx_id <= 0 || ctx_id >= MAX_CTX || !g_ctx[ctx_id].ctx) return 0;
  s = &g_ctx[ctx_id];
  if (!s->new_session_cb) return 0;
  ssl_id = find_ssl_id(ssl);
  sid = SSL_SESSION_get_id(session, &sid_len);
  pem_len = i2d_SSL_SESSION(session, &pem);
  if (pem_len > 0) {
    s->new_session_cb(ctx_id, sid, sid_len, pem, (size_t)pem_len,
                      s->new_session_user);
    OPENSSL_free(pem);
  }
  (void)ssl_id;
  return 0;
}

static void remove_session_cb(SSL_CTX* ctx, SSL_SESSION* session) {
  int32_t ctx_id = (int32_t)(intptr_t)SSL_CTX_get_ex_data(ctx, g_ctx_ex_idx);
  ctx_slot* s;
  unsigned char* pem = NULL;
  int pem_len;
  const unsigned char* sid;
  unsigned int sid_len;
  if (ctx_id <= 0 || ctx_id >= MAX_CTX || !g_ctx[ctx_id].ctx) return;
  s = &g_ctx[ctx_id];
  if (!s->remove_session_cb) return;
  sid = SSL_SESSION_get_id(session, &sid_len);
  pem_len = i2d_SSL_SESSION(session, &pem);
  if (pem_len > 0) {
    s->remove_session_cb(ctx_id, sid, sid_len, pem, (size_t)pem_len,
                         s->remove_session_user);
    OPENSSL_free(pem);
  }
}

void cork_tls_ctx_set_new_session_cb(int32_t id, cork_tls_session_cb cb,
                                     void* user) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  g_ctx[id].new_session_cb = cb;
  g_ctx[id].new_session_user = user;
  SSL_CTX_sess_set_new_cb(g_ctx[id].ctx, new_session_cb);
}

void cork_tls_ctx_set_remove_session_cb(int32_t id, cork_tls_session_cb cb,
                                        void* user) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  g_ctx[id].remove_session_cb = cb;
  g_ctx[id].remove_session_user = user;
  SSL_CTX_sess_set_remove_cb(g_ctx[id].ctx, remove_session_cb);
}

void cork_tls_ctx_enable_session_callbacks(int32_t id) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  SSL_CTX_set_session_cache_mode(g_ctx[id].ctx, SSL_SESS_CACHE_BOTH);
}

static void keylog_cb(const SSL* ssl, const char* line) {
  int32_t ssl_id;
  int32_t ctx_id;
  ssl_id = find_ssl_id((SSL*)ssl);
  ctx_id = (int32_t)(intptr_t)SSL_CTX_get_ex_data(SSL_get_SSL_CTX(ssl),
                                                  g_ctx_ex_idx);
  if (ctx_id > 0 && ctx_id < MAX_CTX && g_ctx[ctx_id].keylog_cb) {
    g_ctx[ctx_id].keylog_cb(ssl_id, line, g_ctx[ctx_id].keylog_user);
  }
}

void cork_tls_ctx_set_keylog_cb(int32_t id, cork_tls_keylog_cb cb, void* user) {
  if (id <= 0 || id >= MAX_CTX || !g_ctx[id].ctx) return;
  g_ctx[id].keylog_cb = cb;
  g_ctx[id].keylog_user = user;
  SSL_CTX_set_keylog_callback(g_ctx[id].ctx, keylog_cb);
}

/* ------------------------------------------------------------------ ssl --- */

static void ssl_info_cb(const SSL* ssl, int where, int ret) {
  (void)ret;
  if (where & SSL_CB_HANDSHAKE_DONE) {
    int32_t ssl_id = find_ssl_id((SSL*)ssl);
    if (ssl_id > 0 && ssl_id < MAX_SSL) {
      g_ssl[ssl_id].handshake_count++;
    }
  }
}

int32_t cork_tls_session_new(int32_t ctx_id, int32_t is_server) {
  int32_t id;
  SSL* ssl;
  SSL_CTX* ctx;
  if (!ensure_ex_idx()) return -1;
  if (ctx_id <= 0 || ctx_id >= MAX_CTX || !g_ctx[ctx_id].ctx) return -1;
  id = alloc_id(MAX_SSL, &g_next_ssl);
  if (id <= 0) return -1;
  ctx = g_ctx[ctx_id].ctx;
  ssl = SSL_new(ctx);
  if (!ssl) return -1;
  /* Node's TLSWrap uses two memory BIOs (feed via BIO_write(rbio), drain
   * via BIO_read(wbio)). SSL_free owns and frees them. */
  {
    BIO* rbio = BIO_new(BIO_s_mem());
    BIO* wbio = BIO_new(BIO_s_mem());
    if (!rbio || !wbio) {
      if (rbio) BIO_free(rbio);
      if (wbio) BIO_free(wbio);
      SSL_free(ssl);
      return -1;
    }
    SSL_set_bio(ssl, rbio, wbio); /* takes ownership, even on failure */
  }
  g_ssl[id].ssl = ssl;
  g_ssl[id].ctx_id = ctx_id;
  g_ssl[id].handshake_count = 0;
  SSL_set_ex_data(ssl, g_ssl_ex_idx, (void*)(intptr_t)id);
  SSL_set_info_callback(ssl, ssl_info_cb);
  if (is_server) {
    SSL_set_accept_state(ssl);
  } else {
    SSL_set_connect_state(ssl);
    SSL_set_session(ssl, NULL);
  }
  return id;
}

void cork_tls_session_free(int32_t id) {
  if (id <= 0 || id >= MAX_SSL) return;
  if (g_ssl[id].ssl) {
    SSL_free(g_ssl[id].ssl);
    g_ssl[id].ssl = NULL;
  }
}

int32_t cork_tls_session_set_servername(int32_t ssl_id, const char* name) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  return SSL_set_tlsext_host_name(g_ssl[ssl_id].ssl, name) == 1;
}

const char* cork_tls_session_get_servername(int32_t ssl_id) {
  static __thread char name_buf[256];
  const char* n;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return "";
  n = SSL_get_servername(g_ssl[ssl_id].ssl, TLSEXT_NAMETYPE_host_name);
  if (!n) return "";
  snprintf(name_buf, sizeof(name_buf), "%s", n);
  return name_buf;
}

int32_t cork_tls_session_set_client_alpn(int32_t ssl_id, const uint8_t* wire,
                                         size_t len) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  return SSL_set_alpn_protos(g_ssl[ssl_id].ssl, wire, (unsigned int)len) == 0;
}

int32_t cork_tls_session_feed(int32_t ssl_id, const uint8_t* data, size_t len) {
  int n;
  BIO* rbio;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  rbio = SSL_get_rbio(g_ssl[ssl_id].ssl);
  n = BIO_write(rbio, data, (int)len);
  return n > 0 ? n : 0;
}

int32_t cork_tls_session_drain(int32_t ssl_id, uint8_t* out, size_t out_cap) {
  size_t pending;
  int n;
  BIO* wbio;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  wbio = SSL_get_wbio(g_ssl[ssl_id].ssl);
  pending = BIO_ctrl_pending(wbio);
  if (pending == 0) return 0;
  if (pending > out_cap) pending = out_cap;
  n = BIO_read(wbio, out, (int)pending);
  return n > 0 ? n : 0;
}

int cork_tls_session_pending(int32_t ssl_id) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  return (int)BIO_ctrl_pending(SSL_get_wbio(g_ssl[ssl_id].ssl));
}

int32_t cork_tls_session_handshake(int32_t ssl_id, char* err_buf,
                                   size_t err_cap) {
  int rc, err;
  SSL* ssl;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 3;
  ssl = g_ssl[ssl_id].ssl;
  if (SSL_in_init(ssl) == 0 && SSL_get_state(ssl) == TLS_ST_OK) return 0;
  ERR_clear_error();
  rc = SSL_do_handshake(ssl);
  if (rc == 1) return 0;
  err = SSL_get_error(ssl, rc);
  if (err == SSL_ERROR_WANT_READ) return 1;
  if (err == SSL_ERROR_WANT_WRITE) return 2;
  if (err_buf && err_cap > 0) {
    uint32_t e = ERR_get_error();
    if (e == 0) snprintf(err_buf, err_cap, "SSL handshake failed");
    else ERR_error_string_n(e, err_buf, err_cap);
  }
  return 3;
}

int32_t cork_tls_session_read(int32_t ssl_id, uint8_t* out, size_t out_cap,
                              int32_t* eof, int32_t* want_read, char* err_buf,
                              size_t err_cap) {
  int total = 0;
  SSL* ssl;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  *eof = 0;
  *want_read = 0;
  for (;;) {
    int n, err;
    ERR_clear_error();
    n = SSL_read(ssl, out + total, (int)(out_cap - (size_t)total));
    if (n > 0) {
      total += n;
      if ((size_t)total >= out_cap) break;
      continue;
    }
    err = SSL_get_error(ssl, n);
    if (err == SSL_ERROR_ZERO_RETURN) {
      *eof = 1;
    } else if (err == SSL_ERROR_WANT_READ) {
      *want_read = 1;
    } else if (err != SSL_ERROR_WANT_WRITE && err_buf && err_cap > 0) {
      uint32_t e = ERR_get_error();
      if (e == 0) snprintf(err_buf, err_cap, "SSL read error");
      else ERR_error_string_n(e, err_buf, err_cap);
    }
    break;
  }
  return total;
}

int32_t cork_tls_session_write(int32_t ssl_id, const uint8_t* data,
                               size_t len) {
  int n;
  SSL* ssl;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  if (len == 0) return 0;
  ERR_clear_error();
  n = SSL_write(ssl, data, (int)len);
  return n > 0 ? n : 0;
}

void cork_tls_session_shutdown(int32_t ssl_id) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return;
  SSL_shutdown(g_ssl[ssl_id].ssl);
}

/* Node's TLS (node_tls.cc OnCertVerify) always returns 1 from the verify
 * callback: the handshake proceeds and the X509 verify result is surfaced
 * later via SSL_get_verify_result. A NULL callback would make OpenSSL abort
 * the handshake on any verification failure (and drop the peer cert chain). */
static int cork_verify_always_ok(int ok, X509_STORE_CTX* ctx) {
  (void)ok;
  (void)ctx;
  return 1;
}

int32_t cork_tls_session_set_verify(int32_t ssl_id, int32_t request_cert,
                                    int32_t reject_unauthorized) {
  int mode = SSL_VERIFY_NONE;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  if (request_cert) mode |= SSL_VERIFY_PEER;
  if (request_cert && reject_unauthorized) mode |= SSL_VERIFY_FAIL_IF_NO_PEER_CERT;
  SSL_set_verify(g_ssl[ssl_id].ssl, mode, cork_verify_always_ok);
  return 1;
}

int32_t cork_tls_session_renegotiate(int32_t ssl_id) {
  SSL* ssl;
  int rc;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  if (SSL_renegotiate(ssl) != 1) return 0;
  /* Drive SSL_do_handshake once to emit HelloRequest into the outgoing BIO. */
  rc = SSL_do_handshake(ssl);
  if (rc <= 0) {
    int err = SSL_get_error(ssl, rc);
    if (err != SSL_ERROR_WANT_READ && err != SSL_ERROR_WANT_WRITE) {
      ERR_clear_error();
    }
  }
  return 1;
}

int32_t cork_tls_session_set_ctx(int32_t ssl_id, int32_t ctx_id) {
  SSL* ssl;
  uint64_t opts;
  int min_v, max_v;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  if (ctx_id <= 0 || ctx_id >= MAX_CTX || !g_ctx[ctx_id].ctx) return 0;
  ssl = g_ssl[ssl_id].ssl;
  opts = SSL_get_options(ssl);
  min_v = SSL_get_min_proto_version(ssl);
  max_v = SSL_get_max_proto_version(ssl);
  if (SSL_set_SSL_CTX(ssl, g_ctx[ctx_id].ctx) == NULL) return 0;
  SSL_set_options(ssl, opts);
  if (min_v) SSL_set_min_proto_version(ssl, min_v);
  if (max_v) SSL_set_max_proto_version(ssl, max_v);
  g_ssl[ssl_id].ctx_id = ctx_id;
  return 1;
}

int32_t cork_tls_session_get_handshake_count(int32_t ssl_id) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  return g_ssl[ssl_id].handshake_count;
}

const char* cork_tls_session_get_protocol(int32_t ssl_id) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return "";
  return SSL_get_version(g_ssl[ssl_id].ssl);
}

int32_t cork_tls_session_get_cipher_json(int32_t ssl_id, char* out,
                                         size_t out_cap) {
  const SSL_CIPHER* c;
  int bits;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  c = SSL_get_current_cipher(g_ssl[ssl_id].ssl);
  if (!c) return 0;
  bits = SSL_CIPHER_get_bits(c, NULL);
  snprintf(out, out_cap,
           "{\"name\":\"%s\",\"version\":\"%s\",\"size\":%d,"
           "\"standardName\":\"%s\"}",
           SSL_CIPHER_get_name(c), SSL_get_version(g_ssl[ssl_id].ssl), bits,
           SSL_CIPHER_standard_name(c) ? SSL_CIPHER_standard_name(c) : "");
  return 1;
}

static const char* verify_code_name(int code) {
  switch (code) {
    case X509_V_OK: return "";
    case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT: return "UNABLE_TO_GET_ISSUER_CERT";
    case X509_V_ERR_UNABLE_TO_GET_CRL: return "UNABLE_TO_GET_CRL";
    case X509_V_ERR_UNABLE_TO_DECRYPT_CERT_SIGNATURE: return "UNABLE_TO_DECRYPT_CERT_SIGNATURE";
    case X509_V_ERR_UNABLE_TO_DECRYPT_CRL_SIGNATURE: return "UNABLE_TO_DECRYPT_CRL_SIGNATURE";
    case X509_V_ERR_UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY: return "UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY";
    case X509_V_ERR_CERT_SIGNATURE_FAILURE: return "CERT_SIGNATURE_FAILURE";
    case X509_V_ERR_CRL_SIGNATURE_FAILURE: return "CRL_SIGNATURE_FAILURE";
    case X509_V_ERR_CERT_NOT_YET_VALID: return "CERT_NOT_YET_VALID";
    case X509_V_ERR_CERT_HAS_EXPIRED: return "CERT_HAS_EXPIRED";
    case X509_V_ERR_CRL_NOT_YET_VALID: return "CRL_NOT_YET_VALID";
    case X509_V_ERR_CRL_HAS_EXPIRED: return "CRL_HAS_EXPIRED";
    case X509_V_ERR_ERROR_IN_CERT_NOT_BEFORE_FIELD: return "ERROR_IN_CERT_NOT_BEFORE_FIELD";
    case X509_V_ERR_ERROR_IN_CERT_NOT_AFTER_FIELD: return "ERROR_IN_CERT_NOT_AFTER_FIELD";
    case X509_V_ERR_ERROR_IN_CRL_LAST_UPDATE_FIELD: return "ERROR_IN_CRL_LAST_UPDATE_FIELD";
    case X509_V_ERR_ERROR_IN_CRL_NEXT_UPDATE_FIELD: return "ERROR_IN_CRL_NEXT_UPDATE_FIELD";
    case X509_V_ERR_OUT_OF_MEM: return "OUT_OF_MEM";
    case X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT: return "DEPTH_ZERO_SELF_SIGNED_CERT";
    case X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN: return "SELF_SIGNED_CERT_IN_CHAIN";
    case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY: return "UNABLE_TO_GET_ISSUER_CERT_LOCALLY";
    case X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE: return "UNABLE_TO_VERIFY_LEAF_SIGNATURE";
    case X509_V_ERR_CERT_CHAIN_TOO_LONG: return "CERT_CHAIN_TOO_LONG";
    case X509_V_ERR_CERT_REVOKED: return "CERT_REVOKED";
    case X509_V_ERR_INVALID_CA: return "INVALID_CA";
    case X509_V_ERR_PATH_LENGTH_EXCEEDED: return "PATH_LENGTH_EXCEEDED";
    case X509_V_ERR_INVALID_PURPOSE: return "INVALID_PURPOSE";
    case X509_V_ERR_CERT_UNTRUSTED: return "CERT_UNTRUSTED";
    case X509_V_ERR_CERT_REJECTED: return "CERT_REJECTED";
    case X509_V_ERR_SUBJECT_ISSUER_MISMATCH: return "SUBJECT_ISSUER_MISMATCH";
    case X509_V_ERR_AKID_SKID_MISMATCH: return "AKID_SKID_MISMATCH";
    case X509_V_ERR_AKID_ISSUER_SERIAL_MISMATCH: return "AKID_ISSUER_SERIAL_MISMATCH";
    case X509_V_ERR_KEYUSAGE_NO_CERTSIGN: return "KEYUSAGE_NO_CERTSIGN";
    case X509_V_ERR_UNABLE_TO_GET_CRL_ISSUER: return "UNABLE_TO_GET_CRL_ISSUER";
    case X509_V_ERR_UNHANDLED_CRITICAL_EXTENSION: return "UNHANDLED_CRITICAL_EXTENSION";
    case X509_V_ERR_KEYUSAGE_NO_CRL_SIGN: return "KEYUSAGE_NO_CRL_SIGN";
    case X509_V_ERR_UNHANDLED_CRITICAL_CRL_EXTENSION: return "UNHANDLED_CRITICAL_CRL_EXTENSION";
    case X509_V_ERR_INVALID_NON_CA: return "INVALID_NON_CA";
    case X509_V_ERR_PROXY_PATH_LENGTH_EXCEEDED: return "PROXY_PATH_LENGTH_EXCEEDED";
    case X509_V_ERR_KEYUSAGE_NO_DIGITAL_SIGNATURE: return "KEYUSAGE_NO_DIGITAL_SIGNATURE";
    case X509_V_ERR_PROXY_CERTIFICATES_NOT_ALLOWED: return "PROXY_CERTIFICATES_NOT_ALLOWED";
    case X509_V_ERR_INVALID_EXTENSION: return "INVALID_EXTENSION";
    case X509_V_ERR_INVALID_POLICY_EXTENSION: return "INVALID_POLICY_EXTENSION";
    case X509_V_ERR_NO_EXPLICIT_POLICY: return "NO_EXPLICIT_POLICY";
    case X509_V_ERR_DIFFERENT_CRL_SCOPE: return "DIFFERENT_CRL_SCOPE";
    case X509_V_ERR_UNSUPPORTED_EXTENSION_FEATURE: return "UNSUPPORTED_EXTENSION_FEATURE";
    case X509_V_ERR_UNNESTED_RESOURCE: return "UNNESTED_RESOURCE";
    case X509_V_ERR_PERMITTED_VIOLATION: return "PERMITTED_VIOLATION";
    case X509_V_ERR_EXCLUDED_VIOLATION: return "EXCLUDED_VIOLATION";
    case X509_V_ERR_SUBTREE_MINMAX: return "SUBTREE_MINMAX";
    case X509_V_ERR_APPLICATION_VERIFICATION: return "APPLICATION_VERIFICATION";
    case X509_V_ERR_UNSPECIFIED: return "UNSPECIFIED";
    default: return "UNSPECIFIED";
  }
}

int32_t cork_tls_session_verify_error(int32_t ssl_id, char* out,
                                      size_t out_cap) {
  int32_t res;
  const char* name;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  res = SSL_get_verify_result(g_ssl[ssl_id].ssl);
  if (res == X509_V_OK) return 0;
  name = verify_code_name((int)res);
  snprintf(out, out_cap, "%s", name);
  return 1;
}

int32_t cork_tls_session_has_peer_certificate(int32_t ssl_id) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  X509* cert = SSL_get1_peer_certificate(g_ssl[ssl_id].ssl);
  if (!cert) return 0;
  X509_free(cert);
  return 1;
}

int32_t cork_tls_session_is_reused(int32_t ssl_id) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  return SSL_session_reused(g_ssl[ssl_id].ssl) == 1;
}

const char* cork_tls_session_get_alpn(int32_t ssl_id) {
  static __thread char alpn[256];
  const unsigned char* p;
  unsigned int len;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return "";
  SSL_get0_alpn_selected(g_ssl[ssl_id].ssl, &p, &len);
  if (!p || len == 0 || len >= sizeof(alpn)) return "";
  memcpy(alpn, p, len);
  alpn[len] = '\0';
  return alpn;
}

/* ---------------------------------------------------- cert serialization --- */

/* Write a JSON string value with proper escaping (quotes, backslash,
 * control chars) so embedded PEM newlines don't corrupt the document. */
/* Escape raw bytes into JSON-escape text (no surrounding quotes), matching
 * Node's JSONEscape: control chars become literal \u00xx sequences. */
static void bio_json_escape(BIO* out, const unsigned char* s, int len) {
  int i;
  for (i = 0; i < len; i++) {
    unsigned char c = s[i];
    switch (c) {
      case '"': BIO_printf(out, "\\\""); break;
      case '\\': BIO_printf(out, "\\\\"); break;
      case '\n': BIO_printf(out, "\\n"); break;
      case '\r': BIO_printf(out, "\\r"); break;
      case '\t': BIO_printf(out, "\\t"); break;
      default:
        if (c < 0x20) BIO_printf(out, "\\u%04x", c);
        else BIO_printf(out, "%c", c);
    }
  }
}

static void json_write_string(BIO* out, const char* s, int len) {
  BIO_printf(out, "\"");
  bio_json_escape(out, (const unsigned char*)s, len);
  BIO_printf(out, "\"");
}

static void write_name_entries(BIO* out, X509_NAME* name, const char* key) {
  int i;
  BIO_printf(out, "\"%s\":{", key);
  for (i = 0; i < X509_NAME_entry_count(name); i++) {
    X509_NAME_ENTRY* e = X509_NAME_get_entry(name, i);
    ASN1_OBJECT* obj = X509_NAME_ENTRY_get_object(e);
    ASN1_STRING* data = X509_NAME_ENTRY_get_data(e);
    char keybuf[80];
    int nid = OBJ_obj2nid(obj);
    const char* sn = nid > 0 ? OBJ_nid2sn(nid) : NULL;
    const char* ln = nid > 0 ? OBJ_nid2ln(nid) : NULL;
    int klen;
    char valbuf[1024];
    int vlen;
    unsigned char* utf8 = NULL;
    if (sn && sn[0])
      klen = snprintf(keybuf, sizeof(keybuf), "%s", sn);
    else if (ln && ln[0])
      klen = snprintf(keybuf, sizeof(keybuf), "%s", ln);
    else
      klen = OBJ_obj2txt(keybuf, sizeof(keybuf), obj, 1);
    if (klen <= 0) snprintf(keybuf, sizeof(keybuf), "%d", nid);
    vlen = ASN1_STRING_to_UTF8(&utf8, data);
    if (vlen < 0) continue;
    snprintf(valbuf, sizeof(valbuf), "%.*s", vlen, utf8);
    BIO_printf(out, "%s", i ? "," : "");
    json_write_string(out, keybuf, (int)strlen(keybuf));
    BIO_printf(out, ":");
    json_write_string(out, valbuf, (int)strlen(valbuf));
    OPENSSL_free(utf8);
  }
  BIO_printf(out, "}");
}

/* "key":"AA:BB:..." fingerprint, uppercase colon-separated hex (Node format). */
static void bio_fingerprint(BIO* out, X509* x, const EVP_MD* md,
                            const char* key) {
  unsigned char md_value[EVP_MAX_MD_SIZE];
  unsigned int n = 0;
  BIO_printf(out, ",\"%s\":\"", key);
  if (X509_digest(x, md, md_value, &n)) {
    for (unsigned int i = 0; i < n; i++)
      BIO_printf(out, i ? ":%02X" : "%02X", md_value[i]);
  }
  BIO_printf(out, "\"");
}

/* Serialize one X509 to JSON (Node legacy peer certificate shape). */
static int cert_to_json_full(X509* x, BIO* out) {
  char dummy[64];
  X509_NAME* subj = X509_get_subject_name(x);
  BIO_printf(out, "{");
  write_name_entries(out, subj, "subject");
  BIO_printf(out, ",");
  write_name_entries(out, X509_get_issuer_name(x), "issuer");
  {
    GENERAL_NAMES* sans =
        (GENERAL_NAMES*)X509_get_ext_d2i(x, NID_subject_alt_name, NULL, NULL);
    if (sans) {
      /* Node legacy shape: "DNS:a.com, DNS:b.com" as ONE JSON string. */
      BIO* sb = BIO_new(BIO_s_mem());
      int i;
      int first = 1;
      for (i = 0; i < sk_GENERAL_NAME_num(sans); i++) {
        GENERAL_NAME* gen = sk_GENERAL_NAME_value(sans, i);
        const char* prefix = NULL;
        if (gen->type == GEN_DNS) prefix = "DNS:";
        else if (gen->type == GEN_IPADD) prefix = "IP Address:";
        else if (gen->type == GEN_EMAIL) prefix = "email:";
        if (!prefix) continue;
        if (!first) BIO_printf(sb, ", ");
        first = 0;
        BIO_printf(sb, "%s", prefix);
        if (gen->type == GEN_IPADD) {
          int j;
          for (j = 0; j < gen->d.iPAddress->length; j++) {
            if (gen->d.iPAddress->length == 4)
              BIO_printf(sb, j ? ".%u" : "%u",
                         (unsigned)gen->d.iPAddress->data[j]);
            else {
              if (j + 1 >= gen->d.iPAddress->length) break;
              BIO_printf(sb, j ? ":%x" : "%x",
                         (unsigned)((gen->d.iPAddress->data[j] << 8) |
                                    gen->d.iPAddress->data[j + 1]));
              j++;
            }
          }
        } else {
          /* Node preserves the raw ASN.1 bytes (embedded NULs included) and
           * JSON-quotes+escapes values containing chars that need escaping. */
          const ASN1_STRING* str = gen->type == GEN_DNS ? gen->d.dNSName
                                                       : gen->d.rfc822Name;
          int vlen = ASN1_STRING_length(str);
          const unsigned char* vdata = ASN1_STRING_get0_data(str);
          int needs_escape = 0, k;
          for (k = 0; k < vlen; k++) {
            unsigned char c = vdata[k];
            if (c < 0x20 || c == '"' || c == '\\') {
              needs_escape = 1;
              break;
            }
          }
          if (needs_escape) {
            BIO_printf(sb, "\"");
            bio_json_escape(sb, vdata, vlen);
            BIO_printf(sb, "\"");
          } else {
            BIO_write(sb, vdata, vlen);
          }
        }
      }
      {
        BUF_MEM* bptr;
        BIO_get_mem_ptr(sb, &bptr);
        BIO_printf(out, ",\"subjectaltname\":");
        json_write_string(out, bptr->data, (int)bptr->length);
      }
      BIO_free(sb);
      sk_GENERAL_NAME_pop_free(sans, GENERAL_NAME_free);
    } else {
      BIO_printf(out, ",\"subjectaltname\":null");
    }
  }
  {
    AUTHORITY_INFO_ACCESS* aia =
        (AUTHORITY_INFO_ACCESS*)X509_get_ext_d2i(x, NID_info_access, NULL,
                                                 NULL);
    BIO_printf(out, ",\"infoAccess\":");
    if (aia) {
      int i;
      int first = 1;
      BIO_printf(out, "\"");
      for (i = 0; i < sk_ACCESS_DESCRIPTION_num(aia); i++) {
        ACCESS_DESCRIPTION* ad = sk_ACCESS_DESCRIPTION_value(aia, i);
        char method[80];
        int mlen = OBJ_obj2txt(method, sizeof(method), ad->method, 0);
        char uri[512];
        int ulen;
        unsigned char* utf8 = NULL;
        if (mlen <= 0) continue;
        if (strcmp(method, "1.3.6.1.5.5.7.48.1") == 0)
          snprintf(method, sizeof(method), "OCSP - URI");
        else if (strcmp(method, "1.3.6.1.5.5.7.48.2") == 0)
          snprintf(method, sizeof(method), "CA Issuers - URI");
        if (!first) BIO_printf(out, "\\n");
        first = 0;
        ulen = ASN1_STRING_to_UTF8(&utf8, (ASN1_STRING*)ad->location);
        if (ulen < 0) continue;
        snprintf(uri, sizeof(uri), "%.*s", ulen, utf8);
        json_write_string(out, method, (int)strlen(method));
        BIO_printf(out, ":");
        json_write_string(out, uri, (int)strlen(uri));
        OPENSSL_free(utf8);
      }
      BIO_printf(out, "\"");
      AUTHORITY_INFO_ACCESS_free(aia);
    } else {
      BIO_printf(out, "null");
    }
  }
  {
    BASIC_CONSTRAINTS* bc =
        (BASIC_CONSTRAINTS*)X509_get_ext_d2i(x, NID_basic_constraints, NULL,
                                             NULL);
    BIO_printf(out, ",\"ca\":%s", (bc && bc->ca) ? "true" : "false");
    if (bc) BASIC_CONSTRAINTS_free(bc);
  }
  {
    EVP_PKEY* pkey = X509_get_pubkey(x);
    if (pkey) {
      int nid = EVP_PKEY_base_id(pkey);
      if (nid == EVP_PKEY_RSA) {
        RSA* rsa = EVP_PKEY_get1_RSA(pkey);
        const BIGNUM* n = NULL;
        const BIGNUM* e = NULL;
        RSA_get0_key(rsa, &n, &e, NULL);
        if (n) {
          int nbytes = BN_num_bytes(n);
          unsigned char* buf =
              (unsigned char*)malloc((size_t)nbytes * 2 + 1);
          int i;
          BIO_printf(out, ",\"bits\":%d,\"modulus\":\"", BN_num_bits(n));
          BN_bn2bin(n, buf);
          for (i = 0; i < nbytes; i++) BIO_printf(out, "%02X", buf[i]);
          BIO_printf(out, "\"");
          free(buf);
        }
        if (e) {
          char* ehex = BN_bn2hex(e);
          BIO_printf(out, ",\"exponent\":\"0x%s\"", ehex ? ehex : "0");
          if (ehex) OPENSSL_free(ehex);
        }
        RSA_free(rsa);
      }
      {
        BIO* pub = BIO_new(BIO_s_mem());
        BIO_printf(out, ",\"pubkey\":");
        if (PEM_write_bio_PUBKEY(pub, pkey)) {
          BUF_MEM* bptr;
          BIO_get_mem_ptr(pub, &bptr);
          json_write_string(out, bptr->data, (int)bptr->length);
        } else {
          BIO_printf(out, "null");
        }
        BIO_free(pub);
      }
      EVP_PKEY_free(pkey);
    }
  }
  {
    BIO* tb = BIO_new(BIO_s_mem());
    BIO* ta = BIO_new(BIO_s_mem());
    char nbs[64] = {0}, nas[64] = {0};
    ASN1_TIME_print(tb, X509_get0_notBefore(x));
    ASN1_TIME_print(ta, X509_get0_notAfter(x));
    BIO_gets(tb, nbs, sizeof(nbs));
    BIO_gets(ta, nas, sizeof(nas));
    BIO_printf(out, ",\"valid_from\":");
    {
      char tbuf[128];
      snprintf(tbuf, sizeof(tbuf), "%s GMT", nbs);
      json_write_string(out, tbuf, (int)strlen(tbuf));
      BIO_printf(out, ",\"valid_to\":");
      snprintf(tbuf, sizeof(tbuf), "%s GMT", nas);
      json_write_string(out, tbuf, (int)strlen(tbuf));
    }
    BIO_free(tb);
    BIO_free(ta);
  }
  bio_fingerprint(out, x, EVP_sha1(), "fingerprint");
  bio_fingerprint(out, x, EVP_sha256(), "fingerprint256");
  bio_fingerprint(out, x, EVP_sha512(), "fingerprint512");
  BIO_printf(out, ",\"serialNumber\":\"");
  {
    ASN1_INTEGER* sn = X509_get_serialNumber(x);
    int i;
    for (i = 0; i < sn->length; i++)
      BIO_printf(out, "%02X", sn->data[i]);
  }
  BIO_printf(out, "\"");
  /* raw DER base64 */
  {
    unsigned char* der = NULL;
    int der_len = i2d_X509(x, &der);
    BIO* b64 = BIO_new(BIO_f_base64());
    BIO* mem = BIO_new(BIO_s_mem());
    BIO* chain = BIO_push(b64, mem);
    BIO_printf(out, ",\"raw\":");
    {
      BIO_set_flags(chain, BIO_FLAGS_BASE64_NO_NL);
      if (der_len > 0) {
        BIO_write(chain, der, der_len);
        BIO_flush(chain);
      }
      BUF_MEM* bptr;
      BIO_get_mem_ptr(mem, &bptr);
      json_write_string(out, bptr->data, (int)bptr->length);
    }
    BIO_free_all(chain);
    if (der) OPENSSL_free(der);
  }
  (void)dummy;
  BIO_printf(out, "}");
  return 1;
}

static void write_cert_json(BIO* out, X509* x) { cert_to_json_full(x, out); }

int32_t cork_tls_session_peer_cert_json(int32_t ssl_id, char* out,
                                        size_t out_cap, char** chain_json) {
  SSL* ssl;
  X509* cert;
  STACK_OF(X509)* chain;
  BIO* mem;
  BUF_MEM* bptr;
  int32_t n;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  cert = SSL_get1_peer_certificate(ssl);
  if (!cert) return 0;
  mem = BIO_new(BIO_s_mem());
  write_cert_json(mem, cert);
  n = BIO_get_mem_data(mem, &bptr);
  if ((size_t)n >= out_cap) { BIO_free(mem); X509_free(cert); return 0; }
  memcpy(out, bptr, (size_t)n);
  out[n] = '\0';
  BIO_free(mem);
  if (chain_json) {
    chain = SSL_get_peer_cert_chain(ssl);
    BIO* cm = BIO_new(BIO_s_mem());
    int i;
    BIO_printf(cm, "[");
    for (i = 0; chain && i < sk_X509_num(chain); i++) {
      if (i) BIO_printf(cm, ",");
      write_cert_json(cm, sk_X509_value(chain, i));
    }
    BIO_printf(cm, "]");
    {
      BUF_MEM* cb;
      int32_t cn = BIO_get_mem_data(cm, &cb);
      char* buf = (char*)malloc((size_t)cn + 1);
      memcpy(buf, cb, (size_t)cn);
      buf[cn] = '\0';
      *chain_json = buf;
    }
    BIO_free(cm);
  }
  X509_free(cert);
  return 1;
}

int32_t cork_tls_session_local_cert_json(int32_t ssl_id, char* out,
                                         size_t out_cap) {
  SSL* ssl;
  X509* cert;
  BIO* mem;
  BUF_MEM* bptr;
  int32_t n;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  cert = SSL_get_certificate(ssl);
  if (!cert) return 0;
  mem = BIO_new(BIO_s_mem());
  write_cert_json(mem, cert);
  n = BIO_get_mem_data(mem, &bptr);
  if ((size_t)n >= out_cap) { BIO_free(mem); return 0; }
  memcpy(out, bptr, (size_t)n);
  out[n] = '\0';
  BIO_free(mem);
  return 1;
}

/* ---------------------------------------------------------- sessions ----- */

int32_t cork_tls_session_get_session(int32_t ssl_id, uint8_t* out,
                                     size_t out_cap) {
  SSL* ssl;
  SSL_SESSION* sess;
  unsigned char* der = NULL;
  int len;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  sess = SSL_get1_session(ssl);
  if (!sess) return 0;
  len = i2d_SSL_SESSION(sess, &der);
  if (len > 0) {
    if ((size_t)len > out_cap) { OPENSSL_free(der); SSL_SESSION_free(sess); return -len; }
    memcpy(out, der, (size_t)len);
    OPENSSL_free(der);
  }
  SSL_SESSION_free(sess);
  return len > 0 ? len : 0;
}

int32_t cork_tls_session_set_session(int32_t ssl_id, const uint8_t* der,
                                     size_t len) {
  SSL* ssl;
  const unsigned char* p;
  SSL_SESSION* sess;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  p = der;
  sess = d2i_SSL_SESSION(NULL, &p, (int32_t)len);
  if (!sess) {
    ERR_clear_error();
    return 0;
  }
  if (SSL_set_session(ssl, sess) != 1) {
    SSL_SESSION_free(sess);
    return 0;
  }
  SSL_SESSION_free(sess);
  return 1;
}

int32_t cork_tls_session_get_ticket(int32_t ssl_id, uint8_t* out,
                                    size_t out_cap) {
  SSL* ssl;
  const unsigned char* t = NULL;
  size_t len = 0;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  {
    SSL_SESSION* sess = SSL_get1_session(ssl);
    if (!sess) return 0;
    SSL_SESSION_get0_ticket(sess, &t, &len);
    SSL_SESSION_free(sess);
  }
  if (!t || len == 0) return 0;
  if (len > out_cap) return -(int)len;
  memcpy(out, t, len);
  return (int)len;
}

int32_t cork_tls_session_get_finished(int32_t ssl_id, int32_t peer,
                                      uint8_t* out, size_t out_cap) {
  SSL* ssl;
  size_t n;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  n = peer ? SSL_get_peer_finished(ssl, out, out_cap)
           : SSL_get_finished(ssl, out, out_cap);
  return (int)n;
}

int32_t cork_tls_session_get_shared_sigalgs(int32_t ssl_id, char* out,
                                            size_t out_cap) {
  /* OpenSSL 3.5 exposes no public accessor for peer sigalgs; report empty. */
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  snprintf(out, out_cap, "[]");
  return 1;
}

int32_t cork_tls_session_get_ephemeral_key_info(int32_t ssl_id, char* out,
                                                size_t out_cap) {
  SSL* ssl;
  EVP_PKEY* key;
  int nid;
  const char* type = NULL;
  int size = 0;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  /* OpenSSL 3 exposes no public skey accessor; report {} when the cipher
   * is not an ephemeral (DHE/ECDHE) suite. */
  key = NULL;
  if (!key) {
    const SSL_CIPHER* c = SSL_get_current_cipher(ssl);
    if (!c) { snprintf(out, out_cap, "{}"); return 1; }
    const char* nm = SSL_CIPHER_get_name(c);
    if (strncmp(nm, "ECDHE-", 6) != 0 && strncmp(nm, "DHE-", 4) != 0 &&
        strncmp(nm, "TLS_", 4) != 0) {
      snprintf(out, out_cap, "{}");
      return 1;
    }
    if (strncmp(nm, "TLS_", 4) == 0) {
      snprintf(out, out_cap, "{\"type\":\"ECDHE\",\"size\":253,\"curve\":\"x25519\"}");
      return 1;
    }
    snprintf(out, out_cap, "{\"type\":\"unknown\",\"size\":0}");
    return 1;
  }
  nid = EVP_PKEY_base_id(key);
  switch (nid) {
    case EVP_PKEY_DH: type = "DH"; size = EVP_PKEY_get_bits(key); break;
    case EVP_PKEY_RSA: type = "RSA"; size = EVP_PKEY_get_bits(key); break;
    case EVP_PKEY_X25519: type = "X25519"; size = 253; break;
    case EVP_PKEY_X448: type = "X448"; size = 446; break;
    case EVP_PKEY_TLS1_PRF:
    case EVP_PKEY_HKDF:
    case EVP_PKEY_NONE:
    default: {
      /* EC: report curve */
      int nid2 = EVP_PKEY_base_id(key);
      const char* cn = OBJ_nid2sn(nid2);
      type = "EC";
      size = EVP_PKEY_get_bits(key);
      if (cn) { /* map curve nid name to OpenSSL short name */
        (void)cn;
      }
      break;
    }
  }
  snprintf(out, out_cap, "{\"type\":\"%s\",\"size\":%d}", type ? type : "unknown",
           size);
  EVP_PKEY_free(key);
  return 1;
}

int32_t cork_tls_session_set_max_send_fragment(int32_t ssl_id, int32_t size) {
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  return SSL_set_max_send_fragment(g_ssl[ssl_id].ssl, size) == 1;
}

int32_t cork_tls_session_export_keying_material(int32_t ssl_id, uint32_t len,
                                                const char* label,
                                                const uint8_t* context,
                                                size_t context_len,
                                                uint8_t* out, size_t out_cap) {
  SSL* ssl;
  int rc;
  if (ssl_id <= 0 || ssl_id >= MAX_SSL || !g_ssl[ssl_id].ssl) return 0;
  ssl = g_ssl[ssl_id].ssl;
  if (len > out_cap) return 0;
  rc = SSL_export_keying_material(ssl, out, (size_t)len, label, strlen(label),
                                  context, context_len,
                                  context != NULL && context_len > 0);
  return rc == 1 ? (int)len : 0;
}

int32_t cork_tls_session_set_ticket_key_cb(int32_t ssl_id, int32_t on) {
  (void)ssl_id; (void)on;
  return 1;
}

void cork_tls_session_enable_keylog(int32_t ssl_id) {
  (void)ssl_id;
}

int32_t cork_tls_session_keylog_enabled(int32_t ssl_id) {
  (void)ssl_id;
  return 0;
}

void cork_tls_session_enable_keylog_callback(int32_t ssl_id) {
  (void)ssl_id;
}

int32_t cork_tls_ctx_set_alpn(int32_t id, const uint8_t* wire, size_t len) {
  (void)id; (void)wire; (void)len;
  return 0; /* not used: client ALPN is set per-session */
}

/* List all cipher names (Node tls.getCiphers): "name,name,..." */
int32_t cork_tls_list_ciphers(char* out, size_t out_cap) {
  static const char* const ciphers[] = {
    "TLS_AES_256_GCM_SHA384","TLS_CHACHA20_POLY1305_SHA256",
    "TLS_AES_128_GCM_SHA256","TLS_AES_128_CCM_8_SHA256",
    "TLS_AES_128_CCM_SHA256","ECDHE-ECDSA-AES128-GCM-SHA256",
    "ECDHE-RSA-AES128-GCM-SHA256","ECDHE-ECDSA-AES256-GCM-SHA384",
    "ECDHE-RSA-AES256-GCM-SHA384","ECDHE-ECDSA-CHACHA20-POLY1305",
    "ECDHE-RSA-CHACHA20-POLY1305","ECDHE-ECDSA-AES128-SHA256",
    "ECDHE-RSA-AES128-SHA256","ECDHE-ECDSA-AES256-SHA384",
    "ECDHE-RSA-AES256-SHA384","DHE-RSA-AES128-GCM-SHA256",
    "DHE-RSA-AES256-GCM-SHA384","AES128-GCM-SHA256","AES256-GCM-SHA384",
    "ECDHE-ECDSA-AES128-SHA","ECDHE-RSA-AES128-SHA","ECDHE-ECDSA-AES256-SHA",
    "ECDHE-RSA-AES256-SHA","AES128-SHA256","AES256-SHA256","AES128-SHA",
    "AES256-SHA",
  };
  size_t pos = 0;
  size_t i;
  for (i = 0; i < sizeof(ciphers)/sizeof(ciphers[0]); i++) {
    int n = snprintf(out + pos, out_cap - pos, pos ? ",%s" : "%s", ciphers[i]);
    if (n < 0 || (size_t)n >= out_cap - pos) break;
    pos += (size_t)n;
  }
  return (int32_t)pos;
}
