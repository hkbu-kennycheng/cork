/* Cork — pure-C OpenSSL key primitives. See binding_crypto_key_capi.h.
 *
 * Compiled as C (cc1), which does not hit the GCC C++ frontend ICE that the
 * OpenSSL sha.h + JavaScriptCore header collision triggers. All OpenSSL
 * surface needed by lib/crypto.js flows through these entry points.
 *
 * x32 ABI: int/size_t only; OpenSSL `long` returns are cast to int32_t.
 */
#include "binding_crypto_key_capi.h"

#include <openssl/bio.h>
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/dsa.h>
#include <openssl/ec.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/kdf.h>
#include <openssl/params.h>
#include <openssl/pem.h>
#include <openssl/pkcs12.h>
#include <openssl/rand.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---------------------------------------------------------------------------
 * Last OpenSSL error (diagnostics for the C++ adapter's Throw()). The failing
 * operation records the reason string; ck_clear_error() wipes it. Callers
 * read via ck_last_error() right after a negative return.
 * ------------------------------------------------------------------------- */
static char g_ck_last_error[256] = {0};

void ck_clear_error(void) { g_ck_last_error[0] = '\0'; }
const char* ck_last_error(void) { return g_ck_last_error; }

static void ck_record_error(const char* where) {
  uint32_t e = (uint32_t)ERR_get_error();
  if (!e) { g_ck_last_error[0] = '\0'; return; }
  const char* msg = ERR_reason_error_string(e);
  snprintf(g_ck_last_error, sizeof(g_ck_last_error), "%s: %s", where,
           msg ? msg : "unknown openssl error");
}

/* ---------------------------------------------------------------------------
 * Key registry.
 * ------------------------------------------------------------------------- */
typedef struct CKey {
  EVP_PKEY* pkey;          /* asymmetric material; NULL for raw secrets */
  uint8_t* secret;         /* raw secret key bytes; NULL for asymmetric */
  size_t secret_len;
  int32_t type;            /* 0 secret, 1 private, 2 public */
} CKey;

#define CK_MAX_KEYS 65536
static CKey g_keys[CK_MAX_KEYS];
static int32_t g_key_next = 1;

/* PEM password callback: copies the passphrase (stored as a C string in
 * `u`) into OpenSSL's buffer. Empty/NULL passphrase -> empty string (Node
 * passes '' for empty passphrase, which OpenSSL treats as "no password"). */
static int pw_cb(char* buf, int size, int rw, void* u) {
  const char* pass = (const char*)u;
  int n = 0;
  if (pass) {
    n = (int)strlen(pass);
    if (n > size - 1) n = size - 1;
    memcpy(buf, pass, (size_t)n);
  }
  buf[n] = '\0';
  return n;
}

/* Does the parsed EVP_PKEY carry private material? (Used when the parse path
 * couldn't answer directly.) */
static int key_is_private(EVP_PKEY* pkey) {
  int n = -1;
  BIGNUM* bn = NULL;
  /* RSA/DSA/EC/DH all expose their private scalar through the C provider. */
  if (EVP_PKEY_get_bn_param(pkey, OSSL_PKEY_PARAM_RSA_D, &bn) == 1 && bn) {
    BN_free(bn);
    return 1;
  }
  BN_free(bn);
  bn = NULL;
  if (EVP_PKEY_get_bn_param(pkey, OSSL_PKEY_PARAM_PRIV_KEY, &bn) == 1 && bn) {
    BN_free(bn);
    return 1;
  }
  BN_free(bn);
  bn = NULL;
  if (EVP_PKEY_get_bn_param(pkey, OSSL_PKEY_PARAM_PUB_KEY, &bn) == 1 && bn) {
    /* Public-only for DH/DSA/ECDH: pub key present, priv absent. */
    BN_free(bn);
    return 0;
  }
  BN_free(bn);
  return 0;
}

ck_key_id ck_parse_key(const uint8_t* data, size_t len, int32_t format,
                       int32_t pem_type, const char* passphrase,
                       int32_t* out_is_private) {
  if (out_is_private) *out_is_private = 0;
  if (passphrase && !*passphrase) passphrase = NULL; /* '' = none */
  EVP_PKEY* pkey = NULL;
  int is_priv = 0;

  BIO* bio = BIO_new_mem_buf(data, (int)len);
  if (!bio) return CK_KEY_NONE;

  if (format == 0) { /* PEM */
    if (pem_type == 1) { /* pkcs1: RSA private, then RSA public */
      RSA* rsa = NULL;
      PEM_read_bio_RSAPrivateKey(bio, &rsa, pw_cb, (void*)passphrase);
      if (rsa) {
        is_priv = 1;
        pkey = EVP_PKEY_new();
        if (pkey) EVP_PKEY_assign_RSA(pkey, rsa);
      } else {
        ERR_clear_error();
        BIO_reset(bio);
        RSA* rsa2 = NULL;
        PEM_read_bio_RSAPublicKey(bio, &rsa2, NULL, NULL);
        if (rsa2) {
          pkey = EVP_PKEY_new();
          if (pkey) EVP_PKEY_assign_RSA(pkey, rsa2);
        }
      }
    } else if (pem_type == 2) { /* sec1: EC private */
      EC_KEY* ec = NULL;
      PEM_read_bio_ECPrivateKey(bio, &ec, pw_cb, (void*)passphrase);
      if (ec) {
        pkey = EVP_PKEY_new();
        if (pkey) {
          is_priv = (EC_KEY_get0_private_key(ec) != NULL);
          EVP_PKEY_assign_EC_KEY(pkey, ec);
        }
      }
    } else {
      /* Auto: try private (pkcs8 / encrypted pkcs8 / traditional) first. */
      pkey = PEM_read_bio_PrivateKey(bio, NULL, pw_cb, (void*)passphrase);
      if (pkey) {
        is_priv = 1;
      } else {
        ERR_clear_error();
        BIO_reset(bio);
        pkey = PEM_read_bio_PUBKEY(bio, NULL, NULL, NULL);
      }
    }
  } else { /* DER */
    const unsigned char* p = data;
    if (pem_type == 1) { /* pkcs1: RSA private, then RSA public */
      RSA* rsa = d2i_RSAPrivateKey(NULL, &p, (int)len);
      if (rsa) {
        is_priv = (RSA_get0_d(rsa) != NULL);
        pkey = EVP_PKEY_new();
        if (pkey) EVP_PKEY_assign_RSA(pkey, rsa);
      } else {
        ERR_clear_error();
        RSA* rsa2 = NULL;
        const unsigned char* p2 = data;
        rsa2 = d2i_RSAPublicKey(NULL, &p2, (int)len);
        if (rsa2) {
          pkey = EVP_PKEY_new();
          if (pkey) EVP_PKEY_assign_RSA(pkey, rsa2);
        }
      }
    } else {
      /* Auto: PKCS#8/SEC1 private, then SPKI public. */
      pkey = d2i_AutoPrivateKey(NULL, &p, (int)len);
      if (pkey) {
        is_priv = 1;
      } else {
        ERR_clear_error();
        const unsigned char* p2 = data;
        pkey = d2i_PUBKEY(NULL, &p2, (int)len);
      }
    }
  }
  BIO_free(bio);
  ERR_clear_error();
  if (!pkey) return CK_KEY_NONE;
  if (!is_priv) is_priv = key_is_private(pkey) ? 1 : 0;

  int32_t id = g_key_next++;
  if (id >= CK_MAX_KEYS) { EVP_PKEY_free(pkey); return CK_KEY_NONE; }
  g_keys[id].pkey = pkey;
  g_keys[id].secret = NULL;
  g_keys[id].secret_len = 0;
  g_keys[id].type = is_priv ? 1 : 2;
  if (out_is_private) *out_is_private = is_priv;
  return id;
}

ck_key_id ck_store_secret(const uint8_t* data, size_t len) {
  int32_t id = g_key_next++;
  if (id >= CK_MAX_KEYS) return CK_KEY_NONE;
  CKey* k = &g_keys[id];
  k->secret = (uint8_t*)malloc(len ? len : 1);
  if (!k->secret) return CK_KEY_NONE;
  memcpy(k->secret, data, len);
  k->secret_len = len;
  k->type = 0;
  return id;
}

int32_t ck_secret_len(ck_key_id id) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (k->type != 0) return -1;
  return (int32_t)k->secret_len;
}

int32_t ck_get_cipher_info(const char* name, int32_t* out) {
  const EVP_CIPHER* c = EVP_get_cipherbyname(name);
  if (!c) {
    /* Node lowercases and tries some aliases; OpenSSL names are mostly
     * lowercase already. Retry with a lowercased copy. */
    char lower[64];
    snprintf(lower, sizeof(lower), "%s", name);
    for (char* ch = lower; *ch; ++ch) {
      if (*ch >= 'A' && *ch <= 'Z') *ch = (char)(*ch + 32);
    }
    c = EVP_get_cipherbyname(lower);
  }
  if (!c) { out[0] = 0; return 0; }
  out[0] = 1;
  out[1] = EVP_CIPHER_key_length(c);
  out[2] = EVP_CIPHER_iv_length(c);
  out[3] = EVP_CIPHER_block_size(c);
  out[4] = EVP_CIPHER_mode(c);
  /* EVP_CIPHER_flags returns unsigned long; narrow explicitly (x32: 4 bytes). */
  uint64_t flags = (uint64_t)EVP_CIPHER_flags(c);
  out[5] = (EVP_CIPHER_mode(c) == EVP_CIPH_STREAM_CIPHER) ? 1 : 0;
  out[6] = (flags & EVP_CIPH_FLAG_AEAD_CIPHER) ? 1 : 0;
  out[7] = (flags & EVP_CIPH_VARIABLE_LENGTH) ? 1 : 0;
  return 0;
}

int32_t ck_get_secret(ck_key_id id, uint8_t* out, size_t out_cap) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (k->type != 0) return -1;
  if (out_cap < k->secret_len) return 0;
  memcpy(out, k->secret, k->secret_len);
  return (int32_t)k->secret_len;
}

