'use strict';

const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE, ERR_UNKNOWN_BUILTIN_MODULE },
} = require('internal/errors');
const {
  validateBoolean,
  validateObject,
  validateString,
  validateStringArray,
} = require('internal/validators');

const path = require('path');
const { fileURLToPath } = require('url');

let _wrapDefault = [
  '(function (exports, require, module, __filename, __dirname) { ',
  '\n});',
];

function Module(id = '', parent = null) {
  this.id = id;
  this.path = id ? path.dirname(id) : '';
  this.exports = {};
  this.parent = parent;
  this.filename = null;
  this.loaded = false;
  this.children = [];
  this.paths = [];
  if (parent && Array.isArray(parent.children)) {
    parent.children.push(this);
  }
}

Module.Module = Module;
Module.wrapper = _wrapDefault.slice();
Module.wrap = function wrap(script) {
  return `${Module.wrapper[0]}${script}${Module.wrapper[1]}`;
};

let builtinIds = null;
let builtinSet = null;
function getBuiltinIds() {
  if (builtinIds === null) {
    const raw = globalThis.__corkBuiltinIds ? globalThis.__corkBuiltinIds() : [];
    const set = new Set();
    for (const id of raw) {
      if (id === 'test' || id === 'test/reporters' || id.startsWith('internal/')) continue;
      set.add(id);
    }
    builtinIds = Array.from(set).sort();
    Object.freeze(builtinIds);
    builtinSet = set;
  }
  return builtinIds;
}
Object.defineProperty(Module, 'builtinModules', {
  get: getBuiltinIds,
  enumerable: true,
  configurable: true,
});

Module.isBuiltin = function isBuiltin(id) {
  if (typeof id !== 'string' || id.length === 0) return false;
  getBuiltinIds();
  if (id.startsWith('node:')) {
    const stripped = id.slice(5);
    if (stripped === 'test' || stripped === 'test/reporters') return true;
    return !stripped.startsWith('internal/') && builtinSet.has(stripped);
  }
  if (id.startsWith('internal/')) return false;
  return builtinSet.has(id);
};

const nmChars = [115, 101, 108, 117, 100, 111, 109, 95, 101, 100, 111, 110]; // 'seludom_edon'
Module._nodeModulePaths = function _nodeModulePaths(from) {
  validateString(from, 'from');
  from = path.resolve(from);
  if (from === '/') return ['/node_modules'];
  const paths = [];
  for (let i = from.length - 1, p = 0, last = from.length; i >= 0; --i) {
    const code = from.charCodeAt(i);
    if (code === 47) {
      if (p !== nmChars.length) paths.push(`${from.slice(0, last)}/node_modules`);
      last = i;
      p = 0;
    } else if (p !== -1) {
      if (nmChars[p] === code) ++p;
      else p = -1;
    }
  }
  paths.push('/node_modules');
  return paths;
};

let modulePaths = [];
Module.globalPaths = modulePaths;
Module._initPaths = function _initPaths() {
  const nodePath = process.env.NODE_PATH;
  const paths = [];
  const homeDir = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
  if (homeDir) {
    paths.unshift(path.resolve(homeDir, '.node_libraries'));
    paths.unshift(path.resolve(homeDir, '.node_modules'));
  }
  if (process.execPath) {
    const prefixDir = path.resolve(process.execPath, '..', '..');
    paths.push(path.join(prefixDir, 'lib', 'node'));
  }
  if (nodePath) {
    for (const p of nodePath.split(path.delimiter)) {
      if (p) paths.unshift(p);
    }
  }
  modulePaths = paths;
  Module.globalPaths = modulePaths;
};
Module._initPaths();

Module._resolveLookupPaths = function _resolveLookupPaths(request, parent) {
  validateString(request, 'request');
  if (Module.isBuiltin(request)) return null;
  const isRel = request.length > 0 && request.charCodeAt(0) === 46 &&
    (request.length === 1 || request.charCodeAt(1) === 47 ||
     (request.charCodeAt(1) === 46 && (request.length === 2 || request.charCodeAt(2) === 47)));
  if (isRel) {
    if (parent && typeof parent.filename === 'string' && parent.filename) {
      return [path.dirname(parent.filename)];
    }
    return ['.'];
  }
  const parentPaths = parent && Array.isArray(parent.paths) ? parent.paths : [];
  const paths = parentPaths.concat(modulePaths);
  return paths.length > 0 ? paths : null;
};

