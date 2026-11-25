'use strict';

const { codes } = require('internal/errors');
const {
  ERR_INVALID_ARG_TYPE,
  ERR_INVALID_ARG_VALUE,
  ERR_OUT_OF_RANGE,
  ERR_MISSING_ARGS,
  ERR_SOCKET_BAD_PORT,
} = codes;

function validateString(value, name) {
  if (typeof value !== 'string') {
    throw new ERR_INVALID_ARG_TYPE(name, 'string', value);
  }
}

function validateNumber(value, name, min = undefined, max = undefined) {
  if (typeof value !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  // Node's semantics: with only a `min` bound, the value must additionally be
  // finite (NaN/Infinity throw ERR_OUT_OF_RANGE "a finite number").
  if (min !== undefined && max === undefined) {
    // Node's message uses the bound, not 'a finite number'. NaN < min is
    // false in JS, so keep the explicit !isFinite check to reject NaN/Infinity.
    if (!Number.isFinite(value)) {
      throw new ERR_OUT_OF_RANGE(name, `>= ${min}`, value);
    }
    if (value < min) {
      throw new ERR_OUT_OF_RANGE(name, `>= ${min}`, value);
    }
  } else {
    if (min !== undefined && value < min) {
      throw new ERR_OUT_OF_RANGE(name, `>= ${min}`, value);
    }
    if (max !== undefined && value > max) {
      throw new ERR_OUT_OF_RANGE(name, `<= ${max}`, value);
    }
  }
}

function validateInteger(value, name, min = undefined, max = undefined) {
  if (typeof value !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if (!Number.isInteger(value)) {
    throw new ERR_OUT_OF_RANGE(name, 'an integer', value);
  }
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    const range = min !== undefined && max !== undefined
      ? `>= ${min} && <= ${max}`
      : (min !== undefined ? `>= ${min}` : `<= ${max}`);
    throw new ERR_OUT_OF_RANGE(name, range, value);
  }
}

// Node's isStringNumber: accepts an optionally-signed integer string only
// ('2', ' 2', '2.0'? no — Node's /^[-+]?[0-9]+$/ rejects '2.0'). Used by the
// exitCode setter to accept string codes ('2' -> 2) while rejecting 'two',
// '1 one', '1e3' with ERR_INVALID_ARG_TYPE (verified against Node v24).
function isStringNumber(value) {
  return typeof value === 'string' && /^[-+]?[0-9]+$/.test(value);
}

function validateStringNumber(value, name) {
  if (!isStringNumber(value)) {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
}

function validateFunction(value, name) {
  if (typeof value !== 'function') {
    throw new ERR_INVALID_ARG_TYPE(name, 'Function', value);
  }
}

function validateBoolean(value, name, options = kZeroArgs) {
  const allowNullable = options.allowNull ?? false;
  if (allowNullable && value === null) return;
  if (typeof value !== 'boolean') {
    throw new ERR_INVALID_ARG_TYPE(name, 'boolean', value);
  }
}

function validateObject(value, name, options = kZeroArgs) {
  const allowArray = options?.allowArray ?? false;
  const allowFunction = options?.allowFunction ?? false;
  const nullable = options?.nullable ?? false;
  const type = typeof value;
  if (
    value === null ||
    (type !== 'object' && !(allowFunction && type === 'function')) ||
    (!allowArray && Array.isArray(value))
  ) {
    if (!(nullable && value === null)) {
      throw new ERR_INVALID_ARG_TYPE(name, 'object', value);
    }
  }
}

function validateOneOf(value, name, possibleValues) {
  if (!Array.isArray(possibleValues)) {
    throw new ERR_INVALID_ARG_TYPE('possibleValues', 'Array', possibleValues);
  }
  if (!possibleValues.includes(value)) {
    const formatChoice = (v) => (typeof v === 'string' ? `'${v}'` : String(v));
    const reason = possibleValues.length > 1
      ? `must be one of: ${possibleValues.map(formatChoice).join(', ')}`
      : `must be equal to ${formatChoice(possibleValues[0])}`;
    throw new ERR_INVALID_ARG_VALUE(name, value, reason);
  }
}

function validateStringArray(value, name) {
  if (!Array.isArray(value)) {
    throw new ERR_INVALID_ARG_TYPE(name, 'string[]', value);
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') {
      throw new ERR_INVALID_ARG_TYPE(`${name}[${i}]`, 'string', value[i]);
    }
  }
}

// Node's internal/validators: isInt32, validatePort, validateUint32,
// validateInt32, validateAbortSignal.
function isInt32(value) {
  return value === (value | 0);
}

function validatePort(value, name = 'port', allowZero = true) {
  const type = typeof value;
  if (
    (type !== 'number' && type !== 'string') ||
    (type === 'string' && value.trim().length === 0) ||
    +value !== (+value >>> 0) ||
    value < 0 ||
    value > 0xffff ||
    (value === 0 && !allowZero)
  ) {
    throw new ERR_SOCKET_BAD_PORT(name, value, allowZero);
  }
  return value | 0;
}

function validateUint32(value, name, positive = false) {
  if (typeof value !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if (!Number.isInteger(value)) {
    throw new ERR_OUT_OF_RANGE(name, 'an integer', value);
  }
  const min = positive ? 1 : 0;
  const max = 2 ** 32 - 1;
  if (value < min || value > max) {
    throw new ERR_OUT_OF_RANGE(name, `>= ${min} && <= ${max}`, value);
  }
  return value;
}

function validateInt32(value, name, min = -2147483648, max = 2147483647) {
  // Checks value is a number, is an int32, and within [min, max].
  const coerced = value | 0;
  if (value !== coerced || value < min || value > max) {
    throw new ERR_OUT_OF_RANGE(name, `>= ${min} && <= ${max}`, value);
  }
}

function validateAbortSignal(value, name) {
  if (
    value !== undefined &&
    (value === null || typeof value.addEventListener !== 'function')
  ) {
    throw new ERR_INVALID_ARG_TYPE(name, ['AbortSignal'], value);
  }
}

const kZeroArgs = Object.freeze({});

module.exports = {
  validateString,
  validateNumber,
  validateInteger,
  validateInt32,
  validateStringNumber,
  isStringNumber,
  validateFunction,
  validateBoolean,
  validateObject,
  validateOneOf,
  validateStringArray,
  validatePort,
  validateUint32,
  validateAbortSignal,
  isInt32,
  kZeroArgs,
};
