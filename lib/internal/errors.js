'use strict';

// Cork internal/errors — Node-compatible ERR_* error factories.
// Mirrors node:internal/errors: a registry of error codes, each producing an
// Error subclass with `.code`, `.name`, and the code-specific properties
// (e.g. .path, .syscall, .errno, .url, .specifier).

const kCustomInspect = Symbol.for('nodejs.util.inspect.custom');

const messages = new Map();

// Node's convention: system error `name` is the BASE CLASS name (TypeError,
// RangeError, Error) — node:internal/errors sets it via `NodeError`'s
// prototype. `.code` carries the ERR_* identifier. Tests (assert.throws)
// assert on name === 'TypeError' + code, so the name must match Node.
function defineErrorType(code, Ctor, Base = Error, name = Base.name) {
  Object.defineProperty(Ctor.prototype, 'name', {
    value: name,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(Ctor.prototype, 'code', {
    value: code,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.setPrototypeOf(Ctor.prototype, Base.prototype);
  Object.setPrototypeOf(Ctor, Base);
  Object.defineProperty(Ctor, 'name', {
    value: code,
    writable: true,
    configurable: true,
  });
}

const lazyMessages = {};
function setMessage(code, msg) {
  messages.set(code, msg);
}

function E(key, msg) {
  lazyMessages[key] = msg;
  return key;
}

E('ERR_ASSERTION', (message, ...args) => {
  if (typeof message === 'function') message = message(...args);
  return `${message}`;
});
E('ERR_INVALID_ARG_TYPE', (name, expected, actual) => {
  // Node's message format (lib/internal/errors.js):
  //   The "x" argument must be of type function. Received type number (1)
  //   ... Received null / Received undefined
  //   ... Received an instance of Object / Array
  //   ... Received type symbol (Symbol(x))
  // `expected` is printed lowercased (validateFunction passes 'Function').
  const exp = Array.isArray(expected) ? expected.join(' | ') :
    typeof expected === 'string' ? expected.toLowerCase() : expected;
  let received;
  const t = typeof actual;
  if (actual === null) received = 'null';
  else if (actual === undefined) received = 'undefined';
  else if (t === 'function') received = 'a function';
  else if (t === 'object') received = `an instance of ${actual && actual.constructor ? actual.constructor.name : 'Object'}`;
  else if (t === 'string') received = `type string (${JSON.stringify(actual)})`;
  else if (t === 'symbol') received = `type symbol (${String(actual)})`;
  else received = `type ${t} (${String(actual)})`;
  return `The "${name}" argument must be of type ${exp}. Received ${received}`;
});
E('ERR_INVALID_ARG_VALUE', (name, value, reason = 'is invalid') => {
  return `The argument '${name}' ${reason}. Received ${String(value)}`;
});
E('ERR_OUT_OF_RANGE', (name, range, input) => {
  return `The value of "${name}" is out of range. It must be ${range}. Received ${input}`;
});
E('ERR_MISSING_ARGS', (...args) => {
  return `The ${args.map((a) => `"${a}"`).join(', ')} argument${args.length > 1 ? 's are' : ' is'} required`;
});
E('ERR_UNKNOWN_ENCODING', (enc) => `Unknown encoding: ${enc}`);
E('ERR_ENCODING_NOT_SUPPORTED', (enc) => `The "${enc}" encoding is not supported`);
E('ERR_BUFFER_OUT_OF_BOUNDS', (name) => {
  return name
    ? `${name} is outside of buffer bounds`
    : 'Attempt to access memory outside buffer bounds';
});
E('ERR_BUFFER_SIZE_LIMIT_EXCEEDED', () => 'Buffer size limit exceeded');

E('ERR_FS_EISDIR', (path) => `Path is a directory: ${path}`);
E('ERR_FS_FILE_TOO_LARGE', (size) => `File size (${size}) is greater than 2 GB`);
E('ERR_INVALID_URI', (uri) => `URI malformed: ${uri}`);

E('ERR_INVALID_RETURN_VALUE', (expected, name, value) => {
  const type = value && value.constructor && value.constructor.name;
  return `Expected "${expected}" instance to be returned from the "${name}" function, got ${type ?? typeof value}`;
});

E('ERR_MODULE_NOT_FOUND', (path, base, type = 'package') => {
  return `Cannot find ${type} '${path}' imported from ${base}`;
});
E('ERR_UNKNOWN_FILE_EXTENSION', (ext, path) => {
  return `Unknown file extension "${ext}" for ${path}`;
});
E('ERR_INVALID_MODULE_SPECIFIER', (request, reason, base = undefined) => {
  return `Invalid module "${request}" ${reason}${base ? ` imported from ${base}` : ''}`;
});
E('ERR_INVALID_PACKAGE_TARGET', (pkgPath, key, target, isImport = false, base = undefined) => {
  const relError = typeof target === 'string' && !isImport && target.length && !target.startsWith('./');
  if (key === '.') {
    return `Invalid "exports" main target ${JSON.stringify(target)} defined in the package config ${pkgPath}package.json${base ? ` imported from ${base}` : ''}${relError ? '; targets must start with "./"' : ''}`;
  }
  return `Invalid "${isImport ? 'imports' : 'exports'}" target ${JSON.stringify(target)} defined for '${key}' in the package config ${pkgPath}package.json${base ? ` imported from ${base}` : ''}${relError ? '; targets must start with "./"' : ''}`;
});
E('ERR_PACKAGE_PATH_NOT_EXPORTED', (pkgPath, subpath, base = undefined) => {
  if (subpath === '.') {
    return `No "exports" main defined in ${pkgPath}package.json${base ? ` imported from ${base}` : ''}`;
  }
  return `Package subpath '${subpath}' is not defined by "exports" in ${pkgPath}package.json${base ? ` imported from ${base}` : ''}`;
});
E('ERR_INVALID_PACKAGE_CONFIG', (path, base, message) => {
  return `Invalid package config ${path}${base ? ` while importing ${base}` : ''}${message ? `. ${message}` : ''}`;
});
E('ERR_UNSUPPORTED_DIR_IMPORT', (directory, base) => {
  return `Directory import '${directory}' is not supported resolving ES modules imported from ${base}`;
});
E('ERR_UNSUPPORTED_ESM_URL_SCHEME', (url, supported = ['file', 'data'], async = false) => {
  let message = 'Only URLs with a scheme in: ';
  message += supported.join(', ');
  message += async ? ' are supported by the default ESM loader on ' : ' are supported by the default ESM loader; on ';
  message += `Node.js v${process.versions.node}, `;
  message += `"${url}" has an unsupported scheme "${new URL(url).protocol.slice(0, -1)}"`;
  return message;
});
E('ERR_INVALID_FILE_URL_HOST', (host) => `File URL host must be "localhost" or empty, got ${host}`);
E('ERR_INVALID_FILE_URL_PATH', (action) => `File URL path ${action}`);
E('ERR_UNSUPPORTED_NODE_MODULES_URL_STRIPPING', (url) => `URL ${url} is invalid for ESM resolution`);
E('ERR_INVALID_URL', (input) => `Invalid URL: ${input}`);
E('ERR_INVALID_URL_SCHEME', (expected) => (input) => `The URL must be of scheme ${expected}`);
E('ERR_INVALID_CHAR', (name, index) => `Invalid character in ${name} at index ${index}`);
E('ERR_PACKAGE_IMPORT_NOT_DEFINED', (specifier, packagePath, base) => {
  return `Package import specifier "${specifier}" is not defined${packagePath ? ` in package ${packagePath}package.json` : ''} imported from ${base}`;
});
E('ERR_UNKNOWN_BUILTIN_MODULE', (id) => `No such built-in module: ${id}`);
E('ERR_FEATURE_NOT_AVAILABLE', (reason) => reason);
E('ERR_UNAVAILABLE_DURING_EXIT', () => 'Cannot call CallTracker\'s function in process.on(\'exit\') handler');

// Generic factory: codes without an explicit E() template get a passthrough.
function createErrorType(code, message, Base = Error) {
  if (!code) throw new Error('Every error must be given a code');
  if (message === undefined) message = code;
  const Ctor = class extends Base {
    constructor(...args) {
      const msg =
        typeof message === 'function' ? message(...args) : message;
      super(msg);
      this.code = code;
      if (Error.captureStackTrace) {
        Error.captureStackTrace(this, Ctor);
      }
    }
  };
  defineErrorType(code, Ctor, Base);
  return Ctor;
}

// Common Node error types with structured properties. The Base class matches
// Node's (internal/errors.js E() registrations): TypeError for argument
// validation, RangeError for range/bounds/encoding, Error for module/URI.
const codes = {
  ERR_INVALID_ARG_TYPE: createErrorType('ERR_INVALID_ARG_TYPE', (name, expected, actual) => lazyMessages.ERR_INVALID_ARG_TYPE(name, expected, actual), TypeError),
  ERR_INVALID_ARG_VALUE: createErrorType('ERR_INVALID_ARG_VALUE', (name, value, reason) => lazyMessages.ERR_INVALID_ARG_VALUE(name, value, reason), TypeError),
  ERR_OUT_OF_RANGE: createErrorType('ERR_OUT_OF_RANGE', (name, range, input) => lazyMessages.ERR_OUT_OF_RANGE(name, range, input), RangeError),
  ERR_MISSING_ARGS: createErrorType('ERR_MISSING_ARGS', (...args) => lazyMessages.ERR_MISSING_ARGS(...args), TypeError),
  ERR_ASSERTION: createErrorType('ERR_ASSERTION', (message, ...args) => lazyMessages.ERR_ASSERTION(message, ...args), Error),
  ERR_UNKNOWN_ENCODING: createErrorType('ERR_UNKNOWN_ENCODING', lazyMessages.ERR_UNKNOWN_ENCODING, TypeError),
  ERR_ENCODING_NOT_SUPPORTED: createErrorType('ERR_ENCODING_NOT_SUPPORTED', lazyMessages.ERR_ENCODING_NOT_SUPPORTED, RangeError),
  ERR_BUFFER_OUT_OF_BOUNDS: createErrorType('ERR_BUFFER_OUT_OF_BOUNDS', lazyMessages.ERR_BUFFER_OUT_OF_BOUNDS, RangeError),
  ERR_BUFFER_SIZE_LIMIT_EXCEEDED: createErrorType('ERR_BUFFER_SIZE_LIMIT_EXCEEDED', lazyMessages.ERR_BUFFER_SIZE_LIMIT_EXCEEDED, RangeError),
  ERR_INVALID_URI: createErrorType('ERR_INVALID_URI', lazyMessages.ERR_INVALID_URI, TypeError),
  ERR_INVALID_CHAR: createErrorType('ERR_INVALID_CHAR', lazyMessages.ERR_INVALID_CHAR, TypeError),
  ERR_INVALID_RETURN_VALUE: createErrorType('ERR_INVALID_RETURN_VALUE', lazyMessages.ERR_INVALID_RETURN_VALUE, TypeError),
  ERR_INVALID_URL: createErrorType('ERR_INVALID_URL', lazyMessages.ERR_INVALID_URL, TypeError),
  ERR_INVALID_FILE_URL_HOST: createErrorType('ERR_INVALID_FILE_URL_HOST', lazyMessages.ERR_INVALID_FILE_URL_HOST, TypeError),
  ERR_UNKNOWN_FILE_EXTENSION: createErrorType('ERR_UNKNOWN_FILE_EXTENSION', (ext, path) => lazyMessages.ERR_UNKNOWN_FILE_EXTENSION(ext, path)),
  ERR_INVALID_MODULE_SPECIFIER: createErrorType('ERR_INVALID_MODULE_SPECIFIER', lazyMessages.ERR_INVALID_MODULE_SPECIFIER),
  ERR_INVALID_PACKAGE_TARGET: createErrorType('ERR_INVALID_PACKAGE_TARGET', lazyMessages.ERR_INVALID_PACKAGE_TARGET),
  ERR_PACKAGE_PATH_NOT_EXPORTED: createErrorType('ERR_PACKAGE_PATH_NOT_EXPORTED', lazyMessages.ERR_PACKAGE_PATH_NOT_EXPORTED),
  ERR_INVALID_PACKAGE_CONFIG: createErrorType('ERR_INVALID_PACKAGE_CONFIG', lazyMessages.ERR_INVALID_PACKAGE_CONFIG),
  ERR_UNSUPPORTED_DIR_IMPORT: createErrorType('ERR_UNSUPPORTED_DIR_IMPORT', lazyMessages.ERR_UNSUPPORTED_DIR_IMPORT),
  ERR_UNSUPPORTED_ESM_URL_SCHEME: createErrorType('ERR_UNSUPPORTED_ESM_URL_SCHEME', lazyMessages.ERR_UNSUPPORTED_ESM_URL_SCHEME),
  ERR_INVALID_FILE_URL_HOST: createErrorType('ERR_INVALID_FILE_URL_HOST', lazyMessages.ERR_INVALID_FILE_URL_HOST),
  ERR_INVALID_FILE_URL_PATH: createErrorType('ERR_INVALID_FILE_URL_PATH', lazyMessages.ERR_INVALID_FILE_URL_PATH),
  ERR_INVALID_URL: createErrorType('ERR_INVALID_URL', lazyMessages.ERR_INVALID_URL),
  ERR_INVALID_CHAR: createErrorType('ERR_INVALID_CHAR', lazyMessages.ERR_INVALID_CHAR),
  ERR_INVALID_URI: createErrorType('ERR_INVALID_URI', lazyMessages.ERR_INVALID_URI),
  ERR_UNAVAILABLE_DURING_EXIT: createErrorType('ERR_UNAVAILABLE_DURING_EXIT', () => lazyMessages.ERR_UNAVAILABLE_DURING_EXIT()),
  // Stream error codes (Node lib/internal/errors.js E() registrations).
  ERR_STREAM_WRITE_AFTER_END: createErrorType('ERR_STREAM_WRITE_AFTER_END', 'write After End'),
  ERR_STREAM_DESTROYED: createErrorType('ERR_STREAM_DESTROYED', (name) => `Cannot call ${name} after a stream was destroyed`),
  ERR_STREAM_PUSH_AFTER_EOF: createErrorType('ERR_STREAM_PUSH_AFTER_EOF', 'stream.push() after EOF'),
  ERR_STREAM_ALREADY_FINISHED: createErrorType('ERR_STREAM_ALREADY_FINISHED', (name) => `call to ${name} after the stream has ended`),
  ERR_STREAM_NULL_VALUES: createErrorType('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError),
};

// System errors (fs/os) built from libuv-style { code, syscall, errno, path }.
function createSystemError(code, message, syscall, errno, path) {
  const Ctor = codes[code] ?? createErrorType(code, (msg) => msg);
  const err = new Ctor(`${code}: ${message}, ${syscall}${path ? ` '${path}'` : ''}`);
  err.code = code;
  err.errno = errno;
  err.syscall = syscall;
  if (path !== undefined) err.path = path;
  return err;
}

const uvErrnoToCode = {
  '-2': 'ENOENT', '-13': 'EACCES', '-21': 'EISDIR', '-20': 'ENOTDIR',
  '-17': 'EEXIST', '-39': 'ENOTEMPTY', '-1': 'EPERM', '-4': 'EINTR',
  '-22': 'EINVAL', '-28': 'ENOSPC', '-9': 'EBADF', '-11': 'EAGAIN',
  '-4084': 'ENOSYS',
};

function lazyUvException(code, message, syscall, path) {
  const errno = Object.keys(uvErrnoToCode).find((k) => uvErrnoToCode[k] === code) ?? 0;
  return createSystemError(code, message, syscall, Number(errno), path);
}

module.exports = {
  codes,
  createErrorType,
  createSystemError,
  lazyUvException,
  E,
  // Helpers for lib modules.
  ERR: {
    ERR_INVALID_ARG_TYPE: codes.ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE: codes.ERR_INVALID_ARG_VALUE,
    ERR_OUT_OF_RANGE: codes.ERR_OUT_OF_RANGE,
    ERR_MISSING_ARGS: codes.ERR_MISSING_ARGS,
    ERR_ASSERTION: codes.ERR_ASSERTION,
    ERR_UNKNOWN_ENCODING: codes.ERR_UNKNOWN_ENCODING,
    ERR_BUFFER_OUT_OF_BOUNDS: codes.ERR_BUFFER_OUT_OF_BOUNDS,
  },
  [kCustomInspect]() {
    return '[Module internal/errors]';
  },
};
