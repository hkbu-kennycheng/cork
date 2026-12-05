'use strict';

// Cork vm module — Node-compatible `vm` (port of Node's lib/vm.js semantics
// over internalBinding('vm'), which creates real JSC realms).
//
// Node's vm module is built on the `contextify` binding (v8::Context); Cork
// uses JSC realms (JSC::JSGlobalObject). The surface implemented here is the
// minimum viable set the vendored test-suite exercises: createContext,
// isContext, Script (runInContext/runInNewContext/runInThisContext),
// compileFunction, runInContext, runInNewContext, runInThisContext.
//
// A "context" is a JS-side sandbox object mapped to a native realm id. Node
// contextifies the sandbox object itself; JSC realms are separate globals, so
// the sandbox's own enumerable properties are (re-)synced into the realm
// global before every run (Node's contextify keeps them live by reference).

const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
  },
} = require('internal/errors');
const {
  validateBoolean,
  validateInt32,
  validateInteger,
  validateObject,
  validateString,
  validateStringArray,
} = require('internal/validators');

const binding = internalBinding('vm');

const path = require('path');
const { pathToFileURL } = require('url');

const kEmptyObject = Object.freeze(Object.create(null));
const kVmContextId = Symbol('vm.contextId');
const USE_MAIN_CONTEXT_DEFAULT_LOADER = Symbol('vm_dynamic_import_main_context_default');
const DONT_CONTEXTIFY = Symbol('vm_context_no_contextify');

let warnedMainContextDefaultLoader = false;
function emitMainContextLoaderWarning() {
  if (!warnedMainContextDefaultLoader) {
    warnedMainContextDefaultLoader = true;
    process.emitWarning(
      'vm.USE_MAIN_CONTEXT_DEFAULT_LOADER is an experimental feature and might change at any time',
      'ExperimentalWarning');
  }
}

function validateImportModuleDynamically(val) {
  if (val === undefined) return false;
  if (val === USE_MAIN_CONTEXT_DEFAULT_LOADER) {
    emitMainContextLoaderWarning();
    return true;
  }
  if (typeof val === 'function') return false;
  throw new ERR_INVALID_ARG_TYPE(
    'options.importModuleDynamically',
    ['function', 'vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER'],
    val);
}

function resolveVmOrigin(filename, useMainLoader) {
  if (!useMainLoader) return filename;
  if (typeof filename === 'string' && filename.startsWith('file://')) {
    return filename;
  }
  if (typeof filename === 'string' && path.isAbsolute(filename)) {
    return pathToFileURL(filename).href;
  }
  return pathToFileURL(path.join(process.cwd(), 'evalmachine.<anonymous>')).href;
}

function contextIdOf(obj) {
  const id = obj[kVmContextId];
  return typeof id === 'number' ? id : 0;
}

function validateContext(contextifiedObject, contextName) {
  const id = contextifiedObject === null || typeof contextifiedObject !== 'object'
    ? 0
    : contextIdOf(contextifiedObject);
  if (id === 0) {
    throw new ERR_INVALID_ARG_TYPE(
      contextName, 'vm.Context', contextifiedObject);
  }
  return id;
}

function createContext(contextObject = {}, options = kEmptyObject) {
  validateObject(contextObject, 'contextObject', {
    allowFunction: true,
    nullable: false,
  });
  validateObject(options, 'options');
  if (options.codeGeneration !== undefined) {
    validateObject(options.codeGeneration, 'options.codeGeneration');
  }
  if (options.name !== undefined) {
    validateString(options.name, 'options.name');
  }

  const sandbox = contextObject;
  if (sandbox === globalThis) {
    throw new ERR_INVALID_ARG_VALUE('contextObject', sandbox,
      'must not be the global object');
  }
  if (contextIdOf(sandbox) !== 0) {
    throw new ERR_INVALID_ARG_VALUE('contextObject', sandbox,
      'is already contextified');
  }

  const useMainLoader = validateImportModuleDynamically(options.importModuleDynamically);
  const id = binding.createContext(sandbox, useMainLoader);
  Object.defineProperty(sandbox, kVmContextId, {
    value: id, enumerable: false, writable: false, configurable: false,
  });
  return sandbox;
}

