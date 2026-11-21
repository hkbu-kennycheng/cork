'use strict';

// Cork internal/console/constructor — Console class shared by the global
// console and user-constructed Console instances.

const util = require('util');
const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');

const kFormatOptions = Symbol('kFormatOptions');
const kConsoleOptions = Symbol('kConsoleOptions');
const kGroupIndent = Symbol('kGroupIndent');

const kColorInspectOptions = { colors: true };
const kDefaultInspectOptions = { colors: false };

const kBindStreamsLazy = (self, method) => function (...args) {
  self[kConsoleOptions].stderr; // trigger lazy getters
  method.apply(self, args);
};

function formatWithOptions(inspectOptions, format, ...args) {
  // Reuse util.format's formatting with the given inspect options.
  return util.format(format, ...args);
}

function Console(options = {}, stream = process.stdout, stderr = process.stderr,
                  inspectOptions = kDefaultInspectOptions) {
  const self = this;

  // Allow: new Console(stdout, stderr) / new Console({ stdout, stderr })
  let stdout;
  let stderrStream;
  if (typeof options === 'object' && options !== null &&
      (typeof options.stdout === 'object' || typeof options.stderr === 'object')) {
    stdout = options.stdout;
    stderrStream = options.stderr ?? stdout;
  } else {
    stdout = options;
    stderrStream = stream;
  }
  if (stdout === undefined) stdout = process.stdout;
  if (stderrStream === undefined) stderrStream = process.stderr;

  Object.defineProperties(this, {
    [kConsoleOptions]: {
      value: {
        get stdout() { return stdout; },
        get stderr() { return stderrStream; },
      },
    },
    [kGroupIndent]: { value: '', writable: true, enumerable: false },
    [kFormatOptions]: { value: { colors: false, ...inspectOptions }, writable: true },
  });
}

function _getStream(self, isStderr) {
  return isStderr ? self[kConsoleOptions].stderr : self[kConsoleOptions].stdout;
}

function _write(self, isStderr, msg) {
  const stream = _getStream(self, isStderr);
  if (stream && typeof stream.write === 'function') {
    stream.write(msg);
  }
}

function _format(self, fmt, args) {
  const indent = self[kGroupIndent];
  const message = util.format(fmt, ...args);
  return indent ? `${indent}${message}` : message;
}

const log = function (...args) {
  _write(this, false, `${_format(this, args[0], args.slice(1))}\n`);
};
const info = log;
const debug = log;
const trace = function (...args) {
  const err = { stack: new Error().stack, message: util.format(...args) };
  _write(this, false, `${_format(this, 'Trace: %s', [args.join(' ')])}\n`);
};

const error = function (...args) {
  _write(this, true, `${_format(this, args[0], args.slice(1))}\n`);
};
const warn = error;

Console.prototype.log = log;
Console.prototype.info = info;
Console.prototype.debug = debug;
Console.prototype.dir = function (obj, options = {}) {
  _write(this, false, `${_format(this, '%s', [util.inspect(obj, { colors: false, ...options })])}\n`);
};
Console.prototype.dirxml = Console.prototype.dir;
Console.prototype.trace = trace;
Console.prototype.error = error;
Console.prototype.warn = warn;
Console.prototype.log = log;
Console.prototype.assert = function (value, ...args) {
  if (!value) {
    const message = args.length > 0 ? args.shift() : 'console.assert';
    _write(this, true, `Assertion failed: ${_format(this, message, args)}\n`);
  }
};
Console.prototype.count = function (label = 'default') {
  this._countMap = this._countMap ?? new Map();
  const count = (this._countMap.get(label) ?? 0) + 1;
  this._countMap.set(label, count);
  _write(this, false, `${label}: ${count}\n`);
};
Console.prototype.countReset = function (label = 'default') {
  this._countMap = this._countMap ?? new Map();
  this._countMap.set(label, 0);
};
Console.prototype.time = function (label = 'default') {
  this._timerMap = this._timerMap ?? new Map();
  this._timerMap.set(label, process.hrtime.bigint());
};
Console.prototype.timeLog = function (label = 'default', ...args) {
  this._timerMap = this._timerMap ?? new Map();
  if (!this._timerMap.has(label)) {
    _write(this, true, `${label}: 0ms\n`);
    return;
  }
  const ns = process.hrtime.bigint() - this._timerMap.get(label);
  const ms = Number(ns) / 1e6;
  const prefix = `${label}: ${ms.toFixed(3)}ms`;
  _write(this, false, args.length ? `${prefix} ${util.format(...args)}\n` : `${prefix}\n`);
};
Console.prototype.timeEnd = function (label = 'default', ...args) {
  this._timerMap = this._timerMap ?? new Map();
  if (!this._timerMap.has(label)) {
    _write(this, true, `${label}: 0ms\n`);
    return;
  }
  const ns = process.hrtime.bigint() - this._timerMap.get(label);
  this._timerMap.delete(label);
  const ms = Number(ns) / 1e6;
  const prefix = `${label}: ${ms.toFixed(3)}ms`;
  _write(this, false, args.length ? `${prefix} ${util.format(...args)}\n` : `${prefix}\n`);
};
Console.prototype.clear = function () {
  // ANSI clear.
  _write(this, false, '\x1B[2J\x1B[0f');
};
Console.prototype.group = function (...args) {
  if (args.length > 0) _write(this, false, `${_format(this, args[0], args.slice(1))}\n`);
  this[kGroupIndent] += '  ';
};
Console.prototype.groupCollapsed = Console.prototype.group;
Console.prototype.groupEnd = function () {
  this[kGroupIndent] = this[kGroupIndent].slice(2);
};
Console.prototype.table = function (data) {
  _write(this, false, `${util.inspect(data)}\n`);
};

// Node exposes a Console instance's methods pre-bound; user code relies on
// `console.log.length` and `name` for tests.
for (const m of ['log', 'info', 'debug', 'trace', 'error', 'warn', 'dir',
                  'dirxml', 'assert', 'count', 'countReset', 'time',
                  'timeLog', 'timeEnd', 'clear', 'group', 'groupCollapsed',
                  'groupEnd', 'table']) {
  const method = Console.prototype[m];
  Console.prototype[m] = function (...args) {
    return method.apply(this, args);
  };
  // Function `name` is writable:false — assignment throws in strict mode;
  // it is configurable:true, so defineProperty sets it.
  Object.defineProperty(Console.prototype[m], 'name', {
    value: m,
    configurable: true,
  });
}

module.exports = {
  Console,
  formatWithOptions,
  kColorInspectOptions,
  kDefaultInspectOptions,
};
