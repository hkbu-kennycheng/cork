'use strict';

// Cork assert module — Node-compatible assert (port of Node's lib/assert.js
// semantics: AssertionError with generated messages, throws/rejects matching
// against Error/RegExp/class/predicate, CallTracker, partialDeepStrictEqual,
// the assert.Assert class, assert.fail overloads, ifError, match/doesNotMatch).

const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_MISSING_ARGS,
  },
} = require('internal/errors');

const { AssertionError } = require('internal/assert/assertion_error');
const { isDeepEqual, isDeepStrictEqual, partialDeepEqual } = require('internal/util/comparisons');
const CallTracker = require('internal/assert/calltracker');
const { inspect } = require('util');
const { isRegExp, isStringObject } = require('internal/util/types');

// `new assert.Assertion(...)` is an alias for `new AssertionError(...)` with
// the operator '=='.
function Assertion(...args) {
  return new AssertionError(...args);
}
Assertion.prototype = AssertionError.prototype;

function fail(...args) {
  // Node's fail(): fail(), fail(message), fail(message, actual, expected).
  let message;
  let operator = 'fail';
  if (args.length === 0) {
    message = 'Failed';
  } else {
    const first = args[0];
    if (first instanceof Error) throw first;
    message = typeof first === 'string' ? first : inspect(first);
    if (args.length > 1) message = `${args[0]}\n${args[1]}`;
  }
  throw new AssertionError({
    message,
    operator,
    stackStartFn: fail,
  });
}

function ok(value, message) {
  if (!value) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      message: message == null
        ? 'The expression evaluated to a falsy value:\n\n  assert.ok'
        : String(message),
      operator: '==',
      stackStartFn: ok,
    });
  }
}

function strictEqual(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'strictEqual',
      stackStartFn: strictEqual,
    });
  }
}

function notStrictEqual(actual, expected, message) {
  if (Object.is(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'notStrictEqual',
      stackStartFn: notStrictEqual,
    });
  }
}

function looseEqual(a, b) {
  // Node's looseEqual: `==` for primitives, plus the NaN special case
  // (NaN is loosely equal to itself; 0/-0 are loosely equal via `==`).
  // eslint-disable-next-line eqeqeq
  if (a == b) return true;
  return a !== a && b !== b;
}

function equal(actual, expected, message) {
  if (!looseEqual(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: '==',
      stackStartFn: equal,
    });
  }
}

function notEqual(actual, expected, message) {
  if (looseEqual(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: '!=',
      stackStartFn: notEqual,
    });
  }
}

function deepEqual(actual, expected, message) {
  if (arguments.length < 2) {
    throw new ERR_MISSING_ARGS('actual', 'expected');
  }
  if (!isDeepEqual(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'deepEqual',
      stackStartFn: deepEqual,
    });
  }
}

function notDeepEqual(actual, expected, message) {
  if (arguments.length < 2) {
    throw new ERR_MISSING_ARGS('actual', 'expected');
  }
  if (isDeepEqual(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'notDeepEqual',
      stackStartFn: notDeepEqual,
    });
  }
}

function deepStrictEqual(actual, expected, message) {
  if (arguments.length < 2) {
    throw new ERR_MISSING_ARGS('actual', 'expected');
  }
  if (!isDeepStrictEqual(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'deepStrictEqual',
      stackStartFn: deepStrictEqual,
    });
  }
}

function notDeepStrictEqual(actual, expected, message) {
  if (arguments.length < 2) {
    throw new ERR_MISSING_ARGS('actual', 'expected');
  }
  if (isDeepStrictEqual(actual, expected)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'notDeepStrictEqual',
      stackStartFn: notDeepStrictEqual,
    });
  }
}

function partialDeepStrictEqual(actual, expected, message) {
  if (arguments.length < 2) {
    throw new ERR_MISSING_ARGS('actual', 'expected');
  }
  if (!partialDeepEqual(actual, expected, true)) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      actual,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'partialDeepStrictEqual',
      stackStartFn: partialDeepStrictEqual,
    });
  }
}

// ---------------------------------------------------------------------------
// throws / rejects / doesNotThrow / doesNotReject matching
// ---------------------------------------------------------------------------

function isNativeErrorLike(err) {
  // Node's `isNativeError`: the @@toStringTag check is realm-independent, so
  // errors created inside a vm context (whose Error.prototype differs from the
  // main realm's) are recognized as native errors. `instanceof Error` fails
  // across realms.
  return Object.prototype.toString.call(err) === '[object Error]';
}

function validateFnAndError(fn, error, name, fnName) {
  if (typeof fn !== 'function') {
    throw new ERR_INVALID_ARG_TYPE(fnName, 'function', fn);
  }
  void error;
  void name;
}

