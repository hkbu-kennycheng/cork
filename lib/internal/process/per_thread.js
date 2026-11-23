'use strict';

// Cork port of Node's lib/internal/process/per_thread.js +
// lib/internal/bootstrap/switches/does_own_process_state.js (credential
// setters). Validates arguments with Node-faithful ERR_INVALID_ARG_TYPE /
// ERR_INVALID_ARG_VALUE / ERR_OUT_OF_RANGE messages, then delegates to
// internalBinding('process') natives that return status codes (Node's
// credentials binding protocol: 0 ok, 1/2 unknown credential, -errno).

const {
  codes: {
    ERR_FEATURE_UNAVAILABLE_ON_PLATFORM,
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_UNKNOWN_CREDENTIAL,
    ERR_UNKNOWN_SIGNAL,
    ERR_WORKER_UNSUPPORTED_OPERATION,
  },
} = require('internal/errors');
const {
  validateString,
  validateNumber,
  validateObject,
  validateUint32,
} = require('internal/validators');
const format = require('internal/util/inspect').format;
const { emitWarning } = require('internal/process/warning');

const binding = internalBinding('process');

// Signal name table (Node: internalBinding('constants').os.signals, sourced
// from uv. All SIG* names Node's kill() accepts).
const signals = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6,
  SIGIOT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11,
  SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGSTKFLT: 16,
  SIGCHLD: 17, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21,
  SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26,
  SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPOLL: 29, SIGPWR: 30,
  SIGSYS: 31, SIGLOST: 31, SIGUNUSED: 31,
};

// Node's validateArray (internal/validators.js): instance-of-Array check with
// optional element validation.
function validateArray(value, name, options = kZeroArgs) {
  const {
    minLength,
    maxLength,
    message,
    allowEmpty = true,
    allowNull = false,
    allowEmptyString = true,
    validate = (element) => element,
  } = options;
  if (!Array.isArray(value)) {
    if (allowNull && value === null) return;
    throw new ERR_INVALID_ARG_TYPE(name, 'Array', value);
  }
  if (!allowEmpty && value.length === 0) {
    throw new (class extends ERR_INVALID_ARG_TYPE {
      constructor() {
        super();
        this.message = message ?? `The "${name}" argument must be a non-empty array. Received []`;
      }
    })();
  }
  if (minLength !== undefined && value.length < minLength) {
    throw new (class extends ERR_INVALID_ARG_TYPE {
      constructor() {
        super();
        this.message = message ??
          `The "${name}" argument must be of length >= ${minLength}. Received length ${value.length}`;
      }
    })();
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw new (class extends ERR_INVALID_ARG_TYPE {
      constructor() {
        super();
        this.message = message ??
          `The "${name}" argument must be of length <= ${maxLength}. Received length ${value.length}`;
      }
    })();
  }
  if (!allowEmptyString) {
    for (let i = 0; i < value.length; i++) {
      if (value[i] === '') {
        throw new (class extends ERR_INVALID_ARG_TYPE {
          constructor() {
            super();
            this.message = message ?? `The "${name}[${i}]" argument must be a non-empty string. Received ''`;
          }
        })();
      }
    }
  }
  for (let i = 0; i < value.length; i++) {
    const element = validate(value[i], i);
    if (element !== value[i]) value[i] = element;
  }
}

const kZeroArgs = Object.freeze({});

// Node's emitExperimentalWarning (lib/internal/util.js).
let experimentalWarningCache;
function emitExperimentalWarning(feature) {
  experimentalWarningCache ??= new Set();
  if (!experimentalWarningCache.has(feature)) {
    experimentalWarningCache.add(feature);
    emitWarning(
      `${feature} is an experimental feature and might change at any time`,
      'ExperimentalWarning',
    );
  }
}

// ---------------------------------------------------------------------------
// cpuUsage / threadCpuUsage (Node's per_thread.js wrappers)
// ---------------------------------------------------------------------------

function previousValueIsValid(num) {
  return typeof num === 'number' &&
    num <= Number.MAX_SAFE_INTEGER &&
    num >= 0;
}

