'use strict';
// Cork shim for Node's internal/bootstrap/realm — provides BuiltinModule,
// used by inspect.js to test whether a require'd id names a core module.

const builtinIds = new Set([
  'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process',
  'cluster', 'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel',
  'dns', 'domain', 'events', 'fs', 'fs/promises', 'http', 'http2', 'https',
  'inspector', 'internal', 'module', 'net', 'os', 'path', 'path/posix',
  'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring',
  'readline', 'repl', 'stream', 'stream/consumers', 'stream/iter', 'stream/promises',
  'stream/web', 'string_decoder', 'string_decoder', 'sys', 'test',
  'test/reporters', 'timers', 'timers/promises', 'tls', 'trace_events',
  'tty', 'url', 'util', 'util/types', 'v8', 'vm', 'wasi', 'worker_threads',
  'zlib', 'zlib/iter', 'node:test', 'node:assert',
]);

// Mirrors Node's BuiltinModule.exists(id) — true when `id` names a built-in.
class BuiltinModule {
  static exists(id) {
    return builtinIds.has(id);
  }
  static get(id) {
    return builtinIds.has(id) ? id : undefined;
  }
}

module.exports = { BuiltinModule };