ck_key_id ck_derive_public(ck_key_id id) {
  if (id <= 0 || id >= CK_MAX_KEYS) return CK_KEY_NONE;
  CKey* k = &g_keys[id];
  if (!k->pkey) return CK_KEY_NONE;
  unsigned char* der = NULL;
  int len = i2d_PUBKEY(k->pkey, &der);
  EVP_PKEY* pub = NULL;
  if (len > 0) {
    const unsigned char* p = der;
    pub = d2i_PUBKEY(NULL, &p, len);
  }
  OPENSSL_free(der);
  if (!pub) {
    /* Ed25519/Ed448/X25519: i2d_PUBKEY works, so this is a fallback for
     * key types without an SPKI encoding. */
    ERR_clear_error();
    pub = k->pkey;
    EVP_PKEY_up_ref(pub);
  }
  int32_t nid = g_key_next++;
  if (nid >= CK_MAX_KEYS) { EVP_PKEY_free(pub); return CK_KEY_NONE; }
  g_keys[nid].pkey = pub;
  g_keys[nid].type = 2;
  return nid;
}

void ck_free_key(ck_key_id id) {
  if (id <= 0 || id >= CK_MAX_KEYS) return;
  CKey* k = &g_keys[id];
  if (k->pkey) { EVP_PKEY_free(k->pkey); k->pkey = NULL; }
  free(k->secret);
  k->secret = NULL;
  k->secret_len = 0;
  k->type = -1;
}

int32_t ck_key_is_secret(ck_key_id id) {
  if (id <= 0 || id >= CK_MAX_KEYS) return 0;
  return g_keys[id].type == 0;
}

int32_t ck_key_type(ck_key_id id) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  return g_keys[id].type;
}

int32_t ck_key_asym_type(ck_key_id id, char* buf, size_t buf_len) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  const char* s = "secret";
  if (k->pkey) {
    switch (EVP_PKEY_get_base_id(k->pkey)) {
      case EVP_PKEY_RSA: s = "rsa"; break;
      case EVP_PKEY_RSA_PSS: s = "rsa-pss"; break;
      case EVP_PKEY_EC: s = "ec"; break;
      case EVP_PKEY_ED25519: s = "ed25519"; break;
      case EVP_PKEY_ED448: s = "ed448"; break;
      case EVP_PKEY_X25519: s = "x25519"; break;
      case EVP_PKEY_X448: s = "x448"; break;
      case EVP_PKEY_DSA: s = "dsa"; break;
      case EVP_PKEY_DH: s = "dh"; break;
      default: s = "unknown"; break;
    }
  }
  snprintf(buf, buf_len, "%s", s);
  return 0;
}

int32_t ck_key_bits(ck_key_id id) {
  if (id <= 0 || id >= CK_MAX_KEYS) return 0;
  CKey* k = &g_keys[id];
  if (!k->pkey) return (int32_t)(k->secret_len * 8);
  return EVP_PKEY_get_bits(k->pkey);
}

int32_t ck_key_curve(ck_key_id id, char* buf, size_t buf_len) {
  if (id <= 0 || id >= CK_MAX_KEYS) return 0;
  CKey* k = &g_keys[id];
  if (!k->pkey) return 0;
  char tmp[80] = {0};
  size_t glen = 0;
  if (EVP_PKEY_get_utf8_string_param(k->pkey, OSSL_PKEY_PARAM_GROUP_NAME,
                                     tmp, sizeof(tmp), &glen) == 1) {
    snprintf(buf, buf_len, "%s", tmp);
    return 1;
  }
  return 0;
}

int32_t ck_export_key_len(ck_key_id id, int32_t encoding, int32_t format) {
  (void)encoding; (void)format;
  (void)id;
  return -1; /* not used; callers use ck_export_key with a generous buffer */
}

int32_t ck_export_key(ck_key_id id, int32_t encoding, int32_t format,
                      const char* cipher, const char* passphrase,
                      uint8_t* out, size_t out_cap) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (k->type == 0) {
    if (out_cap < k->secret_len) return 0;
    memcpy(out, k->secret, k->secret_len);
    return (int32_t)k->secret_len;
  }
  if (!k->pkey) return -1;

  /* Cipher name -> const EVP_CIPHER (NULL for unencrypted export). */
  const EVP_CIPHER* enc_cipher = NULL;
  if (cipher && *cipher) {
    enc_cipher = EVP_get_cipherbyname(cipher);
    if (!enc_cipher) {
      snprintf(g_ck_last_error, sizeof(g_ck_last_error),
               "export: invalid cipher '%s'", cipher);
      return -1;
    }
  }

  if (encoding == 1) { /* der */
    unsigned char* der = NULL;
    int len;
    int priv = (format == 1 || format == 2 || format == 3);
    if (priv) {
      if (enc_cipher) {
        BIO* mem = BIO_new(BIO_s_mem());
        if (!mem) return -1;
        if (PEM_write_bio_PrivateKey(mem, k->pkey, enc_cipher,
                                     (unsigned char*)passphrase,
                                     passphrase ? (int)strlen(passphrase) : 0,
                                     NULL, NULL) != 1) {
          ck_record_error("export_encrypted_der");
          ERR_clear_error();
          BIO_free(mem);
          return -1;
        }
        /* Extract the base64 body of the PEM and decode it: that is the
         * EncryptedPrivateKeyInfo DER. EVP_DecodeBlock wants a multiple-of-4
         * input with no newlines. */
        char* pem = NULL;
        int plen = BIO_get_mem_data(mem, &pem);
        BIO_free(mem);
        if (plen <= 0) return -1;
        const char* hdr_end = strstr(pem, "\n");
        if (!hdr_end) { OPENSSL_free(pem); return -1; }
        const char* body = hdr_end + 1;
        const char* end = strstr(pem, "-----END");
        if (!end) { OPENSSL_free(pem); return -1; }
        size_t n64 = 0;
        for (const char* p = body; p < end; ++p)
          if (*p != '\n' && *p != '\r') n64++;
        while (n64 % 4 != 0) n64++;
        int dlen = -1;
        {
          char* b64 = (char*)OPENSSL_malloc(n64 + 1);
          unsigned char* der = (unsigned char*)OPENSSL_malloc(n64);
          size_t j = 0;
          for (const char* p = body; p < end; ++p)
            if (*p != '\n' && *p != '\r') b64[j++] = *p;
          while (j < n64) b64[j++] = '=';
          b64[n64] = '\0';
          int raw = EVP_DecodeBlock(der, (const unsigned char*)b64, (int)n64);
          if (raw > 0) {
            int pad = 0;
            if (b64[n64 - 1] == '=' && b64[n64 - 2] == '=') pad = 2;
            else if (b64[n64 - 1] == '=') pad = 1;
            dlen = raw - pad;
            if (dlen <= 0) dlen = -1;
          }
          if (dlen > 0 && (size_t)dlen <= out_cap) {
            memcpy(out, der, (size_t)dlen);
          } else if (dlen > 0) {
            dlen = 0; /* out_cap too small */
          }
          OPENSSL_free(b64);
          OPENSSL_free(der);
        }
        OPENSSL_free(pem);
        return dlen;
      }
      if (format == 1) { /* pkcs8 */
        PKCS8_PRIV_KEY_INFO* p8 = EVP_PKEY2PKCS8(k->pkey);
        if (!p8) return -1;
        len = i2d_PKCS8_PRIV_KEY_INFO(p8, &der);
        PKCS8_PRIV_KEY_INFO_free(p8);
      } else {
        len = i2d_PrivateKey(k->pkey, &der);
      }
    } else {
      len = i2d_PUBKEY(k->pkey, &der);
    }
    if (len <= 0) { OPENSSL_free(der); return -1; }
    if (out_cap < (size_t)len) { OPENSSL_free(der); return 0; }
    memcpy(out, der, (size_t)len);
    OPENSSL_free(der);
    return len;
  }

  /* PEM via memory BIO. */
  BIO* mem = BIO_new(BIO_s_mem());
  if (!mem) return -1;
  int ok = 0;
  int pass_len = passphrase ? (int)strlen(passphrase) : 0;
  if (format == 2) { /* pkcs1 */
    RSA* rsa = EVP_PKEY_get1_RSA(k->pkey);
    if (rsa) {
      if (enc_cipher) {
        ok = PEM_write_bio_RSAPrivateKey(mem, rsa, enc_cipher,
                                         (unsigned char*)passphrase, pass_len,
                                         NULL, NULL);
      } else {
        ok = PEM_write_bio_RSAPublicKey(mem, rsa);
        if (!ok) {
          ERR_clear_error();
          ok = PEM_write_bio_RSAPrivateKey(mem, rsa, NULL, NULL, 0, NULL, NULL);
        }
      }
      RSA_free(rsa);
    }
  } else if (format == 3) { /* sec1 */
    EC_KEY* ec = EVP_PKEY_get1_EC_KEY(k->pkey);
    if (ec) {
      if (enc_cipher) {
        ok = PEM_write_bio_ECPrivateKey(mem, ec, enc_cipher,
                                        (unsigned char*)passphrase, pass_len,
                                        NULL, NULL);
      } else {
        ok = PEM_write_bio_ECPrivateKey(mem, ec, NULL, NULL, 0, NULL, NULL);
      }
      EC_KEY_free(ec);
    }
  } else if (format == 1) { /* pkcs8 */
    ok = PEM_write_bio_PrivateKey(mem, k->pkey, enc_cipher,
                                  (unsigned char*)passphrase, pass_len,
                                  NULL, NULL);
  } else { /* spki / x509 */
    ok = PEM_write_bio_PUBKEY(mem, k->pkey);
  }
  if (!ok) {
    ck_record_error("export_pem");
    ERR_clear_error();
    /* Retry the "other" private form for pkcs1 when the key is private. */
    if (!enc_cipher) {
      BIO_reset(mem);
      if (format == 2) {
        RSA* rsa = EVP_PKEY_get1_RSA(k->pkey);
        if (rsa) {
          ok = PEM_write_bio_RSAPrivateKey(mem, rsa, NULL, NULL, 0, NULL, NULL);
          RSA_free(rsa);
        }
      }
    }
  }
  if (!ok) { BIO_free(mem); return -1; }
  char* data = NULL;
  int n = BIO_get_mem_data(mem, &data);
  if (n < 0 || (size_t)n > out_cap) { BIO_free(mem); return 0; }
  memcpy(out, data, (size_t)n);
  BIO_free(mem);
  return n;
}

