'use strict';

// Cork util module — Node-compatible util surface.
//
// The inspect()/format() implementations here are a pragmatic port of Node's
// lib/internal/util/inspect.js: reference numbering (<ref *1> / [Circular *N]),
// showHidden function expansion ([length]/[name]/[prototype]), class-name
// prefixes, sparse-array empty-item rendering, and the %s/%d/%i/%f/%j/%o/%O
// semantics of Node's format().

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');
const { validateString } = require('internal/validators');

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------

const kCustomInspect = Symbol.for('nodejs.util.inspect.custom');
const kColorInspect = Symbol.for('nodejs.util.inspect.color');
const kColorInspectDefault = 'enable';

const kDefaultOptions = {
  colors: false,
  depth: 2,
  showHidden: false,
  showProxy: false,
  numericSeparator: false,
  breakLength: 80,
};

// Number formatting with optional 3-digit grouping (numericSeparator).
function groupIntegerDigits(digits) {
  let out = '';
  const len = digits.length;
  for (let i = 0; i < len; i++) {
    if (i > 0 && (len - i) % 3 === 0) out += '_';
    out += digits[i];
  }
  return out;
}

function formatNumber(num, numericSeparator) {
  if (Number.isNaN(num)) return 'NaN';
  if (Object.is(num, -0)) return '-0';
  if (!Number.isFinite(num)) return String(num);
  let s = String(num);
  if (numericSeparator) {
    const m = /^(-?)(\d+)(\.\d+)?$/.exec(s);
    if (m) s = `${m[1]}${groupIntegerDigits(m[2])}${m[3] || ''}`;
  }
  return s;
}

function formatBigIntValue(n, numericSeparator) {
  let s = String(n);
  if (numericSeparator) {
    const m = /^(-?)(\d+)$/.exec(s);
    if (m) s = `${m[1]}${groupIntegerDigits(m[2])}`;
  }
  return s;
}

function quoteString(str) {
  let out = "'";
  for (const ch of str) {
    if (ch === "'") out += "\\'";
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else out += ch;
  }
  return `${out}'`;
}

function getConstructorName(obj) {
  // Port of Node's getConstructorName (lib/internal/util/inspect.js): walk the
  // prototype chain looking for an own, non-anonymous `constructor` property
  // (matching Node's `descriptor.value.name !== ''` check), so prototype
  // objects like Array.prototype / Map.prototype fall through to 'Object'
  // like Node, and plain objects get 'Object' via Object.prototype.constructor.
  let firstProto;
  let receiver = obj;
  const seen = new Set();
  while (receiver) {
    if (seen.has(receiver)) return 'Object';
    seen.add(receiver);
    const desc = Object.getOwnPropertyDescriptor(receiver, 'constructor');
    if (desc !== undefined && typeof desc.value === 'function' &&
        desc.value.name !== '') {
      return String(desc.value.name);
    }
    receiver = Object.getPrototypeOf(receiver);
    if (firstProto === undefined) firstProto = receiver;
  }
  // Exhausted the chain at a null prototype. Node returns null here (the
  // "null prototype" prefix) unless the object's V8 classInfo provides a
  // fallback name — JSC exposes no equivalent, so plain and detached-plain
  // objects both report null, like Node's Object.create(null).
  return null;
}

function getFunctionName(fn) {
  const desc = Object.getOwnPropertyDescriptor(fn, 'name');
  let name = fn.name;
  if (desc && desc.get) {
    try {
      name = desc.get.call(fn);
    } catch (_e) {
      name = '';
    }
  }
  if (name === '') return null;
  const toStringTag = Object.prototype.toString.call(fn);
  if (toStringTag === '[object AsyncFunction]') return `AsyncFunction: ${name}`;
  if (toStringTag === '[object GeneratorFunction]') return `GeneratorFunction: ${name}`;
  if (toStringTag === '[object AsyncGeneratorFunction]') return `AsyncGeneratorFunction: ${name}`;
  if (typeof fn === 'function' && String(fn).startsWith('class ')) return `class ${name}`;
  return `Function: ${name}`;
}

