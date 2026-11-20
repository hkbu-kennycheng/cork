'use strict';

// Cork assert module — Node-compatible assert (subset of Node's assert).
// Implements assert.ok/equal/strictEqual/deepStrictEqual/throws/rejects/
// ifError/fail/doesNotThrow, with ERR_ASSERTION errors.

const {
  codes: { ERR_ASSERTION },
} = require('internal/errors');

function formatValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'function') return `[Function: ${value.name || 'anonymous'}]`;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function assert(value, message) {
  if (!value) {
    if (message instanceof Error) throw message;
    throw new ERR_ASSERTION(message || 'The expression evaluated to a falsy value');
  }
}
assert.ok = assert;

function strictEqual(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(
      `${msg}Expected values to be strictly equal:\n\n` +
      `${formatValue(actual)} !== ${formatValue(expected)}\n`
    );
  }
}

function notStrictEqual(actual, expected, message) {
  if (Object.is(actual, expected)) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}Expected "actual" to not be strictly equal to:\n${formatValue(expected)}`);
  }
}

function looseEqual(actual, expected, message) {
  /* eslint-disable-next-line eqeqeq */
  if (actual != expected) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(
      `${msg}Expected values to be loosely equal:\n${formatValue(actual)} != ${formatValue(expected)}`
    );
  }
}

function notLooseEqual(actual, expected, message) {
  /* eslint-disable-next-line eqeqeq */
  if (actual == expected) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}Expected values to not be loosely equal`);
  }
}

function deepEqualImpl(a, b, seen, strict) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof RegExp && b instanceof RegExp) return String(a) === String(b);
  if (a instanceof Error && b instanceof Error) {
    return a.name === b.name && a.message === b.message;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (strict) {
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  if (seen.has(a)) return seen.get(a) === b;
  seen.set(a, b);
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqualImpl(a[key], b[key], seen, strict)) return false;
  }
  return true;
}

function deepEqual(actual, expected, message) {
  if (!deepEqualImpl(actual, expected, new Map(), false)) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}Expected values to be loosely deep-equal:\n${formatValue(actual)}\nshould loosely deep-equal\n${formatValue(expected)}`);
  }
}

function deepStrictEqual(actual, expected, message) {
  if (!deepEqualImpl(actual, expected, new Map(), true)) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}Expected values to be strictly deep-equal:\n${formatValue(actual)}\nshould strictly deep-equal\n${formatValue(expected)}`);
  }
}

function notDeepEqual(actual, expected, message) {
  if (deepEqualImpl(actual, expected, new Map(), false)) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}Expected values to not be loosely deep-equal`);
  }
}

function notDeepStrictEqual(actual, expected, message) {
  if (deepEqualImpl(actual, expected, new Map(), true)) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}Expected values to not be strictly deep-equal`);
  }
}

