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
  Object.defineProperty(Ctor.prototype, 'name', { __proto__: null,
    value: name,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(Ctor.prototype, 'code', { __proto__: null,
    value: code,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  // Node's internal/errors overrides toString so the code is visible:
  // "TypeError [ERR_OUT_OF_RANGE]: ..." while `.name` stays "TypeError".
  Object.defineProperty(Ctor.prototype, 'toString', {
    value: function toString() {
      const nm = this.name || name;
      const msg = this.message == null ? '' : String(this.message);
      return this.code ? `${nm} [${this.code}]: ${msg}` : `${nm}: ${msg}`;
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(Ctor.prototype, 'constructor', {
    get() { return Base; },
    configurable: true,
  });
  Object.setPrototypeOf(Ctor.prototype, Base.prototype);
  Object.setPrototypeOf(Ctor, Base);
  Object.defineProperty(Ctor, 'name', { __proto__: null,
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
// Node's formatList (lib/internal/errors.js).
function formatList(array, type = 'and') {
  switch (array.length) {
    case 0: return '';
    case 1: return `${array[0]}`;
    case 2: return `${array[0]} ${type} ${array[1]}`;
    case 3: return `${array[0]}, ${array[1]}, ${type} ${array[2]}`;
    default:
      return `${array.slice(0, -1).join(', ')}, ${type} ${array[array.length - 1]}`;
  }
}

// Node's kTypes also lists the capitalized 'Function'/'Object' so the message
// reads "must be of type function" rather than "an instance of Function".
// Node v24's kTypes has NO 'null' entry: the string 'null' in `expected`
// falls into the `other` bucket and renders verbatim, which is what Node's
// ERR_INVALID_ARG_TYPE('fn', ['function', 'null'], 42) message —
// 'one of type function, null or undefined' (the
// setUncaughtExceptionCaptureCallback message verified against Node v24) —
// relies on.
const kTypes = [
  'boolean', 'number', 'bigint', 'string',
  'symbol', 'function', 'object', 'Function', 'Object',
];
const classRegExp = /^[_A-Z][a-zA-Z\d]*$/;

E('ERR_INVALID_ARG_TYPE', (name, expected, actual) => {
  // Faithful port of Node's lib/internal/errors.js ERR_INVALID_ARG_TYPE,
  // e.g. 'The "buffer" argument must be of type string or an instance of
  // Buffer, TypedArray, or DataView. Received undefined'.
  if (!Array.isArray(expected)) {
    expected = [expected];
  }

  let msg = 'The ';
  if (name.endsWith(' argument')) {
    // For cases like 'first argument'
    msg += `${name} `;
  } else {
    const type = name.includes('.') ? 'property' : 'argument';
    msg += `"${name}" ${type} `;
  }
  msg += 'must be ';

  const types = [];
  const instances = [];
  const other = [];

  for (const value of expected) {
    if (kTypes.includes(value)) {
      types.push(value.toLowerCase());
    } else if (classRegExp.test(value)) {
      instances.push(value);
    } else {
      other.push(value);
    }
  }

  // Special handle `object` in case other instances are allowed to outline
  // the differences between each other.
  if (instances.length > 0) {
    const pos = types.indexOf('object');
    if (pos !== -1) {
      types.splice(pos, 1);
      instances.push('Object');
    }
  }

  if (types.length > 0) {
    msg += `${types.length > 1 ? 'one of type' : 'of type'} ${formatList(types, 'or')}`;
    if (instances.length > 0 || other.length > 0)
      msg += ' or ';
  }

  if (instances.length > 0) {
    msg += `an instance of ${formatList(instances, 'or')}`;
    if (other.length > 0)
      msg += ' or ';
  }

  if (other.length > 0) {
    if (other.length > 1) {
      msg += `one of ${formatList(other, 'or')}`;
    } else {
      if (other[0].toLowerCase() !== other[0])
        msg += 'an ';
      msg += `${other[0]}`;
    }
  }

  msg += `. Received ${determineSpecificType(actual)}`;

  return msg;
});
E('ERR_INVALID_ARG_VALUE', (name, value, reason = 'is invalid') => {
  // Node's factory uses fmt('%s', inspect(value)) (plain objects render as
  // '{}' via inspect, not String(value) → '[object Object]'), truncated to
  // 128 chars. Names containing '.' are properties ('prevValue.user'), not
  // arguments (Node v24: StringPrototypeIncludes(name, '.')).
  let inspected = lazyInternalUtilInspect().inspect(value);
  if (inspected.length > 128) inspected = `${inspected.slice(0, 128)}...`;
  const type = name.includes('.') ? 'property' : 'argument';
  return `The ${type} '${name}' ${reason}. Received ${inspected}`;
});
E('ERR_OUT_OF_RANGE', (name, range, input) => {
  return `The value of "${name}" is out of range. It must be ${range}. Received ${input}`;
});
E('ERR_MISSING_ARGS', (...args) => {
  // Node's format (lib/internal/errors.js):
  //   The "a" argument must be specified
  //   The "a", "b" and "c" arguments must be specified
  const quoted = args.map((value) => `"${value}"`);
  const last = quoted.pop();
  const list = quoted.length ? `${quoted.join(', ')} and ${last}` : last;
  return `The ${list} argument${args.length > 1 ? 's' : ''} must be specified`;
});
E('ERR_SOCKET_ALREADY_BOUND', () => 'Socket is already bound');
E('ERR_SOCKET_DGRAM_NOT_RUNNING', () => 'Not running');
E('ERR_SOCKET_DGRAM_IS_CONNECTED', () => 'Already connected');
E('ERR_SOCKET_DGRAM_NOT_CONNECTED', () => 'Not connected');
E('ERR_SOCKET_BAD_TYPE',
  () => 'Bad socket type specified. Valid types are: udp4, udp6');
// Node's isErrorStackTraceLimitWritable (lib/internal/errors.js). Cork has no
// startup_snapshot binding, so the snapshot branch is dropped.
function isErrorStackTraceLimitWritable() {
  const desc = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
  if (desc === undefined) {
    return Object.isExtensible(Error);
  }
  return Object.prototype.hasOwnProperty.call(desc, 'writable') ?
    desc.writable :
    desc.set !== undefined;
}

// Node's isStackOverflowError: compares against the message of a real
// RangeError produced by overflowing the stack (engine-specific text).
let maxStack_ErrorMessage;
let maxStack_ErrorName;
function isStackOverflowError(err) {
  if (maxStack_ErrorMessage === undefined) {
    try {
      function overflowStack() { overflowStack(); }
      overflowStack();
    } catch (err2) {
      maxStack_ErrorMessage = err2.message;
      maxStack_ErrorName = err2.name;
    }
  }
  return err && err.message === maxStack_ErrorMessage &&
    err.name === maxStack_ErrorName;
}

let lazyInspect;
function lazyInternalUtilInspect() {
  lazyInspect ??= require('internal/util/inspect');
  return lazyInspect;
}

// Node's determineSpecificType (lib/internal/errors.js).
function determineSpecificType(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const type = typeof value;
  switch (type) {
    case 'bigint':
      return `type bigint (${value}n)`;
    case 'number':
      if (value === 0) {
        return 1 / value === -Infinity ? 'type number (-0)' : 'type number (0)';
      } else if (value !== value) {
        return 'type number (NaN)';
      } else if (value === Infinity) {
        return 'type number (Infinity)';
      } else if (value === -Infinity) {
        return 'type number (-Infinity)';
      }
      return `type number (${value})`;
    case 'boolean':
      return value ? 'type boolean (true)' : 'type boolean (false)';
    case 'symbol':
      return `type symbol (${String(value)})`;
    case 'function':
      return `function ${value.name}`;
    case 'object': {
      // `constructor` may be user-controlled: it need not be an object, and
      // its `name` need not be a non-empty string. Reading either can invoke
      // an accessor, so read each one once.
      const name = value.constructor?.name;
      if (typeof name === 'string' && name !== '') {
        return `an instance of ${name}`;
      }
      return `${lazyInternalUtilInspect().inspect(value, { depth: -1 })}`;
    }
    case 'string':
      if (value.length > 28) value = `${value.slice(0, 25)}...`;
      if (!value.includes("'")) return `type string ('${value}')`;
      return `type string (${JSON.stringify(value)})`;
    default:
      return `type ${type} (${String(value)})`;
  }
}

E('ERR_SOCKET_BAD_PORT', (name, port, allowZero = true) => {
  const operator = allowZero ? '>=' : '>';
  return `${name} should be ${operator} 0 and < 65536. Received ${determineSpecificType(port)}.`;
});
E('ERR_INVALID_FD_TYPE', (fdType) => `Unsupported fd type: ${fdType}`, TypeError);
E('ERR_SOCKET_BAD_BUFFER_SIZE',
  () => 'Buffer size must be a positive integer', TypeError);
E('ERR_SOCKET_BUFFER_SIZE',
  (ctx) => 'Could not get or set buffer size');
E('ERR_IP_BLOCKED', (ip) => `IP(${ip}) is blocked by net.BlockList`);
E('ERR_DNS_SET_SERVERS_FAILED', (err, server) => {
  return `c-ares failed to set servers: "${err}" [${server}]`;
});
E('ERR_UNKNOWN_ENCODING', (enc) => `Unknown encoding: ${typeof enc === 'string' ? enc : require('internal/util/inspect').inspect(enc)}`);
E('ERR_ENCODING_NOT_SUPPORTED', (enc) => `The "${enc}" encoding is not supported`);
E('ERR_BUFFER_OUT_OF_BOUNDS', (name) => {
  return name
    ? `"${name}" is outside of buffer bounds`
    : 'Attempt to access memory outside buffer bounds';
});
E('ERR_BUFFER_SIZE_LIMIT_EXCEEDED', () => 'Buffer size limit exceeded');

E('ERR_FS_EISDIR', (path) => `Path is a directory: ${path}`);
E('ERR_FS_FILE_TOO_LARGE', (size) => `File size (${size}) is greater than 2 GB`);
E('ERR_WEBASSEMBLY_RESPONSE', (msg) => msg);
// Node's ERR_INVALID_URI is URIError-based with a constant message; the
// surrogate-pair check in internal/querystring.js throws it with no args.
E('ERR_INVALID_URI', 'URI malformed');

E('ERR_INVALID_THIS', (name) => `Value of "this" must be of type ${name}`);
E('ERR_STRING_TOO_LONG', (hexLength = 0x1fffffe8) => {
  const hex = typeof hexLength === 'number'
    ? hexLength.toString(16)
    : hexLength;
  return `Cannot create a string longer than 0x${hex} characters`;
});

E('ERR_INVALID_RETURN_VALUE', (input, name, value) => {
  return `Expected ${input} to be returned from the "${name}" function but got ${determineSpecificType(value)}.`;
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
// Node's message function receives the error instance as `this` and records
// the offending URL on `input` (assert.throws matches on err.input).
E('ERR_INVALID_FILE_URL_PATH', function(action, input) {
  this.input = input;
  return `File URL path ${action}`;
});
E('ERR_UNSUPPORTED_NODE_MODULES_URL_STRIPPING', (url) => `URL ${url} is invalid for ESM resolution`);
// Node attaches the offending URL to `input` and deliberately omits it from
// the message (nodejs/node#38614).
E('ERR_INVALID_URL', function(input, base = null) {
  this.input = input;
  if (base != null) this.base = base;
  return 'Invalid URL';
});
E('ERR_INVALID_URL_SCHEME', (expected) => `The URL must be of scheme ${expected}`);
E('ERR_INVALID_URL_PATTERN', (msg) => `Invalid URLPattern: ${msg}`);
E('ERR_OPERATION_FAILED', (msg) => `Operation failed: ${msg}`);
E('ERR_INVALID_CHAR', (name, field) => `Invalid character in ${name} ["${field}"]`);
E('ERR_PACKAGE_IMPORT_NOT_DEFINED', (specifier, packagePath, base) => {
  return `Package import specifier "${specifier}" is not defined${packagePath ? ` in package ${packagePath}package.json` : ''} imported from ${base}`;
});
E('ERR_UNKNOWN_BUILTIN_MODULE', (id) => `No such built-in module: ${id}`);
// Node's ERR_UNHANDLED_ERROR (lib/internal/errors.js): thrown by events.js
// when an 'error' event reaches an emitter with no 'error' listener and the
// payload is not an Error instance.
E('ERR_UNHANDLED_ERROR', (err = undefined) => {
  const msg = 'Unhandled error.';
  if (err === undefined) return msg;
  return `${msg} (${err})`;
});
E('ERR_FEATURE_NOT_AVAILABLE', (reason) => reason);
E('ERR_UNAVAILABLE_DURING_EXIT', () => 'Cannot call CallTracker\'s function in process.on(\'exit\') handler');
// 'process.env' proxy traps (lib/process.js). Node's messages:
// "'process.env' only accepts a configurable, writable, and enumerable
// data descriptor" / "'process.env' does not accept an accessor
// (getter/setter) descriptor".
E('ERR_INVALID_OBJECT_DEFINE_PROPERTY', (name, reason) => {
  return `'${name}' ${reason}`;
});
// POSIX credential helpers (process.setuid/setgid/seteuid/setegid/setgroups/
// initgroups). Node's messages: 'User identifier does not exist: X' /
// 'Group identifier does not exist: X'.
E('ERR_UNKNOWN_CREDENTIAL', (type, id) => `${type} identifier does not exist: ${id}`);
// process.kill(name) with an unrecognised signal name (Node's
// node_process_methods.cc): 'Unknown signal: ${signal}'.
E('ERR_UNKNOWN_SIGNAL', (signal) => `Unknown signal: ${signal}`);
// Node's messages (lib/internal/errors.js E() registrations; verified against
// Node v24: 'The feature X is unavailable on the current platform, which is
// being used to run Node.js', 'X is not supported in workers').
E('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', (name) =>
  `The feature ${name} is unavailable on the current platform, which is being used to run Node.js`);
E('ERR_WORKER_UNSUPPORTED_OPERATION', (name) => `${name} is not supported in workers`);
// process.setUncaughtExceptionCaptureCallback — Node's exact message (the
// backtick-quoted, non-existent method name is part of Node's string;
// verified against Node v24).
E('ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET', () => '`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active');

// Node's ERR_AMBIGUOUS_ARGUMENT / ERR_CONSTRUCT_CALL_REQUIRED /
// ERR_INTERNAL_ASSERTION (lib/internal/errors.js). Node's message factories
// use `fmt('%s', ...)`; Cork formats the two %s substitutions inline.
function nodeFmt(template, ...args) {
  let i = 0;
  return template.replace(/%s/g, () => `${args[i++]}`);
}
E('ERR_AMBIGUOUS_ARGUMENT',
  (name, message) => nodeFmt('The "%s" argument is ambiguous. %s', name, message));
E('ERR_CONSTRUCT_CALL_REQUIRED',
  (name) => nodeFmt('Class constructor %s cannot be invoked without `new`', name));
E('ERR_INTERNAL_ASSERTION', (message) => {
  const suffix = 'This is caused by either a bug in Node.js ' +
    'or incorrect usage of Node.js internals.\n' +
    'Please open an issue with this stack trace at ' +
    'https://github.com/nodejs/node/issues\n';
  return message === undefined ? suffix : `${message}\n${suffix}`;
});

// Generic factory: codes without an explicit E() template get a passthrough.
function createErrorType(code, message, Base = Error) {
  if (!code) throw new Error('Every error must be given a code');
  if (message === undefined) message = code;
  const Ctor = class extends Base {
    constructor(...args) {
      if (typeof message === 'function') {
        super();
        // Node's makeNodeErrorWithCode calls the message factory with the
        // error instance as `this` (so factories like ERR_INVALID_FILE_URL_PATH
        // can attach `input`), then defines `message` non-enumerably.
        const msg = message.apply(this, args);
        Object.defineProperty(this, 'message', { __proto__: null,
          value: msg,
          enumerable: false,
          writable: true,
          configurable: true,
        });
      } else {
        super(message);
      }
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
  // Node's E('ERR_INVALID_ARG_VALUE', msg, TypeError, RangeError): the code
  // also exposes a RangeError-based constructor (cpuUsage's
  // ERR_INVALID_ARG_VALUE.RangeError('prevValue.user', ...)).
  // (assigned below; the object literal cannot self-reference.)
  ERR_OUT_OF_RANGE: createErrorType('ERR_OUT_OF_RANGE', (name, range, input) => lazyMessages.ERR_OUT_OF_RANGE(name, range, input), RangeError),
  ERR_MISSING_ARGS: createErrorType('ERR_MISSING_ARGS', (...args) => lazyMessages.ERR_MISSING_ARGS(...args), TypeError),
  ERR_ASSERTION: createErrorType('ERR_ASSERTION', (message, ...args) => lazyMessages.ERR_ASSERTION(message, ...args), Error),
  ERR_UNKNOWN_ENCODING: createErrorType('ERR_UNKNOWN_ENCODING', lazyMessages.ERR_UNKNOWN_ENCODING, TypeError),
  ERR_INVALID_THIS: createErrorType('ERR_INVALID_THIS', lazyMessages.ERR_INVALID_THIS, TypeError),
  ERR_STRING_TOO_LONG: createErrorType('ERR_STRING_TOO_LONG', lazyMessages.ERR_STRING_TOO_LONG, Error),
  ERR_ENCODING_NOT_SUPPORTED: createErrorType('ERR_ENCODING_NOT_SUPPORTED', lazyMessages.ERR_ENCODING_NOT_SUPPORTED, RangeError),
  ERR_BUFFER_OUT_OF_BOUNDS: createErrorType('ERR_BUFFER_OUT_OF_BOUNDS', lazyMessages.ERR_BUFFER_OUT_OF_BOUNDS, RangeError),
  ERR_BUFFER_SIZE_LIMIT_EXCEEDED: createErrorType('ERR_BUFFER_SIZE_LIMIT_EXCEEDED', lazyMessages.ERR_BUFFER_SIZE_LIMIT_EXCEEDED, RangeError),
  ERR_INVALID_URI: createErrorType('ERR_INVALID_URI', lazyMessages.ERR_INVALID_URI, URIError),
  ERR_INVALID_CHAR: createErrorType('ERR_INVALID_CHAR', lazyMessages.ERR_INVALID_CHAR, TypeError),
  ERR_INVALID_RETURN_VALUE: createErrorType('ERR_INVALID_RETURN_VALUE', lazyMessages.ERR_INVALID_RETURN_VALUE, TypeError),
  ERR_AMBIGUOUS_ARGUMENT: createErrorType('ERR_AMBIGUOUS_ARGUMENT', (name, message) => lazyMessages.ERR_AMBIGUOUS_ARGUMENT(name, message), TypeError),
  ERR_CONSTRUCT_CALL_REQUIRED: createErrorType('ERR_CONSTRUCT_CALL_REQUIRED', (name) => lazyMessages.ERR_CONSTRUCT_CALL_REQUIRED(name), TypeError),
  ERR_INTERNAL_ASSERTION: createErrorType('ERR_INTERNAL_ASSERTION', (message) => lazyMessages.ERR_INTERNAL_ASSERTION(message)),
  ERR_UNHANDLED_ERROR: createErrorType('ERR_UNHANDLED_ERROR', lazyMessages.ERR_UNHANDLED_ERROR, Error),
  ERR_INVALID_URL: createErrorType('ERR_INVALID_URL', lazyMessages.ERR_INVALID_URL, TypeError),
  ERR_INVALID_FILE_URL_HOST: createErrorType('ERR_INVALID_FILE_URL_HOST', lazyMessages.ERR_INVALID_FILE_URL_HOST, TypeError),
  ERR_UNKNOWN_FILE_EXTENSION: createErrorType('ERR_UNKNOWN_FILE_EXTENSION', (ext, path) => lazyMessages.ERR_UNKNOWN_FILE_EXTENSION(ext, path)),
  ERR_INVALID_MODULE_SPECIFIER: createErrorType('ERR_INVALID_MODULE_SPECIFIER', lazyMessages.ERR_INVALID_MODULE_SPECIFIER),
  ERR_INVALID_PACKAGE_TARGET: createErrorType('ERR_INVALID_PACKAGE_TARGET', lazyMessages.ERR_INVALID_PACKAGE_TARGET),
  ERR_PACKAGE_PATH_NOT_EXPORTED: createErrorType('ERR_PACKAGE_PATH_NOT_EXPORTED', lazyMessages.ERR_PACKAGE_PATH_NOT_EXPORTED),
  ERR_INVALID_PACKAGE_CONFIG: createErrorType('ERR_INVALID_PACKAGE_CONFIG', lazyMessages.ERR_INVALID_PACKAGE_CONFIG),
  ERR_UNSUPPORTED_DIR_IMPORT: createErrorType('ERR_UNSUPPORTED_DIR_IMPORT', lazyMessages.ERR_UNSUPPORTED_DIR_IMPORT),
  ERR_UNSUPPORTED_ESM_URL_SCHEME: createErrorType('ERR_UNSUPPORTED_ESM_URL_SCHEME', lazyMessages.ERR_UNSUPPORTED_ESM_URL_SCHEME),
  ERR_INVALID_FILE_URL_PATH: createErrorType('ERR_INVALID_FILE_URL_PATH', lazyMessages.ERR_INVALID_FILE_URL_PATH, TypeError),
  ERR_INVALID_URL_SCHEME: createErrorType('ERR_INVALID_URL_SCHEME', lazyMessages.ERR_INVALID_URL_SCHEME, TypeError),
  ERR_INVALID_URL_PATTERN: createErrorType('ERR_INVALID_URL_PATTERN', lazyMessages.ERR_INVALID_URL_PATTERN, TypeError),
  ERR_OPERATION_FAILED: createErrorType('ERR_OPERATION_FAILED', lazyMessages.ERR_OPERATION_FAILED, TypeError),
  ERR_UNAVAILABLE_DURING_EXIT: createErrorType('ERR_UNAVAILABLE_DURING_EXIT', () => lazyMessages.ERR_UNAVAILABLE_DURING_EXIT()),
  ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET: createErrorType('ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET', () => lazyMessages.ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET(), Error),
  ERR_INVALID_OBJECT_DEFINE_PROPERTY: createErrorType('ERR_INVALID_OBJECT_DEFINE_PROPERTY', (name, reason) => lazyMessages.ERR_INVALID_OBJECT_DEFINE_PROPERTY(name, reason), TypeError),
  ERR_ILLEGAL_CONSTRUCTOR: createErrorType('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor', TypeError),
  // Socket/dgram error codes (Node lib/internal/errors.js E() registrations).
  ERR_SOCKET_ALREADY_BOUND: createErrorType('ERR_SOCKET_ALREADY_BOUND', lazyMessages.ERR_SOCKET_ALREADY_BOUND),
  ERR_SOCKET_BAD_TYPE: createErrorType('ERR_SOCKET_BAD_TYPE', lazyMessages.ERR_SOCKET_BAD_TYPE, TypeError),
  ERR_SOCKET_DGRAM_NOT_RUNNING: createErrorType('ERR_SOCKET_DGRAM_NOT_RUNNING', lazyMessages.ERR_SOCKET_DGRAM_NOT_RUNNING),
  ERR_SOCKET_DGRAM_IS_CONNECTED: createErrorType('ERR_SOCKET_DGRAM_IS_CONNECTED', lazyMessages.ERR_SOCKET_DGRAM_IS_CONNECTED),
  ERR_SOCKET_DGRAM_NOT_CONNECTED: createErrorType('ERR_SOCKET_DGRAM_NOT_CONNECTED', lazyMessages.ERR_SOCKET_DGRAM_NOT_CONNECTED),
  ERR_SOCKET_BAD_PORT: createErrorType('ERR_SOCKET_BAD_PORT', (name, port, allowZero) => lazyMessages.ERR_SOCKET_BAD_PORT(name, port, allowZero), RangeError),
  ERR_SOCKET_BAD_BUFFER_SIZE: createErrorType('ERR_SOCKET_BAD_BUFFER_SIZE', lazyMessages.ERR_SOCKET_BAD_BUFFER_SIZE, TypeError),
  ERR_SOCKET_BUFFER_SIZE: createErrorType('ERR_SOCKET_BUFFER_SIZE', lazyMessages.ERR_SOCKET_BUFFER_SIZE, Error),
  ERR_INVALID_FD_TYPE: createErrorType('ERR_INVALID_FD_TYPE', (fdType) => lazyMessages.ERR_INVALID_FD_TYPE(fdType), TypeError),
  ERR_IP_BLOCKED: createErrorType('ERR_IP_BLOCKED', (ip) => lazyMessages.ERR_IP_BLOCKED(ip)),
  ERR_DNS_SET_SERVERS_FAILED: createErrorType('ERR_DNS_SET_SERVERS_FAILED', (err, server) => lazyMessages.ERR_DNS_SET_SERVERS_FAILED(err, server)),
  // Stream & FS error codes (Node lib/internal/errors.js E() registrations).
  ERR_STREAM_UNSHIFT_AFTER_END_EVENT: createErrorType('ERR_STREAM_UNSHIFT_AFTER_END_EVENT', 'stream.unshift() after end event'),
  ERR_STREAM_WRITE_AFTER_END: createErrorType('ERR_STREAM_WRITE_AFTER_END', 'write after end'),
  ERR_STREAM_DESTROYED: createErrorType('ERR_STREAM_DESTROYED', (name) => `Cannot call ${name} after a stream was destroyed`),
  ERR_STREAM_PUSH_AFTER_EOF: createErrorType('ERR_STREAM_PUSH_AFTER_EOF', 'stream.push() after EOF'),
  ERR_STREAM_ALREADY_FINISHED: createErrorType('ERR_STREAM_ALREADY_FINISHED', (name) => `call to ${name} after the stream has ended`),
  ERR_STREAM_NULL_VALUES: createErrorType('ERR_STREAM_NULL_VALUES', 'May not write null values to stream', TypeError),
  ERR_STREAM_PREMATURE_CLOSE: createErrorType('ERR_STREAM_PREMATURE_CLOSE', 'Premature close'),
  ERR_MULTIPLE_CALLBACK: createErrorType('ERR_MULTIPLE_CALLBACK', 'Callback called multiple times'),
  ERR_METHOD_NOT_IMPLEMENTED: createErrorType('ERR_METHOD_NOT_IMPLEMENTED', (name) => `The ${name} method is not implemented`),
  ERR_DIR_CLOSED: createErrorType('ERR_DIR_CLOSED', 'Directory handle was closed'),
  ERR_DIR_CONCURRENT_OPERATION: createErrorType('ERR_DIR_CONCURRENT_OPERATION', 'Cannot do synchronous work on directory handle with concurrent asynchronous operations'),
  ERR_FS_EISDIR: createErrorType('ERR_FS_EISDIR', lazyMessages.ERR_FS_EISDIR),
  ERR_FS_FILE_TOO_LARGE: createErrorType('ERR_FS_FILE_TOO_LARGE', lazyMessages.ERR_FS_FILE_TOO_LARGE, RangeError),
  ERR_WEBASSEMBLY_RESPONSE: createErrorType('ERR_WEBASSEMBLY_RESPONSE', lazyMessages.ERR_WEBASSEMBLY_RESPONSE, TypeError),
  // Node: E('ERR_INVALID_STATE', 'Invalid state', Error).
  ERR_INVALID_STATE: createErrorType('ERR_INVALID_STATE', 'Invalid state', Error),
  // Process API codes (lib/internal/process/per_thread.js).
  ERR_UNKNOWN_CREDENTIAL: createErrorType('ERR_UNKNOWN_CREDENTIAL', (type, id) => lazyMessages.ERR_UNKNOWN_CREDENTIAL(type, id), Error),
  ERR_UNKNOWN_SIGNAL: createErrorType('ERR_UNKNOWN_SIGNAL', (signal) => lazyMessages.ERR_UNKNOWN_SIGNAL(signal), TypeError),
  ERR_FEATURE_UNAVAILABLE_ON_PLATFORM: createErrorType('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', (name) => lazyMessages.ERR_FEATURE_UNAVAILABLE_ON_PLATFORM(name), TypeError),
  ERR_WORKER_UNSUPPORTED_OPERATION: createErrorType('ERR_WORKER_UNSUPPORTED_OPERATION', (name) => lazyMessages.ERR_WORKER_UNSUPPORTED_OPERATION(name), TypeError),
  // HTTP error codes.
  ERR_INVALID_HTTP_TOKEN: createErrorType('ERR_INVALID_HTTP_TOKEN', (name, type) => `${name} must be a valid HTTP token ["${type}"]`, TypeError),
  ERR_HTTP_HEADERS_SENT: createErrorType('ERR_HTTP_HEADERS_SENT', (action) => `Cannot ${action} headers after they are sent to the client`),
  ERR_HTTP_INVALID_HEADER_VALUE: createErrorType('ERR_HTTP_INVALID_HEADER_VALUE', (value, header) => `Invalid value "${value}" for header "${header}"`, TypeError),
  ERR_HTTP_INVALID_STATUS_CODE: createErrorType('ERR_HTTP_INVALID_STATUS_CODE', (originalStatusCode) => `Invalid status code: ${typeof originalStatusCode === 'string' ? originalStatusCode : require('util').inspect(originalStatusCode)}`, RangeError),
  ERR_SOCKET_CLOSED_BEFORE_CONNECTION: createErrorType('ERR_SOCKET_CLOSED_BEFORE_CONNECTION', () => 'Socket closed before connection was established', Error),
  ERR_HTTP_TRAILER_INVALID: createErrorType('ERR_HTTP_TRAILER_INVALID', 'Trailers are invalid with this transfer encoding'),
  ERR_HTTP_CONTENT_LENGTH_MISMATCH: createErrorType('ERR_HTTP_CONTENT_LENGTH_MISMATCH', (bytesWritten, contentLength) => `Request body size (${bytesWritten}) did not match Content-Length (${contentLength})`),
  ERR_HTTP_BODY_NOT_ALLOWED: createErrorType('ERR_HTTP_BODY_NOT_ALLOWED', 'Adding content for this request method or response status is not allowed.'),
  ERR_HTTP_SOCKET_ASSIGNED: createErrorType('ERR_HTTP_SOCKET_ASSIGNED', 'ServerResponse has already been assigned a socket'),
  ERR_SERVER_NOT_RUNNING: createErrorType('ERR_SERVER_NOT_RUNNING', 'Server is not running.'),
  ERR_HTTP_SOCKET_ENCODING: createErrorType('ERR_HTTP_SOCKET_ENCODING', 'Changing the socket encoding is not allowed per RFC7230 Section 3.'),
  ERR_UNESCAPED_CHARACTERS: createErrorType('ERR_UNESCAPED_CHARACTERS', (name) => `${name} contains unescaped characters`, TypeError),
  ERR_INVALID_PROTOCOL: createErrorType('ERR_INVALID_PROTOCOL', (protocol, expected) => `Protocol "${protocol}" not supported. Expected "${expected}"`, TypeError),
  ERR_INVALID_CHUNK_SIZE: createErrorType('ERR_INVALID_CHUNK_SIZE', 'Invalid chunk size'),
};

class AbortError extends Error {
  constructor(message = 'The operation was aborted', options = undefined) {
    super(message, options);
    this.name = 'AbortError';
    this.code = 'ABORT_ERR';
  }
}

// Node's E('ERR_INVALID_ARG_VALUE', msg, TypeError, RangeError) attaches a
// RangeError-based constructor as a static: ERR_INVALID_ARG_VALUE.RangeError
// (used by cpuUsage's prevValue bounds checks; name === 'RangeError').
codes.ERR_INVALID_ARG_VALUE.RangeError = createErrorType(
  'ERR_INVALID_ARG_VALUE', (name, value, reason) =>
    lazyMessages.ERR_INVALID_ARG_VALUE(name, value, reason), RangeError);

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

// Node's internal/errno.js errmap: maps a (negative) libuv error number to its
// 'E*' name. Built by inverting the UV_* constants exposed by
// internalBinding('uv') (binding_udp.cpp ProvideUv), so every code the binding
// defines has an exact name; unmapped codes fall back to the util stub.
const uvErrnames = (() => {
  const names = {};
  try {
    const uv = internalBinding('uv');
    for (const key of Object.keys(uv)) {
      if (key.startsWith('UV_E')) names[uv[key]] = key.slice(3);
    }
  } catch { /* binding not available (unit tests) */ }
  return names;
})();

// Node's internal/errors.js: ErrnoException (util._errnoException).
class ErrnoException extends Error {
  constructor(err, syscall, original) {
    const code = uvErrnames[err] ?? `Unknown system error ${err}`;
    const message = original ?
      `${syscall} ${code} ${original}` : `${syscall} ${code}`;
    super(message);
    this.errno = err;
    this.code = code;
    this.syscall = syscall;
  }
  get ['constructor']() { return Error; }
}

// Node's internal/errors.js: ExceptionWithHostPort (uvExceptionWithHostPort
// shape, with util.getSystemErrorName code lookup).
class ExceptionWithHostPort extends Error {
  constructor(err, syscall, address, port, additional) {
    const code = uvErrnames[err] ?? `Unknown system error ${err}`;
    let details = '';
    if (port && port > 0) {
      details = ` ${address}:${port}`;
    } else if (address) {
      details = ` ${address}`;
    }
    if (additional) {
      details += ` - Local (${additional})`;
    }
    super(`${syscall} ${code}${details}`);
    this.errno = err;
    this.code = code;
    this.syscall = syscall;
    this.address = address;
    if (port) this.port = port;
  }
  get ['constructor']() { return Error; }
}

// Node's genericNodeError(message, options): a plain Error with extra
// properties copied from `options` (used by events.js for
// MaxListenersExceededWarning with { name, emitter, type, count }).
function genericNodeError(message, options) {
  const err = new Error(message);
  if (Error.captureStackTrace) Error.captureStackTrace(err, genericNodeError);
  if (options !== undefined) {
    for (const key of Object.keys(options)) {
      err[key] = options[key];
    }
  }
  return err;
}

function aggregateTwoErrors(err1, err2) {
  if (err1 && err2 && err1 !== err2) {
    if (Array.isArray(err1.errors)) {
      err1.errors.push(err2);
      return err1;
    }
    const err = new AggregateError([err1, err2], err1.message);
    err.code = err1.code;
    return err;
  }
  return err1 || err2;
}

module.exports = {
  codes,
  AbortError,
  aggregateTwoErrors,
  createErrorType,
  isErrorStackTraceLimitWritable,
  isStackOverflowError,
  genericNodeError,
  createSystemError,
  lazyUvException,
  E,
  // Node's internal/errors exports the UV system-error constructors directly
  // (dgram, net, dns use `new ErrnoException(...)` / `new ExceptionWithHostPort(...)`).
  ErrnoException,
  ExceptionWithHostPort,
  UVExceptionWithHostPort: ExceptionWithHostPort,
  // Helpers for lib modules.
  ERR: {
    ERR_INVALID_ARG_TYPE: codes.ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE: codes.ERR_INVALID_ARG_VALUE,
    ERR_OUT_OF_RANGE: codes.ERR_OUT_OF_RANGE,
    ERR_MISSING_ARGS: codes.ERR_MISSING_ARGS,
    ERR_ASSERTION: codes.ERR_ASSERTION,
    ERR_UNKNOWN_ENCODING: codes.ERR_UNKNOWN_ENCODING,
    ERR_INVALID_STATE: codes.ERR_INVALID_STATE,
    ERR_BUFFER_OUT_OF_BOUNDS: codes.ERR_BUFFER_OUT_OF_BOUNDS,
  },
  [kCustomInspect]() {
    return '[Module internal/errors]';
  },
};

// ---------------------------------------------------------------------------
// V8-compatible Error.prepareStackTrace & CallSite shim for JSC
// ---------------------------------------------------------------------------
// Packages like depd (used by express, body-parser, koa, http-errors) set
// Error.prepareStackTrace = (err, structuredStackTrace) => ... and call
// Error.captureStackTrace(obj) or read err.stack expecting CallSite objects.
(function installPrepareStackTraceShim() {
  if (Error.__corkPrepareStackTraceInstalled) return;
  Error.__corkPrepareStackTraceInstalled = true;

  const origCaptureStackTrace = Error.captureStackTrace;
  const stackDesc = Object.getOwnPropertyDescriptor(Error.prototype, 'stack');
  const origStackGet = stackDesc && stackDesc.get;
  const origStackSet = stackDesc && stackDesc.set;

  class CallSite {
    constructor(fnName, fileName, lineNumber, columnNumber) {
      this._isNative = fileName === '[native code]';
      this._isEval = fnName === 'eval code' || fileName === '[eval]';
      this._isToplevel = !fnName || fnName === 'global code' || fnName === 'module code';
      this._cleanFn = this._isToplevel ? null : fnName;
      this._cleanFile = this._isNative ? null : (fileName || null);
      this._rawFile = fileName;
      this._line = lineNumber || null;
      this._col = columnNumber || null;
    }
    getThis() { return undefined; }
    getTypeName() { return null; }
    getFunction() { return undefined; }
    getFunctionName() { return this._cleanFn; }
    getMethodName() { return this._cleanFn; }
    getFileName() { return this._cleanFile; }
    getScriptNameOrSourceURL() { return this._cleanFile; }
    getLineNumber() { return this._line; }
    getColumnNumber() { return this._col; }
    getEvalOrigin() { return this._isEval ? (this._rawFile || 'eval') : undefined; }
    isToplevel() { return this._isToplevel; }
    isEval() { return this._isEval; }
    isNative() { return this._isNative; }
    isConstructor() { return false; }
    isAsync() { return false; }
    toString() {
      const loc = this._isNative
        ? 'native'
        : `${this._cleanFile || '<anonymous>'}${this._line ? ':' + this._line : ''}${this._col ? ':' + this._col : ''}`;
      return this._cleanFn ? `${this._cleanFn} (${loc})` : loc;
    }
  }

  function makeCallSite(fnName, fileName, lineNumber, columnNumber) {
    return new CallSite(fnName, fileName, lineNumber, columnNumber);
  }

  function parseJscStackToCallSites(rawStack) {
    if (typeof rawStack !== 'string' || !rawStack) return [];
    const lines = rawStack.split('\n');
    const sites = [];
    const limit = typeof Error.stackTraceLimit === 'number' && Error.stackTraceLimit >= 0
      ? Math.floor(Error.stackTraceLimit)
      : 10;
    for (let i = 0; i < lines.length && sites.length < limit; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      // Skip V8-style "Error: msg" header lines if present.
      if (!line.includes('@') && !line.startsWith('at ')) continue;
      const atIdx = line.indexOf('@');
      if (atIdx !== -1) {
        const fnName = line.slice(0, atIdx);
        let rest = line.slice(atIdx + 1);
        if (rest === '[native code]') {
          sites.push(makeCallSite(fnName, '[native code]', 0, 0));
          continue;
        }
        let lineNum = 0;
        let colNum = 0;
        const m = /^(.*):(\d+):(\d+)$/.exec(rest);
        if (m) {
          rest = m[1];
          lineNum = Number(m[2]);
          colNum = Number(m[3]);
        } else {
          const m2 = /^(.*):(\d+)$/.exec(rest);
          if (m2) {
            rest = m2[1];
            lineNum = Number(m2[2]);
          }
        }
        sites.push(makeCallSite(fnName, rest, lineNum, colNum));
      }
    }
    return sites;
  }

  function formatDefaultV8Stack(err, rawStack) {
    if (typeof rawStack !== 'string') return rawStack;
    if (/\n\s+at /.test(rawStack) || /^\s*at /.test(rawStack)) return rawStack;
    let name = 'Error';
    let message = '';
    try {
      if (err && err.name !== undefined) name = String(err.name);
    } catch {}
    try {
      if (err && err.message !== undefined) message = String(err.message);
    } catch {}
    const header = !name ? message : (!message ? name : `${name}: ${message}`);
    const sites = parseJscStackToCallSites(rawStack);
    if (sites.length === 0) return header || rawStack;
    const frames = sites.map((s) => `    at ${s.toString()}`).join('\n');
    return header ? `${header}\n${frames}` : frames;
  }

  globalThis[Symbol.for('cork.formatPreparedStack')] = function __corkFormatPreparedStack(err, rawStack) {
    const prep = Error.prepareStackTrace;
    if (typeof prep === 'function') {
      const sites = parseJscStackToCallSites(typeof rawStack === 'string' ? rawStack : '');
      return prep(err, sites);
    }
    return formatDefaultV8Stack(err, rawStack);
  };

  if (typeof origCaptureStackTrace === 'function') {
    Error.captureStackTrace = function captureStackTrace(targetObject, constructorOpt) {
      if (typeof Error.prepareStackTrace !== 'function') {
        origCaptureStackTrace.call(Error, targetObject, constructorOpt || captureStackTrace);
        if (targetObject && (typeof targetObject === 'object' || typeof targetObject === 'function')) {
          const rawStack = typeof targetObject.stack === 'string' ? targetObject.stack : '';
          const formatted = formatDefaultV8Stack(targetObject, rawStack);
          if (formatted) {
            try {
              Object.defineProperty(targetObject, 'stack', { __proto__: null,
                value: formatted,
                writable: true,
                enumerable: false,
                configurable: true,
              });
            } catch {}
          }
        }
        return;
      }
      const holder = {};
      origCaptureStackTrace.call(Error, holder, constructorOpt || captureStackTrace);
      const rawStack = typeof holder.stack === 'string' ? holder.stack : '';
      let formatted;
      let hasFormatted = false;
      Object.defineProperty(targetObject, 'stack', {
        configurable: true,
        enumerable: false,
        get() {
          if (!hasFormatted) {
            hasFormatted = true;
            const prep = Error.prepareStackTrace;
            if (typeof prep === 'function') {
              const sites = parseJscStackToCallSites(rawStack);
              formatted = prep(targetObject, sites);
            } else {
              formatted = rawStack;
            }
          }
          return formatted;
        },
        set(v) {
          hasFormatted = true;
          formatted = v;
        },
      });
    };
  }

  if (typeof origStackGet === 'function') {
    const kPreparedStack = Symbol('cork.preparedStack');
    Object.defineProperty(Error.prototype, 'stack', {
      configurable: true,
      enumerable: false,
      get() {
        if (Object.prototype.hasOwnProperty.call(this, kPreparedStack)) {
          return this[kPreparedStack];
        }
        const raw = origStackGet.call(this);
        const prep = Error.prepareStackTrace;
        if (typeof raw === 'string') {
          const prepared = typeof prep === 'function'
            ? prep(this, parseJscStackToCallSites(raw))
            : formatDefaultV8Stack(this, raw);
          if (this !== Error.prototype) {
            try {
              Object.defineProperty(this, kPreparedStack, { __proto__: null,
                value: prepared,
                writable: true,
                configurable: true,
                enumerable: false,
              });
            } catch {}
          }
          return prepared;
        }
        return raw;
      },
      set(v) {
        if (origStackSet) {
          origStackSet.call(this, v);
        }
        try {
          Object.defineProperty(this, kPreparedStack, { __proto__: null,
            value: v,
            writable: true,
            configurable: true,
            enumerable: false,
          });
        } catch {}
      },
    });
  }
})();

// Normalize JSC's multi-line native Function.prototype.toString() output
// ("function foo() {\n    [native code]\n}") to V8/Node's single-line format
// ("function foo() { [native code] }") so packages that stringify functions
// (e.g. HTTP headers / debug formatters) match Node.js behavior.
(function normalizeNativeFunctionToString() {
  const origToString = Function.prototype.toString;
  function toString() {
    if (this === toString) return 'function toString() { [native code] }';
    const s = origToString.call(this);
    if (typeof s === 'string' && s.endsWith('{\n    [native code]\n}')) {
      return s.slice(0, -21) + '{ [native code] }';
    }
    return s;
  }
  Object.defineProperty(Function.prototype, 'toString', { __proto__: null,
    value: toString,
    writable: true,
    enumerable: false,
    configurable: true,
  });
})();