/* RSA (and RSA-PSS) public exponent as decimal string. */
int32_t ck_key_public_exponent_str(ck_key_id id, char* buf, size_t buf_len) {
  if (id <= 0 || id >= CK_MAX_KEYS) return 0;
  CKey* k = &g_keys[id];
  if (!k->pkey) return 0;
  BIGNUM* e = NULL;
  if (EVP_PKEY_get_bn_param(k->pkey, OSSL_PKEY_PARAM_RSA_E, &e) != 1 || !e) {
    BN_free(e);
    return 0;
  }
  char* dec = BN_bn2dec(e);
  BN_free(e);
  if (!dec) return 0;
  snprintf(buf, buf_len, "%s", dec);
  OPENSSL_free(dec);
  return 1;
}

/* RSA-PSS key parameters. */
int32_t ck_key_pss_details(ck_key_id id, char* digest, size_t dlen,
                            char* mgf1, size_t mlen, int32_t* saltlen) {
  if (id <= 0 || id >= CK_MAX_KEYS) return 0;
  CKey* k = &g_keys[id];
  if (!k->pkey) return 0;
  char dg[64] = {0}, mg[64] = {0};
  size_t n = 0;
  int has_d = EVP_PKEY_get_utf8_string_param(k->pkey, OSSL_PKEY_PARAM_MGF1_DIGEST,
                                             mg, sizeof(mg), &n) == 1;
  size_t n2 = 0;
  int has_md = EVP_PKEY_get_utf8_string_param(k->pkey, OSSL_PKEY_PARAM_DIGEST,
                                              dg, sizeof(dg), &n2) == 1;
  int sl = -1;
  size_t sz = 0;
  int has_sl = EVP_PKEY_get_int_param(k->pkey, OSSL_PKEY_PARAM_RSA_PSS_SALTLEN, &sl) == 1;
  if (!has_d && !has_md) return 0;
  if (digest) snprintf(digest, dlen, "%s", dg);
  if (mgf1) snprintf(mgf1, mlen, "%s", mg);
  if (saltlen) *saltlen = has_sl ? sl : -1;
  return 1;
}

/* ---------------------------------------------------------------------------
 * Digest name normalization.
 * ------------------------------------------------------------------------- */
int32_t ck_resolve_digest(const char* algo, char* buf, size_t buf_len) {
  if (!algo || !*algo) return 0;
  /* Direct name first (most tests use 'sha256', 'RSA-SHA256' falls through). */
  char lower[64];
  snprintf(lower, sizeof(lower), "%s", algo);
  for (char* c = lower; *c; ++c) {
    if (*c >= 'A' && *c <= 'Z') *c = (char)(*c + 32);
  }
  const EVP_MD* md = EVP_get_digestbyname(lower);
  if (!md) {
    /* Strip "rsa-" prefix. */
    if (strncmp(lower, "rsa-", 4) == 0) md = EVP_get_digestbyname(lower + 4);
    /* Strip "withrsaencryption" suffix. */
    if (!md) {
      char base[64];
      snprintf(base, sizeof(base), "%s", lower);
      char* suffix = strstr(base, "withrsaencryption");
      if (suffix) {
        *suffix = '\0';
        md = EVP_get_digestbyname(base);
      }
    }
  }
  if (!md) return 0;
  snprintf(buf, buf_len, "%s", EVP_MD_get0_name(md));
  return 1;
}

/* ---------------------------------------------------------------------------
 * sign / verify.
 * ------------------------------------------------------------------------- */
int32_t ck_sign(ck_key_id id, const char* md_name, int32_t padding,
                int32_t saltlen, const uint8_t* data, size_t data_len,
                uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (!k->pkey) return -1;
  const EVP_MD* md = NULL;
  if (md_name && *md_name) {
    char dn[64];
    if (!ck_resolve_digest(md_name, dn, sizeof(dn))) return -1;
    md = EVP_get_digestbyname(dn);
    if (!md) return -1;
  }
  EVP_MD_CTX* ctx = EVP_MD_CTX_new();
  if (!ctx) return -1;
  size_t siglen = 0;
  int ok = (EVP_DigestSignInit(ctx, NULL, md, NULL, k->pkey) == 1);
  if (ok == 1 && padding == 6 /* RSA-PSS */) {
    EVP_PKEY_CTX* pctx = EVP_MD_CTX_pkey_ctx(ctx);
    ok = (EVP_PKEY_CTX_set_rsa_padding(pctx, RSA_PKCS1_PSS_PADDING) == 1) &&
         (EVP_PKEY_CTX_set_rsa_pss_saltlen(pctx, (int)saltlen) == 1);
    if (ok == 1 && md) ok = (EVP_PKEY_CTX_set_rsa_mgf1_md(pctx, md) == 1);
  }
  if (ok == 1) ok = (EVP_DigestSign(ctx, NULL, &siglen, data, data_len) == 1);
  if (ok) {
    if (out && *out_len >= siglen) {
      ok = (EVP_DigestSign(ctx, out, &siglen, data, data_len) == 1);
    } else {
      if (out_len) *out_len = siglen;
      EVP_MD_CTX_free(ctx);
      return 0; /* buffer too small */
    }
  }
  EVP_MD_CTX_free(ctx);
  if (!ok) { ck_record_error(__func__); ERR_clear_error(); return -1; }
  if (out_len) *out_len = siglen;
  return (int32_t)siglen;
}

int32_t ck_verify(ck_key_id id, const char* md_name, int32_t padding,
                   int32_t saltlen, const uint8_t* data, size_t data_len,
                   const uint8_t* sig, size_t sig_len) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (!k->pkey) return -1;
  const EVP_MD* md = NULL;
  if (md_name && *md_name) {
    char dn[64];
    if (!ck_resolve_digest(md_name, dn, sizeof(dn))) return -1;
    md = EVP_get_digestbyname(dn);
    if (!md) return -1;
  }
  EVP_MD_CTX* ctx = EVP_MD_CTX_new();
  if (!ctx) return -1;
  int rc = (EVP_DigestVerifyInit(ctx, NULL, md, NULL, k->pkey) == 1) ? 1 : -1;
  if (rc == 1 && padding == 6 /* RSA-PSS */) {
    EVP_PKEY_CTX* pctx = EVP_MD_CTX_pkey_ctx(ctx);
    rc = (EVP_PKEY_CTX_set_rsa_padding(pctx, RSA_PKCS1_PSS_PADDING) == 1 &&
          EVP_PKEY_CTX_set_rsa_pss_saltlen(pctx, (int)saltlen) == 1) ? 1 : -1;
    if (rc == 1 && md) rc = (EVP_PKEY_CTX_set_rsa_mgf1_md(pctx, md) == 1) ? 1 : -1;
  }
  if (rc == 1)
    rc = EVP_DigestVerify(ctx, sig, sig_len, data, data_len);
  EVP_MD_CTX_free(ctx);
  if (rc == 1) return 1;
  if (rc == 0) return 0;
  ERR_clear_error();
  return -1;
}

/* ---------------------------------------------------------------------------
 * Streaming sign / verify (createSign / createVerify).
 * ------------------------------------------------------------------------- */
typedef struct CSignCtx {
  EVP_MD_CTX* ctx;
  int is_verify;
} CSignCtx;

#define CK_MAX_SIGN_CTX 4096
static CSignCtx g_sign[CK_MAX_SIGN_CTX];
static int32_t g_sign_next = 1;

/* Resolves md_name (NULL ok) and inits digest sign/verify with PSS opts. */
static EVP_MD_CTX* sign_ctx_init(ck_key_id id, const char* md_name,
                                  int32_t padding, int32_t saltlen,
                                  int is_verify) {
  if (id <= 0 || id >= CK_MAX_KEYS) return NULL;
  CKey* k = &g_keys[id];
  if (!k->pkey) return NULL;
  const EVP_MD* md = NULL;
  if (md_name && *md_name) {
    char dn[64];
    if (!ck_resolve_digest(md_name, dn, sizeof(dn))) return NULL;
    md = EVP_get_digestbyname(dn);
    if (!md) return NULL;
  }
  EVP_MD_CTX* ctx = EVP_MD_CTX_new();
  if (!ctx) return NULL;
  int ok = is_verify ? EVP_DigestVerifyInit(ctx, NULL, md, NULL, k->pkey)
                     : EVP_DigestSignInit(ctx, NULL, md, NULL, k->pkey);
  if (ok == 1 && padding == 6 /* RSA-PSS */) {
    EVP_PKEY_CTX* pctx = EVP_MD_CTX_pkey_ctx(ctx);
    if (EVP_PKEY_CTX_set_rsa_padding(pctx, RSA_PKCS1_PSS_PADDING) != 1) ok = 0;
    if (ok == 1 && EVP_PKEY_CTX_set_rsa_pss_saltlen(pctx, (int)saltlen) != 1) ok = 0;
    if (ok == 1 && md) {
      if (EVP_PKEY_CTX_set_rsa_mgf1_md(pctx, md) != 1) ok = 0;
    }
  }
  if (ok != 1) {
    EVP_MD_CTX_free(ctx);
    ERR_clear_error();
    return NULL;
  }
  return ctx;
}

static int32_t sign_ctx_store(EVP_MD_CTX* ctx, int is_verify) {
  for (int32_t i = 1; i < CK_MAX_SIGN_CTX; ++i) {
    int32_t slot = g_sign_next;
    g_sign_next = (g_sign_next + 1) % CK_MAX_SIGN_CTX;
    if (slot < 1) slot = 1;
    if (!g_sign[slot].ctx) {
      g_sign[slot].ctx = ctx;
      g_sign[slot].is_verify = is_verify;
      return slot;
    }
  }
  return 0;
}

ck_sign_ctx ck_sign_create(ck_key_id id, const char* md_name, int32_t padding,
                           int32_t saltlen) {
  EVP_MD_CTX* ctx = sign_ctx_init(id, md_name, padding, saltlen, 0);
  if (!ctx) return CK_SIGN_NONE;
  ck_sign_ctx s = sign_ctx_store(ctx, 0);
  if (!s) EVP_MD_CTX_free(ctx);
  return s;
}