function expectedException(actual, expected) {
  if (actual === expected) return true;

  if (isStringObject(expected)) {
    return actual === expected.valueOf();
  }

  if (isRegExp(expected)) {
    // Node matches the RegExp against String(actual) (e.g.
    // "Error: setMulticastTTL EINVAL"), not the bare message.
    return expected.test(isStringObject(actual) ? String(actual) : String(actual));
  }

  if (typeof expected === 'function') {
    // Class / constructor.
    if (expected.prototype !== undefined && actual instanceof expected) {
      return true;
    }
    // Predicate function.
    try {
      if (expected.call({}, actual) === true) return true;
    } catch (_e) { /* fallthrough */ }
    return false;
  }

  if (isNativeErrorLike(expected)) {
    // Error instance: name + message equality.
    return actual !== null && typeof actual === 'object' &&
      actual.name === expected.name &&
      actual.message === expected.message;
  }

  if (typeof expected === 'object' && expected !== null) {
    // Validation object: every key present in expected must match.
    return validateError(actual, expected);
  }

  return false;
}

function validateError(actual, expected) {
  if (typeof actual !== 'object' || actual === null) return false;
  for (const key of Object.keys(expected)) {
    const expectedVal = expected[key];
    let actualVal;
    try {
      actualVal = actual[key];
    } catch (_e) {
      return false;
    }
    if (isRegExp(expectedVal)) {
      if (typeof actualVal !== 'string' && typeof actualVal !== 'symbol') {
        return false;
      }
      if (!expectedVal.test(
        typeof actualVal === 'symbol' ? String(actualVal) : String(actualVal))) {
        return false;
      }
    } else if (typeof expectedVal === 'object' && expectedVal !== null) {
      if (!isDeepEqual(actualVal, expectedVal)) return false;
    } else if (typeof expectedVal === 'string') {
      if (typeof actualVal !== 'string') {
        // Coerce for keys like `code`, `name`, `message`.
        if (String(actualVal) !== expectedVal) return false;
      } else if (actualVal !== expectedVal) {
        return false;
      }
    } else {
      if (!Object.is(actualVal, expectedVal)) return false;
    }
  }
  return true;
}

function getErrorMessage(err) {
  return err && err.message ? String(err.message) : String(err);
}

function throws(fn, expected, message) {
  validateFnAndError(fn, expected, 'expected', 'fn');
  let thrown;
  let caught = false;
  try {
    fn();
  } catch (err) {
    caught = true;
    thrown = err;
  }
  if (!caught) {
    const prefix = message == null ? '' : `${message}: `;
    const details = thrown === undefined ? '' : inspect(thrown);
    throw new AssertionError({
      actual: thrown,
      message: `${prefix}Missing expected exception.${details ? `\n${details}` : ''}`,
      operator: 'throws',
      stackStartFn: throws,
    });
  }
  if (expected !== undefined && expected !== null &&
      expected !== false && expected !== '' &&
      !expectedException(thrown, expected)) {
    const prefix = message == null ? '' : `${message}: `;
    const err = new AssertionError({
      actual: thrown,
      expected,
      message: message == null ? undefined : String(message),
      operator: 'throws',
      stackStartFn: throws,
    });
    if (err.generatedMessage) {
      err.message = `${prefix}The input did not match the expected error.${prefix && ' '}` +
        (isRegExp(expected)
          ? `Expression: ${String(expected)}\nInput:\n\n${getErrorMessage(thrown)}\n`
          : `Input:\n\n${getErrorMessage(thrown)}\n`);
    }
    throw err;
  }
  return thrown;
}

function doesNotThrow(fn, expected, message) {
  validateFnAndError(fn, expected, 'expected', 'fn');
  try {
    fn();
  } catch (err) {
    const prefix = message == null ? '' : `${message}: `;
    const isExpected = expected === undefined || expected === null ||
      expectedException(err, expected);
    if (!isExpected) throw err;
    throw new AssertionError({
      message: `${prefix}Got unwanted exception.\nProvided arguments: ${String(fn)}`,
      operator: 'doesNotThrow',
      stackStartFn: doesNotThrow,
    });
  }
}

async function rejects(promise, expected, message) {
  const validated = toPromise(promise, 'rejects');
  let thrown;
  let caught = false;
  try {
    await validated;
  } catch (err) {
    caught = true;
    thrown = err;
  }
  if (!caught) {
    throw new AssertionError({
      message: `${message == null ? '' : `${message}: `}Missing expected rejection.`,
      operator: 'rejects',
      stackStartFn: rejects,
    });
  }
  if (expected !== undefined && expected !== null &&
      expected !== false && expected !== '' &&
      !expectedException(thrown, expected)) {
    const prefix = message == null ? '' : `${message}: `;
    const err = new AssertionError({
      actual: thrown,
      expected,
      operator: 'rejects',
      stackStartFn: rejects,
    });
    err.message = `${prefix}The input did not match the expected rejection reason.` +
      (isRegExp(expected) ? `Expression: ${String(expected)}` : '');
    throw err;
  }
  return thrown;
}

