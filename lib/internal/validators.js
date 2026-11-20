'use strict';

const { codes } = require('internal/errors');
const { ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE, ERR_OUT_OF_RANGE, ERR_MISSING_ARGS } = codes;

function validateString(value, name) {
  if (typeof value !== 'string') {
    throw new ERR_INVALID_ARG_TYPE(name, 'string', value);
  }
}

function validateNumber(value, name, min = undefined, max = undefined) {
  if (typeof value !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if (min !== undefined && value < min) {
    throw new ERR_OUT_OF_RANGE(name, `>= ${min}`, value);
  }
  if (max !== undefined && value > max) {
    throw new ERR_OUT_OF_RANGE(name, `<= ${max}`, value);
  }
}

function validateInteger(value, name, min = undefined, max = undefined) {
  if (typeof value !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if (!Number.isInteger(value)) {
    throw new ERR_OUT_OF_RANGE(name, 'an integer', value);
  }
  if (min !== undefined && value < min) {
    throw new ERR_OUT_OF_RANGE(name, `>= ${min}`, value);
  }
  if (max !== undefined && value > max) {
    throw new ERR_OUT_OF_RANGE(name, `<= ${max}`, value);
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
    throw new ERR_INVALID_ARG_VALUE(name, value, `must be one of: ${JSON.stringify(possibleValues)}`);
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

const kZeroArgs = Object.freeze({});

module.exports = {
  validateString,
  validateNumber,
  validateInteger,
  validateFunction,
  validateBoolean,
  validateObject,
  validateOneOf,
  validateStringArray,
  kZeroArgs,
};