int32_t ck_sign_update(ck_sign_ctx ctx, const uint8_t* data, size_t len) {
  if (ctx <= 0 || ctx >= CK_MAX_SIGN_CTX || !g_sign[ctx].ctx) return -1;
  return EVP_DigestSignUpdate(g_sign[ctx].ctx, data, len) == 1 ? 0 : -1;
}

int32_t ck_sign_final(ck_sign_ctx ctx, uint8_t* out, size_t* out_len) {
  if (ctx <= 0 || ctx >= CK_MAX_SIGN_CTX || !g_sign[ctx].ctx) return -1;
  size_t need = 0;
  if (EVP_DigestSignFinal(g_sign[ctx].ctx, NULL, &need) != 1) {
    ERR_clear_error();
    return -1;
  }
  if (!out) { *out_len = need; return 0; }
  if (*out_len < need) { *out_len = need; return 0; }
  size_t written = need;
  if (EVP_DigestSignFinal(g_sign[ctx].ctx, out, &written) != 1) {
    ERR_clear_error();
    return -1;
  }
  *out_len = written;
  return (int32_t)written;
}

void ck_sign_free(ck_sign_ctx ctx) {
  if (ctx <= 0 || ctx >= CK_MAX_SIGN_CTX) return;
  if (g_sign[ctx].ctx) {
    EVP_MD_CTX_free(g_sign[ctx].ctx);
    g_sign[ctx].ctx = NULL;
  }
}

ck_verify_ctx ck_verify_create(ck_key_id id, const char* md_name, int32_t padding,
                                int32_t saltlen) {
  EVP_MD_CTX* ctx = sign_ctx_init(id, md_name, padding, saltlen, 1);
  if (!ctx) return CK_VERIFY_NONE;
  ck_verify_ctx s = sign_ctx_store(ctx, 1);
  if (!s) EVP_MD_CTX_free(ctx);
  return s;
}

int32_t ck_verify_update(ck_verify_ctx ctx, const uint8_t* data, size_t len) {
  if (ctx <= 0 || ctx >= CK_MAX_SIGN_CTX || !g_sign[ctx].ctx) return -1;
  return EVP_DigestVerifyUpdate(g_sign[ctx].ctx, data, len) == 1 ? 0 : -1;
}

int32_t ck_verify_final(ck_verify_ctx ctx, const uint8_t* sig, size_t sig_len) {
  if (ctx <= 0 || ctx >= CK_MAX_SIGN_CTX || !g_sign[ctx].ctx) return -1;
  int rc = EVP_DigestVerifyFinal(g_sign[ctx].ctx, sig, sig_len);
  ERR_clear_error();
  if (rc == 1) return 1;
  if (rc == 0) return 0;
  return -1;
}

void ck_verify_free(ck_verify_ctx ctx) {
  if (ctx <= 0 || ctx >= CK_MAX_SIGN_CTX) return;
  if (g_sign[ctx].ctx) {
    EVP_MD_CTX_free(g_sign[ctx].ctx);
    g_sign[ctx].ctx = NULL;
  }
}

/* ---------------------------------------------------------------------------
 * RSA asymmetric encrypt/decrypt.
 * ------------------------------------------------------------------------- */
static int32_t pkey_asym(ck_key_id id, int encrypt, int32_t padding,
                         const char* oaep_md, const uint8_t* data,
                         size_t data_len, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (!k->pkey) return -1;
  EVP_PKEY_CTX* ctx = EVP_PKEY_CTX_new(k->pkey, NULL);
  if (!ctx) return -1;
  int ok = encrypt ? EVP_PKEY_encrypt_init(ctx) : EVP_PKEY_decrypt_init(ctx);
  if (ok == 1 && padding != 1) {
    ok = EVP_PKEY_CTX_set_rsa_padding(ctx, (int)padding);
  }
  if (ok == 1 && padding == 4 /* OAEP */) {
    const EVP_MD* md = NULL;
    if (oaep_md && *oaep_md) {
      char dn[64];
      if (ck_resolve_digest(oaep_md, dn, sizeof(dn)))
        md = EVP_get_digestbyname(dn);
    }
    if (!md) md = EVP_sha1();
    if (EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) != 1) ok = 0;
    if (ok == 1 && EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) != 1) ok = 0;
  }
  size_t outlen = 0;
  if (ok == 1)
    ok = encrypt ? EVP_PKEY_encrypt(ctx, NULL, &outlen, data, data_len)
                 : EVP_PKEY_decrypt(ctx, NULL, &outlen, data, data_len);
  int32_t ret = -1;
  if (ok == 1) {
    if (!out) {
      if (out_len) *out_len = outlen;
      ret = 0;
    } else if (*out_len < outlen) {
      if (out_len) *out_len = outlen;
      ret = 0;
    } else {
      ok = encrypt ? EVP_PKEY_encrypt(ctx, out, &outlen, data, data_len)
                   : EVP_PKEY_decrypt(ctx, out, &outlen, data, data_len);
      if (ok == 1) {
        if (out_len) *out_len = outlen;
        ret = (int32_t)outlen;
      }
    }
  }
  EVP_PKEY_CTX_free(ctx);
  ERR_clear_error();
  return ret;
}

int32_t ck_public_encrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                          const uint8_t* data, size_t data_len,
                          uint8_t* out, size_t* out_len) {
  return pkey_asym(id, 1, padding, oaep_md, data, data_len, out, out_len);
}
int32_t ck_private_decrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                           const uint8_t* data, size_t data_len,
                           uint8_t* out, size_t* out_len) {
  return pkey_asym(id, 0, padding, oaep_md, data, data_len, out, out_len);
}
int32_t ck_private_encrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                           const uint8_t* data, size_t data_len,
                           uint8_t* out, size_t* out_len) {
  return pkey_asym(id, 1, padding, oaep_md, data, data_len, out, out_len);
}
int32_t ck_public_decrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                          const uint8_t* data, size_t data_len,
                          uint8_t* out, size_t* out_len) {
  return pkey_asym(id, 0, padding, oaep_md, data, data_len, out, out_len);
}

/* ---------------------------------------------------------------------------
 * Key generation.
 * ------------------------------------------------------------------------- */
int32_t ck_generate_keypair(const char* type_name, const char* const* params,
                            ck_key_id* out_priv, ck_key_id* out_pub) {
  EVP_PKEY_CTX* ctx = EVP_PKEY_CTX_new_from_name(NULL, type_name, NULL);
  if (!ctx) return -1;
  if (EVP_PKEY_keygen_init(ctx) != 1) { ck_record_error("keygen_init"); EVP_PKEY_CTX_free(ctx); return -1; }

  OSSL_PARAM p[8];
  size_t np = 0;
  if (params) {
    /* Decode the NULL-terminated key/value pairs into OSSL_PARAM. */
    for (size_t i = 0; params[i] && params[i + 1]; i += 2) {
      const char* key = params[i];
      const char* val = params[i + 1];
      if (np >= 6) break;
      if (strcmp(key, "group") == 0) {
        /* Needs a mutable copy. */
        static char group_buf[64];
        snprintf(group_buf, sizeof(group_buf), "%s", val);
        p[np++] = OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME,
                                                   group_buf, 0);
      } else if (strcmp(key, "bits") == 0) {
        static int bits;
        bits = atoi(val);
        p[np++] = OSSL_PARAM_construct_int(OSSL_PKEY_PARAM_BITS, &bits);
      } else if (strcmp(key, "exp") == 0) {
        static uint64_t exp;
        exp = strtoull(val, NULL, 10);
        p[np++] = OSSL_PARAM_construct_uint64(OSSL_PKEY_PARAM_RSA_E, &exp);
      } else if (strcmp(key, "pbits") == 0) {
        static int pb;
        pb = atoi(val);
        p[np++] = OSSL_PARAM_construct_int(OSSL_PKEY_PARAM_FFC_PBITS, &pb);
      } else if (strcmp(key, "qbits") == 0) {
        static int qb;
        qb = atoi(val);
        p[np++] = OSSL_PARAM_construct_int(OSSL_PKEY_PARAM_FFC_QBITS, &qb);
      } else if (strcmp(key, "digest") == 0) {
        static char dg[32];
        snprintf(dg, sizeof(dg), "%s", val);
        p[np++] = OSSL_PARAM_construct_utf8_string("digest", dg, 0);
      } else if (strcmp(key, "mgf1digest") == 0) {
        static char mg[32];
        snprintf(mg, sizeof(mg), "%s", val);
        p[np++] = OSSL_PARAM_construct_utf8_string("mgf1-digest", mg, 0);
      } else if (strcmp(key, "saltlen") == 0) {
        static int sl;
        sl = atoi(val);
        p[np++] = OSSL_PARAM_construct_int("pss-saltlen", &sl);
      }
    }
  }
  p[np] = OSSL_PARAM_construct_end();
  if (np > 0 && EVP_PKEY_CTX_set_params(ctx, p) != 1) {
    EVP_PKEY_CTX_free(ctx);
    ERR_clear_error();
    return -1;
  }

  EVP_PKEY* pkey = NULL;
  int rc = EVP_PKEY_generate(ctx, &pkey);
  EVP_PKEY_CTX_free(ctx);
  if (rc != 1 || !pkey) { ck_record_error(__func__); ERR_clear_error(); return -1; }

  ck_key_id priv = g_key_next++;
  ck_key_id pub = g_key_next++;
  if (priv >= CK_MAX_KEYS || pub >= CK_MAX_KEYS) { EVP_PKEY_free(pkey); return -1; }
  g_keys[priv].pkey = pkey;
  g_keys[priv].type = 1;
  /* Public half via SPKI round-trip. */
  unsigned char* der = NULL;
  int len = i2d_PUBKEY(pkey, &der);
  EVP_PKEY* pubk = NULL;
  if (len > 0) {
    const unsigned char* q = der;
    pubk = d2i_PUBKEY(NULL, &q, len);
  }
  OPENSSL_free(der);
  if (!pubk) {
    ERR_clear_error();
    pubk = pkey;
    EVP_PKEY_up_ref(pubk);
  }
  g_keys[pub].pkey = pubk;
  g_keys[pub].type = 2;
  *out_priv = priv;
  *out_pub = pub;
  return 0;
}

