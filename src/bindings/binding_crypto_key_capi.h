/* Cork — pure-C OpenSSL key primitives (see binding_crypto_key_capi.c).
 *
 * The C++ frontend of GCC (14/16) segfaults when the OpenSSL pem/bio/sha
 * header family is included in a C++ TU that also pulls in JavaScriptCore
 * (collision at /usr/include/openssl/sha.h:55: the global `SHA1` function
 * collides with WebKit's SHA1 machinery once `using`-decls bring it into
 * scope).  This header is includable from C++ because it exposes ONLY
 * extern "C" functions — no OpenSSL headers cross the boundary.  The
 * implementation compiles as C (cc1), which is not affected by the ICE.
 *
 * x32 ABI: int/size_t only; no `long` in any signature.
 */
#ifndef CORK_BINDING_CRYPTO_KEY_CAPI_H
#define CORK_BINDING_CRYPTO_KEY_CAPI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Opaque handle to an EVP_PKEY (private/public) or a raw secret key. */
typedef int32_t ck_key_id;
#define CK_KEY_NONE 0

/* Last OpenSSL error diagnostics. ck_last_error() returns a static buffer
 * (empty string if nothing recorded) describing the most recent failure,
 * recorded via ERR_get_error() reason strings at the capi failure sites.
 * ck_clear_error() wipes it. Read immediately after a negative return; the
 * buffer is global (single-threaded runtime). */
void ck_clear_error(void);
const char* ck_last_error(void);

/* Parse a key. want: 0=auto, 1=private (createPrivateKey), 2=public.
 * format: 0=pem, 1=der. pem_type: 0=auto, 1=pkcs1, 2=sec1, 3=pkcs8.
 * Returns a key id (>0) or CK_KEY_NONE. When out_is_private is non-NULL,
 * 1 is stored if the parsed key carries private material. passphrase may be
 * NULL. On CK_KEY_NONE the OpenSSL error queue is cleared. */
ck_key_id ck_parse_key(const uint8_t* data, size_t len, int32_t format,
                       int32_t pem_type, const char* passphrase,
                       int32_t* out_is_private);

/* Store a raw symmetric key (createSecretKey). */
ck_key_id ck_store_secret(const uint8_t* data, size_t len);
/* Copy the raw secret bytes; returns bytes written (== stored length), -1 if
 * the id is not a secret. */
int32_t ck_get_secret(ck_key_id id, uint8_t* out, size_t out_cap);

/* Duplicate a key as a public-only key (SPKI round-trip; Ed25519/X25519 keys
 * are up_ref'd as-is). */
ck_key_id ck_derive_public(ck_key_id id);

/* Free a key (idempotent; CK_KEY_NONE is a no-op). */
void ck_free_key(ck_key_id id);

/* 1 if the id is a raw secret key, 0 otherwise. */
int32_t ck_key_is_secret(ck_key_id id);
/* Key type: 0 secret, 1 private, 2 public. -1 invalid. */
int32_t ck_key_type(ck_key_id id);
/* Writes the Node asymType string ("rsa","rsa-pss","ec","ed25519","ed448",
 * "x25519","x448","dsa","dh","unknown","secret"). Returns 0 on success. */
int32_t ck_key_asym_type(ck_key_id id, char* buf, size_t buf_len);
/* Key size in bits; 0 for secrets. */
int32_t ck_key_bits(ck_key_id id);
/* EC/edwards group name. Returns 1 when present, 0 otherwise. */
int32_t ck_key_curve(ck_key_id id, char* buf, size_t buf_len);

/* Export formats: 1=pkcs8, 2=pkcs1, 3=sec1, 4=spki.
 * encoding: 0=pem, 1=der. Returns bytes written, 0 if out_cap too small
 * (required length stored in *out_len if non-NULL), -1 on failure.
 * cipher/passphrase: when non-NULL, the private key is exported encrypted
 * (PKCS#5 v1.5 PEM/DER). cipher is an OpenSSL cipher name ("aes-128-cbc"). */
int32_t ck_export_key(ck_key_id id, int32_t encoding, int32_t format,
                      const char* cipher, const char* passphrase,
                      uint8_t* out, size_t out_cap);

/* Public exponent decimal string (RSA / rsa-pss). Returns 1 when present. */
int32_t ck_key_public_exponent_str(ck_key_id id, char* buf, size_t buf_len);

/* RSA-PSS key parameters. Fills digest/mgf1 digest names and salt length
 * (-1 = auto). Returns 1 when the key carries PSS parameters. */
int32_t ck_key_pss_details(ck_key_id id, char* digest, size_t dlen,
                            char* mgf1, size_t mlen, int32_t* saltlen);

/* JWK export. Writes NUL-terminated JSON text of the key's JSON Web Key
 * (Node getJwk shape: kty/crv/n/e/x/y/d/p/q/dp/dq/qi, ext). Returns bytes
 * written (excluding NUL), 0 if out_cap too small, -1 on failure.
 * is_public: 1 = public parts only. */
int32_t ck_key_export_jwk(ck_key_id id, int32_t is_public, char* out,
                          size_t out_cap);