function isContext(contextObject) {
  validateObject(contextObject, 'contextObject', {
    allowFunction: true,
    nullable: false,
  });
  // Native realms (worker threads) are JSC globals; sandbox objects are
  // tracked by the kVmContextId marker.
  return binding.isContext(contextObject) || contextIdOf(contextObject) !== 0;
}

// Copy the sandbox own enumerable properties into the realm global before
// each run (Node contextify keeps them live by reference).
function syncIntoRealm(sandbox, id) {
  for (const key of Object.keys(sandbox)) {
    binding.setGlobal(id, key, sandbox[key]);
  }
}

// Copy user-defined globals the script created/modified in the realm back
// onto the sandbox object (Node's contextify: sandbox === realm global, so
// `vm.runInNewContext('x = 1', sandbox)` leaves sandbox.x === 1). Built-in
// realm globals are non-enumerable and excluded.
function syncOutFromRealm(sandbox, id) {
  const out = binding.getGlobals(id);
  for (const key of Object.keys(out)) {
    sandbox[key] = out[key];
  }
}

function runCodeInContext(code, sandbox, contextId, filename) {
  const [ok, value, thrown] = binding.runInContext(`${code}`, contextId, filename);
  // Copy back on both paths: Node keeps the sandbox live by reference, so
  // mutations made before a `throw` are visible on the sandbox too.
  if (sandbox !== null && typeof sandbox === 'object') {
    syncOutFromRealm(sandbox, contextId);
  }
  if (thrown) {
    // Rethrow by reference: the exception keeps its realm prototypes/identity
    // (Node's vm semantics — tests rely on `e instanceof RangeError`).
    throw value;
  }
  void ok;
  return value;
}

const kCode = Symbol('code');
const kFilename = Symbol('filename');
const kLineOffset = Symbol('lineOffset');
const kColumnOffset = Symbol('columnOffset');

class Script {
  constructor(code, options = kEmptyObject) {
    code = `${code}`;
    if (typeof options === 'string') {
      options = { filename: options };
    } else {
      validateObject(options, 'options');
    }

    const {
      filename = 'evalmachine.<anonymous>',
      lineOffset = 0,
      columnOffset = 0,
      importModuleDynamically,
    } = options;

    validateString(filename, 'options.filename');
    validateInteger(lineOffset, 'options.lineOffset');
    validateInteger(columnOffset, 'options.columnOffset');
    const useMainLoader = validateImportModuleDynamically(importModuleDynamically);

    this[kCode] = code;
    this[kFilename] = resolveVmOrigin(filename, useMainLoader);
    this[kLineOffset] = lineOffset;
    this[kColumnOffset] = columnOffset;
  }

  runInContext(contextifiedObject, options = kEmptyObject) {
    const contextId = validateContext(contextifiedObject, 'contextifiedObject');
    validateObject(options, 'options');
    const {
      displayErrors = true,
      breakOnSigint = true,
    } = options;
    validateBoolean(displayErrors, 'options.displayErrors');
    validateBoolean(breakOnSigint, 'options.breakOnSigint');

    syncIntoRealm(contextifiedObject, contextId);
    return runCodeInContext(this[kCode], contextifiedObject, contextId,
                            this[kFilename]);
  }

  runInNewContext(contextObject = {}, options = kEmptyObject) {
    validateObject(contextObject, 'contextObject', {
      allowFunction: true,
      nullable: true,
    });
    validateObject(options, 'options');
    const {
      displayErrors = true,
      breakOnSigint = true,
      name = 'Not Specified',
    } = options;
    validateBoolean(displayErrors, 'options.displayErrors');
    validateBoolean(breakOnSigint, 'options.breakOnSigint');
    if (name !== undefined) {
      validateString(name, 'options.name');
    }

    const context = createContext(contextObject ?? {}, { name });
    return runCodeInContext(this[kCode], context, contextIdOf(context),
                            this[kFilename]);
  }

  runInThisContext(options = kEmptyObject) {
    validateObject(options, 'options');
    const {
      displayErrors = true,
      breakOnSigint = true,
    } = options;
    validateBoolean(displayErrors, 'options.displayErrors');
    validateBoolean(breakOnSigint, 'options.breakOnSigint');

    const [ok, value, thrown] =
      binding.runInThisContext(`${this[kCode]}`, this[kFilename]);
    if (thrown) throw value;
    void ok; void displayErrors;
    return value;
  }