/* ---------------------------------------------------------------------------
 * HKDF.
 * ------------------------------------------------------------------------- */
int32_t ck_hkdf(const char* md_name, const uint8_t* ikm, size_t ikm_len,
                const uint8_t* salt, size_t salt_len, const uint8_t* info,
                size_t info_len, uint8_t* out, size_t out_len) {
  EVP_KDF* kdf = EVP_KDF_fetch(NULL, "HKDF", NULL);
  if (!kdf) return -1;
  EVP_KDF_CTX* kctx = EVP_KDF_CTX_new(kdf);
  EVP_KDF_free(kdf);
  if (!kctx) return -1;
  char digest[64] = {0};
  if (md_name && *md_name) {
    if (!ck_resolve_digest(md_name, digest, sizeof(digest))) {
      EVP_KDF_CTX_free(kctx);
      return -1;
    }
  }
  OSSL_PARAM params[5];
  size_t np = 0;
  if (digest[0])
    params[np++] = OSSL_PARAM_construct_utf8_string(OSSL_KDF_PARAM_DIGEST, digest, 0);
  params[np++] = OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_KEY, (void*)ikm, ikm_len);
  params[np++] = OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_SALT, (void*)salt, salt_len);
  if (info && info_len)
    params[np++] = OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_INFO, (void*)info, info_len);
  params[np] = OSSL_PARAM_construct_end();
  int rc = EVP_KDF_derive(kctx, out, out_len, params);
  EVP_KDF_CTX_free(kctx);
  if (rc != 1) { ck_record_error(__func__); ERR_clear_error(); return -1; }
  return (int32_t)out_len;
}

/* ---------------------------------------------------------------------------
 * PKCS#12.
 * ------------------------------------------------------------------------- */
int32_t ck_parse_pkcs12(const uint8_t* data, size_t len,
                         const char* passphrase, char* cert_buf,
                         size_t cert_cap, char* friendly_buf,
                         size_t friendly_cap, ck_key_id* out_key) {
  (void)friendly_cap;
  BIO* bio = BIO_new_mem_buf(data, (int)len);
  if (!bio) return -1;
  PKCS12* p12 = d2i_PKCS12_bio(bio, NULL);
  BIO_free(bio);
  if (!p12) { ck_record_error(__func__); ERR_clear_error(); return -1; }
  STACK_OF(X509)* ca = NULL;
  EVP_PKEY* pkey = NULL;
  int rc = PKCS12_parse(p12, passphrase ? passphrase : "", &pkey, NULL, &ca);
  if (rc != 1) {
    ERR_clear_error();
    PKCS12_free(p12);
    return -1;
  }
  int32_t ret = CK_KEY_NONE;
  if (pkey) {
    int32_t id = g_key_next++;
    if (id < CK_MAX_KEYS) {
      g_keys[id].pkey = pkey;
      g_keys[id].type = 1;
      ret = id;
      pkey = NULL;
    } else {
      EVP_PKEY_free(pkey);
    }
  }
  if (cert_buf && cert_cap && ca && sk_X509_num(ca) > 0) {
    X509* x = sk_X509_value(ca, 0);
    BIO* cb = BIO_new(BIO_s_mem());
    if (cb && PEM_write_bio_X509(cb, x) == 1) {
      char* d = NULL;
      int n = BIO_get_mem_data(cb, &d);
      if (n > 0 && (size_t)n < cert_cap) {
        memcpy(cert_buf, d, (size_t)n);
        cert_buf[n] = '\0';
      }
    }
    BIO_free(cb);
  }
  if (friendly_buf && friendly_cap && ca && sk_X509_num(ca) > 0) {
    /* The friendlyName lives in the cert's local key ID / alias extension. */
    X509* x = sk_X509_value(ca, 0);
    int alen = 0;
    unsigned char* alias = X509_alias_get0(x, &alen);
    if (alias && alen > 0) {
      int n = alen;
      if (n > (int)friendly_cap - 1) n = (int)friendly_cap - 1;
      memcpy(friendly_buf, alias, (size_t)n);
      friendly_buf[n] = '\0';
    }
  }
  sk_X509_pop_free(ca, X509_free);
  PKCS12_free(p12);
  ERR_clear_error();
  return ret;
}

/* ---------------------------------------------------------------------------
 * Diffie-Hellman.
 * ------------------------------------------------------------------------- */
typedef struct CDH {
  EVP_PKEY* params;
  EVP_PKEY* key;
  EVP_PKEY* peer;      /* stored peer public key (setPublicKey) */
  int is_ec;
} CDH;

#define CK_MAX_DH 1024
static CDH g_dh[CK_MAX_DH];
static int32_t g_dh_next = 1;

/* Builds DH params for the given mode. Returns NULL on failure. */
static EVP_PKEY* dh_params_for(int32_t mode, const uint8_t* p0, size_t len0,
                               const uint8_t* g0, size_t len1) {
  EVP_PKEY* params = NULL;
  EVP_PKEY_CTX* ctx = EVP_PKEY_CTX_new_from_name(NULL, "DH", NULL);
  if (!ctx) return NULL;
  if (EVP_PKEY_paramgen_init(ctx) == 1) {
    OSSL_PARAM gp[3];
    size_t np = 0;
    if (mode == 0) {
      char group[64];
      snprintf(group, sizeof(group), "%s", (const char*)p0);
      gp[np++] = OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME, group, 0);
    } else if (mode == 1) {
      int bits = atoi((const char*)p0);
      gp[np++] = OSSL_PARAM_construct_int(OSSL_PKEY_PARAM_FFC_PBITS, &bits);
    } else {
      BIGNUM* p = BN_bin2bn(p0, (int)len0, NULL);
      BIGNUM* g = BN_bin2bn(g0, (int)len1, NULL);
      if (!p || !g) { BN_free(p); BN_free(g); EVP_PKEY_CTX_free(ctx); return NULL; }
      unsigned char* pbuf = (unsigned char*)malloc((size_t)BN_num_bytes(p) + 1);
      unsigned char* gbuf = (unsigned char*)malloc((size_t)BN_num_bytes(g) + 1);
      int plen = BN_bn2bin(p, pbuf);
      int glen = BN_bn2bin(g, gbuf);
      gp[np++] = OSSL_PARAM_construct_BN(OSSL_PKEY_PARAM_FFC_P, pbuf, (size_t)plen);
      gp[np++] = OSSL_PARAM_construct_BN(OSSL_PKEY_PARAM_FFC_G, gbuf, (size_t)glen);
      if (EVP_PKEY_paramgen(ctx, &params) != 1 && params) {
        EVP_PKEY_free(params);
        params = NULL;
      }
      free(pbuf);
      free(gbuf);
      BN_free(p);
      BN_free(g);
      EVP_PKEY_CTX_free(ctx);
      return params;
    }
    gp[np] = OSSL_PARAM_construct_end();
    if (np > 0) EVP_PKEY_CTX_set_params(ctx, gp);
    if (EVP_PKEY_generate(ctx, &params) != 1 && params) {
      EVP_PKEY_free(params);
      params = NULL;
    }
  }
  EVP_PKEY_CTX_free(ctx);
  return params;
}

ck_dh_id ck_dh_create(int32_t mode, const uint8_t* p0, size_t len0,
                       const uint8_t* g0, size_t len1) {
  EVP_PKEY* params = dh_params_for(mode, p0, len0, g0, len1);
  if (!params) return CK_DH_NONE;
  EVP_PKEY* key = NULL;
  EVP_PKEY_CTX* kctx = EVP_PKEY_CTX_new(params, NULL);
  if (!kctx || EVP_PKEY_keygen_init(kctx) != 1 || EVP_PKEY_keygen(kctx, &key) != 1) {
    if (kctx) EVP_PKEY_CTX_free(kctx);
    EVP_PKEY_free(params);
    return CK_DH_NONE;
  }
  EVP_PKEY_CTX_free(kctx);
  int32_t id = g_dh_next++;
  if (id >= CK_MAX_DH) { EVP_PKEY_free(key); EVP_PKEY_free(params); return CK_DH_NONE; }
  g_dh[id].params = params;
  g_dh[id].key = key;
  g_dh[id].is_ec = 0;
  return id;
}

void ck_dh_free(ck_dh_id id) {
  if (id <= 0 || id >= CK_MAX_DH) return;
  CDH* c = &g_dh[id];
  if (c->params) EVP_PKEY_free(c->params);
  if (c->key) EVP_PKEY_free(c->key);
  c->params = NULL;
  c->key = NULL;
}

static int32_t bn_param_get(EVP_PKEY* pkey, const char* name, uint8_t* out,
                            size_t* out_len) {
  BIGNUM* bn = NULL;
  if (EVP_PKEY_get_bn_param(pkey, name, &bn) != 1 || !bn) return -1;
  int n = BN_num_bytes(bn);
  if (out) {
    if (*out_len < (size_t)n) { BN_free(bn); return 0; }
    BN_bn2bin(bn, out);
  }
  *out_len = (size_t)n;
  BN_free(bn);
  return n;
}

int32_t ck_dh_get_prime(ck_dh_id id, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].params) return -1;
  return bn_param_get(g_dh[id].params, OSSL_PKEY_PARAM_FFC_P, out, out_len);
}
int32_t ck_dh_get_generator(ck_dh_id id, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].params) return -1;
  return bn_param_get(g_dh[id].params, OSSL_PKEY_PARAM_FFC_G, out, out_len);
}

int32_t ck_dh_generate_keys(ck_dh_id id) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].params) return -1;
  EVP_PKEY* key = NULL;
  EVP_PKEY_CTX* kctx = EVP_PKEY_CTX_new(g_dh[id].params, NULL);
  if (!kctx || EVP_PKEY_keygen_init(kctx) != 1 || EVP_PKEY_keygen(kctx, &key) != 1) {
    if (kctx) EVP_PKEY_CTX_free(kctx);
    return -1;
  }
  EVP_PKEY_CTX_free(kctx);
  if (g_dh[id].key) EVP_PKEY_free(g_dh[id].key);
  g_dh[id].key = key;
  return 0;
}