function isFunctionLike(value) {
  return typeof value === 'function';
}

// Reference pre-scan: count occurrences of every object reachable from
// `value` using the same traversal formatValue performs, so objects
// referenced more than once get a `<ref *N>` / `[Circular *N]` id.
// Mirrors Node's countValues: the walk is bounded by the context depth.
function countReferences(value, counts, showHidden, depth, maxDepth) {
  if (value === null) return;
  const type = typeof value;
  if (type !== 'object' && type !== 'function') return;
  const existing = counts.get(value);
  counts.set(value, existing ? existing + 1 : 1);
  if (existing) return; // first visit: recurse
  if (depth > maxDepth) return;
  if (type === 'function') {
    // Every function has a prototype (except arrows/bound arrows), and the
    // prototype's constructor points back — giving every normal function a
    // reference count of at least 2, which is how Node numbers them.
    let proto;
    try {
      proto = value.prototype;
    } catch (_e) {
      proto = undefined;
    }
    if (proto && typeof proto === 'object') {
      counts.set(proto, (counts.get(proto) || 0) + 1);
      if (showHidden) {
        const ctor = proto.constructor;
        counts.set(ctor, (counts.get(ctor) || 0) + 1);
      }
    }
    return;
  }
  for (const key of Object.keys(value)) {
    countReferences(value[key], counts, showHidden, depth + 1, maxDepth);
  }
  if (showHidden) {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === 'length' || key === 'name') continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc && !desc.enumerable) {
        countReferences(value[key], counts, showHidden, depth + 1, maxDepth);
      }
    }
  }
}

function formatPrimitive(ctx, value) {
  const type = typeof value;
  if (type === 'bigint') return `${formatBigIntValue(value, ctx.numericSeparator)}n`;
  if (type === 'number') return formatNumber(value, ctx.numericSeparator);
  if (type === 'string') return quoteString(value);
  if (type === 'symbol') return String(value);
  if (type === 'boolean') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return String(value);
}