  createCachedData() {
    return new ArrayBuffer(0);
  }
}

function compileFunction(code, params = [], options = kEmptyObject) {
  validateString(code, 'code');
  validateStringArray(params, 'params');
  validateObject(options, 'options');
  const {
    parsingContext = null,
    filename = 'evalmachine.<anonymous>',
    lineOffset = 0,
    columnOffset = 0,
    importModuleDynamically,
  } = options;
  validateInt32(lineOffset, 'options.lineOffset');
  validateInt32(columnOffset, 'options.columnOffset');
  const useMainLoader = validateImportModuleDynamically(importModuleDynamically);
  if (parsingContext !== null) {
    validateObject(parsingContext, 'options.parsingContext', {
      allowFunction: false,
      nullable: true,
    });
    validateContext(parsingContext, 'options.parsingContext');
  }

  // Node's compileFunction binds `params` to contextifiedObject's own
  // properties. Bind them at compile time (Node semantics: the params array
  // is evaluated once against the sandbox).
  const names = params;
  const src = `(function anonymous(${names.join(', ')}) {${code}})`;
  const [ok, value, thrown] = binding.runInThisContext(src, resolveVmOrigin(filename, useMainLoader));
  if (thrown) throw value;
  void ok;
  return value;
}

function runInContext(code, contextifiedObject, options = kEmptyObject) {
  code = code === null ? 'null' : `${code}`;
  const id = validateContext(contextifiedObject, 'contextifiedObject');
  validateObject(options, 'options');
  const {
    filename = 'evalmachine.<anonymous>',
    displayErrors = true,
    breakOnSigint = true,
  } = options;
  validateString(filename, 'options.filename');
  validateBoolean(displayErrors, 'options.displayErrors');
  validateBoolean(breakOnSigint, 'options.breakOnSigint');

  syncIntoRealm(contextifiedObject, id);
  return runCodeInContext(code, contextifiedObject, id, filename);
}

function runInNewContext(code, contextObject = {}, options = kEmptyObject) {
  code = code === null ? 'null' : `${code}`;
  validateObject(contextObject, 'contextObject', {
    allowFunction: true,
    nullable: true,
  });
  validateObject(options, 'options');
  const {
    name = 'Not Specified',
    filename = 'evalmachine.<anonymous>',
    displayErrors = true,
    breakOnSigint = true,
  } = options;
  validateString(name, 'options.name');
  validateString(filename, 'options.filename');
  validateBoolean(displayErrors, 'options.displayErrors');
  validateBoolean(breakOnSigint, 'options.breakOnSigint');

  const context = createContext(contextObject ?? {}, { name });
  const ctxId = contextIdOf(context);
  const injectGc = typeof globalThis.gc === 'function' &&
    !Object.prototype.hasOwnProperty.call(context, 'gc');
  if (injectGc) binding.setGlobal(ctxId, 'gc', globalThis.gc);
  try {
    return runCodeInContext(code, context, ctxId, filename);
  } finally {
    if (injectGc && context && typeof context === 'object' &&
        Object.prototype.hasOwnProperty.call(context, 'gc') &&
        context.gc === globalThis.gc) {
      delete context.gc;
    }
  }
}

function runInThisContext(code, options = kEmptyObject) {
  code = code === null ? 'null' : `${code}`;
  if (typeof options === 'string') {
    options = { filename: options };
  }
  validateObject(options, 'options');
  const {
    filename = 'evalmachine.<anonymous>',
    displayErrors = true,
    breakOnSigint = true,
  } = options;
  validateString(filename, 'options.filename');
  validateBoolean(displayErrors, 'options.displayErrors');
  validateBoolean(breakOnSigint, 'options.breakOnSigint');

  const [ok, value, thrown] = binding.runInThisContext(code, filename);
  if (thrown) throw value;
  void ok;
  return value;
}

module.exports = {
  createContext,
  isContext,
  compileFunction,
  Script,
  runInContext,
  runInNewContext,
  runInThisContext,
  // Node exposes these constants; tests reference vm.constants.
  constants: {
    USE_MAIN_CONTEXT_DEFAULT_LOADER,
    DONT_CONTEXTIFY,
  },
};