async function doesNotReject(promise, expected, message) {
  const validated = toPromise(promise, 'doesNotReject');
  try {
    await validated;
  } catch (err) {
    const isExpected = expected === undefined || expected === null ||
      expectedException(err, expected);
    if (!isExpected) throw err;
    throw new AssertionError({
      message: `${message == null ? '' : `${message}: `}Got unwanted rejection.`,
      operator: 'doesNotReject',
      stackStartFn: doesNotReject,
    });
  }
}

function toPromise(promise, name) {
  if (promise === null || promise === undefined) {
    if (typeof promise !== 'undefined' && promise !== null) {
      // continue below
    }
  }
  if (promise && typeof promise.then === 'function' &&
      typeof promise.catch === 'function') {
    return Promise.resolve(promise);
  }
  if (typeof promise === 'function') {
    const result = promise();
    if (result && typeof result.then === 'function' &&
        typeof result.catch === 'function') {
      return Promise.resolve(result);
    }
    throw new ERR_INVALID_RETURN_VALUE('instance of Promise', name, result);
  }
  if (typeof promise !== 'object') {
    throw new ERR_INVALID_ARG_TYPE(name, ['Promise', 'function => Promise', 'Thenable'], promise);
  }
  const then = promise.then;
  const catchFn = promise.catch;
  if (typeof then !== 'function') {
    throw new ERR_INVALID_ARG_TYPE(name, ['instance of Promise', 'function => Promise', 'Thenable'], promise);
  }
  if (typeof catchFn !== 'function') {
    throw new ERR_INVALID_RETURN_VALUE('instance of Promise', name, promise);
  }
  return new Promise((resolve, reject) => {
    function rejectPromise(err) { reject(err); }
    try {
      then.call(promise, resolve, rejectPromise);
    } catch (err) {
      rejectPromise(err);
    }
  });
}

function ifError(value) {
  if (value !== null && value !== undefined) {
    throw value;
  }
}

function match(value, regExp, message) {
  if (!isRegExp(regExp)) {
    throw new ERR_INVALID_ARG_TYPE('regexp', 'instance of RegExp', regExp);
  }
  if (typeof value !== 'string' && typeof value !== 'symbol') {
    throw new ERR_INVALID_ARG_TYPE('string', ['string', 'symbol'], value);
  }
  if (!regExp.test(typeof value === 'symbol' ? String(value) : value)) {
    const prefix = message == null ? '' : `${message}: `;
    throw new AssertionError({
      actual: value,
      expected: regExp,
      message: `${prefix}The input did not match the regular expression ${String(regExp)}.` +
        ` Input:\n\n${inspect(value)}\n`,
      operator: 'match',
      stackStartFn: match,
    });
  }
}

function doesNotMatch(value, regExp, message) {
  if (!isRegExp(regExp)) {
    throw new ERR_INVALID_ARG_TYPE('regexp', 'instance of RegExp', regExp);
  }
  if (typeof value !== 'string' && typeof value !== 'symbol') {
    throw new ERR_INVALID_ARG_TYPE('string', ['string', 'symbol'], value);
  }
  if (regExp.test(typeof value === 'symbol' ? String(value) : value)) {
    const prefix = message == null ? '' : `${message}: `;
    throw new AssertionError({
      actual: value,
      expected: regExp,
      message: `${prefix}The input was expected to not match the regular expression ` +
        `${String(regExp)}. Input:\n\n${inspect(value)}\n`,
      operator: 'doesNotMatch',
      stackStartFn: doesNotMatch,
    });
  }
}

// ---------------------------------------------------------------------------
// assert.Assert class
// ---------------------------------------------------------------------------

