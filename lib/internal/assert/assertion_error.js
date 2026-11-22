'use strict';

// Cork — port of Node's lib/internal/assert/assertion_error.js.
// Standalone (no require cycle with lib/assert.js): the AssertionError
// class lives here and lib/assert.js imports it.

const { inspect } = require('util');
const {
  codes: {
    ERR_INVALID_ARG_VALUE,
  },
} = require('internal/errors');

class AssertionError extends Error {
  constructor(opts = {}) {
    if (typeof opts === 'string') opts = { message: opts };

    const keys = Object.keys(opts);
    const allowed = new Set([
      'message', 'operator', 'stackStartFn', 'actual', 'expected', 'diff',
    ]);
    for (const key of keys) {
      if (!allowed.has(key)) {
        throw new ERR_INVALID_ARG_VALUE(
          `options.${key}`, opts[key], 'is an invalid option name');
      }
    }

    const {
      message,
      operator = '==',
      stackStartFn,
    } = opts;

    super();
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;

    Object.defineProperties(this, {
      generatedMessage: {
        value: message == null,
        enumerable: true,
        configurable: true,
        writable: false,
      },
      code: {
        value: 'ERR_ASSERTION',
        enumerable: false,
        configurable: true,
        writable: true,
      },
      actual: {
        value: opts.actual,
        enumerable: false,
        configurable: true,
        writable: true,
      },
      expected: {
        value: opts.expected,
        enumerable: false,
        configurable: true,
        writable: true,
      },
      operator: {
        value: operator,
        enumerable: false,
        configurable: true,
        writable: true,
      },
      name: {
        value: 'AssertionError',
        enumerable: false,
        configurable: true,
        writable: true,
      },
      message: {
        value: message,
        enumerable: false,
        configurable: true,
        writable: true,
      },
    });

    // Node's constructor assigns the generated message AFTER defineProperties,
    // so createMessage sees the populated .actual/.expected/.operator.
    if (message == null) {
      this.message = createMessage(this);
    }

    Error.captureStackTrace(this, stackStartFn || AssertionError);
    Error.stackTraceLimit = limit;
  }
}

function truncateValue(val) {
  return inspect(val);
}

function addEllipsis(str) {
  if (str.length > 77) {
    return `${str.slice(0, 57)}...${str.slice(-17)}`;
  }
  return str;
}

function messageKey(actual, expected, operator) {
  switch (operator) {
    case '==':
      return `Expected values to be loosely equal:\n${truncateValue(actual)} == ${truncateValue(expected)}`;
    case '!=':
      return `Expected "actual" to not be loosely equal to:\n${truncateValue(expected)}\n`;
    case 'strictEqual':
    case '===':
      return `Expected values to be strictly equal:\n\n` +
        `${addEllipsis(truncateValue(actual))} !== ${addEllipsis(truncateValue(expected))}\n`;
    case 'notStrictEqual':
    case '!==':
      return `Expected "actual" to not be strictly equal to:\n\n` +
        `${addEllipsis(truncateValue(expected))}\n`;
    case 'deepEqual':
      return `Expected values to be loosely deep-equal:\n\n` +
        `${addEllipsis(truncateValue(actual))}\n\nshould loosely deep-equal\n\n` +
        `${addEllipsis(truncateValue(expected))}\n`;
    case 'notDeepEqual':
      return `Expected "actual" to not be loosely deep-equal to:\n\n` +
        `${addEllipsis(truncateValue(expected))}\n`;
    case 'deepStrictEqual':
      return `Expected values to be strictly deep-equal:\n\n` +
        `${addEllipsis(truncateValue(actual))}\n\nshould strictly deep-equal\n\n` +
        `${addEllipsis(truncateValue(expected))}\n`;
    case 'notDeepStrictEqual':
      return `Expected "actual" to not be strictly deep-equal to:\n\n` +
        `${addEllipsis(truncateValue(expected))}\n`;
    case 'partialDeepStrictEqual':
      return `Expected values to be partially deep and strictly equal:\n\n` +
        `${addEllipsis(truncateValue(actual))}\n\nshould partially deep and strictly equal\n\n` +
        `${addEllipsis(truncateValue(expected))}\n`;
    case 'fail':
      return 'Failed';
    case 'match':
      return `The input did not match the regular expression ${String(expected)}.` +
        ` Input:\n\n${truncateValue(actual)}\n`;
    case 'doesNotMatch':
      return `The input was expected to not match the regular expression ` +
        `${String(expected)}. Input:\n\n${truncateValue(actual)}\n`;
    case 'throws':
      return 'The input did not match the expected error.';
    case 'doesNotThrow':
      return 'Got unwanted exception.';
    case 'rejects':
      return 'The input did not match the expected rejection reason.';
    case 'doesNotReject':
      return 'Got unwanted rejection.';
    case 'ifError':
      return 'ifError got unwanted exception: ' + truncateValue(expected);
    default:
      return `Expected values ${operator}:\n${truncateValue(actual)} ${operator} ${truncateValue(expected)}`;
  }
}

function createMessage(err) {
  return messageKey(err.actual, err.expected, err.operator);
}

module.exports = {
  AssertionError,
  createMessage,
  messageKey,
};