function matchExceptionFn(actual, expected) {
  if (typeof expected === 'function') {
    // Class/constructor: instanceof.
    if (expected.prototype !== undefined && (actual instanceof expected)) return true;
    // Predicate function.
    return expected(actual) === true;
  }
  if (expected instanceof RegExp) return expected.test(actual.message);
  if (expected instanceof Error) {
    return actual.name === expected.name && actual.message === expected.message;
  }
  if (typeof expected === 'object' && expected !== null) {
    for (const key of Object.keys(expected)) {
      const expectedVal = expected[key];
      const actualVal = actual[key];
      if (expectedVal instanceof RegExp) {
        if (!expectedVal.test(String(actualVal))) return false;
      } else if (typeof expectedVal === 'object' && expectedVal !== null) {
        if (!deepEqualImpl(actualVal, expectedVal, new Map(), false)) return false;
      } else if (!Object.is(actualVal, expectedVal)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function throws(fn, expected, message) {
  if (typeof fn !== 'function') {
    throw new ERR_ASSERTION('The "fn" argument must be a function');
  }
  let thrown;
  let didThrow = false;
  try {
    fn();
  } catch (err) {
    didThrow = true;
    thrown = err;
  }
  const msg = message ? `${message}: ` : '';
  if (!didThrow) {
    throw new ERR_ASSERTION(`${msg}Missing expected exception.`);
  }
  if (expected !== undefined && expected !== null) {
    if (!matchExceptionFn(thrown, expected)) {
      const e = new ERR_ASSERTION(`${msg}The input did not match the expected error.`);
      e.generatedMessage = true;
      e.code = 'ERR_ASSERTION';
      e.actual = thrown;
      e.expected = expected;
      e.operator = 'throws';
      throw e;
    }
  }
  return thrown;
}

function doesNotThrow(fn, expected, message) {
  if (typeof fn !== 'function') {
    throw new ERR_ASSERTION('The "fn" argument must be a function');
  }
  const msg = message ? `${message}: ` : '';
  try {
    fn();
  } catch (err) {
    throw new ERR_ASSERTION(`${msg}Got unwanted exception: ${err && err.message}`);
  }
}

async function rejects(promise, expected, message) {
  if (typeof promise?.then !== 'function') {
    if (typeof promise === 'function') promise = promise();
    if (typeof promise?.then !== 'function') {
      throw new ERR_ASSERTION('The "promise" argument must be a Promise.');
    }
  }
  const msg = message ? `${message}: ` : '';
  let thrown;
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    thrown = err;
  }
  if (!rejected) {
    throw new ERR_ASSERTION(`${msg}Missing expected rejection.`);
  }
  if (expected !== undefined && expected !== null) {
    if (!matchExceptionFn(thrown, expected)) {
      const e = new ERR_ASSERTION(`${msg}The input did not match the expected rejection reason.`);
      e.code = 'ERR_ASSERTION';
      e.actual = thrown;
      e.expected = expected;
      e.operator = 'rejects';
      throw e;
    }
  }
  return thrown;
}

async function doesNotReject(promise, expected, message) {
  if (typeof promise?.then !== 'function') {
    if (typeof promise === 'function') promise = promise();
    if (typeof promise?.then !== 'function') {
      throw new ERR_ASSERTION('The "promise" argument must be a Promise.');
    }
  }
  const msg = message ? `${message}: ` : '';
  try {
    await promise;
  } catch (err) {
    throw new ERR_ASSERTION(`${msg}Got unwanted rejection: ${err && err.message}`);
  }
}

function ifError(value) {
  if (value !== null && value !== undefined) {
    if (value instanceof Error) throw value;
    throw new ERR_ASSERTION(`ifError got unwanted exception: ${formatValue(value)}`);
  }
}

function fail(message) {
  const err = new ERR_ASSERTION(message || 'Failed');
  err.operator = 'fail';
  throw err;
}

function match(value, regExp, message) {
  if (!regExp.test(String(value))) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}The input did not match the regular expression ${String(regExp)}. Input:\n${formatValue(value)}`);
  }
}

function doesNotMatch(value, regExp, message) {
  if (regExp.test(String(value))) {
    const msg = message ? `${message}: ` : '';
    throw new ERR_ASSERTION(`${msg}The input was expected to not match the regular expression ${String(regExp)}. Input:\n${formatValue(value)}`);
  }
}

assert.equal = looseEqual;
assert.notEqual = notLooseEqual;
assert.strictEqual = strictEqual;
assert.notStrictEqual = notStrictEqual;
assert.deepEqual = deepEqual;
assert.notDeepEqual = notDeepEqual;
assert.deepStrictEqual = deepStrictEqual;
assert.notDeepStrictEqual = notDeepStrictEqual;
assert.throws = throws;
assert.doesNotThrow = doesNotThrow;
assert.rejects = rejects;
assert.doesNotReject = doesNotReject;
assert.ifError = ifError;
assert.fail = fail;
assert.match = match;
assert.doesNotMatch = doesNotMatch;
assert.Assertion = function Assertion(value, message, operator) {
  if (!value) throw new ERR_ASSERTION(message);
};
assert.CallTracker = class CallTracker {
  constructor() { this._calls = []; }
  verify() {}
  exact() { return () => {}; }
  atLeast() { return () => {}; }
  atMost() { return () => {}; }
  calls() { return () => {}; }
};

module.exports = assert;
module.exports.strict = Object.assign(function (v, m) { assert(v, m); }, {
  equal: strictEqual,
  notEqual: notStrictEqual,
  deepEqual: deepStrictEqual,
  notDeepEqual: notDeepStrictEqual,
  throws,
  rejects,
});