function formatValue(ctx, value, recurseTimes) {
  // Primitives.
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return formatPrimitive(ctx, value);
  }

  // Custom inspect hook (util.inspect.custom). Node's formatValue does NOT
  // catch custom-inspect exceptions — a throwing hook propagates out of
  // inspect() (test-event-emitter-errors relies on this: the caller's
  // try/catch then String()-ifies the original object).
  const customInspect = value[kCustomInspect];
  if (typeof customInspect === 'function') {
    const out = customInspect.call(value, ctx.depth - recurseTimes, ctx.options);
    if (typeof out === 'string') return out;
  }

  // Circular / reference handling.
  const refId = ctx.refs.get(value);
  if (refId !== undefined) {
    if (ctx.used.has(value)) return `[Circular *${refId}]`;
    ctx.used.add(value);
  }
  const refPrefix = refId !== undefined ? `<ref *${refId}> ` : '';

  // Functions are not depth-limited (Node's formatFunction).
  if (typeof value === 'function') {
    let fnName;
    try {
      fnName = getFunctionName(value);
    } catch (_e) {
      fnName = null;
    }
    const base = fnName ? `[${fnName}]` : '[Function (anonymous)]';
    if (!ctx.showHidden) return base;
    // showHidden: expand own properties, then [length], [name], [prototype].
    // (Node omits [arguments]/[caller] for strict-mode functions — accessing
    // them throws — so we don't emit them.)
    const props = [];
    for (const key of Object.keys(value)) {
      props.push(`${key}: ${formatValue(ctx, value[key], recurseTimes + 1)}`);
    }
    for (const sym of Object.getOwnPropertySymbols(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, sym);
      if (desc && desc.enumerable) {
        props.push(`[${String(sym)}]: ${formatValue(ctx, value[sym], recurseTimes + 1)}`);
      }
    }
    try {
      props.push(`[length]: ${formatNumber(value.length, ctx.numericSeparator)}`);
    } catch (_e) { /* length getter may throw */ }
    let name = '';
    try {
      const desc = Object.getOwnPropertyDescriptor(value, 'name');
      name = desc && desc.get ? desc.get.call(value) : value.name;
    } catch (_e) { name = ''; }
    props.push(`[name]: ${quoteString(String(name))}`);
    if (value.prototype && typeof value.prototype === 'object') {
      // prototype object: { [constructor]: [Circular *N] }
      const ctor = value.prototype.constructor;
      const ctorId = ctx.refs.get(ctor);
      let ctorStr;
      if (ctorId !== undefined) {
        if (ctx.used.has(ctor)) ctorStr = `[Circular *${ctorId}]`;
        else { ctx.used.add(ctor); ctorStr = `<ref *${ctorId}> ${ctor && typeof ctor === 'function' ? getFunctionNameSafe(ctor) : String(ctor)}`; }
      } else {
        ctorStr = 'function' === typeof ctor ? `[Function: ${ctor.name}]` : String(ctor);
      }
      props.push(`[prototype]: { [constructor]: ${ctorStr} }`);
    }
    const bodyIndent = '  '.repeat(recurseTimes + 1);
    const fnCloseIndent = '  '.repeat(recurseTimes);
    const inner = props.map((p) => `${bodyIndent}${p}`).join(',\n');
    return `${refPrefix}${base} {\n${inner}\n${fnCloseIndent}}`;
  }

  // Depth limit (objects/arrays only; functions already returned). Node
  // prints `[ClassName]` for class instances (e.g. `[FakeInput]`),
  // `[Object: null prototype]` for null-prototype objects, `[Array]` for
  // arrays, and `[Object]` for plain objects.
  const isArray = Array.isArray(value);
  const name = getConstructorName(value);
  if (recurseTimes > ctx.depth) {
    if (isArray) return '[Array]';
    if (name === null) return '[Object: null prototype]';
    if (name !== 'Object') return `[${name}]`;
    return '[Object]';
  }

  // Dates.
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? 'Invalid Date' : value.toISOString();
  }

  // RegExp.
  if (value instanceof RegExp) return String(value);

  // Errors.
  if (value instanceof Error) {
    return `[${value.name}: ${value.message}]`;
  }

  // Class name prefix. Plain Arrays render with plain brackets; array
  // subclasses get a `Name(length) ` prefix, objects get `Name `.
  let prefix = '';
  if (isArray) {
    if (name !== 'Array' && name !== null) {
      prefix = `${name}(${formatNumber(value.length, ctx.numericSeparator)}) `;
    }
  } else if (name === null) {
    prefix = '[Object: null prototype] ';
  } else if (name !== 'Object') {
    prefix = `${name} `;
  }

  const open = isArray ? '[' : '{';
  const close = isArray ? ']' : '}';

  // Collect entries.
  const entries = [];
  if (isArray) {
    for (let i = 0; i < value.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        entries.push(formatValue(ctx, value[i], recurseTimes + 1));
      } else {
        // Count the run of holes.
        let holes = 1;
        while (i + holes < value.length &&
               !Object.prototype.hasOwnProperty.call(value, i + holes)) holes++;
        entries.push(holes === 1 ? '<1 empty item>' : `<${holes} empty items>`);
        i += holes - 1;
      }
    }
    if (ctx.showHidden) entries.push(`[length]: ${formatNumber(value.length, ctx.numericSeparator)}`);
    // Extra own properties beyond indices.
    for (const key of Object.keys(value)) {
      if (!/^\d+$/.test(key)) {
        entries.push(`${key}: ${formatValue(ctx, value[key], recurseTimes + 1)}`);
      }
    }
  } else if (value instanceof Map) {
    for (const [k, v] of value) {
      entries.push(`${formatValue(ctx, k, recurseTimes + 1)} => ${formatValue(ctx, v, recurseTimes + 1)}`);
    }
  } else if (value instanceof Set) {
    for (const v of value) entries.push(formatValue(ctx, v, recurseTimes + 1));
  } else if (value instanceof Set === false && ArrayBuffer.isView(value)) {
    // TypedArray / DataView: use the constructor name.
    const taName = (value.constructor && value.constructor.name) || 'TypedArray';
    const lenPrefix = `${taName}(${value.length})`;
    const items = [];
    for (let i = 0; i < value.length; i++) {
      items.push(formatValue(ctx, value[i], recurseTimes + 1));
    }
    const body = items.join(', ');
    return `${prefix}${lenPrefix} [ ${body} ]`;
  } else if (value instanceof ArrayBuffer ||
             (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
    const abName = (value.constructor && value.constructor.name) || 'ArrayBuffer';
    return `${prefix}${abName} { [byteLength]: ${formatNumber(value.byteLength, ctx.numericSeparator)} }`;
  } else {
    for (const key of Object.keys(value)) {
      const keyStr = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : quoteString(key);
      entries.push(`${keyStr}: ${formatValue(ctx, value[key], recurseTimes + 1)}`);
    }
    for (const sym of Object.getOwnPropertySymbols(value)) {
      // Node's formatValue hides the inspect symbol keys themselves.
      if (sym === kCustomInspect || sym === kColorInspect) continue;
      const desc = Object.getOwnPropertyDescriptor(value, sym);
      if (desc && desc.enumerable) {
        entries.push(`[${String(sym)}]: ${formatValue(ctx, value[sym], recurseTimes + 1)}`);
      }
    }
    if (ctx.showHidden) {
      for (const key of Object.getOwnPropertyNames(value)) {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc && !desc.enumerable) {
          entries.push(`[${key}]: ${formatValue(ctx, value[key], recurseTimes + 1)}`);
        }
      }
    }
  }

  if (entries.length === 0) return `${refPrefix}${prefix}${open}${close}`;
  const inner = entries.join(', ');
  const single = `${prefix}${open} ${inner} ${close}`;
  if (single.length <= ctx.breakLength - 2) return `${refPrefix}${single}`;

  // Multi-line.
  const indent = '  '.repeat(recurseTimes + 1);
  const closeIndent = '  '.repeat(recurseTimes);
  return `${refPrefix}${prefix}${open}\n${entries.map((e) => `${indent}${e}`).join(',\n')}\n${closeIndent}${close}`;
}

