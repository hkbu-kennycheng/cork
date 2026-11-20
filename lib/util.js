'use strict';

// Cork util module — Node-compatible util surface.

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');
const { validateString } = require('internal/validators');

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------

const kColorInspect = Symbol.for('nodejs.util.inspect.color');
const kColorInspectDefault = 'enable';

function formatValue(ctx, value, recurseTimes) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const type = typeof value;
  if (type === 'bigint') return `${value}n`;
  if (type === 'number') {
    if (Object.is(value, -0)) return '-0';
    return String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return String(value);
  if (type === 'symbol') return String(value);
  if (type === 'function') {
    const name = value.name ? `: ${value.name}` : ' (anonymous)';
    return `[Function${name}]`;
  }
  if (recurseTimes > 2) return '[Object]';

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const parts = value.map((v) => formatValue(ctx, v, recurseTimes + 1));
    return `[ ${parts.join(', ')} ]`;
  }

  const tag = Object.prototype.toString.call(value).slice(8, -1);
  if (tag === 'Date') return value.toISOString();
  if (tag === 'RegExp') return String(value);
  if (value instanceof Error) {
    const parts = [`[${value.code ? `${value.code}: ` : ''}${value.name}: ${value.message}`];
    return `${parts.join('')]`;
  }
  if (value instanceof Promise) return 'Promise { <pending> }';

  const keys = Object.keys(value);
  if (keys.length === 0) return '{}';
  const parts = keys.map((k) => `${k}: ${formatValue(ctx, value[k], recurseTimes + 1)}`);
  return `{ ${parts.join(', ')} }`;
}

function inspect(obj, options = {}) {
  const ctx = {
    colors: !!options.colors,
    depth: options.depth ?? 2,
  };
  return formatValue(ctx, obj, 0);
}
inspect.custom = Symbol.for('nodejs.util.inspect.custom');
inspect.defaultOptions = { colors: false, depth: 2, showHidden: false };

// ---------------------------------------------------------------------------
// format() (printf-style)
// ---------------------------------------------------------------------------

const formats = {
  '%s': (v) => (typeof v === 'symbol' ? String(v) : `${v}`),
  '%d': (v) => `${Number(v)}`,
  '%i': (v) => `${parseInt(v, 10)}`,
  '%f': (v) => `${parseFloat(v)}`,
  '%j': (v) => {
    try {
      return JSON.stringify(v);
    } catch {
      return '[Circular]';
    }
  },
  '%o': (v) => inspect(v, { showHidden: true, showProxy: true }),
  '%O': (v) => inspect(v, { showHidden: true, showProxy: true, showProxy: true }),
  '%c': () => '',
  '%s': (v) => `${v}`,
};