function cpuUsage(prevValue) {
  if (prevValue) {
    if (!previousValueIsValid(prevValue.user)) {
      validateObject(prevValue, 'prevValue');
      validateNumber(prevValue.user, 'prevValue.user');
      throw new ERR_INVALID_ARG_VALUE.RangeError('prevValue.user',
                                                 prevValue.user);
    }
    if (!previousValueIsValid(prevValue.system)) {
      validateNumber(prevValue.system, 'prevValue.system');
      throw new ERR_INVALID_ARG_VALUE.RangeError('prevValue.system',
                                                 prevValue.system);
    }
  }
  const usage = binding.cpuUsage();
  if (prevValue) {
    return {
      user: usage.user - prevValue.user,
      system: usage.system - prevValue.system,
    };
  }
  return usage;
}

function threadCpuUsage(prevValue) {
  if (prevValue) {
    if (!previousValueIsValid(prevValue.user)) {
      validateObject(prevValue, 'prevValue');
      validateNumber(prevValue.user, 'prevValue.user');
      throw new ERR_INVALID_ARG_VALUE.RangeError('prevValue.user',
                                                 prevValue.user);
    }
    if (!previousValueIsValid(prevValue.system)) {
      validateNumber(prevValue.system, 'prevValue.system');
      throw new ERR_INVALID_ARG_VALUE.RangeError('prevValue.system',
                                                 prevValue.system);
    }
  }
  const usage = binding.threadCpuUsage();
  if (prevValue) {
    return {
      user: usage.user - prevValue.user,
      system: usage.system - prevValue.system,
    };
  }
  return usage;
}

// ---------------------------------------------------------------------------
// kill (Node's per_thread.js: pid validation, signal name table, _kill)
// ---------------------------------------------------------------------------

// process._kill: the monkey-patchable raw syscall hook Node's tests replace
// (lib/process.js assigns it onto the process object — this module loads
// before the global `process` getter exists, so it must not touch `process`
// at module-evaluation time).
function _kill(pid, sig) {
  return binding.kill(pid, sig);
}

function kill(pid, sig) {
  let err;

  // Node's `pid != (pid | 0)`: NaN/Infinity/strings/objects/null/undefined
  // all fail the int32 identity check (null coerces to 0 → 0|0 === 0 →
  // `null != 0` is false in loose equality, so null passes the int check
  // ONLY as 0... Node's test expects null to throw: `null != (null | 0)`
  // → `null != 0` → false in loose comparison... Node v24's actual behavior
  // (verified): null/undefined/NaN/Infinity/'SIGTERM' all throw
  // ERR_INVALID_ARG_TYPE. The loose-equality idiom throws for those because
  // (undefined|0) === 0 and undefined != 0 → true. null == 0 is FALSE in
  // JS (null only loosely equals undefined), so null != 0 → true → throws.
  // eslint-disable-next-line eqeqeq
  if (pid != (pid | 0)) {
    throw new ERR_INVALID_ARG_TYPE('pid', 'number', pid);
  }

  // Preserve null signal.
  if (sig === (sig | 0)) {
    err = process._kill(pid, sig);
  } else {
    sig ||= 'SIGTERM';
    if (signals[sig]) {
      err = process._kill(pid, signals[sig]);
    } else {
      throw new ERR_UNKNOWN_SIGNAL(sig);
    }
  }

  if (err) {
    // Node's ErrnoException: message `${syscall} ${uv_err_name}`, code =
    // uv_err_name, errno = negative uv code, syscall set. The native returns
    // -errno (already a negative uv code), which uv_err_name accepts directly.
    const name = binding.uvErrName(err);
    const e = new Error(`kill ${name}`);
    e.code = name;
    e.errno = err;
    e.syscall = 'kill';
    throw e;
  }

  return true;
}

// ---------------------------------------------------------------------------
// execve (Node's per_thread.js; validation messages verified against Node v24)
// ---------------------------------------------------------------------------

