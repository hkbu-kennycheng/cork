'use strict';

// Cork module module — Node-compatible `module` builtin.
//
// This file provides the user-facing Module API (Module constructor,
// Module._load / _compile / _resolveFilename / _nodeModulePaths,
// require.cache, require.resolve, Module.builtinModules, Module.createRequire,
// Module.isBuiltin, Module.wrap, Module.runMain).
//
// The heavy lifting (resolution, file I/O, caching with Node's
// cache-before-eval circular-require semantics, wrapper evaluation) lives in
// the C++ CjsLoader (src/loader/cjs_loader.*). The C++ bootstrap exposes these
// primitives on globalThis before this module is instantiated:
//
//   __corkRequire(request, parentFilename, isMain)   -> module.exports
//   __corkResolveFilename(request, parentFilename)   -> absolute path
//   __corkResolvePaths(request, paths[])             -> absolute path
//   __corkBuiltinIds()                               -> string[] (public ids)
//   __corkIsBuiltin(request)                          -> boolean
//   __corkBuiltinExports(id)                          -> exports of a builtin
//
// lib/module.js wraps them so `require('module')` (and Node test code that
// pokes at Module internals) behaves like Node's.

const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_UNKNOWN_BUILTIN_MODULE,
  },
} = require('internal/errors');
const {
  validateString,
  validateStringArray,
  validateOneOf,
} = require('internal/validators');

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

function Module(id = '', parent = null) {
  this.id = id;
  this.path = '';
  if (id) {
    const path = require('path');
    this.path = path.dirname(id);
  }
  this.exports = {};
  this.filename = null;
  this.loaded = false;
  this.children = [];
  this.paths = [];
  if (parent) parent.children.push(this);
}

// Module.builtinModules — public built-in ids, sorted (Node behavior).
let builtinIds = null;
function getBuiltinIds() {
  if (builtinIds === null) {
    builtinIds = globalThis.__corkBuiltinIds
      ? globalThis.__corkBuiltinIds()
      : [];
    builtinIds.sort();
    Object.freeze(builtinIds);
  }
  return builtinIds;
}
Object.defineProperty(Module, 'builtinModules', {
  get: getBuiltinIds,
  enumerable: true,
  configurable: true,
});

// Module.isBuiltin(id) — accepts 'fs', 'node:fs', 'fs/promises'.
Module.isBuiltin = function isBuiltin(id) {
  validateString(id, 'id');
  return !!(globalThis.__corkIsBuiltin && globalThis.__corkIsBuiltin(id));
};

// Module.wrap — Node's classic CJS wrapper.
Module.wrap = function wrap(script) {
  return `(function (exports, require, module, __filename, __dirname) { ${script}\n})`;
};

// Module._nodeModulePaths — the node_modules search path for `from`.
Module._nodeModulePaths = function _nodeModulePaths(from) {
  validateString(from, 'from');
  const path = require('path');
  if (from.length === 0) return [];

  const paths = [];
  const isPosix = path.sep === '/';
  const isWin32 = path.sep === '\\';

  // Normalize to a POSIX-style absolute path for the walk.
  let normalized = path.resolve(from);
  const segments = normalized.split(isWin32 ? /[\\/]+/ : '/').filter((s) => s.length > 0);

  for (let i = segments.length; i >= 0; i--) {
    const base = segments.slice(0, i).join(isWin32 ? '\\' : '/');
    const joined = base ? `${base}${isWin32 ? '\\' : '/'}node_modules`
                        : `node_modules`;
    if (joined.endsWith('/node_modules') || joined.endsWith('\\node_modules') ||
        joined === 'node_modules') {
      paths.push(joined);
    }
  }
  return paths;
};

// Module._resolveFilename — require.resolve resolution semantics.
Module._resolveFilename = function _resolveFilename(request, parent, isMain, options) {
  validateString(request, 'request');
  if (options && options.paths) {
    validateStringArray(options.paths, 'options.paths');
    return globalThis.__corkResolvePaths(request, options.paths);
  }
  const parentFilename = parent && parent.filename
    ? parent.filename
    : (typeof parent === 'string' ? parent : process.cwd());
  return globalThis.__corkResolveFilename(request, parentFilename);
};

// Module._load — the entry point of require(). Delegates to the C++ core,
// which owns resolution + the require.cache (cache inserted before evaluation
// so circular requires observe partially-initialized exports).
const moduleCache = Object.create(null);

Module._load = function _load(request, parent, isMain) {
  const exports = globalThis.__corkRequire(request,
    parent && parent.filename ? parent.filename : process.cwd(),
    !!isMain);
  // Mirror the record into the JS-visible cache (module.exports identity is
  // kept in sync by the native side).
  const filename = globalThis.__corkResolveFilename(request,
    parent && parent.filename ? parent.filename : process.cwd());
  const mod = new Module(filename, parent);
  mod.filename = filename;
  mod.loaded = true;
  mod.exports = exports;
  moduleCache[filename] = mod;
  return exports;
};