// Guard for function-name extraction used in the prototype constructor slot.
function getFunctionNameSafe(fn) {
  try {
    const n = getFunctionName(fn);
    return n ? `[${n}]` : '[Function (anonymous)]';
  } catch (_e) {
    return '[Function (anonymous)]';
  }
}

function formatValueWithRefs(value, ctx, recurseTimes) {
  return formatValue(ctx, value, recurseTimes);
}

function inspect(obj, options = {}) {
  const opts = { ...kDefaultOptions, ...inspect.defaultOptions, ...options };
  const ctx = {
    depth: opts.depth === null ? Infinity : opts.depth,
    showHidden: !!opts.showHidden,
    numericSeparator: !!opts.numericSeparator,
    breakLength: opts.breakLength ?? 80,
    options: opts,
    refs: new Map(),
    used: new Set(),
    refIds: 0,
  };
  // Reference pre-scan.
  const counts = new Map();
  countReferences(obj, counts, ctx.showHidden, 0, ctx.depth);
  for (const [v, c] of counts) {
    if (c >= 2) ctx.refs.set(v, (ctx.refIds += 1));
  }
  const out = formatValueWithRefs(obj, ctx, 0);
  const refPrefix = ctx.refs.has(obj) ? `<ref *${ctx.refs.get(obj)}> ` : '';
  return `${refPrefix}${out}`;
}

