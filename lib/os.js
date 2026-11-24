'use strict';

// Cork os module — Node-compatible os. Thin wrapper over internalBinding('os')
// (libuv-backed) + process/env fallbacks.

const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_OUT_OF_RANGE },
} = require('internal/errors');
const { validateString, validateBoolean } = require('internal/validators');

const binding = internalBinding('os');

const signals = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6,
  SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12,
  SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGSTKFLT: 16, SIGCHLD: 17,
  SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22,
  SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27,
  SIGWINCH: 28, SIGIO: 29, SIGPWR: 30, SIGSYS: 31, SIGIOT: 6, SIGCLD: 17,
  SIGLOST: 29, SIGUNUSED: 31,
};

const priority = {
  PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10, PRIORITY_NORMAL: 0,
  PRIORITY_ABOVE_NORMAL: -7, PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20,
};

Object.freeze(signals);
Object.freeze(priority);

const constants = {
  signals,
  priority,
  // errno constants
  errno: {
    E2BIG: 7, EACCES: 13, EADDRINUSE: 98, EADDRNOTAVAIL: 99, EAFNOSUPPORT: 97,
    EAGAIN: 11, EALREADY: 114, EBADF: 9, EBADMSG: 74, EBUSY: 16, ECHILD: 10,
    ECONNABORTED: 103, ECONNREFUSED: 111, ECONNRESET: 104, EDEADLK: 35,
    EDESTADDRREQ: 89, EDOM: 33, EDQUOT: 122, EEXIST: 17, EFAULT: 14,
    EFBIG: 27, EHOSTUNREACH: 113, EIDRM: 43, EILSEQ: 84, EINPROGRESS: 115,
    EINTR: 4, EINVAL: 22, EIO: 5, EISCONN: 106, EISDIR: 21, ELOOP: 40,
    EMFILE: 24, EMLINK: 31, EMSGSIZE: 90, EMULTIHOP: 72, ENAMETOOLONG: 36,
    ENETDOWN: 100, ENETRESET: 102, ENETUNREACH: 101, ENFILE: 23, ENOBUFS: 105,
    ENODATA: 61, ENODEV: 19, ENOENT: 2, ENOEXEC: 8, ENOLCK: 37, ENOLINK: 67,
    ENOMEM: 12, ENOMSG: 42, ENOPROTOOPT: 92, ENOSPC: 28, ENOSR: 63,
    ENOSTR: 60, ENOSYS: 38, ENOTCONN: 107, ENOTDIR: 20, ENOTEMPTY: 39,
    ENOTSOCK: 88, ENOTSUP: 95, ENOTTY: 25, ENXIO: 6, EOPNOTSUPP: 95,
    EOVERFLOW: 75, EPERM: 1, EPIPE: 32, EPROTO: 71, EPROTONOSUPPORT: 93,
    EPROTOTYPE: 91, ERANGE: 34, EROFS: 30, ESPIPE: 29, ESRCH: 3, ESTALE: 116,
    ETIME: 62, ETIMEDOUT: 110, ETXTBSY: 26, EWOULDBLOCK: 11, EXDEV: 18,
  },
  os: {
    // os.constants.priority / constants (Node exposes os.constants.* )
    ...priority,
  },
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6,
  SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12,
  SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15,
  ...priority,
};

// Node 16+ moved signal constants to os.constants.signals; top-level kept for
// back-compat. We expose both.
Object.assign(constants, {
  SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGUSR1: 10, SIGUSR2: 12,
});
Object.freeze(constants.errno);
Object.freeze(constants.os);
Object.freeze(constants);

const os = {
  EOL: '\n',
  tmpdir() {
    let path = process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp';
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    return path;
  },
  hostname() {
    return binding.hostname();
  },
  release() {
    return binding.release();
  },
  type() {
    return binding.type();
  },
  machine() {
    return binding.machine();
  },
  uptime() {
    return binding.uptime();
  },
  loadavg() {
    return binding.loadavg();
  },
  totalmem() {
    return binding.totalmem();
  },
  freemem() {
    return binding.freemem();
  },
  cpus() {
    return binding.cpus();
  },
  availableParallelism() {
    const list = binding.cpus();
    return Array.isArray(list) && list.length > 0 ? list.length : 1;
  },
  devNull: '/dev/null',
  arch() {
    return process.arch;
  },
  // Node's os.endianness() returns 'LE' | 'BE'; every target Cork builds for
  // (x86_64, x32, aarch64) is little-endian.
  endianness() {
    return 'LE';
  },
  platform() {
    return process.platform;
  },
  version() {
    return binding.version();
  },
  networkInterfaces() {
    return binding.networkInterfaces();
  },
  userInfo(options = {}) {
    validateBoolean(options.encoding === 'buffer', 'options.encoding');
    return binding.userInfo(options.uid, options.gid, options.encoding);
  },
  getPriority(pid = 0) {
    validateInteger(pid, 'pid', -2147483648, 2147483647);
    try {
      return binding.getPriority(pid);
    } catch (err) {
      throw formatPriorityError(err, 'uv_os_getpriority');
    }
  },
  setPriority(pid, priority) {
    if (priority === undefined) {
      priority = pid;
      pid = 0;
    }
    validateInteger(pid, 'pid', -2147483648, 2147483647);
    validateInteger(priority, 'priority', -20, 19);
    try {
      binding.setPriority(pid, priority);
    } catch (err) {
      throw formatPriorityError(err, 'uv_os_setpriority');
    }
  },
  homedir(options) {
    return binding.homeDir(options?.encoding);
  },
  homeDirectory(options) {
    return binding.homeDir(options?.encoding);
  },
  getuid() { return binding.getuid(); },
  getgid() { return binding.getgid(); },
  geteuid() { return binding.geteuid(); },
  getegid() { return binding.getegid(); },
  groups() { return binding.groups(); },
  getGroupList() { return binding.groups(); },
  // Deprecated APIs (kept for compatibility).
  getNetworkInterfaces() { return os.networkInterfaces(); },
  // Constants.
  constants,
  EOL: '\n',
  // Node exposes os.constants.* top-level aliases:
  ...constants,
};

function validateInteger(v, name, min, max) {
  if (typeof v !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', v);
  }
  if (!Number.isInteger(v)) {
    throw new ERR_OUT_OF_RANGE(name, 'an integer', v);
  }
  if (v < min || v > max) {
    throw new ERR_OUT_OF_RANGE(name, `>= ${min} && <= ${max}`, v);
  }
}

Object.defineProperty(os, 'EOL', {
  value: '\n',
  writable: false,
  enumerable: true,
  configurable: true,
});
Object.defineProperty(os, 'devNull', {
  value: '/dev/null',
  writable: false,
  enumerable: true,
  configurable: true,
});

function formatPriorityError(err, syscall) {
  const code = err.code || 'UNKNOWN';
  const detail = err.message || code;
  err.info = { errno: err.errno, code, message: detail, syscall };
  err.code = 'ERR_SYSTEM_ERROR';
  err.name = 'SystemError';
  err.message = `A system error occurred: ${syscall} returned ${code} (${detail})`;
  return err;
}

for (const k of [
  'arch', 'endianness', 'homedir', 'hostname', 'loadavg', 'machine',
  'platform', 'release', 'tmpdir', 'totalmem', 'freemem', 'type',
  'uptime', 'version', 'availableParallelism',
]) {
  const fn = os[k];
  if (typeof fn === 'function') {
    fn[Symbol.toPrimitive] = () => fn.call(os);
  }
}

module.exports = os;