Module._resolveFilename = function _resolveFilename(request, parent, isMain, options) {
  validateString(request, 'request');
  if (options !== undefined && options !== null) {
    validateObject(options, 'options');
    if (options.paths !== undefined) {
      if (!Array.isArray(options.paths)) {
        throw new ERR_INVALID_ARG_VALUE('options.paths', options.paths);
      }
      for (let i = 0; i < options.paths.length; i++) {
        validateString(options.paths[i], `options.paths[${i}]`);
      }
    }
  }
  if (request.startsWith('node:') && !Module.isBuiltin(request)) {
    throw new ERR_UNKNOWN_BUILTIN_MODULE(request);
  }
  let parentFilename = '';
  if (parent && typeof parent.filename === 'string' && parent.filename) {
    parentFilename = parent.filename;
  } else if (typeof parent === 'string') {
    parentFilename = parent;
  } else {
    parentFilename = `${process.cwd()}/`;
  }
  if (request.endsWith('/') === false && !request.endsWith('/.') && !request.endsWith('/..') && request !== '.' && request !== '..' && (request.startsWith('/') || request.startsWith('./') || request.startsWith('../'))) {
    const fs = require('fs');
    const resolved = path.resolve(path.dirname(parentFilename), request);
    try {
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch {}
    for (const ext of Object.keys(Module._extensions)) {
      try {
        if (fs.statSync(resolved + ext).isFile()) return resolved + ext;
      } catch {}
    }
    try {
      if (fs.statSync(resolved).isDirectory() && !fs.existsSync(path.join(resolved, 'package.json'))) {
        for (const ext of Object.keys(Module._extensions)) {
          const idx = path.join(resolved, 'index' + ext);
          try {
            if (fs.statSync(idx).isFile()) return idx;
          } catch {}
        }
      }
    } catch {}
  }
  if (options && Array.isArray(options.paths)) {
    const fs = require('fs');
    const isRel = request === '.' || request === '..' ||
      request.startsWith('./') || request.startsWith('../') || request.startsWith('/');
    if (Module.isBuiltin(request)) {
      return request.startsWith('node:') ? request.slice(5) : request;
    }
    const probeFile = (p) => {
      try { if (fs.statSync(p).isFile()) return p; } catch {}
      for (const ext of Object.keys(Module._extensions)) {
        try { if (fs.statSync(p + ext).isFile()) return p + ext; } catch {}
      }
      return null;
    };
    const probeDir = (d) => {
      try {
        if (fs.statSync(d).isDirectory()) {
          const pjPath = path.join(d, 'package.json');
          if (fs.existsSync(pjPath)) {
            const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
            if (typeof pj.main === 'string') {
              const m = probeFile(path.resolve(d, pj.main)) || probeDir(path.resolve(d, pj.main));
              if (m) return m;
            }
          }
          for (const ext of Object.keys(Module._extensions)) {
            const idx = path.join(d, 'index' + ext);
            try { if (fs.statSync(idx).isFile()) return idx; } catch {}
          }
        }
      } catch {}
      return null;
    };
    for (const p of options.paths) {
      const baseDir = path.resolve(p);
      if (isRel) {
        const target = path.resolve(baseDir, request);
        const found = (request.endsWith('/') || request === '.' || request === '..')
          ? probeDir(target)
          : (probeFile(target) || probeDir(target));
        if (found) return found;
      } else {
        let d = baseDir;
        while (path.basename(d) === 'node_modules') d = path.dirname(d);
        try {
          return globalThis.__corkResolveFilename(request, d.endsWith('/') ? d : d + '/');
        } catch {}
      }
    }
    const err = new Error(`Cannot find module '${request}'`);
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  }
  return globalThis.__corkResolveFilename(request, parentFilename);
};

const moduleCache = Object.create(null);
Module._cache = moduleCache;
Module._pathCache = Object.create(null);
Module._debug = function () {};

const cjsWrapDefault0 = _wrapDefault[0];
const cjsWrapDefault1 = _wrapDefault[1];
function wrapCjsIfModified(script) {
  if (Module.wrapper[0] !== cjsWrapDefault0 || Module.wrapper[1] !== cjsWrapDefault1) {
    return Module.wrap(script);
  }
  return `(function (exports, require, module, __filename, __dirname) { ${script}\n})`;
}

function stripBOM(content) {
  if (content.charCodeAt(0) === 0xFEFF) return content.slice(1);
  return content;
}

Module._extensions = Object.create(null);
Module._extensions['.js'] = function(module, filename) {
  const fs = require('fs');
  module._compile(stripBOM(fs.readFileSync(filename, 'utf8')), filename);
};
Module._extensions['.json'] = function(module, filename) {
  const fs = require('fs');
  const content = stripBOM(fs.readFileSync(filename, 'utf8'));
  try {
    module.exports = JSON.parse(content);
  } catch (err) {
    err.message = `${filename}: ${err.message}`;
    throw err;
  }
};
Module._extensions['.node'] = function(module, filename) {
  return process.dlopen(module, path.toNamespacedPath(filename));
};

Module._stat = function _stat(filename) {
  const fs = require('fs');
  try {
    const st = fs.statSync(filename);
    return st.isDirectory() ? 1 : 0;
  } catch (err) {
    return typeof err.errno === 'number' ? err.errno : -2;
  }
};

let sourceMapsOpts = { enabled: false, generatedCode: false, nodeModules: false };
Module.setSourceMapsSupport = function setSourceMapsSupport(enabled, options = {}) {
  validateBoolean(enabled, 'enabled');
  if (options !== undefined) validateObject(options, 'options');
  const opts = options || {};
  if (opts.nodeModules !== undefined) validateBoolean(opts.nodeModules, 'options.nodeModules');
  if (opts.generatedCode !== undefined) validateBoolean(opts.generatedCode, 'options.generatedCode');
  sourceMapsOpts = {
    enabled,
    generatedCode: opts.generatedCode ?? sourceMapsOpts.generatedCode,
    nodeModules: opts.nodeModules ?? sourceMapsOpts.nodeModules,
  };
  if (typeof process.setSourceMapsEnabled === 'function') {
    process.setSourceMapsEnabled(enabled);
  }
};
Module.getSourceMapsEnabled = function getSourceMapsEnabled() {
  return !!(process.getSourceMapsSupport ? process.getSourceMapsSupport().enabled : sourceMapsOpts.enabled);
};

Module._load = function _load(request, parent, isMain) {
  if (request.startsWith('node:') && !Module.isBuiltin(request)) {
    throw new ERR_UNKNOWN_BUILTIN_MODULE(request);
  }
  if (!request.startsWith('node:') && Module.isBuiltin(request) && Object.prototype.hasOwnProperty.call(moduleCache, request)) {
    return moduleCache[request].exports;
  }
  const hasPatchedExt = Module._extensions['.js'] !== _origExtJs ||
    Module._extensions['.json'] !== _origExtJson ||
    Module._extensions['.node'] !== _origExtNode ||
    Object.keys(Module._extensions).some((e) => e !== '.js' && e !== '.json' && e !== '.node');
  if (hasPatchedExt && !Module.isBuiltin(request)) {
    let resolved = null;
    try {
      resolved = Module._resolveFilename(request, parent, isMain);
    } catch {}
    if (resolved) {
      const base = path.basename(resolved);
      let matchedExt = null;
      let idx = -1;
      let startIdx = 0;
      while ((idx = base.indexOf('.', startIdx)) !== -1) {
        startIdx = idx + 1;
        if (idx === 0) continue;
        const candidate = base.slice(idx);
        if (Object.prototype.hasOwnProperty.call(Module._extensions, candidate)) {
          matchedExt = candidate;
          break;
        }
      }
      const isCustomExt = matchedExt && (
        (matchedExt !== '.js' && matchedExt !== '.json' && matchedExt !== '.node') ||
        (matchedExt === '.js' && Module._extensions['.js'] !== _origExtJs) ||
        (matchedExt === '.json' && Module._extensions['.json'] !== _origExtJson) ||
        (matchedExt === '.node' && Module._extensions['.node'] !== _origExtNode)
      );
      if (isCustomExt) {
        if (Object.prototype.hasOwnProperty.call(moduleCache, resolved)) {
          return moduleCache[resolved].exports;
        }
        const mod = new Module(resolved, parent);
        mod.filename = resolved;
        mod.paths = Module._nodeModulePaths(path.dirname(resolved));
        moduleCache[resolved] = mod;
        try {
          Module._extensions[matchedExt](mod, resolved);
          mod.loaded = true;
        } catch (err) {
          delete moduleCache[resolved];
          throw err;
        }
        return mod.exports;
      }
    }
  }
  const parentFilename = parent && typeof parent.filename === 'string' && parent.filename
    ? parent.filename
    : (typeof parent === 'string' ? parent : `${process.cwd()}/`);
  return globalThis.__corkRequire(request, parentFilename, !!isMain);
};

Module.prototype._compile = function _compile(content, filename) {
  const vm = require('vm');
  const dirname = path.dirname(filename);
  const baseReq = Module.createRequire(filename);
  const self = this;
  const req = function require(id) {
    return self.require(id);
  };
  req.resolve = baseReq.resolve;
  req.main = baseReq.main;
  req.extensions = Module._extensions;
  req.cache = moduleCache;
  const wrapper = wrapCjsIfModified(content);
  const compiledWrapper = vm.runInThisContext(wrapper, {
    filename,
    lineOffset: 0,
    displayErrors: true,
  });
  return compiledWrapper.call(this.exports, this.exports, req, this, filename, dirname);
};

Module.prototype.require = function require(id) {
  validateString(id, 'id');
  if (id === '') {
    throw new ERR_INVALID_ARG_VALUE('id', id, 'must be a non-empty string');
  }
  return Module._load(id, this, false);
};

Module.createRequire = function createRequire(filename) {
  let filenameStr;
  if (typeof filename === 'string') {
    if (filename.startsWith('file://')) {
      filenameStr = fileURLToPath(filename);
    } else if (path.isAbsolute(filename)) {
      filenameStr = filename;
    } else {
      throw new ERR_INVALID_ARG_VALUE(
        'filename',
        filename,
        'must be a file URL object, file URL string, or absolute path string',
      );
    }
  } else if (filename && typeof filename === 'object' && typeof filename.href === 'string') {
    filenameStr = fileURLToPath(filename);
  } else {
    throw new ERR_INVALID_ARG_VALUE(
      'filename',
      filename,
      'must be a file URL object, file URL string, or absolute path string',
    );
  }
  const parentMod = new Module(filenameStr);
  parentMod.filename = filenameStr;
  parentMod.paths = Module._nodeModulePaths(path.dirname(filenameStr));
  const req = function require(id) {
    validateString(id, 'id');
    if (id === '') throw new ERR_INVALID_ARG_VALUE('id', id, 'must be a non-empty string');
    return Module._load(id, parentMod, false);
  };
  req.resolve = function resolve(id, options) {
    validateString(id, 'id');
    return Module._resolveFilename(id, parentMod, false, options);
  };
  req.resolve.paths = function paths(id) {
    validateString(id, 'id');
    return Module._resolveLookupPaths(id, parentMod);
  };
  Object.defineProperty(req, 'main', {
    get() { return process.mainModule; },
    enumerable: true,
    configurable: true,
  });
  req.extensions = Module._extensions;
  req.cache = moduleCache;
  return req;
};
Module.createRequireFromPath = function createRequireFromPath(filename) {
  return Module.createRequire(filename);
};

Module._preloadModules = function _preloadModules(requests) {
  validateStringArray(requests, 'requests');
  for (const request of requests) Module._load(request, Module._main, false);
};

Module.runMain = function runMain(main = process.argv[1]) {
  return globalThis.__corkRunMain(main);
};

Module.syncBuiltinESMExports = function syncBuiltinESMExports() {};

Module._main = new Module('.');
Module._main.filename = process.argv[1] || '';
Module._main.loaded = false;
if (Module._main.filename) moduleCache[Module._main.filename] = Module._main;

if (typeof globalThis.__corkSetModuleHooks === 'function') {
  globalThis.__corkSetModuleHooks(
    moduleCache,
    wrapCjsIfModified,
    (main) => Module.runMain(main),
  );
}


Module.registerHooks = function registerHooks(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    const err = new TypeError('The "options" argument must be of type object.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  return { deregister() {} };
};


Module.register = function register(specifier, parentURL, options) {
  if (typeof specifier !== 'string' && !(specifier instanceof URL)) {
    const err = new TypeError('The "specifier" argument must be of type string or an instance of URL.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
};

module.exports = Module;

const _origExtJs = Module._extensions['.js'];
const _origExtJson = Module._extensions['.json'];
const _origExtNode = Module._extensions['.node'];
const _origModuleLoad = Module._load;
Module._hasCustomHooks = function _hasCustomHooks() {
  return Module._load !== _origModuleLoad ||
    Module._extensions['.js'] !== _origExtJs ||
    Module._extensions['.json'] !== _origExtJson ||
    Module._extensions['.node'] !== _origExtNode ||
    Object.keys(Module._extensions).length > 3;
};
globalThis[Symbol.for('cork.Module')] = Module;
Object.defineProperty(globalThis, '__corkModuleExts', {
  value: Module._extensions, writable: true, configurable: true, enumerable: false,
});
Object.defineProperty(globalThis, '__corkModuleLoad', {
  value: Module._load, writable: true, configurable: true, enumerable: false,
});