int32_t ck_dh_get_public(ck_dh_id id, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  return bn_param_get(g_dh[id].key, OSSL_PKEY_PARAM_PUB_KEY, out, out_len);
}

int32_t ck_dh_compute_secret(ck_dh_id id, const uint8_t* peer_pub,
                              size_t peer_len, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  CDH* c = &g_dh[id];
  EVP_PKEY* peer = NULL;
  if (peer_pub && peer_len) {
    BIGNUM* bn = BN_bin2bn(peer_pub, (int)peer_len, NULL);
    peer = EVP_PKEY_new();
    if (!peer || EVP_PKEY_copy_parameters(peer, c->params) != 1 ||
        EVP_PKEY_set_bn_param(peer, OSSL_PKEY_PARAM_PUB_KEY, bn) != 1) {
      if (peer) EVP_PKEY_free(peer);
      BN_free(bn);
      return -1;
    }
    BN_free(bn);
  } else if (c->peer) {
    peer = c->peer;
    EVP_PKEY_up_ref(peer);
  } else {
    return -1;
  }
  EVP_PKEY_CTX* dctx = EVP_PKEY_CTX_new(c->key, NULL);
  size_t slen = 0;
  int32_t ret = -1;
  if (dctx && EVP_PKEY_derive_init(dctx) == 1 &&
      EVP_PKEY_derive_set_peer(dctx, peer) == 1 &&
      EVP_PKEY_derive(dctx, NULL, &slen) == 1) {
    if (!out) {
      *out_len = slen;
      ret = 0;
    } else if (*out_len < slen) {
      *out_len = slen;
      ret = 0;
    } else if (EVP_PKEY_derive(dctx, out, &slen) == 1) {
      *out_len = slen;
      ret = (int32_t)slen;
    }
  }
  if (dctx) EVP_PKEY_CTX_free(dctx);
  EVP_PKEY_free(peer);
  ERR_clear_error();
  return ret;
}

int32_t ck_dh_get_private(ck_dh_id id, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  return bn_param_get(g_dh[id].key, OSSL_PKEY_PARAM_PRIV_KEY, out, out_len);
}

int32_t ck_dh_set_public(ck_dh_id id, const uint8_t* pub, size_t len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].params) return -1;
  CDH* c = &g_dh[id];
  BIGNUM* bn = BN_bin2bn(pub, (int)len, NULL);
  if (!bn) return -1;
  EVP_PKEY* peer = EVP_PKEY_new();
  int ok = peer && EVP_PKEY_copy_parameters(peer, c->params) == 1 &&
           EVP_PKEY_set_bn_param(peer, OSSL_PKEY_PARAM_PUB_KEY, bn) == 1;
  BN_free(bn);
  if (!ok) { if (peer) EVP_PKEY_free(peer); return -1; }
  if (c->peer) EVP_PKEY_free(c->peer);
  c->peer = peer;
  return 0;
}

int32_t ck_dh_set_private(ck_dh_id id, const uint8_t* priv, size_t len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].params) return -1;
  CDH* c = &g_dh[id];
  BIGNUM* bn = BN_bin2bn(priv, (int)len, NULL);
  if (!bn) return -1;
  /* Rebuild the keypair from params + private key. */
  EVP_PKEY_CTX* pctx = EVP_PKEY_CTX_new(c->params, NULL);
  EVP_PKEY* key = NULL;
  OSSL_PARAM kp[2];
  kp[0] = OSSL_PARAM_construct_BN(OSSL_PKEY_PARAM_PRIV_KEY, (void*)priv, len);
  kp[1] = OSSL_PARAM_construct_end();
  int ok = pctx && EVP_PKEY_fromdata_init(pctx) == 1 &&
           EVP_PKEY_fromdata(pctx, &key, EVP_PKEY_KEYPAIR, kp) == 1;
  if (pctx) EVP_PKEY_CTX_free(pctx);
  BN_free(bn);
  if (!ok) { ck_record_error(__func__); ERR_clear_error(); return -1; }
  if (c->key) EVP_PKEY_free(c->key);
  c->key = key;
  return 0;
}

/* ---------------------------------------------------------------------------
 * ECDH.
 * ------------------------------------------------------------------------- */
ck_dh_id ck_ecdh_create(const char* group_name) {
  EVP_PKEY* key = NULL;
  EVP_PKEY_CTX* ctx = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
  if (!ctx) return CK_DH_NONE;
  if (EVP_PKEY_keygen_init(ctx) == 1) {
    char group[64];
    snprintf(group, sizeof(group), "%s", group_name);
    OSSL_PARAM gp[2];
    gp[0] = OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME, group, 0);
    gp[1] = OSSL_PARAM_construct_end();
    EVP_PKEY_CTX_set_params(ctx, gp);
    if (EVP_PKEY_generate(ctx, &key) != 1 && key) {
      EVP_PKEY_free(key);
      key = NULL;
    }
  }
  EVP_PKEY_CTX_free(ctx);
  if (!key) { ck_record_error(__func__); ERR_clear_error(); return CK_DH_NONE; }
  int32_t id = g_dh_next++;
  if (id >= CK_MAX_DH) { EVP_PKEY_free(key); return CK_DH_NONE; }
  g_dh[id].key = key;
  g_dh[id].is_ec = 1;
  return id;
}

int32_t ck_ecdh_get_public(ck_dh_id id, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  size_t len = 0;
  if (EVP_PKEY_get_octet_string_param(g_dh[id].key, OSSL_PKEY_PARAM_PUB_KEY,
                                      NULL, 0, &len) != 1) return -1;
  if (!out) { *out_len = len; return 0; }
  if (*out_len < len) { *out_len = len; return 0; }
  if (EVP_PKEY_get_octet_string_param(g_dh[id].key, OSSL_PKEY_PARAM_PUB_KEY,
                                      out, len, &len) != 1) return -1;
  *out_len = len;
  return (int32_t)len;
}

int32_t ck_ecdh_get_private(ck_dh_id id, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  BIGNUM* priv = NULL;
  if (EVP_PKEY_get_bn_param(g_dh[id].key, OSSL_PKEY_PARAM_PRIV_KEY, &priv) != 1)
    return -1;
  int n = EVP_PKEY_get_size(g_dh[id].key);
  if (!out) { BN_free(priv); *out_len = (size_t)n; return 0; }
  if (*out_len < (size_t)n) { BN_free(priv); *out_len = (size_t)n; return 0; }
  BN_bn2binpad(priv, out, n);
  BN_free(priv);
  *out_len = (size_t)n;
  return n;
}

/* Builds an EC public-only key from group + octet point. */
static EVP_PKEY* ec_peer_from_point(const char* group, const uint8_t* pub, size_t len) {
  OSSL_PARAM gp[3];
  char grp[80];
  snprintf(grp, sizeof(grp), "%s", group);
  gp[0] = OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME, grp, 0);
  gp[1] = OSSL_PARAM_construct_octet_string(OSSL_PKEY_PARAM_PUB_KEY, (void*)pub, len);
  gp[2] = OSSL_PARAM_construct_end();
  EVP_PKEY_CTX* from = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
  EVP_PKEY* peer = NULL;
  if (from) {
    if (EVP_PKEY_fromdata_init(from) == 1)
      EVP_PKEY_fromdata(from, &peer, EVP_PKEY_PUBLIC_KEY, gp);
    EVP_PKEY_CTX_free(from);
  }
  return peer;
}

int32_t ck_ecdh_compute_secret(ck_dh_id id, const uint8_t* peer_pub,
                                size_t peer_len, uint8_t* out, size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  CDH* c = &g_dh[id];
  char group[80] = {0};
  size_t glen = 0;
  EVP_PKEY_get_utf8_string_param(c->key, OSSL_PKEY_PARAM_GROUP_NAME,
                                 group, sizeof(group), &glen);
  EVP_PKEY* peer = NULL;
  if (peer_pub && peer_len) {
    peer = ec_peer_from_point(group, peer_pub, peer_len);
    if (!peer) return -1;
  } else if (c->peer) {
    peer = c->peer;
    EVP_PKEY_up_ref(peer);
  } else {
    return -1;
  }
  EVP_PKEY_CTX* dctx = EVP_PKEY_CTX_new(c->key, NULL);
  size_t slen = 0;
  int32_t ret = -1;
  if (dctx && EVP_PKEY_derive_init(dctx) == 1 &&
      EVP_PKEY_derive_set_peer(dctx, peer) == 1 &&
      EVP_PKEY_derive(dctx, NULL, &slen) == 1) {
    if (!out) { *out_len = slen; ret = 0; }
    else if (*out_len < slen) { *out_len = slen; ret = 0; }
    else if (EVP_PKEY_derive(dctx, out, &slen) == 1) { *out_len = slen; ret = (int32_t)slen; }
  }
  if (dctx) EVP_PKEY_CTX_free(dctx);
  EVP_PKEY_free(peer);
  ERR_clear_error();
  return ret;
}

int32_t ck_ecdh_generate_keys(ck_dh_id id) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  char group[80] = {0};
  size_t glen = 0;
  EVP_PKEY_get_utf8_string_param(g_dh[id].key, OSSL_PKEY_PARAM_GROUP_NAME,
                                 group, sizeof(group), &glen);
  EVP_PKEY* key = NULL;
  EVP_PKEY_CTX* ctx = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
  if (!ctx) return -1;
  if (EVP_PKEY_keygen_init(ctx) == 1) {
    OSSL_PARAM gp[2];
    char grp[80];
    snprintf(grp, sizeof(grp), "%s", group);
    gp[0] = OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME, grp, 0);
    gp[1] = OSSL_PARAM_construct_end();
    EVP_PKEY_CTX_set_params(ctx, gp);
    if (EVP_PKEY_generate(ctx, &key) != 1 && key) { EVP_PKEY_free(key); key = NULL; }
  }
  EVP_PKEY_CTX_free(ctx);
  if (!key) { ck_record_error(__func__); ERR_clear_error(); return -1; }
  EVP_PKEY_free(g_dh[id].key);
  g_dh[id].key = key;
  return 0;
}