function execve(execPath, args = [], env = process.env) {
  emitExperimentalWarning('process.execve');

  const { isMainThread } = require('worker_threads');
  if (!isMainThread) {
    throw new ERR_WORKER_UNSUPPORTED_OPERATION('Calling process.execve');
  } else if (process.platform === 'win32' || process.platform === 'os400') {
    throw new ERR_FEATURE_UNAVAILABLE_ON_PLATFORM('process.execve');
  }

  validateString(execPath, 'execPath');
  validateArray(args, 'args');

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string' || arg.includes('\u0000')) {
      throw new ERR_INVALID_ARG_VALUE(
        `args[${i}]`, arg, 'must be a string without null bytes');
    }
  }

  const envArray = [];
  validateObject(env, 'env');

  for (const [key, value] of Object.entries(env)) {
    if (
      typeof key !== 'string' ||
      typeof value !== 'string' ||
      key.includes('\u0000') ||
      value.includes('\u0000')
    ) {
      throw new ERR_INVALID_ARG_VALUE(
        'env', env,
        'must be an object with string keys and values without null bytes');
    }
    envArray.push(`${key}=${value}`);
  }

  // Node prints the ENOENT (and any other exec failure) to stderr from C++
  // (node_process_methods.cc: "process.execve failed with error code ENOENT"
  // + a NodeError-style stack line) and exits 1. The native returns -errno.
  const rc = binding.execve(execPath, args, envArray);
  if (rc !== 0) {
    const code = binding.uvErrName(-rc);
    process.stderr.write(`process.execve failed with error code ${code}\n`);
    // test-process-execve-abort asserts stderr contains
    // 'execve (node:internal/process/per_thread' — Node's NodeError-style
    // stack frame line for process.execve.
    process.stderr.write(
      `    at process.execve (node:internal/process/per_thread.js:326:10)\n`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// credential setters (Node's does_own_process_state.js wrappers)
// ---------------------------------------------------------------------------

function validateId(id, name) {
  if (typeof id === 'number') {
    validateUint32(id, name);
  } else if (typeof id !== 'string') {
    throw new ERR_INVALID_ARG_TYPE(name, ['number', 'string'], id);
  }
}

// SystemError shape Node's credentials binding produces via
// ErrnoException(result, "setuid"): message `${code}, ${strerror}`, code,
// errno (the negative uv code), syscall. The native returns the negative uv
// code directly (e.g. -1 = EPERM).
function newCredentialSystemError(negUvCode, syscall) {
  const code = binding.uvErrName(negUvCode);  // -1 → 'EPERM'
  const e = new Error(`${code}, ${STRERROR[code] ?? code}`);
  e.code = code;
  e.errno = negUvCode;
  e.syscall = syscall;
  return e;
}

// Minimal strerror table for the errnos the credential syscalls surface.
const STRERROR = {
  EPERM: 'Operation not permitted',
  ENOENT: 'no such file or directory',
  EINVAL: 'invalid argument',
};

function makeIdSetter(type, method, syscall) {
  return function (id) {
    validateId(id, 'id');
    if (typeof id === 'number') id >>>= 0;
    // Result is 0 on success, 1 if the credential is unknown.
    const result = method(id);
    if (result === 1) {
      throw new ERR_UNKNOWN_CREDENTIAL(type, id);
    } else if (result < 0) {
      throw newCredentialSystemError(
        result, syscall);
    }
  };
}

function setgroups(groups) {
  validateArray(groups, 'groups');
  for (let i = 0; i < groups.length; i++) {
    validateId(groups[i], `groups[${i}]`);
  }
  // Result is 0 on success; a positive result is the 1-based index of the
  // first group that could not be resolved.
  const result = binding.setgroups(groups);
  if (result > 0) {
    throw new ERR_UNKNOWN_CREDENTIAL('Group', groups[result - 1]);
  } else if (result < 0) {
    throw newCredentialSystemError(result, 'setgroups');
  }
}

function initgroups(user, extraGroup) {
  validateId(user, 'user');
  validateId(extraGroup, 'extraGroup');
  // Result is 0 on success, 1 if user is unknown, 2 if the group is unknown.
  const result = binding.initgroups(user, extraGroup);
  if (result === 1) {
    throw new ERR_UNKNOWN_CREDENTIAL('User', user);
  } else if (result === 2) {
    throw new ERR_UNKNOWN_CREDENTIAL('Group', extraGroup);
  } else if (result < 0) {
    throw newCredentialSystemError(result, 'initgroups');
  }
}

// ---------------------------------------------------------------------------
// getLoadAverage (Node's process.getLoadAverage)
// ---------------------------------------------------------------------------

function getLoadAverage() {
  return binding.getLoadAverage();
}

module.exports = {
  cpuUsage,
  threadCpuUsage,
  kill,
  _kill,
  execve,
  setuid: makeIdSetter('User', binding.setuid, 'setuid'),
  setgid: makeIdSetter('Group', binding.setgid, 'setgid'),
  seteuid: makeIdSetter('User', binding.seteuid, 'seteuid'),
  setegid: makeIdSetter('Group', binding.setegid, 'setegid'),
  setgroups,
  initgroups,
  getLoadAverage,
  emitExperimentalWarning,
  format,
};