function format(...args) {
  let f = args[0];
  let i = 1;
  if (typeof f !== 'string') {
    return args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' ');
  }
  let result = '';
  let start = 0;
  for (let idx = 0; idx < f.length; idx++) {
    const code = f.charCodeAt(idx);
    if (code === 37 /*%*/) {
      const next = f.charCodeAt(idx + 1);
      if (next === 37) {
        result += f.slice(start, idx + 1);
        idx++;
        start = idx + 1;
        continue;
      }
      const fmt = f.slice(idx, idx + 2);
      if (fmt in formats && i < args.length) {
        result += f.slice(start, idx);
        result += formats[fmt](args[i]);
        i++;
        idx++;
        start = idx + 1;
      }
    }
  }
  result += f.slice(start);
  while (i < args.length) {
    const a = args[i++];
    result += (typeof a === 'string' ? ` ${a}` : ` ${inspect(a)}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// inherits, deprecate, promisify
// ---------------------------------------------------------------------------

const { EventEmitter } = require('events');

function inherits(ctor, superCtor) {
  if (ctor === undefined || ctor === null) {
    throw new ERR_INVALID_ARG_TYPE('ctor', ['Function', 'null', 'undefined'], ctor);
  }
  if (superCtor === undefined || superCtor === null) {
    throw new ERR_INVALID_ARG_TYPE('superCtor', ['Function', 'null', 'undefined'], superCtor);
  }
  if (typeof superCtor === 'function') {
    Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
    Object.setPrototypeOf(ctor, superCtor);
  }
}

const kCustomPromisifiedSymbol = Symbol.for('nodejs.util.promisify.custom');

function promisify(original) {
  if (typeof original !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('original', ['Function', 'Function with custom promisify symbol'], original);
  }
  if (original[kCustomPromisifiedSymbol]) {
    const fn = original[kCustomPromisifiedSymbol];
    if (typeof fn !== 'function') {
      throw new ERR_INVALID_ARG_TYPE('util.promisify(original) symbol', 'function', fn);
    }
    return fn;
  }
  function fn(...args) {
    return new Promise((resolve, reject) => {
      args.push((err, ...values) => {
        if (err) {
          reject(err);
        } else if (values.length > 1) {
          resolve(values);
        } else {
          resolve(values[0]);
        }
      });
      original.apply(this, args);
    });
  }
  Object.defineProperty(fn, kCustomPromisifiedSymbol, {
    value: fn, enumerable: false, writable: false, configurable: true,
  });
  Object.setPrototypeOf(fn, original);
  return fn;
}
promisify.custom = kCustomPromisifiedSymbol;

function deprecate(fn, msg, code) {
  return function deprecated(...args) {
    const emitted = deprecate.emitted.get(fn) ?? false;
    if (!emitted) {
      deprecate.emitted.set(fn, true);
      console.warn(`${code ? `(${code}) ` : ''}${msg}`);
    }
    return fn.apply(this, args);
  };
}
deprecate.emitted = new Map();

// ---------------------------------------------------------------------------
// type checks
// ---------------------------------------------------------------------------

const types = {
  isArray(value) { return Array.isArray(value); },
  isBoolean(value) { return typeof value === 'boolean'; },
  isBuffer(value) { return value != null && value._isBuffer === true; },
  isDate(value) { return value instanceof Date; },
  isRegExp(value) { return value instanceof RegExp; },
  isNativeError(value) { return Object.prototype.toString.call(value) === '[object Error]'; },
  isNumber(value) { return typeof value === 'number'; },
  isBigInt(value) { return typeof value === 'bigint'; },
  isFunction(value) { return typeof value === 'function'; },
  isNull(value) { return value === null; },
  isNullOrUndefined(value) { return value === null || value === undefined; },
  isObject(value) { return (typeof value === 'object' && value !== null) || typeof value === 'function'; },
  isPrimitive(value) { return value === null || (typeof value !== 'object' && typeof value !== 'function'); },
  isString(value) { return typeof value === 'string'; },
  isSymbol(value) { return typeof value === 'symbol'; },
  isUndefined(value) { return value === undefined; },
  isFunction(value) { return typeof value === 'function'; },
};

function getStyle(name, fallback = 'reset') {
  return fallback;
}

// ---------------------------------------------------------------------------
// exports
// ---------------------------------------------------------------------------

module.exports = {
  format,
  inspect,
  inherits,
  deprecate,
  promisify,
  types,
  // Type-check shortcuts (Node re-exports these at top level).
  isArray: types.isArray,
  isBoolean: types.isBoolean,
  isBuffer: types.isBuffer,
  isDate: types.isDate,
  isRegExp: types.isRegExp,
  isNativeError: types.isNativeError,
  isNumber: types.isNumber,
  isBigInt: types.isBigInt,
  isFunction: types.isFunction,
  isNull: types.isNull,
  isNullOrUndefined: types.isNullOrUndefined,
  isObject: types.isObject,
  isPrimitive: types.isPrimitive,
  isString: types.isString,
  isSymbol: types.isSymbol,
  isUndefined: types.isUndefined,
  // Debuglog
  debuglog(section) {
    let debug = false;
    const env = process.env.NODE_DEBUG || '';
    if (!section) {
      debug = /\bALL\b/.test(env);
    } else {
      debug = new RegExp(`\\b${section}\\b`, 'i').test(env);
    }
    function log(...args) {
      if (debug) console.debug(`${section}:`, ...args);
    }
    log.debug = debug;
    log.log = log;
    return log;
  },
  // Stub for Node's TextDecoder/TextEncoder (global; exposed for compat).
  TextDecoder: globalThis.TextDecoder,
  TextEncoder: globalThis.TextEncoder,
  parseEnv: (env) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v])),
  getSystemErrorName: (code) => {
    const names = {
      0: 'OK', [-1]: 'EPERM', [-2]: 'ENOENT', [-13]: 'EACCES',
      [-17]: 'EEXIST', [-21]: 'EISDIR', [-20]: 'ENOTDIR', [-39]: 'ENOTEMPTY',
    };
    return names[code] ?? `UNKNOWN(${code})`;
  },
  getSystemErrorMap: () => new Map(Object.entries({
    0: { message: 'OK', errno: 0, code: 'OK' },
  })),
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return '[Module util]';
  },
};