// Node's inspect.defaultOptions is mutable; format()/inspect() read it live.
inspect.custom = kCustomInspect;
inspect.defaultOptions = {
  colors: false,
  depth: 2,
  showHidden: false,
  showProxy: false,
  numericSeparator: false,
  breakLength: 80,
};
inspect.colors = {};
inspect.styles = {
  special: 'cyan', number: 'yellow', boolean: 'yellow', undefined: 'grey',
  null: 'bold', string: 'green', date: 'magenta', symbol: 'green',
  regexp: 'red',
};
Object.defineProperty(inspect, 'colors', {
  get() { return {}; },
  set(_v) { void _v; },
  configurable: true,
});

// ---------------------------------------------------------------------------
// format() (printf-style) — port of Node's util.format semantics.
// ---------------------------------------------------------------------------

function stringTag(v) {
  return Object.prototype.toString.call(v);
}

// Built-in toString methods Node's reduceToPrimitiveString treats as
// "default" (never used for %s formatting).
const kDefaultToStrings = new Set([
  Object.prototype.toString,
  Array.prototype.toString,
  Function.prototype.toString,
  Date.prototype.toString,
  RegExp.prototype.toString,
  Error.prototype.toString,
  Symbol.prototype.toString,
  BigInt.prototype.toString,
  Number.prototype.toString,
  String.prototype.toString,
  Boolean.prototype.toString,
  Promise.prototype.toString,
]);

