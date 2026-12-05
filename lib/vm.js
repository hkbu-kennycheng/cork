'use strict';

// Cork vm module — Node-compatible `vm` (port of Node's lib/vm.js semantics
// over internalBinding('vm'), which creates real JSC realms).

const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_OUT_OF_RANGE,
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

function validateTimeout(timeout) {
  if (timeout === undefined) return;
  validateInteger(timeout, 'options.timeout');
  if (timeout <= 0) {
    throw new ERR_OUT_OF_RANGE('options.timeout', 'a positive integer', timeout);
  }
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
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return 0;
  const id = obj[kVmContextId];
  return typeof id === 'number' ? id : 0;
}

function validateContext(contextifiedObject, contextName) {
  const id = contextIdOf(contextifiedObject);
  if (id === 0) {
    throw new ERR_INVALID_ARG_TYPE(
      contextName, 'vm.Context', contextifiedObject);
  }
  return id;
}

function createContext(contextObject = {}, options = kEmptyObject) {
  const isDontContextify = contextObject === DONT_CONTEXTIFY;
  if (!isDontContextify) {
    validateObject(contextObject, 'contextObject', {
      allowArray: true,
      allowFunction: true,
      nullable: false,
    });
  }
  validateObject(options, 'options');
  if (options.codeGeneration !== undefined) {
    validateObject(options.codeGeneration, 'options.codeGeneration');
    if (options.codeGeneration.strings !== undefined) {
      validateBoolean(options.codeGeneration.strings, 'options.codeGeneration.strings');
    }
    if (options.codeGeneration.wasm !== undefined) {
      validateBoolean(options.codeGeneration.wasm, 'options.codeGeneration.wasm');
    }
  }
  if (options.name !== undefined) {
    validateString(options.name, 'options.name');
  }
  if (options.origin !== undefined) {
    validateString(options.origin, 'options.origin');
  }

  const useMainLoader = validateImportModuleDynamically(options.importModuleDynamically);

  if (isDontContextify) {
    const id = binding.createContext({}, useMainLoader);
    const [ok, realmGlobal, thrown] = binding.runInContext('globalThis', id, 'evalmachine.<anonymous>');
    void ok;
    if (thrown) throw realmGlobal;
    Object.defineProperty(realmGlobal, kVmContextId, {
      value: id, enumerable: false, writable: false, configurable: false,
    });
    return realmGlobal;
  }

  const sandbox = contextObject;
  if (sandbox === globalThis) {
    throw new ERR_INVALID_ARG_VALUE('contextObject', sandbox,
      'must not be the global object');
  }
  if (contextIdOf(sandbox) !== 0) {
    return sandbox;
  }

  const id = binding.createContext(sandbox, useMainLoader);
  Object.defineProperty(sandbox, kVmContextId, {
    value: id, enumerable: false, writable: false, configurable: false,
  });
  return sandbox;
}

function isContext(contextObject) {
  validateObject(contextObject, 'contextObject', {
    allowArray: true,
    allowFunction: true,
    nullable: false,
  });
  return binding.isContext(contextObject) || contextIdOf(contextObject) !== 0;
}

function syncIntoRealm(sandbox, id) {
  for (const key of Object.keys(sandbox)) {
    binding.setGlobal(id, key, sandbox[key]);
  }
}

function syncOutFromRealm(sandbox, id) {
  const out = binding.getGlobals(id);
  for (const key of Object.keys(out)) {
    sandbox[key] = out[key];
  }
}