/* Raw key export (Node 'raw-public'/'raw-private'/'raw-seed').
 * form: 0 = raw-public (public point / raw pubkey octets),
 *       1 = raw-private (raw private key octets),
 *       2 = raw-seed (seed bytes, ML-DSA/ML-KEM style).
 * Returns bytes written, 0 if out_cap too small, -1 on failure. */
int32_t ck_key_export_raw(ck_key_id id, int32_t form, uint8_t* out,
                          size_t out_cap);

/* Key parameter bit lengths: RSA modulus bits (n), DSA p bits, DSA q bits.
 * Missing/not-applicable params return 0. */
int32_t ck_key_param_bits(ck_key_id id, int32_t* modulus, int32_t* divisor);
/* Required export length. -1 on failure. */
int32_t ck_export_key_len(ck_key_id id, int32_t encoding, int32_t format);

/* Copy a secret key's length; -1 if id is not a secret. */
int32_t ck_secret_len(ck_key_id id);

/* Cipher metadata (crypto.getCipherInfo). Fills out[8]:
 * [0]=found (1/0), [1]=keylen, [2]=ivlen, [3]=blocksize,
 * [4]=mode (EVP_CIPHER_mode), [5]=stream, [6]=aead, [7]=variable_keylen.
 * Returns 0 on success (out[0]=0 for unknown name), -1 on name lookup failure. */
int32_t ck_get_cipher_info(const char* name, int32_t* out);

/* One-shot sign/verify. md_name: OpenSSL digest name ("sha256","RSA-SHA256",
 * "sha1",...) or NULL for Ed25519/Ed448.
 * padding: 0 = default (PKCS1), 6 = RSA-PSS. saltlen: -1 = default.
 * ck_sign: returns bytes written, 0 = out_cap too small (*out_len updated),
 * -1 = error. */
int32_t ck_sign(ck_key_id id, const char* md_name, int32_t padding,
                int32_t saltlen, const uint8_t* data, size_t data_len,
                uint8_t* out, size_t* out_len);
/* Returns 1 valid, 0 invalid, -1 error. */
int32_t ck_verify(ck_key_id id, const char* md_name, int32_t padding,
                   int32_t saltlen, const uint8_t* data, size_t data_len,
                   const uint8_t* sig, size_t sig_len);

/* Streaming sign (createSign/update/sign). Returns a sign context id (>0)
 * or CK_SIGN_NONE on error (invalid key/digest). md_name NULL for
 * Ed25519/Ed448. padding: 0 default (PKCS1), 6 RSA-PSS; saltlen -1 default. */
typedef int32_t ck_sign_ctx;
#define CK_SIGN_NONE 0
ck_sign_ctx ck_sign_create(ck_key_id id, const char* md_name, int32_t padding,
                           int32_t saltlen);
/* 0 ok, -1 error. */
int32_t ck_sign_update(ck_sign_ctx ctx, const uint8_t* data, size_t len);
/* Finalize into out. Returns bytes written, 0 = out cap too small (required
 * in *out_len), -1 error. */
int32_t ck_sign_final(ck_sign_ctx ctx, uint8_t* out, size_t* out_len);
/* Frees the context (idempotent; CK_SIGN_NONE is a no-op). */
void ck_sign_free(ck_sign_ctx ctx);

typedef int32_t ck_verify_ctx;
#define CK_VERIFY_NONE 0
ck_verify_ctx ck_verify_create(ck_key_id id, const char* md_name, int32_t padding,
                                int32_t saltlen);
int32_t ck_verify_update(ck_verify_ctx ctx, const uint8_t* data, size_t len);
/* 1 valid, 0 invalid, -1 error. */
int32_t ck_verify_final(ck_verify_ctx ctx, const uint8_t* sig, size_t sig_len);
void ck_verify_free(ck_verify_ctx ctx);

/* Single-block RSA encrypt/decrypt (caller chunks longer buffers).
 * padding: OpenSSL RSA padding constant (1 PKCS1, 3 no-padding, 4 OAEP,
 * 6 PSS). oaep_md: digest name for OAEP/MGF1 (NULL = sha1).
 * Returns bytes written, 0 = buffer too small (out_len updated), -1 error. */
int32_t ck_public_encrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                          const uint8_t* data, size_t data_len,
                          uint8_t* out, size_t* out_len);
int32_t ck_private_decrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                           const uint8_t* data, size_t data_len,
                           uint8_t* out, size_t* out_len);
int32_t ck_private_encrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                           const uint8_t* data, size_t data_len,
                           uint8_t* out, size_t* out_len);
int32_t ck_public_decrypt(ck_key_id id, int32_t padding, const char* oaep_md,
                          const uint8_t* data, size_t data_len,
                          uint8_t* out, size_t* out_len);

