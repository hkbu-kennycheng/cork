'use strict';
//
// Cork compatibility preload — used via `cork --require tests/node-compat/preload.js`
// (the harness passes it as `--preload`).
//
// Background: upstream `test/common/index.js` reads a handful of `process.*`
// properties *eagerly*, at module load time, before any test body runs:
//
//   process.arch                       (for the 32/64-bit bits heuristic)
//   process.config.variables.*         (i18n, shared lib, asan/ubsan, ...)
//   process.config.target_defaults     (build type)
//   process.features.{inspector,quic,debug}
//   process.versions.{openssl,sqlite}
//
// During Phase 2–3 of bring-up Cork has not yet implemented all of these.
// Rather than hard-fail inside common/index.js (which makes *every* test error
// out with an opaque TypeError and hides the real failure), this preload fills
// in conservative defaults for the properties that are still missing. It is a
// pure additive shim: anything Cork already defines is left untouched.
//
// It is intentionally dependency-free and must not throw. If Cork is not yet
// far enough along to even load this file, the runner will surface the real
// engine-level error (which is what we want during very early bring-up).
//

(function installBringUpStubs() {
  const g = globalThis;

  // Some phases may not even have a `process` global exposed yet.
  const proc = g.process;
  if (proc === undefined || proc === null) {
    return;
  }

  function ensureObject(obj, key) {
    if (obj[key] === undefined || obj[key] === null || typeof obj[key] !== 'object') {
      try {
        obj[key] = {};
      } catch (_err) {
        // Non-writable / non-configurable: give up silently.
        return undefined;
      }
    }
    return obj[key];
  }

  function defineDefault(obj, key, value) {
    if (obj[key] === undefined) {
      try {
        obj[key] = value;
      } catch (_err) {
        // Property is read-only — leave whatever native value exists.
      }
    }
  }

  // --- process.features ------------------------------------------------------
  const features = ensureObject(proc, 'features');
  if (features) {
    defineDefault(features, 'inspector', false);
    defineDefault(features, 'quic', false);
    defineDefault(features, 'debug', false);
    defineDefault(features, 'openssl_is_boringssl', false);
    defineDefault(features, 'tls', false);
    defineDefault(features, 'cached_builtins', false);
    defineDefault(features, 'require_module', false);
    defineDefault(features, 'typescript', false);
  }

  // --- process.config --------------------------------------------------------
  const config = ensureObject(proc, 'config');
  if (config) {
    const variables = ensureObject(config, 'variables');
    if (variables) {
      // i18n / crypto are off until Cork's native bindings land.
      defineDefault(variables, 'v8_enable_i18n_support', 0);
      defineDefault(variables, 'openssl_is_boringssl', 0);
      defineDefault(variables, 'node_use_openssl', 0);
      defineDefault(variables, 'node_shared_openssl', 0);
      defineDefault(variables, 'node_shared', 0);
      defineDefault(variables, 'shlib_suffix', '.so');
      defineDefault(variables, 'single_executable_application', 0);
      defineDefault(variables, 'want_separate_host_toolset', 0);
      // Sanitizer flags: 1 when built with that sanitizer, 0 otherwise.
      defineDefault(variables, 'asan', 0);
      defineDefault(variables, 'ubsan', 0);
    }
    if (config.target_defaults === undefined) {
      try {
        config.target_defaults = { default_configuration: 'Release' };
      } catch (_err) { /* ignore */ }
    }
  }

  // --- process.versions ------------------------------------------------------
  // hasCrypto() derives from process.versions.openssl; leave it absent until
  // OpenSSL is wired up so crypto tests skip cleanly instead of erroring.
  const versions = ensureObject(proc, 'versions');
  if (versions) {
    defineDefault(versions, 'sqlite', undefined);
  }
})();