class Assert {
  constructor(options = {}) {
    // Node validates { message, operator, stackStartFn, actual, expected, diff }
    const keys = Object.keys(options);
    const allowed = new Set([
      'message', 'operator', 'stackStartFn', 'actual', 'expected', 'diff',
    ]);
    for (const key of keys) {
      if (!allowed.has(key)) {
        throw new ERR_INVALID_ARG_VALUE(
          `options.${key}`, options[key], 'is an invalid option name');
      }
    }
    const { diff } = options;
    if (diff !== undefined && diff !== null && diff !== 'simple' && diff !== 'full') {
      throw new ERR_INVALID_ARG_VALUE(
        'options.diff', diff,
        `must be one of: 'simple', 'full'. Received ${JSON.stringify(diff)}`);
    }
    Object.defineProperties(this, {
      ok: { value: ok, enumerable: false, writable: true, configurable: true },
      equal: { value: this.strict ? strictEqual : equal, enumerable: false, writable: true, configurable: true },
      notEqual: { value: this.strict ? notStrictEqual : notEqual, enumerable: false, writable: true, configurable: true },
      deepEqual: { value: this.strict ? deepStrictEqual : deepEqual, enumerable: false, writable: true, configurable: true },
      notDeepEqual: { value: this.strict ? notDeepStrictEqual : notDeepEqual, enumerable: false, writable: true, configurable: true },
      throws: { value: throws, enumerable: false, writable: true, configurable: true },
      rejects: { value: rejects, enumerable: false, writable: true, configurable: true },
      doesNotThrow: { value: doesNotThrow, enumerable: false, writable: true, configurable: true },
      doesNotReject: { value: doesNotReject, enumerable: false, writable: true, configurable: true },
      ifError: { value: ifError, enumerable: false, writable: true, configurable: true },
      fail: { value: fail, enumerable: false, writable: true, configurable: true },
      match: { value: match, enumerable: false, writable: true, configurable: true },
      doesNotMatch: { value: doesNotMatch, enumerable: false, writable: true, configurable: true },
      partialDeepStrictEqual: { value: partialDeepStrictEqual, enumerable: false, writable: true, configurable: true },
      strictEqual: { value: strictEqual, enumerable: false, writable: true, configurable: true },
      notStrictEqual: { value: notStrictEqual, enumerable: false, writable: true, configurable: true },
      deepStrictEqual: { value: deepStrictEqual, enumerable: false, writable: true, configurable: true },
      notDeepStrictEqual: { value: notDeepStrictEqual, enumerable: false, writable: true, configurable: true },
      AssertionError: { value: AssertionError, enumerable: false, writable: true, configurable: true },
    });
  }
}

function createAssertClass() {
  // Node's assert.Assert: a class whose constructor requires `new`.
  class InnerAssert extends Assert {}
  Object.defineProperty(InnerAssert, 'name', { value: 'Assert', configurable: true });
  return InnerAssert;
}

const AssertClass = createAssertClass();
Object.setPrototypeOf(AssertClass.prototype, AssertionError.prototype);
// AssertionError.prototype must be reachable as Assert.prototype for the
// `assert.AssertionError.prototype instanceof Error` check in tests.

// ---------------------------------------------------------------------------
// exports
// ---------------------------------------------------------------------------

function strict(value, message) {
  if (arguments.length < 2) {
    strict.equal = strictEqual;
    strict.notEqual = notStrictEqual;
    strict.deepEqual = deepStrictEqual;
    strict.notDeepEqual = notDeepStrictEqual;
  }
  if (!value) {
    if (isNativeErrorLike(message)) throw message;
    throw new AssertionError({
      message: message == null
        ? 'The expression evaluated to a falsy value:\n\n  assert.strict'
        : String(message),
      operator: '==',
      stackStartFn: strict,
    });
  }
}
strict.equal = strictEqual;
strict.notEqual = notStrictEqual;
strict.deepEqual = deepStrictEqual;
strict.notDeepEqual = notDeepStrictEqual;
strict.throws = throws;
strict.rejects = rejects;
strict.doesNotThrow = doesNotThrow;
strict.doesNotReject = doesNotReject;
strict.ifError = ifError;
strict.fail = fail;
strict.match = match;
strict.doesNotMatch = doesNotMatch;
strict.Assertion = Assertion;

function assert(value, message) {
  ok(value, message);
}

assert.ok = ok;
assert.equal = equal;
assert.notEqual = notEqual;
assert.strictEqual = strictEqual;
assert.notStrictEqual = notStrictEqual;
assert.deepEqual = deepEqual;
assert.notDeepEqual = notDeepEqual;
assert.deepStrictEqual = deepStrictEqual;
assert.notDeepStrictEqual = notDeepStrictEqual;
assert.partialDeepStrictEqual = partialDeepStrictEqual;
assert.throws = throws;
assert.rejects = rejects;
assert.doesNotThrow = doesNotThrow;
assert.doesNotReject = doesNotReject;
assert.ifError = ifError;
assert.fail = fail;
assert.match = match;
assert.doesNotMatch = doesNotMatch;
assert.Assert = AssertClass;
assert.Assertion = Assertion;
assert.AssertionError = AssertionError;
assert.CallTracker = CallTracker;
assert.strict = strict;

module.exports = assert;