function hasUsableToString(v) {
  // Walk the prototype chain to the first own toString; usable only if it
  // is a custom function, not a built-in default.
  let proto = v;
  while (proto) {
    if (Object.prototype.hasOwnProperty.call(proto, 'toString')) {
      const fn = proto.toString;
      return typeof fn === 'function' && !kDefaultToStrings.has(fn);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

function specString(arg, ctxDefaults) {
  const type = typeof arg;
  if (type === 'string') return arg;
  if (type === 'symbol') return String(arg);
  if (type === 'bigint') return `${formatBigIntValue(arg, ctxDefaults.numericSeparator)}n`;
  if (type === 'number') return formatNumber(arg, ctxDefaults.numericSeparator);
  if (type === 'boolean') return String(arg);
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (type === 'function') {
    try {
      return String(arg);
    } catch (_e) {
      return '[Function]';
    }
  }
  // Objects: own Symbol.toPrimitive wins, then a custom toString, else inspect.
  const toPrimitive = Object.getOwnPropertyDescriptor(arg, Symbol.toPrimitive);
  if (toPrimitive && typeof toPrimitive.value === 'function') {
    try {
      const r = toPrimitive.value.call(arg, 'string');
      return String(r);
    } catch (_e) {
      return inspect(arg, ctxDefaults);
    }
  }
  if (hasUsableToString(arg)) {
    try {
      return String(arg);
    } catch (_e) {
      return '[object Object]';
    }
  }
  return inspect(arg, ctxDefaults);
}

function specNumber(arg, mode, ctxDefaults) {
  // Node's semantics: %d uses Number(), %f uses parseFloat(), %i uses
  // parseInt(). Symbol/boxed primitives throw on String() conversion →
  // 'NaN'. bigint is stringified with its n suffix.
  const type = typeof arg;
  if (type === 'bigint' && mode !== 'f') {
    // %d/%i keep the n suffix; %f converts to a JS number.
    return `${formatBigIntValue(arg, ctxDefaults.numericSeparator)}n`;
  }
  let num;
  try {
    if (mode === 'd') {
      num = Number(arg);
    } else if (mode === 'f') {
      // parseFloat on a symbol throws → NaN, matching Node.
      num = parseFloat(typeof arg === 'string' ? arg : String(arg));
    } else {
      num = parseInt(typeof arg === 'string' ? arg : String(arg), 10);
    }
  } catch (_e) {
    return 'NaN';
  }
  if (mode === 'i') {
    return formatNumber(num, ctxDefaults.numericSeparator);
  }
  return formatNumber(num, ctxDefaults.numericSeparator);
}

function specJSON(arg) {
  try {
    const out = JSON.stringify(arg);
    return out === undefined ? 'undefined' : out;
  } catch (_e) {
    return '[Circular]';
  }
}

const kSpecHandlers = {
  s: (arg, defaults) => specString(arg, { ...defaults, depth: 0 }),
  d: (arg, defaults) => specNumber(arg, 'd', defaults),
  i: (arg, defaults) => specNumber(arg, 'i', defaults),
  f: (arg, defaults) => specNumber(arg, 'f', defaults),
  j: (arg) => specJSON(arg),
  // %o: full depth, hidden properties and proxies visible (Node's
  // inspectStyle, which matches util.inspect with showHidden+showProxy).
  o: (arg, defaults) => inspect(arg, { ...defaults, showHidden: true, showProxy: true, depth: Infinity }),
  // %O: default depth (2), no hidden.
  O: (arg, defaults) => inspect(arg, defaults),
  c: () => '',
};

const kSpecChars = 'sdifjoOc%';

function formatWithOptionsInternal(inspectOptions, ...args) {
  // The spec handlers inspect with the user's options (depth defaults to
  // 2; %s forces 0, %o forces Infinity in the handlers). Trailing args
  // inspect at depth 0 like Node's format().
  const defaults = { ...kDefaultOptions, ...inspect.defaultOptions, ...inspectOptions };
  if (args.length === 0) return '';
  const first = args[0];
  if (typeof first !== 'string') {
    // util.format(v1, v2, ...): strings raw, everything else inspected.
    return args.map((a) => (typeof a === 'string' ? a : inspect(a, defaults))).join(' ');
  }
  let out = '';
  let start = 0;
  let argIndex = 0;
  for (let idx = 0; idx < first.length; idx++) {
    if (first.charCodeAt(idx) !== 37 /* % */) continue;
    const next = idx + 1 < first.length ? first[idx + 1] : '';
    if (next === '%') {
      out += first.slice(start, idx + 1);
      idx++;
      start = idx + 1;
      continue;
    }
    if (kSpecChars.includes(next)) {
      if (argIndex < args.length - 1) {
        out += first.slice(start, idx);
        argIndex++;
        out += kSpecHandlers[next](args[argIndex], defaults);
        idx++;
        start = idx + 1;
      }
      continue;
    }
  }
  out += first.slice(start);
  const trailingOpts = { ...defaults, depth: 0 };
  for (let i = argIndex + 1; i < args.length; i++) {
    const a = args[i];
    out += (typeof a === 'string' ? ` ${a}` : ` ${inspect(a, trailingOpts)}`);
  }
  return out;
}

function formatWithOptions(inspectOptions, ...args) {
  return formatWithOptionsInternal(inspectOptions, ...args);
}

function format(...args) {
  return formatWithOptionsInternal(inspect.defaultOptions, ...args);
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
  if (process.noDeprecation === true) {
    return fn;
  }
  let warned = false;
  function deprecated(...args) {
    if (!warned) {
      warned = true;
      if (process.throwDeprecation) {
        const err = new Error(msg);
        if (code) err.code = code;
        throw err;
      } else if (process.traceDeprecation) {
        console.trace(msg);
      } else {
        process.emitWarning(msg, 'DeprecationWarning', code, deprecated);
      }
    }
    if (new.target) {
      return Reflect.construct(fn, args, new.target);
    }
    return Reflect.apply(fn, this, args);
  }
  Object.setPrototypeOf(deprecated, fn);
  if (fn.prototype) {
    deprecated.prototype = fn.prototype;
  }
  return deprecated;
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

// ---------------------------------------------------------------------------
// getCallSites / styleText / parseEnv helpers
// ---------------------------------------------------------------------------

// Node's `util.getCallSites(frameCount, options)` returns an array of call
// site records. JSC exposes `Error.captureStackTrace`-derived string stacks
// only, so we derive the frames by parsing `new Error().stack`.
function getCallSites(frameCount = 10, options = {}) {
  const limit = typeof frameCount === 'object' && frameCount !== null
    ? (frameCount.frameCount ?? 10) : frameCount;
  if (typeof limit !== 'number' || limit < 1) {
    throw new ERR_INVALID_ARG_TYPE('frameCount', 'a positive number', limit);
  }
  const holder = {};
  if (typeof Error.captureStackTrace === 'function') {
    Error.captureStackTrace(holder, getCallSites);
  } else {
    // Fall back to building a stack string directly.
    Error.stackTraceLimit = Math.max(Error.stackTraceLimit || 0, limit + 2);
    holder.stack = new Error().stack;
  }
  let raw = holder.stack || '';
  if (!raw) {
    raw = new Error().stack || '';
  }
  const lines = String(raw).split('\n');
  const frames = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = /^\s*at\s+(?:(.*?)\s+\()?(.*?):(\d+):(\d+)\)?$/.exec(line);
    if (!m) {
      m = /^\s*(?:(.*?)@)?(.*?):(\d+):(\d+)$/.exec(line);
    }
    if (!m) continue;
    const fn = m[1] || '';
    if (fn === 'getCallSites') continue;
    const ln = parseInt(m[3], 10);
    const col = parseInt(m[4], 10);
    frames.push({
      functionName: fn === 'eval' ? '' : fn,
      scriptId: '0',
      scriptName: m[2],
      lineNumber: ln,
      columnNumber: col,
      column: col,
    });
    if (frames.length >= limit) break;
  }
  return frames;
}

function styleText(format, text, _options) {
  // ANSI SGR codes, mirroring Node's util.styleText keyword mapping.
  const codes = {
    reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23],
    underline: [4, 24], blink: [5, 25], inverse: [7, 27], hidden: [8, 28],
    strikethrough: [9, 29], black: [30, 39], red: [31, 39], green: [32, 39],
    yellow: [33, 39], blue: [34, 39], magenta: [35, 39], cyan: [36, 39],
    white: [37, 39], gray: [90, 39], grey: [90, 39], redBright: [91, 39],
    greenBright: [92, 39], yellowBright: [93, 39], blueBright: [94, 39],
    magentaBright: [95, 39], cyanBright: [96, 39], whiteBright: [97, 39],
  };
  const list = Array.isArray(format) ? format : String(format).split(/[ ,]+/);
  let open = '', close = '';
  for (const name of list) {
    const c = codes[String(name).trim()];
    if (c) { open += `\u001b[${c[0]}m`; close = `\u001b[${c[1]}m` + close; }
  }
  return `${open}${text}${close}`;
}

void EventEmitter;
void validateString;
void stringTag;
void kColorInspect;
void kColorInspectDefault;

const {
  inspect: _inspect,
  format: _format,
  formatWithOptions: _formatWithOptions,
  stripVTControlCharacters,
} = require('internal/util/inspect');

module.exports = {
  format: _format,
  formatWithOptions: _formatWithOptions,
  inspect: _inspect,
  stripVTControlCharacters,
  getCallSites,
  styleText,
  inherits,
  deprecate,
  promisify,
  callbackify(original) {
    if (typeof original !== 'function') throw new TypeError('The "original" argument must be of type Function');
    return function(...args) {
      const cb = args.pop();
      Reflect.apply(original, this, args).then((ret) => cb(null, ret), (rej) => cb(rej === null ? new Error('Rejected with null') : rej));
    };
  },
  isDeepStrictEqual: require('internal/util/comparisons').isDeepStrictEqual,
  types: Object.assign({}, require('internal/util/types'), types),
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
  // Node's util re-exports the same TextDecoder/TextEncoder classes that
  // live on globalThis. Live getters (not snapshot values) so require('util')
  // during bootstrap — before internal/globals has installed them — still
  // resolves to the canonical classes installed on globalThis.
  get TextDecoder() { return globalThis.TextDecoder; },
  get TextEncoder() { return globalThis.TextEncoder; },
  _extend: (origin, add) => {
    if (add === null || typeof add !== 'object') return origin;
    const keys = Object.keys(add);
    let i = keys.length;
    while (i--) origin[keys[i]] = add[keys[i]];
    return origin;
  },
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