int32_t ck_ecdh_set_public(ck_dh_id id, const uint8_t* pub, size_t len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  CDH* c = &g_dh[id];
  char group[80] = {0};
  size_t glen = 0;
  EVP_PKEY_get_utf8_string_param(c->key, OSSL_PKEY_PARAM_GROUP_NAME,
                                 group, sizeof(group), &glen);
  EVP_PKEY* peer = ec_peer_from_point(group, pub, len);
  if (!peer) return -1;
  if (c->peer) EVP_PKEY_free(c->peer);
  c->peer = peer;
  return 0;
}

int32_t ck_ecdh_set_private(ck_dh_id id, const uint8_t* priv, size_t len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  CDH* c = &g_dh[id];
  char group[80] = {0};
  size_t glen = 0;
  EVP_PKEY_get_utf8_string_param(c->key, OSSL_PKEY_PARAM_GROUP_NAME,
                                 group, sizeof(group), &glen);
  char grp[80];
  snprintf(grp, sizeof(grp), "%s", group);
  BIGNUM* bn = BN_bin2bn(priv, (int)len, NULL);
  if (!bn) return -1;
  unsigned char* pbuf = (unsigned char*)malloc((size_t)BN_num_bytes(bn) + 1);
  int plen = BN_bn2bin(bn, pbuf);
  BN_free(bn);
  OSSL_PARAM kp[3];
  kp[0] = OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME, grp, 0);
  kp[1] = OSSL_PARAM_construct_BN(OSSL_PKEY_PARAM_PRIV_KEY, pbuf, (size_t)plen);
  kp[2] = OSSL_PARAM_construct_end();
  EVP_PKEY_CTX* ctx = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
  EVP_PKEY* key = NULL;
  int ok = ctx && EVP_PKEY_fromdata_init(ctx) == 1 &&
           EVP_PKEY_fromdata(ctx, &key, EVP_PKEY_KEYPAIR, kp) == 1;
  if (ctx) EVP_PKEY_CTX_free(ctx);
  free(pbuf);
  if (!ok) { ck_record_error(__func__); ERR_clear_error(); return -1; }
  EVP_PKEY_free(c->key);
  c->key = key;
  return 0;
}

/* ECDH public point export with Node's format: 0 uncompressed, 1 compressed,
 * 2 hybrid. Returns bytes written, 0 = too small, -1 error. */
int32_t ck_ecdh_get_public_format(ck_dh_id id, int32_t format, uint8_t* out,
                                  size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  EC_KEY* ec = EVP_PKEY_get1_EC_KEY(g_dh[id].key);
  if (!ec) return -1;
  const EC_GROUP* grp = EC_KEY_get0_group(ec);
  const EC_POINT* pt = EC_KEY_get0_public_key(ec);
  point_conversion_form_t form = POINT_CONVERSION_UNCOMPRESSED;
  if (format == 1) form = POINT_CONVERSION_COMPRESSED;
  else if (format == 2) form = POINT_CONVERSION_HYBRID;
  size_t n = EC_POINT_point2oct(grp, pt, form, out, out ? *out_len : 0, NULL);
  EC_KEY_free(ec);
  if (n == 0) { ck_record_error(__func__); ERR_clear_error(); return -1; }
  if (!out) { *out_len = n; return 0; }
  if (*out_len < n) { *out_len = n; return 0; }
  *out_len = n;
  return (int32_t)n;
}

/* DH public key export: fmt 1 = DER (SPKI), fmt 2 = PEM. */
int32_t ck_dh_export_public(ck_dh_id id, int32_t fmt, uint8_t* out,
                            size_t* out_len) {
  if (id <= 0 || id >= CK_MAX_DH || !g_dh[id].key) return -1;
  if (fmt == 1) {
    unsigned char* der = NULL;
    int len = i2d_PUBKEY(g_dh[id].key, &der);
    if (len <= 0) { OPENSSL_free(der); return -1; }
    if (!out) { *out_len = (size_t)len; OPENSSL_free(der); return 0; }
    if (*out_len < (size_t)len) { *out_len = (size_t)len; OPENSSL_free(der); return 0; }
    memcpy(out, der, (size_t)len);
    OPENSSL_free(der);
    *out_len = (size_t)len;
    return (int32_t)len;
  }
  /* fmt 2: PEM. */
  BIO* mem = BIO_new(BIO_s_mem());
  if (!mem) return -1;
  int ok = PEM_write_bio_PUBKEY(mem, g_dh[id].key);
  if (!ok) { BIO_free(mem); ck_record_error(__func__); ERR_clear_error(); return -1; }
  char* data = NULL;
  int n = BIO_get_mem_data(mem, &data);
  if (n > 0 && (!out || *out_len >= (size_t)n)) {
    if (out) memcpy(out, data, (size_t)n);
    *out_len = (size_t)n;
    BIO_free(mem);
    return n;
  }
  if (out) *out_len = (size_t)n;
  else *out_len = (size_t)n;
  BIO_free(mem);
  return 0;
}

/* Compare two keys for equality (Node KeyObject.equals). Returns 1/0, -1
 * invalid. Secrets compare by raw bytes; asymmetric via EVP_PKEY_eq. */
int32_t ck_key_equal(ck_key_id a, ck_key_id b) {
  if (a <= 0 || a >= CK_MAX_KEYS || b <= 0 || b >= CK_MAX_KEYS) return -1;
  CKey* ka = &g_keys[a];
  CKey* kb = &g_keys[b];
  if (ka->type == 0 && kb->type == 0) {
    if (ka->secret_len != kb->secret_len) return 0;
    return memcmp(ka->secret, kb->secret, ka->secret_len) == 0 ? 1 : 0;
  }
  if (!ka->pkey || !kb->pkey) return 0;
  int rc = EVP_PKEY_eq(ka->pkey, kb->pkey);
  if (rc < 0) ERR_clear_error();
  return rc == 1 ? 1 : 0;
}

/* ---------------------------------------------------------------------------
 * JWK export. Builds the JSON text of a JSON Web Key. RSA/EC/OKP/DSA are
 * supported (Node's getJwk shape: kty, crv/n/e, and private members d/p/q/
 * dp/dq/qi/x). BN values are big-endian base64url; OKP octet strings are the
 * raw (little-endian) encoding. Returns bytes written (the JSON, NUL-terminated
 * in `out`), 0 if out_cap too small, -1 on failure. is_public: 1 = public
 * parts only.
 * ------------------------------------------------------------------------- */
static const char kB64Url[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

static size_t b64url_encode(const uint8_t* in, size_t in_len, char* out,
                            size_t out_cap) {
  size_t o = 0;
  size_t i = 0;
  for (; i + 3 <= in_len; i += 3) {
    uint32_t v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8) | in[i + 2];
    if (o + 4 > out_cap) return 0;
    out[o++] = kB64Url[(v >> 18) & 0x3f];
    out[o++] = kB64Url[(v >> 12) & 0x3f];
    out[o++] = kB64Url[(v >> 6) & 0x3f];
    out[o++] = kB64Url[v & 0x3f];
  }
  size_t rem = in_len - i;
  if (rem == 1) {
    uint32_t v = (uint32_t)in[i] << 16;
    if (o + 2 > out_cap) return 0;
    out[o++] = kB64Url[(v >> 18) & 0x3f];
    out[o++] = kB64Url[(v >> 12) & 0x3f];
  } else if (rem == 2) {
    uint32_t v = ((uint32_t)in[i] << 16) | ((uint32_t)in[i + 1] << 8);
    if (o + 3 > out_cap) return 0;
    out[o++] = kB64Url[(v >> 18) & 0x3f];
    out[o++] = kB64Url[(v >> 12) & 0x3f];
    out[o++] = kB64Url[(v >> 6) & 0x3f];
  }
  out[o] = '\0';
  return o;
}

/* Append "jsonKey":"<base64url of raw bytes>" to the JSON stream. */
static int jwk_add_raw(BIO* mem, const char* json_key, const uint8_t* data,
                       size_t len) {
  char b64[2048];
  if (len == 0 || len * 2 > sizeof(b64)) return 0;
  if (b64url_encode(data, len, b64, sizeof(b64)) == 0) return 0;
  BIO_printf(mem, "\"%s\":\"%s\",", json_key, b64);
  return 1;
}

/* Append "jsonKey":"<base64url of param `name`>" to the JSON stream.
 * big_endian reverses the BN's little-endian magnitude. Returns 1 on success. */
static int jwk_add_bn(BIO* mem, const char* json_key, const char* name,
                      OSSL_PARAM* params, int big_endian) {
  OSSL_PARAM* p = OSSL_PARAM_locate_const(params, name);
  if (!p) return 0;
  size_t len = p->data_size;
  uint8_t* be = (uint8_t*)OPENSSL_malloc(len ? len : 1);
  if (!be) return 0;
  if (big_endian) {
    const uint8_t* src = (const uint8_t*)p->data;
    for (size_t i = 0; i < len; i++) be[i] = src[len - 1 - i];
  } else {
    memcpy(be, p->data, len);
  }
  int ok = jwk_add_raw(mem, json_key, be, len);
  OPENSSL_free(be);
  return ok;
}