// Module._compile — evaluates `content` with the classic CJS wrapper.
// The C++ layer performs the actual evaluation (script compilation with
// sourceURL = filename and the wrapper parameters bound).
Module._compile = function _compile(content, filename) {
  validateString(content, 'content');
  validateString(filename, 'filename');
  const module = this;
  return globalThis.__corkCompileWrapper
    ? globalThis.__corkCompileWrapper(Module.wrap(content), filename, module)
    : (0, eval)(Module.wrap(content));
};

// Module._cache — the require.cache object (keyed by resolved filename).
Object.defineProperty(Module, '_cache', {
  get() { return moduleCache; },
  enumerable: true,
  configurable: true,
});
Module._cache = moduleCache;

// Module.builtinModules is defined above; Module._pathCache mirrors Node's
// realpath cache (stub — Cork's resolver caches package.json configs).
Module._pathCache = Object.create(null);

// Module._debug / _pathCache shims used by some tests.
Module._debug = function () {};

// Module.createRequire / createRequireFromPath.
Module.createRequire = function createRequire(filename) {
  let filenameStr;
  if (typeof filename === 'string') {
    filenameStr = filename;
  } else if (filename && typeof filename === 'object' &&
             typeof filename.href === 'string') {
    const { fileURLToPath } = require('url');
    filenameStr = fileURLToPath(filename.href);
  } else {
    throw new ERR_INVALID_ARG_TYPE('filename',
      ['string', 'URL', 'Module'], filename);
  }
  const path = require('path');
  const dirname = path.dirname(filenameStr);

  const req = function require(id) {
    return Module._load(id, { filename: filenameStr }, false);
  };
  req.resolve = function resolve(request, resolveOptions) {
    if (resolveOptions && resolveOptions.paths) {
      return globalThis.__corkResolvePaths(request, resolveOptions.paths);
    }
    return globalThis.__corkResolveFilename(request, filenameStr);
  };
  req.cache = moduleCache;
  req.extensions = Module._extensions;
  req.main = Module._main;
  req.modules = Module._cache;
  return req;
};
Module.createRequireFromPath = function createRequireFromPath(filename) {
  return Module.createRequire(filename);
};

// Module._extensions: the loaders keyed by file extension. Node's CJS loader
// uses { '.js': fn, '.json': fn, '.node': fn }; in Cork the C++ loader handles
// file reading + wrapping, so these entries exist for compatibility and allow
// user code (e.g. require.extensions['.js'] hooks) to observe them.
Module._extensions = Object.create(null);
Module._extensions['.js'] = function (module, filename) {
  const fs = require('fs');
  const content = fs.readFileSync(filename, 'utf8');
  module._compile(stripBOM(content), filename);
};
Module._extensions['.json'] = function (module, filename) {
  const fs = require('fs');
  let content = fs.readFileSync(filename, 'utf8');
  content = stripBOM(content);
  try {
    module.exports = JSON.parse(stripBOM(content));
  } catch (err) {
    err.message = `${filename}: ${err.message}`;
    throw err;
  }
};
Module._extensions['.node'] = function (module, filename) {
  throw new ERR_UNKNOWN_BUILTIN_MODULE(filename);
};

function stripBOM(str) {
  if (str.charCodeAt(0) === 0xFEFF) return str.slice(1);
  return str;
}

// Module._preloadModules — stub (no CLI flag support yet), keeps the API
// surface.
Module._preloadModules = function (requests) {
  validateStringArray(requests, 'requests');
  for (const request of requests) Module._load(request, Module._main, false);
};

// Module.syncBuiltinESMExports — Node syncs builtin ESM/CJS exports. Cork's
// builtins are CJS-source based and the ESM loader synthesizes ESM views
// on demand, so this is a no-op kept for API compatibility.
Module.syncBuiltinESMExports = function syncBuiltinESMExports() {};

// Module._main / Module.globalPaths (read by test/common).
const path = require('path');
Module.globalPaths = [path.join(process.execPath, '..', 'lib', 'node_modules')];

// Module.runMain — entry-point execution used by the bootstrap.
Module.runMain = function runMain() {
  const mainPath = process.argv[1];
  if (mainPath === undefined) {
    throw new ERR_INVALID_ARG_VALUE('argv[1]', mainPath,
      'must be a path to the main module');
  }
  Module._load(mainPath, Module._main, true);
};

// The main module record (populated by the bootstrap for `cork main.js`).
Module._main = new Module('.');
Module._main.filename = process.argv[1] || '';
Module._main.loaded = false;
if (Module._main.filename) Module._cache[Module._main.filename] = Module._main;

module.exports = Module;