function runCodeInContext(code, sandbox, contextId, filename) {
  const [ok, value, thrown] = binding.runInContext(`${code}`, contextId, filename);
  if (sandbox !== null && (typeof sandbox === 'object' || typeof sandbox === 'function')) {
    syncOutFromRealm(sandbox, contextId);
  }
  if (thrown) {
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
    validateInt32(lineOffset, 'options.lineOffset');
    validateInt32(columnOffset, 'options.columnOffset');
    const useMainLoader = validateImportModuleDynamically(importModuleDynamically);

    this[kCode] = code;
    this[kFilename] = resolveVmOrigin(filename, useMainLoader);
    this[kLineOffset] = lineOffset;
    this[kColumnOffset] = columnOffset;
  }

  runInContext(contextifiedObject, options = kEmptyObject) {
    const contextId = validateContext(contextifiedObject, 'contextifiedObject');
    if (typeof options === 'string') {
      options = { filename: options };
    } else {
      validateObject(options, 'options');
    }
    const {
      displayErrors = true,
      breakOnSigint = false,
      timeout,
    } = options;
    validateBoolean(displayErrors, 'options.displayErrors');
    validateBoolean(breakOnSigint, 'options.breakOnSigint');
    validateTimeout(timeout);

    syncIntoRealm(contextifiedObject, contextId);
    return runCodeInContext(this[kCode], contextifiedObject, contextId,
                            this[kFilename]);
  }

  runInNewContext(contextObject = {}, options = kEmptyObject) {
    const isDontContextify = contextObject === DONT_CONTEXTIFY;
    if (!isDontContextify) {
      validateObject(contextObject, 'contextObject', {
        allowArray: true,
        allowFunction: true,
        nullable: true,
      });
    }
    if (typeof options === 'string') {
      options = { filename: options };
    } else {
      validateObject(options, 'options');
    }
    const {
      displayErrors = true,
      breakOnSigint = false,
      timeout,
      contextName = 'Not Specified',
    } = options;
    validateBoolean(displayErrors, 'options.displayErrors');
    validateBoolean(breakOnSigint, 'options.breakOnSigint');
    validateTimeout(timeout);
    if (contextName !== undefined) {
      validateString(contextName, 'options.contextName');
    }

    const context = createContext(isDontContextify ? DONT_CONTEXTIFY : (contextObject ?? {}), { name: contextName });
    return runCodeInContext(this[kCode], context, contextIdOf(context),
                            this[kFilename]);
  }

  runInThisContext(options = kEmptyObject) {
    if (typeof options === 'string') {
      options = { filename: options };
    } else {
      validateObject(options, 'options');
    }
    const {
      displayErrors = true,
      breakOnSigint = false,
      timeout,
    } = options;
    validateBoolean(displayErrors, 'options.displayErrors');
    validateBoolean(breakOnSigint, 'options.breakOnSigint');
    validateTimeout(timeout);

    const [ok, value, thrown] =
      binding.runInThisContext(`${this[kCode]}`, this[kFilename]);
    if (thrown) throw value;
    void ok; void displayErrors;
    return value;
  }

  createCachedData() {
    return Buffer.alloc(0);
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
  validateString(filename, 'options.filename');
  validateInt32(lineOffset, 'options.lineOffset');
  validateInt32(columnOffset, 'options.columnOffset');
  const useMainLoader = validateImportModuleDynamically(importModuleDynamically);
  if (parsingContext !== null) {
    validateObject(parsingContext, 'options.parsingContext', {
      allowArray: true,
      allowFunction: true,
      nullable: true,
    });
    validateContext(parsingContext, 'options.parsingContext');
  }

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
  if (typeof options === 'string') {
    options = { filename: options };
  } else {
    validateObject(options, 'options');
  }
  const {
    filename = 'evalmachine.<anonymous>',
    lineOffset = 0,
    columnOffset = 0,
    displayErrors = true,
    breakOnSigint = false,
    timeout,
  } = options;
  validateString(filename, 'options.filename');
  validateInt32(lineOffset, 'options.lineOffset');
  validateInt32(columnOffset, 'options.columnOffset');
  validateBoolean(displayErrors, 'options.displayErrors');
  validateBoolean(breakOnSigint, 'options.breakOnSigint');
  validateTimeout(timeout);

  syncIntoRealm(contextifiedObject, id);
  return runCodeInContext(code, contextifiedObject, id, filename);
}

function runInNewContext(code, contextObject = {}, options = kEmptyObject) {
  code = code === null ? 'null' : `${code}`;
  const isDontContextify = contextObject === DONT_CONTEXTIFY;
  if (!isDontContextify) {
    validateObject(contextObject, 'contextObject', {
      allowArray: true,
      allowFunction: true,
      nullable: true,
    });
  }
  if (typeof options === 'string') {
    options = { filename: options };
  } else {
    validateObject(options, 'options');
  }
  const {
    contextName = 'Not Specified',
    filename = 'evalmachine.<anonymous>',
    lineOffset = 0,
    columnOffset = 0,
    displayErrors = true,
    breakOnSigint = false,
    timeout,
  } = options;
  validateString(contextName, 'options.contextName');
  validateString(filename, 'options.filename');
  validateInt32(lineOffset, 'options.lineOffset');
  validateInt32(columnOffset, 'options.columnOffset');
  validateBoolean(displayErrors, 'options.displayErrors');
  validateBoolean(breakOnSigint, 'options.breakOnSigint');
  validateTimeout(timeout);

  const context = createContext(isDontContextify ? DONT_CONTEXTIFY : (contextObject ?? {}), { name: contextName });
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
  } else {
    validateObject(options, 'options');
  }
  const {
    filename = 'evalmachine.<anonymous>',
    lineOffset = 0,
    columnOffset = 0,
    displayErrors = true,
    breakOnSigint = false,
    timeout,
  } = options;
  validateString(filename, 'options.filename');
  validateInt32(lineOffset, 'options.lineOffset');
  validateInt32(columnOffset, 'options.columnOffset');
  validateBoolean(displayErrors, 'options.displayErrors');
  validateBoolean(breakOnSigint, 'options.breakOnSigint');
  validateTimeout(timeout);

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
  constants: {
    USE_MAIN_CONTEXT_DEFAULT_LOADER,
    DONT_CONTEXTIFY,
  },
};