int32_t ck_key_export_jwk(ck_key_id id, int32_t is_public, char* out,
                           size_t out_cap) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (!k->pkey) return -1;
  int selection = is_public ? EVP_PKEY_PUBLIC_KEY : EVP_PKEY_KEYPAIR;
  OSSL_PARAM* params = NULL;
  if (EVP_PKEY_todata(k->pkey, selection, &params) != 1) {
    ck_record_error("jwk_todata");
    ERR_clear_error();
    return -1;
  }
  int base = EVP_PKEY_get_base_id(k->pkey);
  BIO* mem = BIO_new(BIO_s_mem());
  if (!mem) { OSSL_PARAM_free(params); return -1; }

  const char* kty = NULL;
  const char* crv = NULL;
  switch (base) {
    case EVP_PKEY_RSA:
    case EVP_PKEY_RSA_PSS:
      kty = "RSA";
      BIO_printf(mem, "{\"kty\":\"RSA\",");
      jwk_add_bn(mem, "n", OSSL_PKEY_PARAM_RSA_N, params, 1);
      jwk_add_bn(mem, "e", OSSL_PKEY_PARAM_RSA_E, params, 1);
      break;
    case EVP_PKEY_EC: {
      kty = "EC";
      char grp[80] = {0};
      size_t glen = 0;
      OSSL_PARAM* gp = OSSL_PARAM_locate(params, OSSL_PKEY_PARAM_GROUP_NAME);
      if (gp && gp->data_type == OSSL_PARAM_UTF8_STRING) {
        size_t n = gp->data_size < sizeof(grp) - 1 ? gp->data_size : sizeof(grp) - 1;
        memcpy(grp, gp->data, n);
        grp[n] = '\0';
      }
      /* OpenSSL name -> JWK crv name (Node's mapping). */
      if (strcmp(grp, "prime256v1") == 0) crv = "P-256";
      else if (strcmp(grp, "secp384r1") == 0) crv = "P-384";
      else if (strcmp(grp, "secp521r1") == 0) crv = "P-521";
      else crv = grp; /* secp256k1 etc. */
      (void)glen;
      BIO_printf(mem, "{\"kty\":\"EC\",\"crv\":\"%s\",", crv);
      /* x/y from the uncompressed point: 0x04 || X || Y. */
      OSSL_PARAM* pub = OSSL_PARAM_locate(params, OSSL_PKEY_PARAM_PUB_KEY);
      if (pub && pub->data_type == OSSL_PARAM_OCTET_STRING &&
          pub->data_size >= 65) {
        const uint8_t* pt = (const uint8_t*)pub->data;
        size_t half = (pub->data_size - 1) / 2;
        jwk_add_raw(mem, "x", pt + 1, half);
        jwk_add_raw(mem, "y", pt + 1 + half, half);
      }
      break;
    }
    case EVP_PKEY_ED25519: kty = "OKP"; crv = "Ed25519"; break;
    case EVP_PKEY_ED448:   kty = "OKP"; crv = "Ed448"; break;
    case EVP_PKEY_X25519:  kty = "OKP"; crv = "X25519"; break;
    case EVP_PKEY_X448:    kty = "OKP"; crv = "X448"; break;
    case EVP_PKEY_DSA:
      kty = "DSA";
      BIO_printf(mem, "{\"kty\":\"DSA\",");
      jwk_add_bn(mem, "p", OSSL_PKEY_PARAM_FFC_P, params, 1);
      jwk_add_bn(mem, "q", OSSL_PKEY_PARAM_FFC_Q, params, 1);
      jwk_add_bn(mem, "g", OSSL_PKEY_PARAM_FFC_G, params, 1);
      jwk_add_bn(mem, "y", OSSL_PKEY_PARAM_PUB_KEY, params, 1);
      break;
    default:
      OSSL_PARAM_free(params);
      BIO_free(mem);
      snprintf(g_ck_last_error, sizeof(g_ck_last_error),
               "jwk: unsupported key type %d", base);
      return -1;
  }
  if (base == EVP_PKEY_ED25519 || base == EVP_PKEY_ED448 ||
      base == EVP_PKEY_X25519 || base == EVP_PKEY_X448) {
    BIO_printf(mem, "{\"kty\":\"OKP\",\"crv\":\"%s\",", crv);
    /* x = raw public key octets (little-endian, as stored). */
    jwk_add_bn(mem, "x", OSSL_PKEY_PARAM_PUB_KEY, params, 0);
  }
  if (!is_public) {
    switch (base) {
      case EVP_PKEY_RSA:
      case EVP_PKEY_RSA_PSS:
        jwk_add_bn(mem, "d", OSSL_PKEY_PARAM_RSA_D, params, 1);
        jwk_add_bn(mem, "p", OSSL_PKEY_PARAM_RSA_FACTOR1, params, 1);
        jwk_add_bn(mem, "q", OSSL_PKEY_PARAM_RSA_FACTOR2, params, 1);
        jwk_add_bn(mem, "dp", OSSL_PKEY_PARAM_RSA_EXPONENT1, params, 1);
        jwk_add_bn(mem, "dq", OSSL_PKEY_PARAM_RSA_EXPONENT2, params, 1);
        jwk_add_bn(mem, "qi", OSSL_PKEY_PARAM_RSA_COEFFICIENT1, params, 1);
        break;
      case EVP_PKEY_EC:
      case EVP_PKEY_DSA:
        jwk_add_bn(mem, "d", OSSL_PKEY_PARAM_PRIV_KEY, params, 1);
        break;
      case EVP_PKEY_ED25519:
      case EVP_PKEY_ED448:
      case EVP_PKEY_X25519:
      case EVP_PKEY_X448:
        jwk_add_bn(mem, "d", OSSL_PKEY_PARAM_PRIV_KEY, params, 0);
        break;
      default: break;
    }
  }
  /* Node's JWK for keys from generateKeyPair includes ext:true. */
  BIO_printf(mem, "\"ext\":true}");

  char* data = NULL;
  int n = BIO_get_mem_data(mem, &data);
  if (n < 0) { BIO_free(mem); OSSL_PARAM_free(params); return -1; }
  if (out_cap < (size_t)n + 1) {
    if (out && out_cap) out[0] = '\0';
    BIO_free(mem);
    OSSL_PARAM_free(params);
    return 0;
  }
  memcpy(out, data, (size_t)n);
  out[n] = '\0';
  BIO_free(mem);
  OSSL_PARAM_free(params);
  return n;
}

/* Raw key export. form: 0 raw-public, 1 raw-private, 2 raw-seed. */
int32_t ck_key_export_raw(ck_key_id id, int32_t form, uint8_t* out,
                          size_t out_cap) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (!k->pkey) return -1;
  int base = EVP_PKEY_get_base_id(k->pkey);
  int selection = form == 0 ? EVP_PKEY_PUBLIC_KEY : EVP_PKEY_KEYPAIR;
  OSSL_PARAM* params = NULL;
  if (EVP_PKEY_todata(k->pkey, selection, &params) != 1) {
    ck_record_error("raw_todata");
    ERR_clear_error();
    return -1;
  }
  const char* name = NULL;
  if (form == 0) {
    /* Ed25519/Ed448/X25519/X448: "pub" octets. EC: uncompressed point. */
    name = OSSL_PKEY_PARAM_PUB_KEY;
  } else if (form == 1) {
    name = OSSL_PKEY_PARAM_PRIV_KEY;
  } else {
    /* raw-seed: ML-DSA/ML-KEM/SLH-DSA "seed" (EC/DSA seed not exposed). */
    switch (base) {
#ifdef EVP_PKEY_ML_DSA_44
      case EVP_PKEY_ML_DSA_44:
      case EVP_PKEY_ML_DSA_65:
      case EVP_PKEY_ML_DSA_87:
#endif
#ifdef NID_ML_KEM_512
      case NID_ML_KEM_512:
      case NID_ML_KEM_768:
      case NID_ML_KEM_1024:
#endif
#ifdef EVP_PKEY_SLH_DSA_SHA2_128S
      case EVP_PKEY_SLH_DSA_SHA2_128S:
      case EVP_PKEY_SLH_DSA_SHA2_128F:
      case EVP_PKEY_SLH_DSA_SHAKE_128S:
      case EVP_PKEY_SLH_DSA_SHAKE_128F:
#endif
        name = "seed";
        break;
      default:
        OSSL_PARAM_free(params);
        snprintf(g_ck_last_error, sizeof(g_ck_last_error),
                 "raw: seed not supported for key type %d", base);
        return -1;
    }
  }
  OSSL_PARAM* p = OSSL_PARAM_locate(params, name);
  if (!p) {
    /* EC raw-public: synthesize uncompressed point (0x04||X||Y) via EC_POINT. */
    if (form == 0 && base == EVP_PKEY_EC) {
      EC_KEY* ec = EVP_PKEY_get1_EC_KEY(k->pkey);
      if (ec) {
        const EC_GROUP* grp = EC_KEY_get0_group(ec);
        const EC_POINT* pt = EC_KEY_get0_public_key(ec);
        size_t n = EC_POINT_point2oct(grp, pt, POINT_CONVERSION_UNCOMPRESSED,
                                      out, out_cap, NULL);
        EC_KEY_free(ec);
        OSSL_PARAM_free(params);
        if (n == 0) return -1;
        if (out_cap < n) return 0;
        return (int32_t)n;
      }
    }
    OSSL_PARAM_free(params);
    snprintf(g_ck_last_error, sizeof(g_ck_last_error), "raw: param '%s' missing",
             name);
    return -1;
  }
  if (p->data_type != OSSL_PARAM_OCTET_STRING) {
    OSSL_PARAM_free(params);
    return -1;
  }
  size_t len = p->data_size;
  if (out_cap < len) { OSSL_PARAM_free(params); return 0; }
  memcpy(out, p->data, len);
  OSSL_PARAM_free(params);
  return (int32_t)len;
}

/* DSA/DSA-like FFC bit lengths: p-bits (modulus) and q-bits (divisor). */
int32_t ck_key_param_bits(ck_key_id id, int32_t* modulus, int32_t* divisor) {
  if (modulus) *modulus = 0;
  if (divisor) *divisor = 0;
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (!k->pkey) return 0;
  if (modulus) {
    BIGNUM* n = NULL;
    if (EVP_PKEY_get_bn_param(k->pkey, OSSL_PKEY_PARAM_FFC_P, &n) == 1 && n) {
      *modulus = BN_num_bits(n);
      BN_free(n);
    }
  }
  if (divisor) {
    BIGNUM* q = NULL;
    if (EVP_PKEY_get_bn_param(k->pkey, OSSL_PKEY_PARAM_FFC_Q, &q) == 1 && q) {
      *divisor = BN_num_bits(q);
      BN_free(q);
    }
  }
  return 0;
}

int32_t ck_key_public_exponent(ck_key_id id) {
  if (id <= 0 || id >= CK_MAX_KEYS) return -1;
  CKey* k = &g_keys[id];
  if (!k->pkey) return -1;
  BIGNUM* e = NULL;
  if (EVP_PKEY_get_bn_param(k->pkey, OSSL_PKEY_PARAM_RSA_E, &e) != 1 || !e) {
    BN_free(e);
    return -1;
  }
  uint64_t v = (uint64_t)BN_get_word(e);
  BN_free(e);
  if (v > 2147483647u) return -1;
  return (int32_t)v;
}