/* generateKeyPairSync: type_name is an OpenSSL algorithm name ("RSA",
 * "RSA-PSS","EC","ED25519","ED448","X25519","X448","DSA").
 * params: NULL-terminated array of key/value string pairs, e.g.
 * {"bits","2048","exp","65537",NULL} for RSA; {"bits","2048",NULL} for EC
 * (bits ignored, group required); {"group","prime256v1",NULL} for EC;
 * {"pbits","2048","qbits","256",NULL} for DSA;
 * {"bits","2048","digest","sha256","mgf1digest","sha256","saltlen","-1",NULL}
 * for RSA-PSS. Returns 0 on success, -1 on failure. */
int32_t ck_generate_keypair(const char* type_name, const char* const* params,
                            ck_key_id* out_priv, ck_key_id* out_pub);

/* HKDF: derive out_len bytes. Returns out_len on success, -1 on failure. */
int32_t ck_hkdf(const char* md_name, const uint8_t* ikm, size_t ikm_len,
                const uint8_t* salt, size_t salt_len, const uint8_t* info,
                size_t info_len, uint8_t* out, size_t out_len);

/* PKCS#12. Returns a key id for the private key (CK_KEY_NONE if the bundle
 * carries none), -1 on parse failure. out_cert receives the first
 * certificate PEM (NUL-terminated, size cert_cap; may be NULL).
 * friendly receives the friendlyName (may be NULL). */
int32_t ck_parse_pkcs12(const uint8_t* data, size_t len,
                         const char* passphrase, char* cert_buf,
                         size_t cert_cap, char* friendly_buf,
                         size_t friendly_cap, ck_key_id* out_key);

/* Diffie-Hellman. mode: 0 = named group (p0 = group name, NUL-terminated),
 * 1 = ffc bits (p0 = decimal bit count string), 2 = explicit p/g
 * (p0/len0 = prime bytes, g0/len1 = generator bytes). Returns a dh id (>0),
 * CK_DH_NONE (0) on failure. */
typedef int32_t ck_dh_id;
#define CK_DH_NONE 0
ck_dh_id ck_dh_create(int32_t mode, const uint8_t* p0, size_t len0,
                       const uint8_t* g0, size_t len1);
void ck_dh_free(ck_dh_id id);
/* out_len in/out; returns bytes written, 0 = buffer too small, -1 error. */
int32_t ck_dh_get_prime(ck_dh_id id, uint8_t* out, size_t* out_len);
int32_t ck_dh_get_generator(ck_dh_id id, uint8_t* out, size_t* out_len);
int32_t ck_dh_generate_keys(ck_dh_id id);
int32_t ck_dh_get_public(ck_dh_id id, uint8_t* out, size_t* out_len);
int32_t ck_dh_compute_secret(ck_dh_id id, const uint8_t* peer_pub,
                              size_t peer_len, uint8_t* out, size_t* out_len);

/* ECDH: create from a named curve. */
ck_dh_id ck_ecdh_create(const char* group_name);
int32_t ck_ecdh_get_public(ck_dh_id id, uint8_t* out, size_t* out_len);
int32_t ck_ecdh_get_private(ck_dh_id id, uint8_t* out, size_t* out_len);
int32_t ck_ecdh_compute_secret(ck_dh_id id, const uint8_t* peer_pub,
                                size_t peer_len, uint8_t* out, size_t* out_len);
/* Regenerate the key pair (Node's generateKeys()). Returns 0 / -1. */
int32_t ck_ecdh_generate_keys(ck_dh_id id);
/* Import peer/own public key (octet point for EC; BN for DH). 0 / -1. */
int32_t ck_ecdh_set_public(ck_dh_id id, const uint8_t* pub, size_t len);
int32_t ck_ecdh_set_private(ck_dh_id id, const uint8_t* priv, size_t len);

/* Diffie-Hellman private key (BN bytes, unpadded). */
int32_t ck_dh_get_private(ck_dh_id id, uint8_t* out, size_t* out_len);
int32_t ck_dh_set_public(ck_dh_id id, const uint8_t* pub, size_t len);
int32_t ck_dh_set_private(ck_dh_id id, const uint8_t* priv, size_t len);

/* ECDH public point export with Node's format: 0 uncompressed, 1 compressed,
 * 2 hybrid. Returns bytes written, 0 = too small, -1 error. */
int32_t ck_ecdh_get_public_format(ck_dh_id id, int32_t format, uint8_t* out,
                                  size_t* out_len);

/* DH public key export: fmt 1 = DER (SPKI), fmt 2 = PEM. */
int32_t ck_dh_export_public(ck_dh_id id, int32_t fmt, uint8_t* out,
                            size_t* out_len);

/* Compare two keys for equality (1 equal, 0 not, -1 invalid). */
int32_t ck_key_equal(ck_key_id a, ck_key_id b);

/* RSA public exponent for a key id; -1 if not RSA. */
int32_t ck_key_public_exponent(ck_key_id id);

/* Digest name normalization: accepts "sha256", "RSA-SHA256",
 * "sha256WithRSAEncryption". Returns 1 on success (writes OpenSSL digest
 * name into buf). */
int32_t ck_resolve_digest(const char* algo, char* buf, size_t buf_len);

#ifdef __cplusplus
}
#endif

#endif /* CORK_BINDING_CRYPTO_KEY_CAPI_H */
