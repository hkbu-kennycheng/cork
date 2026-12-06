'use strict';

// Cork fs module — Node-compatible file system (fs module).
// Built on internalBinding('fs') (libuv-backed). Provides the full callback
// API, `fs.promises`, and the constants/stat-values helpers.

const { Buffer } = require('buffer');
const path = require('path');
const {
  AbortError,
  codes: {
    ERR_FS_EISDIR, ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE, ERR_INVALID_THIS, ERR_OUT_OF_RANGE,
  },
  createSystemError,
} = require('internal/errors');
const {
  validateString, validateInteger, validateFunction, validateObject,
} = require('internal/validators');

const kAlsHook = Symbol.for('cork.alsHook');
function bindAls(fn) {
  if (typeof fn !== 'function') return fn;
  const hook = globalThis[kAlsHook];
  const snap = hook && hook.capture();
  if (!snap) return fn;
  return function (...args) {
    return hook.run(snap, fn, this, args);
  };
}

const binding = internalBinding('fs');
// Active-request registry (process.getActiveResourcesInfo /
// _getActiveRequests): every in-flight async fs request registers a JS
// request object with the 'FSReqCallback' type (Node's FSReqCallback).
const processBinding = internalBinding('process');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const constants = Object.assign(Object.create(null), {
  F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
  O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2,
  O_CREAT: 64, O_EXCL: 128, O_NOCTTY: 256, O_TRUNC: 512,
  O_APPEND: 1024, O_DIRECTORY: 65536, O_NOATIME: 262144,
  O_NOFOLLOW: 131072, O_SYNC: 1052672, O_DSYNC: 4096,
  O_DIRECT: 16384, O_NONBLOCK: 2048,
  COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4,
  UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2,
  ...binding.constants,
});
Object.freeze(constants);

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

let _dep0180Warned = false;
let _internalMakeStats = false;

function Stats(stats, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks, atimeMs, mtimeMs, ctimeMs, birthtimeMs) {
  if (!_internalMakeStats && !_dep0180Warned) {
    _dep0180Warned = true;
    process.emitWarning(
      'fs.Stats constructor is deprecated.',
      'DeprecationWarning',
      'DEP0180'
    );
  }
  if (!(this instanceof Stats)) {
    const prev = _internalMakeStats;
    _internalMakeStats = true;
    try {
      return new Stats(stats, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks, atimeMs, mtimeMs, ctimeMs, birthtimeMs);
    } finally {
      _internalMakeStats = prev;
    }
  }
  if (stats != null && typeof stats === 'object') {
    const isBigInt = mode === true;
    const conv = isBigInt
      ? (v) => (typeof v === 'bigint' ? v : BigInt(Math.trunc(v ?? 0)))
      : (v) => v;
    const toNs = (ns, ms) => (
      typeof ns === 'bigint' ? ns
        : typeof ms === 'bigint' ? ms * 1000000n
        : BigInt(Math.round((ms ?? 0) * 1e6))
    );
    const toNum = (v) => (typeof v === 'bigint' ? Number(v) : v);
    this.dev = conv(stats.dev);
    this.mode = conv(stats.mode);
    this.nlink = conv(stats.nlink);
    this.uid = conv(stats.uid);
    this.gid = conv(stats.gid);
    this.rdev = conv(stats.rdev);
    this.size = conv(stats.size);
    this.blksize = conv(stats.blksize);
    this.blocks = conv(stats.blocks);
    this.ino = conv(stats.ino);
    this.atimeMs = conv(stats.atimeMs);
    this.mtimeMs = conv(stats.mtimeMs);
    this.ctimeMs = conv(stats.ctimeMs);
    this.birthtimeMs = conv(stats.birthtimeMs);
    if (isBigInt) {
      this.atimeNs = toNs(stats.atimeNs, stats.atimeMs);
      this.mtimeNs = toNs(stats.mtimeNs, stats.mtimeMs);
      this.ctimeNs = toNs(stats.ctimeNs, stats.ctimeMs);
      this.birthtimeNs = toNs(stats.birthtimeNs, stats.birthtimeMs);
    }
    this.atime = new Date(toNum(stats.atimeMs));
    this.mtime = new Date(toNum(stats.mtimeMs));
    this.ctime = new Date(toNum(stats.ctimeMs));
    this.birthtime = new Date(toNum(stats.birthtimeMs));
  } else {
    this.dev = stats;
    this.mode = mode;
    this.nlink = nlink;
    this.uid = uid;
    this.gid = gid;
    this.rdev = rdev;
    this.blksize = blksize;
    this.ino = ino;
    this.size = size;
    this.blocks = blocks;
    this.atimeMs = atimeMs;
    this.mtimeMs = mtimeMs;
    this.ctimeMs = ctimeMs;
    this.birthtimeMs = birthtimeMs;
    this.atime = new Date(atimeMs);
    this.mtime = new Date(mtimeMs);
    this.ctime = new Date(ctimeMs);
    this.birthtime = new Date(birthtimeMs);
  }
}
Stats.prototype.isBlockDevice = function isBlockDevice() { return (Number(this.mode) & 0o170000) === 0o060000; };
Stats.prototype.isCharacterDevice = function isCharacterDevice() { return (Number(this.mode) & 0o170000) === 0o020000; };
Stats.prototype.isDirectory = function isDirectory() { return (Number(this.mode) & 0o170000) === 0o040000; };
Stats.prototype.isFIFO = function isFIFO() { return (Number(this.mode) & 0o170000) === 0o010000; };
Stats.prototype.isFile = function isFile() { return (Number(this.mode) & 0o170000) === 0o100000; };
Stats.prototype.isSocket = function isSocket() { return (Number(this.mode) & 0o170000) === 0o140000; };
Stats.prototype.isSymbolicLink = function isSymbolicLink() { return (Number(this.mode) & 0o170000) === 0o120000; };

function makeStats(stats, bigint = false) {
  _internalMakeStats = true;
  try {
    return new Stats(stats, Boolean(bigint));
  } finally {
    _internalMakeStats = false;
  }
}

// ---------------------------------------------------------------------------
// Argument normalization (path + options -> { path, encoding, flag, mode })
// ---------------------------------------------------------------------------

function getOptions(obj, defaultEncoding, defaultFlag, defaultMode) {
  if (obj === undefined || obj === null) {
    return { encoding: defaultEncoding, flag: defaultFlag, mode: defaultMode };
  }
  if (typeof obj === 'string') {
    return { encoding: obj, flag: defaultFlag, mode: defaultMode };
  }
  const options = obj;
  return {
    encoding: options.encoding ?? defaultEncoding,
    flag: options.flag ?? defaultFlag,
    mode: options.mode ?? defaultMode,
  };
}

let _fileURLToPath;
function getPathFromURL(url, argName = 'path') {
  if (typeof url === 'string') {
    if (url.indexOf('\0') !== -1) {
      throw new ERR_INVALID_ARG_VALUE(argName, url, 'must be a string, Uint8Array, or URL without null bytes');
    }
    return url;
  }
  if (url instanceof Uint8Array) {
    if (url.indexOf(0) !== -1) {
      throw new ERR_INVALID_ARG_VALUE(argName, url, 'must be a string, Uint8Array, or URL without null bytes');
    }
    return Buffer.from(url.buffer, url.byteOffset, url.byteLength).toString('utf8');
  }
  if (url != null && typeof url === 'object' && typeof url.href === 'string') {
    _fileURLToPath ??= require('url').fileURLToPath;
    const p = _fileURLToPath(url);
    if (p.indexOf('\0') !== -1) {
      throw new ERR_INVALID_ARG_VALUE(argName, url, 'must be a string, Uint8Array, or URL without null bytes');
    }
    return p;
  }
  throw new ERR_INVALID_ARG_TYPE(argName, ['string', 'Buffer', 'URL'], url);
}

// ---------------------------------------------------------------------------
// Core async functions (callback API)
// ---------------------------------------------------------------------------

// Node's fs functions accept callback as the LAST argument.
function normalizeCallback(cb) {
  if (typeof cb !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('callback', 'function', cb);
  }
  return cb;
}

function fsStat(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  const p = getPathFromURL(path_);
  const signal = options && typeof options === 'object' ? options.signal : undefined;
  if (signal?.aborted) {
    process.nextTick(callback, new AbortError(undefined, { cause: signal.reason }));
    return;
  }
  const throwIfNoEntry = options && typeof options === 'object' ? options.throwIfNoEntry : undefined;
  const bigint = Boolean(options && typeof options === 'object' && options.bigint);
  const cb = bindAls(callback);
  binding.stat(p, opts, (err, stats) => {
    if (err) {
      if (throwIfNoEntry === false && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        cb(null, undefined);
        return;
      }
      cb(err);
      return;
    }
    cb(null, stats ? makeStats(stats, bigint) : undefined);
  });
}

function fsLstat(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  const p = getPathFromURL(path_);
  const signal = options && typeof options === 'object' ? options.signal : undefined;
  if (signal?.aborted) {
    process.nextTick(callback, new AbortError(undefined, { cause: signal.reason }));
    return;
  }
  const throwIfNoEntry = options && typeof options === 'object' ? options.throwIfNoEntry : undefined;
  const bigint = Boolean(options && typeof options === 'object' && options.bigint);
  const cb = bindAls(callback);
  binding.lstat(p, opts, (err, stats) => {
    if (err) {
      if (throwIfNoEntry === false && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        cb(null, undefined);
        return;
      }
      cb(err);
      return;
    }
    cb(null, stats ? makeStats(stats, bigint) : undefined);
  });
}

function _toBufferIfUint8(data) {
  if (data instanceof Uint8Array && !Buffer.isBuffer(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return data;
}

function fsReadFile(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, null, 'r');
  const enc = opts.encoding;
  const rawOpts = enc ? { ...opts, encoding: null } : opts;
  const cb = bindAls(callback);
  binding.readFile(getPathFromURL(path_), rawOpts, (err, data) => {
    if (err) { cb(err); return; }
    const buf = _toBufferIfUint8(data);
    cb(null, (enc && enc !== 'buffer') ? buf.toString(enc) : buf);
  });
}

function fsWriteFile(path_, data, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8', 'w', 0o666);
  if (typeof data === 'string' && opts.encoding === 'utf8') {
    // Encode to UTF-8 for the binding.
    binding.writeFile(getPathFromURL(path_), Buffer.from(data, 'utf8'), opts, bindAls(callback));
    return;
  }
  binding.writeFile(getPathFromURL(path_), data, opts, bindAls(callback));
}

function fsAppendFile(path_, data, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8', 'a', 0o666);
  binding.appendFile(getPathFromURL(path_), data, opts, bindAls(callback));
}

function fsOpen(path_, flags, mode, callback) {
  if (typeof mode === 'function') { callback = mode; mode = undefined; }
  if (typeof flags === 'function') { callback = flags; flags = 'r'; mode = undefined; }
  if (typeof flags === 'string') {
    flags = parseFlags(flags);
  }
  validateFunction(callback, 'callback');
  // Node's FSReqCallback: each in-flight async fs request is visible via
  // process._getActiveRequests() / getActiveResourcesInfo() until the
  // completion callback fires (test-process-getactiverequests opens the
  // same file 12 times and asserts 12 in-flight requests synchronously).
  const req = {};
  const reqId = processBinding.registerActiveResource(req, 'FSReqCallback', false);
  const _p = path_ instanceof Uint8Array ? (path_.indexOf(0) !== -1 ? getPathFromURL(path_) : path_) : getPathFromURL(path_);
  const cb = bindAls(callback);
  binding.open(_p, flags ?? 0, mode ?? 0o666, function fsOpenCallback() {
    processBinding.unregisterActiveResource(reqId);
    cb.apply(undefined, arguments);
  });
}

function fsClose(fd, callback) {
  validateInteger(fd, 'fd', 0, 2147483647);
  validateFunction(callback, 'callback');
  binding.close(fd, bindAls(callback));
}

function fsRead(fd, buffer, offset, length, position, callback) {
  validateFunction(callback, 'callback');
  binding.read(fd, buffer, offset >>> 0, length >>> 0, position, bindAls(callback));
}

function fsWrite(fd, buffer, offset = 0, length = buffer.length - offset,
                  position = null, callback) {
  if (typeof offset === 'function') { callback = offset; offset = 0; length = buffer.length; position = null; }
  if (typeof length === 'function') { callback = length; length = buffer.length - offset; }
  if (typeof position === 'function') { callback = position; position = null; }
  validateFunction(callback, 'callback');
  binding.write(fd, buffer, offset >>> 0, length >>> 0, position, bindAls(callback));
}

function fsUnlink(path_, callback) {
  validateFunction(callback, 'callback');
  binding.unlink(getPathFromURL(path_), bindAls(callback));
}

let _dep0147Warned = false;
function _warnDep0147() {
  if (!_dep0147Warned) {
    _dep0147Warned = true;
    process.emitWarning(
      'In future versions of Node.js, fs.rmdir(path, { recursive: true }) ' +
        'will be removed. Use fs.rm(path, { recursive: true }) instead',
      'DeprecationWarning',
      'DEP0147'
    );
  }
}

function fsRmdir(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  opts.recursive = !!(options?.recursive ?? false);
  if (opts.recursive) _warnDep0147();
  binding.rmdir(getPathFromURL(path_), opts, bindAls(callback));
}

function fsMkdir(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8', undefined, 0o777);
  opts.recursive = !!(options?.recursive ?? false);
  binding.mkdir(getPathFromURL(path_), opts, bindAls(callback));
}

function fsReadlink(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  binding.readlink(getPathFromURL(path_), opts, bindAls(callback));
}

function fsRename(from, to, callback) {
  const oldPath = getPathFromURL(from, 'oldPath');
  const newPath = getPathFromURL(to, 'newPath');
  validateFunction(callback, 'callback');
  binding.rename(oldPath, newPath, bindAls(callback));
}

function fsAccess(path_, mode, callback) {
  if (typeof mode === 'function') { callback = mode; mode = constants.F_OK; }
  validateFunction(callback, 'callback');
  if (mode !== undefined) {
    validateInteger(mode, 'mode', 0, 7);
  }
  binding.access(getPathFromURL(path_), mode ?? 0, bindAls(callback));
}

function fsChmod(path_, mode, callback) {
  validateFunction(callback, 'callback');
  binding.chmod(getPathFromURL(path_), mode, bindAls(callback));
}

function fsChown(path_, uid, gid, callback) {
  validateFunction(callback, 'callback');
  binding.chown(getPathFromURL(path_), uid, gid, bindAls(callback));
}

function fsFstat(fd, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  const bigint = Boolean(options && typeof options === 'object' && options.bigint);
  const cb = bindAls(callback);
  binding.fstat(fd, opts, (err, stats) => {
    cb(err, stats ? makeStats(stats, bigint) : undefined);
  });
}

function _encodePathResult(res, encoding) {
  if (typeof res !== 'string') return res;
  if (!encoding || encoding === 'utf8' || encoding === 'utf-8') return res;
  if (encoding === 'buffer') return Buffer.from(res, 'utf8');
  return Buffer.from(res, 'utf8').toString(encoding);
}

function _resolveProcFdPipeSync(inputPath) {
  let cur = path.resolve(inputPath);
  for (let i = 0; i < 40; i++) {
    let target;
    try {
      target = binding.readlinkSync(cur, { encoding: 'utf8' });
    } catch {
      return null;
    }
    const next = path.resolve(path.dirname(cur), target);
    if (/^\/proc\/(?:self|\d+)\/fd\/(?:pipe|socket|anon_inode):\[.*\]$/.test(next)) {
      if (cur.startsWith('/proc/self/')) {
        return next.replace('/proc/self/', `/proc/${process.pid}/`);
      }
      return next;
    }
    cur = next;
  }
  return null;
}

function fsRealpath(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  const p = getPathFromURL(path_);
  const cb = bindAls(callback);
  binding.realpath(p, { ...opts, encoding: 'utf8' }, (err, res) => {
    if (err && err.code === 'ENOENT') {
      const pipePath = _resolveProcFdPipeSync(p);
      if (pipePath) {
        cb(null, _encodePathResult(pipePath, opts.encoding));
        return;
      }
    }
    cb(err, err ? undefined : _encodePathResult(res, opts.encoding));
  });
}

// Node exposes fs.realpath.native / realpathSync.native (Windows long-path
// semantics). On POSIX they are identical to the non-native variants.
fsRealpath.native = fsRealpath;

function fsWatchFile(path_, options, listener) {
  if (typeof options === 'function') { listener = options; options = {}; }
  validateFunction(listener, 'listener');
  return binding.watchFile(getPathFromURL(path_), options, listener);
}

function fsUnwatchFile(path_, listener) {
  binding.unwatchFile(getPathFromURL(path_), listener);
}

function parseFlags(flags) {
  if (typeof flags === 'number') return flags;
  return binding.parseFlags(flags);
}

// ---------------------------------------------------------------------------
// Sync variants
// ---------------------------------------------------------------------------

function fsStatSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  return makeStats(binding.statSync(getPathFromURL(path_), opts), Boolean(options && typeof options === 'object' && options.bigint));
}

function fsLstatSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  return makeStats(binding.lstatSync(getPathFromURL(path_), opts), Boolean(options && typeof options === 'object' && options.bigint));
}

function fsReadFileSync(path_, options) {
  const opts = getOptions(options, null, 'r');
  const enc = opts.encoding;
  const rawOpts = enc ? { ...opts, encoding: null } : opts;
  const buf = _toBufferIfUint8(binding.readFileSync(getPathFromURL(path_), rawOpts));
  return (enc && enc !== 'buffer') ? buf.toString(enc) : buf;
}

function fsWriteFileSync(path_, data, options) {
  const opts = getOptions(options, 'utf8', 'w', 0o666);
  const buf = typeof data === 'string' ? Buffer.from(data, opts.encoding) : data;
  binding.writeFileSync(getPathFromURL(path_), buf, opts);
}

function fsAppendFileSync(path_, data, options) {
  const opts = getOptions(options, 'utf8', 'a', 0o666);
  binding.appendFileSync(getPathFromURL(path_), data, opts);
}

function fsOpenSync(path_, flags, mode) {
  if (typeof flags === 'string') flags = parseFlags(flags);
  const _p = path_ instanceof Uint8Array ? (path_.indexOf(0) !== -1 ? getPathFromURL(path_) : path_) : getPathFromURL(path_);
  return binding.openSync(_p, flags ?? 0, mode ?? 0o666);
}

function fsCloseSync(fd) {
  binding.closeSync(fd);
}

function fsReadSync(fd, buffer, offset, length, position) {
  return binding.readSync(fd, buffer, offset >>> 0, length >>> 0, position);
}

function fsWriteSync(fd, buffer, offset = 0, length = buffer.length - offset,
                     position = null) {
  return binding.writeSync(fd, buffer, offset >>> 0, length >>> 0, position);
}

function fsUnlinkSync(path_) {
  binding.unlinkSync(getPathFromURL(path_));
}

function fsRmdirSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  opts.recursive = !!(options?.recursive ?? false);
  if (opts.recursive) _warnDep0147();
  binding.rmdirSync(getPathFromURL(path_), opts);
}

function fsMkdirSync(path_, options) {
  const opts = getOptions(options, 'utf8', undefined, 0o777);
  opts.recursive = !!(options?.recursive ?? false);
  return binding.mkdirSync(getPathFromURL(path_), opts);
}

function fsExistsSync(path_) {
  try {
    return binding.existsSync(getPathFromURL(path_));
  } catch {
    return false;
  }
}

function fsStatfsSync(path_, options) {
  const raw = binding.statfsSync(getPathFromURL(path_));
  const toVal = options && options.bigint ? (v) => BigInt(v ?? 0) : (v) => Number(v ?? 0);
  return {
    type: toVal(raw.type),
    bsize: toVal(raw.bsize),
    frsize: toVal(raw.frsize ?? raw.bsize),
    blocks: toVal(raw.blocks),
    bfree: toVal(raw.bfree),
    bavail: toVal(raw.bavail),
    files: toVal(raw.files),
    ffree: toVal(raw.ffree),
  };
}

// Recursive removal: walk the tree with statSync/readdirSync and unlink leaves
// / rmdir directories. `force` swallows ENOENT; `maxRetries` is accepted for
// compatibility (retries are handled by the caller's loop in Node's tmpdir).
function fsRmSync(path_, options) {
  const opts = options || {};
  const force = !!opts.force;
  const recursive = !!opts.recursive;
  const rootPath = getPathFromURL(path_);

  function rmOne(p) {
    let st;
    try {
      st = fsLstatSync(p);
    } catch (err) {
      if (force && err.code === 'ENOENT') return;
      throw err;
    }
    if (st.isDirectory()) {
      if (recursive) {
        let entries;
        try {
          entries = fsReaddirSync(p);
        } catch (err) {
          if (force && err.code === 'ENOENT') return;
          throw err;
        }
        for (const name of entries) rmOne(path.join(p, name));
        try {
          fsRmdirSync(p);
        } catch (err) {
          if (!(force && err.code === 'ENOENT')) throw err;
        }
      } else {
        const err = new ERR_FS_EISDIR(p);
        err.path = p;
        err.syscall = 'rm';
        err.errno = -21;
        throw err;
      }
    } else {
      try {
        fsUnlinkSync(p);
      } catch (err) {
        if (!(force && err.code === 'ENOENT')) throw err;
      }
    }
  }
  try {
    rmOne(rootPath);
  } catch (err) {
    if (err && err.code && err.code !== 'ERR_FS_EISDIR' && err.syscall && err.syscall !== 'rm') {
      const reason = typeof err.message === 'string'
        ? err.message.replace(/^[A-Z]+:\s*/, '').replace(/,\s*\w+\s+'.*'$/, '')
        : 'operation failed';
      throw createSystemError(err.code, reason, 'rm', err.errno ?? -13, rootPath);
    }
    throw err;
  }
}

// copyFile gives us file copies; cpSync adds the recursive directory walk that
// `fs.cp(path, dest, { recursive: true })` needs.
function fsCpSync(src, dest, options) {
  const opts = options || {};
  const recursive = !!opts.recursive;
  const force = opts.force !== false;
  const srcPath = getPathFromURL(src);
  const destPath = getPathFromURL(dest);
  const st = fsLstatSync(srcPath);
  if (st.isDirectory()) {
    if (!recursive) throw new Error('cpSync: use recursive: true for directories');
    fsMkdirSync(destPath, { recursive: true });
    for (const name of fsReaddirSync(srcPath)) {
      fsCpSync(path.join(srcPath, name), path.join(destPath, name), opts);
    }
  } else {
    try {
      const dstSt = fsLstatSync(destPath);
      if (!force) return;
      if (dstSt.isSymbolicLink()) fsUnlinkSync(destPath);
    } catch {}
    binding.copyFileSync(srcPath, destPath, 0);
  }
}

function fsReadlinkSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  return binding.readlinkSync(getPathFromURL(path_), opts);
}

function fsRenameSync(from, to) {
  binding.renameSync(getPathFromURL(from, 'oldPath'), getPathFromURL(to, 'newPath'));
}

function fsAccessSync(path_, mode) {
  binding.accessSync(getPathFromURL(path_), mode ?? 0);
}

function fsChmodSync(path_, mode) {
  binding.chmodSync(getPathFromURL(path_), mode);
}

function fsRealpathSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  const p = getPathFromURL(path_);
  try {
    return _encodePathResult(binding.realpathSync(p, { ...opts, encoding: 'utf8' }), opts.encoding);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const pipePath = _resolveProcFdPipeSync(p);
      if (pipePath) return _encodePathResult(pipePath, opts.encoding);
    }
    throw err;
  }
}

fsRealpathSync.native = fsRealpathSync;

// ---------------------------------------------------------------------------
// Readdir
// ---------------------------------------------------------------------------

function fsReaddir(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  opts.withFileTypes = !!(options?.withFileTypes ?? false);
  const p = getPathFromURL(path_);
  binding.readdir(p, opts, (err, files) => {
    if (!err && opts.withFileTypes && Array.isArray(files) && typeof module.exports._wrapDirent === 'function') {
      files = files.map((e) => module.exports._wrapDirent(e, p));
    }
    callback(err, files);
  });
}

function fsReaddirSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  opts.withFileTypes = !!(options?.withFileTypes ?? false);
  const p = getPathFromURL(path_);
  const files = binding.readdirSync(p, opts);
  if (opts.withFileTypes && Array.isArray(files) && typeof module.exports._wrapDirent === 'function') {
    return files.map((e) => module.exports._wrapDirent(e, p));
  }
  return files;
}

// ---------------------------------------------------------------------------
// createReadStream / createWriteStream (thin, backed by fs.read/write)
// ---------------------------------------------------------------------------

const { Readable, Writable } = require('stream');
const { EventEmitter } = require('events');

function _validateStreamFsOptions(options, isWrite) {
  if (!options) return;
  if (options.windowsHandle !== undefined) {
    if (options.fd !== undefined) {
      const err = new TypeError('Option "windowsHandle" cannot be used in combination with option "fd"');
      err.code = 'ERR_INCOMPATIBLE_OPTION_PAIR';
      throw err;
    }
    if (process.platform !== 'win32') {
      const { ERR_FEATURE_UNAVAILABLE_ON_PLATFORM } = require('internal/errors').codes;
      throw new ERR_FEATURE_UNAVAILABLE_ON_PLATFORM('windowsHandle');
    }
  }
  if (options.fs !== undefined && options.fs !== null) {
    const customFs = options.fs;
    if (options.fd == null && typeof customFs.open !== 'function') {
      throw new ERR_INVALID_ARG_TYPE('options.fs.open', 'function', customFs.open);
    }
    if (options.autoClose !== false && typeof customFs.close !== 'function') {
      throw new ERR_INVALID_ARG_TYPE('options.fs.close', 'function', customFs.close);
    }
    if (isWrite) {
      if (customFs.writev !== undefined && customFs.writev !== null && typeof customFs.writev !== 'function') {
        throw new ERR_INVALID_ARG_TYPE('options.fs.writev', 'function', customFs.writev);
      }
      if (typeof customFs.write !== 'function' && typeof customFs.writev !== 'function') {
        throw new ERR_INVALID_ARG_TYPE('options.fs.write', 'function', customFs.write);
      }
    } else {
      if (typeof customFs.read !== 'function') {
        throw new ERR_INVALID_ARG_TYPE('options.fs.read', 'function', customFs.read);
      }
    }
  }
}

let _readStreamPool;
function _allocReadStreamPool(poolSize) {
  _readStreamPool = Buffer.allocUnsafeSlow(poolSize);
  _readStreamPool.used = 0;
}

function ReadStream(path_, options = {}) {
  if (!(this instanceof ReadStream)) return new ReadStream(path_, options);
  _validateStreamFsOptions(options, false);
  Readable.call(this, {
    ...options,
    highWaterMark: options.highWaterMark ?? options.bufferSize ?? 64 * 1024,
    encoding: options.encoding ?? null,
    autoDestroy: options.autoClose !== false,
    emitClose: options.emitClose !== false,
  });
  this.path = (path_ == null && options.fd !== undefined) ? undefined : getPathFromURL(path_);
  this.fd = options.fd ?? null;
  this.flags = options.flags ?? 'r';
  this.mode = options.mode ?? 0o666;
  if (options.flush !== undefined && options.flush !== null && typeof options.flush !== 'boolean') {
    throw new ERR_INVALID_ARG_TYPE('options.flush', 'boolean', options.flush);
  }
  this._autoClose = options.autoClose !== false;
  this._flushOnClose = Boolean(options.flush);
  this.start = options.start;
  this.end = options.end;
  this.pos = this.start;
  this.bytesRead = 0;
  this.pending = true;
  this._reading = false;
  this._eofPushed = false;
  this._fs = options.fs || null;
  this._opening = false;
}
Object.setPrototypeOf(ReadStream.prototype, Readable.prototype);
Object.setPrototypeOf(ReadStream, Readable);

ReadStream.prototype.open = function open() {
  process.emitWarning(
    'ReadStream.prototype.open() is deprecated',
    'DeprecationWarning',
    'DEP0135'
  );
};
const _origReadStreamOpen = ReadStream.prototype.open;

ReadStream.prototype._construct = function _construct(callback) {
  if (typeof this.fd === 'number') {
    this.pending = false;
    this.emit('ready');
    callback();
    return;
  }
  if (typeof this.open === 'function' && this.open !== _origReadStreamOpen) {
    let settled = false;
    const onOpen = () => {
      if (settled) return;
      settled = true;
      this.removeListener('error', onError);
      this.pending = false;
      callback();
    };
    const onError = (er) => {
      if (settled) return;
      settled = true;
      this.removeListener('open', onOpen);
      if (this.listenerCount('error') === 0) {
        callback(er);
        return;
      }
      if (!this.destroyed) {
        this.destroy();
      }
      callback();
    };
    this.once('open', onOpen);
    this.prependOnceListener('error', onError);
    this.open();
    return;
  }
  this._open(callback);
};

ReadStream.prototype._open = function _open(callback) {
  if (this.fd !== null) {
    this.pending = false;
    this.emit('ready');
    if (callback) callback();
    return;
  }
  this._opening = true;
  const openFn = this._fs?.open || module.exports.open || fsOpen;
  openFn(this.path, this.flags, this.mode, (err, fd) => {
    this._opening = false;
    if (err) {
      if (this.destroyed) {
        this.emit('_open_done', err);
        if (callback) callback();
        return;
      }
      if (callback) callback(err);
      else this.destroy(err);
      return;
    }
    this.fd = fd;
    this.pending = false;
    this.emit('open', fd);
    if (this.destroyed) {
      this.emit('_open_done', null);
      if (callback) callback();
      return;
    }
    this.emit('ready');
    if (callback) callback();
  });
};

ReadStream.prototype._read = function _read(n) {
  if (typeof this.fd !== 'number') {
    return this.once('open', () => {
      this._read(n);
    });
  }
  if (this.destroyed || this._reading || this._eofPushed) return;
  const CHUNK = this.readableHighWaterMark || 64 * 1024;
  const end = this.end === undefined ? Infinity : this.end;
  const curPos = this.pos !== undefined ? this.pos : this.bytesRead;
  if (curPos > end) {
    this._eofPushed = true;
    this.push(null);
    return;
  }
  const len = Math.floor(Math.min(n || CHUNK, CHUNK, end - curPos + 1));
  if (len <= 0) {
    this._eofPushed = true;
    this.push(null);
    return;
  }
  this._reading = true;
  if (!_readStreamPool || _readStreamPool.length - _readStreamPool.used < len) {
    _allocReadStreamPool(CHUNK);
  }
  const thisPool = _readStreamPool;
  const poolStart = thisPool.used;
  const buffer = thisPool.subarray(poolStart, poolStart + len);
  thisPool.used += len;
  (this._fs?.read || module.exports.read || fsRead)(this.fd, buffer, 0, len, this.pos !== undefined ? this.pos : null, (err, bytesRead) => {
    this._reading = false;
    if (poolStart + len === thisPool.used) {
      thisPool.used -= (len - (bytesRead || 0));
      if (thisPool !== _readStreamPool &&
          (_readStreamPool.length - _readStreamPool.used) < (thisPool.length - thisPool.used)) {
        _readStreamPool = thisPool;
      }
    }
    if (this.destroyed || this._eofPushed) return;
    if (err) { this.destroy(err); return; }
    if (bytesRead === 0) {
      this._eofPushed = true;
      this.push(null);
      return;
    }
    if (this.pos !== undefined) this.pos += bytesRead;
    this.bytesRead += bytesRead;
    if (bytesRead <= 4096 && bytesRead < len) {
      this.push(Buffer.from(buffer.subarray(0, bytesRead)));
    } else {
      this.push(buffer.subarray(0, bytesRead));
    }
  });
};

ReadStream.prototype.close = function close(cb) {
  if (typeof cb === 'function') {
    if (this.closed) { process.nextTick(cb); return; }
    this.once('close', cb);
  }
  this.destroy();
};

Object.defineProperty(ReadStream.prototype, 'autoClose', {
  configurable: true,
  enumerable: true,
  get() {
    if (!this._readableState) throw new ERR_INVALID_THIS('ReadStream');
    return this._autoClose;
  },
  set(val) {
    if (!this._readableState) throw new ERR_INVALID_THIS('ReadStream');
    this._autoClose = val;
  },
});

ReadStream.prototype._destroy = function _destroy(err, cb) {
  const finishClose = (fd, baseErr) => {
    const closeFn = this._fs?.close || module.exports.close || fsClose;
    const doClose = (fsyncErr) => {
      closeFn(fd, (closeErr) => {
        this.fd = null;
        cb(baseErr || fsyncErr || closeErr);
      });
    };
    if (this._flushOnClose && !baseErr) {
      const fsyncFn = this._fs?.fsync || module.exports.fsync || fsFsync;
      fsyncFn(fd, (fsyncErr) => doClose(fsyncErr));
    } else {
      doClose(null);
    }
    this.fd = null;
  };
  if (this.fd == null && this._opening) {
    this.once('_open_done', (openErr) => {
      const fd = this.fd;
      if (fd != null) {
        finishClose(fd, err || openErr);
      } else {
        cb(err || openErr);
      }
    });
    return;
  }
  const fd = this.fd;
  if (fd != null) {
    finishClose(fd, err);
  } else cb(err);
};

function WriteStream(path_, options = {}) {
  if (!(this instanceof WriteStream)) return new WriteStream(path_, options);
  _validateStreamFsOptions(options, true);
  Writable.call(this, {
    ...options,
    defaultEncoding: options.encoding ?? options.defaultEncoding ?? 'utf8',
    highWaterMark: options.highWaterMark ?? options.bufferSize ?? 16 * 1024,
    autoDestroy: options.autoClose !== false,
    emitClose: options.emitClose !== false,
  });
  this.path = (path_ == null && options.fd !== undefined) ? undefined : getPathFromURL(path_);
  this.fd = options.fd ?? null;
  this.flags = options.flags ?? 'w';
  this.mode = options.mode ?? 0o666;
  if (options.flush !== undefined && options.flush !== null && typeof options.flush !== 'boolean') {
    throw new ERR_INVALID_ARG_TYPE('options.flush', 'boolean', options.flush);
  }
  this._autoClose = options.autoClose !== false;
  this._flushOnClose = Boolean(options.flush);
  this.start = options.start ?? 0;
  this.pos = this.start;
  this.bytesWritten = 0;
  this.pending = true;
  this._fs = options.fs || null;
  if (this._fs && typeof this._fs.writev !== 'function') {
    this._writev = null;
  }
  this._opening = false;
}
Object.setPrototypeOf(WriteStream.prototype, Writable.prototype);
Object.setPrototypeOf(WriteStream, Writable);

WriteStream.prototype.open = function open() {
  process.emitWarning(
    'WriteStream.prototype.open() is deprecated',
    'DeprecationWarning',
    'DEP0135'
  );
};
const _origWriteStreamOpen = WriteStream.prototype.open;

WriteStream.prototype._construct = function _construct(callback) {
  if (typeof this.fd === 'number') {
    this.pending = false;
    this.emit('ready');
    callback();
    return;
  }
  if (typeof this.open === 'function' && this.open !== _origWriteStreamOpen) {
    let settled = false;
    const onOpen = () => {
      if (settled) return;
      settled = true;
      this.removeListener('error', onError);
      this.pending = false;
      callback();
    };
    const onError = (er) => {
      if (settled) return;
      settled = true;
      this.removeListener('open', onOpen);
      if (this.listenerCount('error') === 0) {
        callback(er);
        return;
      }
      if (!this.destroyed) {
        this.destroy();
      }
      callback();
    };
    this.once('open', onOpen);
    this.prependOnceListener('error', onError);
    this.open();
    return;
  }
  this._open(callback);
};

WriteStream.prototype._open = function _open(callback) {
  if (this.fd !== null) {
    this.pending = false;
    this.emit('ready');
    if (callback) callback();
    return;
  }
  this._opening = true;
  const openFn = this._fs?.open || module.exports.open || fsOpen;
  openFn(this.path, this.flags, this.mode, (err, fd) => {
    this._opening = false;
    if (err) {
      if (this.destroyed) {
        this.emit('_open_done', err);
        if (callback) callback();
        return;
      }
      if (callback) callback(err);
      else this.destroy(err);
      return;
    }
    this.fd = fd;
    this.pending = false;
    this.emit('open', fd);
    if (this.destroyed) {
      this.emit('_open_done', null);
      if (callback) callback();
      return;
    }
    this.emit('ready');
    if (callback) callback();
  });
};

WriteStream.prototype._write = function _write(chunk, encoding, callback) {
  if (typeof this.fd !== 'number') {
    return this.once('open', () => {
      this._write(chunk, encoding, callback);
    });
  }
  if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk, encoding ?? 'utf8');
  (this._fs?.write || module.exports.write || fsWrite)(this.fd, chunk, 0, chunk.length, this.pos, (err, written) => {
    if (err) { callback(err); return; }
    this.pos += written;
    this.bytesWritten += written;
    callback();
  });
};

WriteStream.prototype._writev = function _writev(chunks, callback) {
  if (typeof this.fd !== 'number') {
    return this.once('open', () => {
      this._writev(chunks, callback);
    });
  }
  const buffers = chunks.map(({ chunk, encoding }) =>
    Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding ?? 'utf8')
  );
  (this._fs?.writev || module.exports.writev || fs.writev)(this.fd, buffers, this.pos, (err, written) => {
    if (err) { callback(err); return; }
    this.pos += written;
    this.bytesWritten += written;
    callback();
  });
};

WriteStream.prototype.close = function close(cb) {
  if (typeof cb === 'function') {
    if (this.closed) { process.nextTick(cb); return; }
    this.once('close', cb);
  }
  this.destroy();
};

Object.defineProperty(WriteStream.prototype, 'autoClose', {
  configurable: true,
  enumerable: true,
  get() {
    if (!this._writableState) throw new ERR_INVALID_THIS('WriteStream');
    return this._autoClose;
  },
  set(val) {
    if (!this._writableState) throw new ERR_INVALID_THIS('WriteStream');
    this._autoClose = val;
  },
});

WriteStream.prototype._destroy = function _destroy(err, cb) {
  const finishClose = (fd, baseErr) => {
    const closeFn = this._fs?.close || module.exports.close || fsClose;
    const doClose = (fsyncErr) => {
      closeFn(fd, (closeErr) => {
        this.fd = null;
        cb(baseErr || fsyncErr || closeErr);
      });
    };
    if (this._flushOnClose && !baseErr) {
      const fsyncFn = this._fs?.fsync || module.exports.fsync || fsFsync;
      fsyncFn(fd, (fsyncErr) => doClose(fsyncErr));
    } else {
      doClose(null);
    }
    this.fd = null;
  };
  if (this.fd == null && this._opening) {
    this.once('_open_done', (openErr) => {
      const fd = this.fd;
      if (fd != null) {
        finishClose(fd, err || openErr);
      } else {
        cb(err || openErr);
      }
    });
    return;
  }
  const fd = this.fd;
  if (fd != null) {
    finishClose(fd, err);
  } else cb(err);
};

function createReadStream(path_, options) {
  return new ReadStream(path_, options);
}
function createWriteStream(path_, options) {
  return new WriteStream(path_, options);
}

// ---------------------------------------------------------------------------
// fs.promises (fs/promises re-exports this)
// ---------------------------------------------------------------------------

const fsPromises = {};
function promisify(fn) {
  return function (path_, ...rest) {
    const options = rest[0];
    const cb = typeof options === 'function' ? options : rest[1];
    const opts = typeof options === 'function' ? {} : options;
    return new Promise((resolve, reject) => {
      fn(path_, opts, (err, ...args) => {
        if (err) reject(err);
        else resolve(args.length > 1 ? args : args[0]);
      });
    });
  };
}
fsPromises.stat = promisify(fsStat);
fsPromises.lstat = promisify(fsLstat);
fsPromises.readFile = (path_, options) => new Promise((resolve, reject) => {
  fsReadFile(path_, options, (err, data) => err ? reject(err) : resolve(data));
});
fsPromises.writeFile = (path_, data, options) => new Promise((resolve, reject) => {
  fsWriteFile(path_, data, options, (err) => err ? reject(err) : resolve());
});
fsPromises.appendFile = (path_, data, options) => new Promise((resolve, reject) => {
  fsAppendFile(path_, data, options, (err) => err ? reject(err) : resolve());
});
fsPromises.open = (path_, flags, mode) => new Promise((resolve, reject) => {
  fsOpen(path_, flags, mode, (err, fd) => err ? reject(err) : resolve(fd));
});
fsPromises.close = (fd) => new Promise((resolve, reject) => {
  fsClose(fd, (err) => err ? reject(err) : resolve());
});
fsPromises.read = (fd, buffer, offset, length, position) =>
  new Promise((resolve, reject) => {
    fsRead(fd, buffer, offset, length, position,
      (err, bytesRead, buffer_) => err ? reject(err) : resolve({ bytesRead, buffer: buffer_ }));
  });
fsPromises.write = (fd, buffer, offset, length, position) =>
  new Promise((resolve, reject) => {
    fsWrite(fd, buffer, offset, length, position,
      (err, written, buffer_) => err ? reject(err) : resolve({ bytesWritten: written, buffer: buffer_ }));
  });
fsPromises.unlink = (path_) => new Promise((resolve, reject) => {
  fsUnlink(path_, (err) => err ? reject(err) : resolve());
});
fsPromises.rmdir = (path_, options) => new Promise((resolve, reject) => {
  fsRmdir(path_, options, (err) => err ? reject(err) : resolve());
});
fsPromises.mkdir = (path_, options) => new Promise((resolve, reject) => {
  fsMkdir(path_, options, (err, p) => err ? reject(err) : resolve(p));
});
fsPromises.readlink = (path_, options) => new Promise((resolve, reject) => {
  fsReadlink(path_, options, (err, link) => err ? reject(err) : resolve(link));
});
fsPromises.rename = (from, to) => new Promise((resolve, reject) => {
  fsRename(from, to, (err) => err ? reject(err) : resolve());
});
fsPromises.access = async (path_, mode) => {
  const stackErr = new Error();
  try {
    await new Promise((resolve, reject) => {
      fsAccess(path_, mode, (err) => err ? reject(err) : resolve());
    });
  } catch (err) {
    if (err && typeof err === 'object' && !err.stack) {
      Object.defineProperty(err, 'stack', {
        value: stackErr.stack,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    }
    throw err;
  }
};
fsPromises.chmod = (path_, mode) => new Promise((resolve, reject) => {
  fsChmod(path_, mode, (err) => err ? reject(err) : resolve());
});
fsPromises.chown = (path_, uid, gid) => new Promise((resolve, reject) => {
  fsChown(path_, uid, gid, (err) => err ? reject(err) : resolve());
});
fsPromises.fstat = (fd, options) => new Promise((resolve, reject) => {
  fsFstat(fd, options, (err, stats) => err ? reject(err) : resolve(stats));
});
fsPromises.realpath = (path_, options) => new Promise((resolve, reject) => {
  fsRealpath(path_, options, (err, resolved) => err ? reject(err) : resolve(resolved));
});
fsPromises.readdir = (path_, options) => new Promise((resolve, reject) => {
  fsReaddir(path_, options, (err, files) => err ? reject(err) : resolve(files));
});
fsPromises.watch = (filename, options) => {
  const watchHandle = fsWatchFile(filename, options, () => {});
  return {
    [Symbol.asyncIterator]() {
      return { next: () => Promise.resolve({ done: true, value: undefined }), return: () => Promise.resolve({ done: true, value: undefined }) };
    },
    close: () => fsUnwatchFile(filename),
  };
};
fsPromises.readFile = (path_, options) => new Promise((resolve, reject) => {
  fsReadFile(path_, options, (err, data) => err ? reject(err) : resolve(data));
});
fsPromises.copyFile = (src, dest, mode = 0) => new Promise((resolve, reject) => {
  binding.copyFile(getPathFromURL(src), dest, mode, (err) => err ? reject(err) : resolve());
});

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------


let _mkdtempXWarned = false;
function _warnIfMkdtempEndsWithX(prefix) {
  if (!_mkdtempXWarned && typeof prefix === 'string' && prefix.endsWith('X')) {
    _mkdtempXWarned = true;
    process.emitWarning(
      'mkdtemp() templates ending with X are not portable. For details see: https://nodejs.org/api/fs.html'
    );
  }
}

function fsMkdtempSync(prefix, options) {
  const prefixStr = getPathFromURL(prefix);
  _warnIfMkdtempEndsWithX(prefixStr);
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (let attempt = 0; attempt < 16; attempt++) {
    let suffix = '';
    for (let i = 0; i < 6; i++) suffix += chars[(Math.random() * chars.length) | 0];
    const dir = prefixStr + suffix;
    try {
      fsMkdirSync(dir, 0o700);
      const enc = typeof options === 'string' ? options : options?.encoding;
      return enc === 'buffer' ? Buffer.from(dir) : dir;
    } catch (e) {
      if (e && e.code === 'EEXIST') continue;
      throw e;
    }
  }
  throw new Error('mkdtempSync: failed to create unique directory');
}

function fsMkdtempDisposableSync(prefix, options) {
  const dirPath = fsMkdtempSync(prefix, options);
  const resolved = path.resolve(Buffer.isBuffer(dirPath) ? dirPath.toString('utf8') : dirPath);
  return {
    path: dirPath,
    remove() {
      fsRmSync(resolved, { recursive: true, force: true });
    },
    [Symbol.dispose]() {
      fsRmSync(resolved, { recursive: true, force: true });
    },
  };
}

function fsMkdtemp(prefix, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = undefined;
  }
  validateFunction(cb, 'cb');
  try {
    const dir = fsMkdtempSync(prefix, options);
    process.nextTick(() => cb(null, dir));
  } catch (e) {
    process.nextTick(() => cb(e));
  }
}

fsPromises.mkdtemp = (prefix, options) => Promise.resolve().then(() => fsMkdtempSync(prefix, options));

module.exports = {
  mkdtemp: fsMkdtemp,
  mkdtempSync: fsMkdtempSync,
  mkdtempDisposableSync: fsMkdtempDisposableSync,
  constants,
  Stats,
  stat: fsStat,
  lstat: fsLstat,
  readFile: fsReadFile,
  writeFile: fsWriteFile,
  appendFile: fsAppendFile,
  open: fsOpen,
  close: fsClose,
  read: fsRead,
  write: fsWrite,
  unlink: fsUnlink,
  rmdir: fsRmdir,
  mkdir: fsMkdir,
  readlink: fsReadlink,
  rename: fsRename,
  access: fsAccess,
  chmod: fsChmod,
  chown: fsChown,
  fstat: fsFstat,
  fstatSync: (fd, opts) => makeStats(binding.fstatSync(fd, opts), Boolean(opts && typeof opts === 'object' && opts.bigint)),
  realpath: fsRealpath,
  watchFile: fsWatchFile,
  unwatchFile: fsUnwatchFile,
  readdir: fsReaddir,
  ReadStream,
  WriteStream,
  createReadStream,
  createWriteStream,
  statSync: fsStatSync,
  lstatSync: fsLstatSync,
  readFileSync: fsReadFileSync,
  writeFileSync: fsWriteFileSync,
  appendFileSync: fsAppendFileSync,
  openSync: fsOpenSync,
  closeSync: fsCloseSync,
  readSync: fsReadSync,
  writeSync: fsWriteSync,
  unlinkSync: fsUnlinkSync,
  rmdirSync: fsRmdirSync,
  mkdirSync: fsMkdirSync,
  readlinkSync: fsReadlinkSync,
  renameSync: fsRenameSync,
  accessSync: fsAccessSync,
  existsSync: fsExistsSync,
  rm: (path_, options, callback) => {
    if (typeof options === 'function') { callback = options; options = undefined; }
    const cb = normalizeCallback(callback);
    const p = getPathFromURL(path_);
    process.nextTick(() => {
      try {
        fsRmSync(p, options);
        cb(null);
      } catch (err) {
        cb(err);
      }
    });
  },
  rmSync: fsRmSync,
  cpSync: fsCpSync,
  statfs: (path_, options, callback) => {
    if (typeof options === 'function') { callback = options; options = undefined; }
    const cb = normalizeCallback(callback);
    const p = getPathFromURL(path_);
    process.nextTick(() => {
      try {
        cb(null, fsStatfsSync(p, options));
      } catch (err) {
        cb(err);
      }
    });
  },
  statfsSync: fsStatfsSync,
  chmodSync: fsChmodSync,
  realpathSync: fsRealpathSync,
  readdirSync: fsReaddirSync,
  copyFile: (src, dest, mode, cb) => binding.copyFile(getPathFromURL(src), getPathFromURL(dest), mode, cb),
  copyFileSync: (src, dest, mode) => binding.copyFileSync(getPathFromURL(src), getPathFromURL(dest), mode),
  symlink: (target, path_, type, cb) => {
    if (typeof type === 'function') { cb = type; type = undefined; }
    const callback = normalizeCallback(cb);
    const t = getPathFromURL(target, 'target');
    const p = getPathFromURL(path_, 'path');
    if (type !== undefined && type !== null && type !== 'dir' && type !== 'file' && type !== 'junction') {
      throw new ERR_INVALID_ARG_VALUE('type', type);
    }
    binding.symlink(t, p, type ?? 'file', callback);
  },
  symlinkSync: (target, path_, type) => {
    const t = getPathFromURL(target, 'target');
    const p = getPathFromURL(path_, 'path');
    if (type !== undefined && type !== null && type !== 'dir' && type !== 'file' && type !== 'junction') {
      throw new ERR_INVALID_ARG_VALUE('type', type);
    }
    return binding.symlinkSync(t, p, type ?? 'file');
  },
  Dir: binding.Dir,
  Dirent: binding.Dirent,

};
let _dep0176Warned = false;
function _warnDep0176(name) {
  if (!_dep0176Warned) {
    _dep0176Warned = true;
    process.emitWarning(
      `fs.${name} is deprecated, use fs.constants.${name} instead`,
      'DeprecationWarning',
      'DEP0176'
    );
  }
}
Object.defineProperties(module.exports, {
  F_OK: { enumerable: true, get: () => { _warnDep0176('F_OK'); return constants.F_OK; } },
  R_OK: { enumerable: true, get: () => { _warnDep0176('R_OK'); return constants.R_OK; } },
  W_OK: { enumerable: true, get: () => { _warnDep0176('W_OK'); return constants.W_OK; } },
  X_OK: { enumerable: true, get: () => { _warnDep0176('X_OK'); return constants.X_OK; } },
});
module.exports.promises = fsPromises;

// ---------------------------------------------------------------------------
// Extended Node.js fs compatibility layer: validation, FileHandle, FSWatcher,
// Dir, fd-based readFile/writeFile/appendFile, and missing POSIX bindings.
// ---------------------------------------------------------------------------
(() => {
  const fs = module.exports;
  const promises = fs.promises;
  const EventEmitter = require('events');
  const { Readable, Writable } = require('stream');
  const {
    AbortError,
    lazyUvException,
    codes: {
      ERR_DIR_CLOSED,
      ERR_DIR_CONCURRENT_OPERATION,
      ERR_FS_FILE_TOO_LARGE,
      ERR_INTERNAL_ASSERTION,
      ERR_INVALID_ARG_TYPE,
      ERR_INVALID_ARG_VALUE,
      ERR_INVALID_STATE,
      ERR_INVALID_THIS,
      ERR_METHOD_NOT_IMPLEMENTED,
      ERR_MISSING_ARGS,
      ERR_OUT_OF_RANGE,
    },
  } = require('internal/errors');
  const { validateAbortSignal, validateFunction, validateInteger } = require('internal/validators');

  function _validateFd(fd, name = 'fd') {
    if (typeof fd !== 'number') {
      throw new ERR_INVALID_ARG_TYPE(name, 'number', fd);
    }
    if (!Number.isInteger(fd)) {
      throw new ERR_OUT_OF_RANGE(name, 'an integer', fd);
    }
    if (fd < 0 || fd > 2147483647) {
      throw new ERR_OUT_OF_RANGE(name, '>= 0 && <= 2147483647', fd);
    }
    return fd;
  }

  function _validateEncoding(encoding, allowBuffer = false) {
    if (encoding === undefined || encoding === null) return null;
    if (typeof encoding !== 'string') {
      throw new ERR_INVALID_ARG_VALUE('encoding', encoding, 'is invalid encoding');
    }
    if (encoding === 'buffer') {
      if (allowBuffer) return 'buffer';
      throw new ERR_INVALID_ARG_VALUE('encoding', encoding, 'is invalid encoding');
    }
    if (!Buffer.isEncoding(encoding)) {
      throw new ERR_INVALID_ARG_VALUE('encoding', encoding, 'is invalid encoding');
    }
    return encoding;
  }

  function _getOptions(options, defaultOptions = {}, allowBuffer = false) {
    if (options === undefined || options === null) {
      return { ...defaultOptions };
    }
    if (typeof options === 'string') {
      const encoding = _validateEncoding(options, allowBuffer);
      return { ...defaultOptions, encoding };
    }
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new ERR_INVALID_ARG_TYPE('options', ['string', 'Object'], options);
    }
    if (options.fd !== undefined && options.fd !== null) {
      if (typeof options.fd !== 'object' || typeof options.fd[isWrite ? 'write' : 'read'] !== 'function') {
        _validateFd(options.fd, 'fd');
      }
    }
    const merged = { ...defaultOptions, ...options };
    if (merged.encoding !== undefined && merged.encoding !== null) {
      merged.encoding = _validateEncoding(merged.encoding, allowBuffer);
    }
    if (merged.signal !== undefined) {
      validateAbortSignal(merged.signal, 'options.signal');
    }
    return merged;
  }

  function _parseMode(mode, def) {
    if (mode === undefined || mode === null) {
      if (def !== undefined) return def;
      throw new ERR_INVALID_ARG_TYPE('mode', ['integer', 'string'], mode);
    }
    if (typeof mode === 'number') {
      validateInteger(mode, 'mode', 0, 4294967295);
      return mode;
    }
    if (typeof mode === 'string') {
      const parsed = parseInt(mode, 8);
      if (!/^[0-7]+$/.test(mode) || Number.isNaN(parsed)) {
        throw new ERR_INVALID_ARG_VALUE('mode', mode, 'must be a 32-bit unsigned integer or an octal string');
      }
      return parsed;
    }
    throw new ERR_INVALID_ARG_TYPE('mode', ['integer', 'string'], mode);
  }

  function _toUnixTimestamp(time, name = 'time') {
    if (typeof time === 'number') {
      if (Number.isNaN(time) || !Number.isFinite(time)) {
        throw new ERR_INVALID_ARG_TYPE(name, ['number', 'string', 'Date'], time);
      }
      return time;
    }
    if (time instanceof Date) {
      const t = time.getTime();
      if (Number.isNaN(t)) throw new ERR_INVALID_ARG_TYPE(name, ['number', 'string', 'Date'], time);
      return t / 1000;
    }
    if (typeof time === 'string') {
      if (/^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(time.trim())) {
        const n = Number(time);
        if (Number.isFinite(n)) return n;
      }
      throw new ERR_INVALID_ARG_VALUE(name, time);
    }
    throw new ERR_INVALID_ARG_TYPE(name, ['number', 'string', 'Date'], time);
  }

  function _validateWriteData(data) {
    if (typeof data === 'string' || ArrayBuffer.isView(data)) return data;
    throw new ERR_INVALID_ARG_TYPE('data', ['string', 'Buffer', 'TypedArray', 'DataView'], data);
  }

  function _toWriteBuffer(data, encoding = 'utf8') {
    if (typeof data === 'string') {
      return Buffer.from(data, encoding || 'utf8');
    }
    if (Buffer.isBuffer(data)) return data;
    if (ArrayBuffer.isView(data)) {
      return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
    throw new ERR_INVALID_ARG_TYPE('data', ['string', 'Buffer', 'TypedArray', 'DataView'], data);
  }

  function _maybeCallback(cb) {
    validateFunction(cb, 'cb');
    return cb;
  }

  function _readAllFromFdSync(fd, encoding) {
    const chunks = [];
    while (true) {
      const buf = Buffer.allocUnsafe(8192);
      const n = binding.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(n === buf.length ? buf : buf.subarray(0, n));
    }
    const total = Buffer.concat(chunks);
    return encoding ? total.toString(encoding) : total;
  }

  function _readAllFromFd(fd, encoding, signal, cb) {
    if (signal?.aborted) {
      process.nextTick(cb, new AbortError(undefined, { cause: signal.reason }));
      return;
    }
    const chunks = [];
    try {
      const st = binding.fstatSync(fd, false);
      if (st && st.size > 0x7fffffff) {
        return process.nextTick(cb, new ERR_FS_FILE_TOO_LARGE(st.size));
      }
    } catch {}
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      cb(new AbortError(undefined, { cause: signal.reason }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    function finish(err, res) {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) return;
      if (err) cb(err);
      else cb(null, res);
    }
    function step() {
      if (aborted) return;
      const chunk = Buffer.allocUnsafe(8192);
      binding.read(fd, chunk, 0, chunk.length, null, (err, bytesRead) => {
        if (aborted) return;
        if (err) return finish(err);
        if (bytesRead > 0) {
          chunks.push(chunk.subarray(0, bytesRead));
          return step();
        }
        const total = Buffer.concat(chunks);
        finish(null, encoding ? total.toString(encoding) : total);
      });
    }
    step();
  }

  function _writeAllToFdSync(fd, buf) {
    let off = 0;
    while (off < buf.length) {
      const n = binding.writeSync(fd, buf, off, buf.length - off, null);
      if (n <= 0) break;
      off += n;
    }
    if (buf.length === 0) {
      binding.writeSync(fd, buf, 0, 0, null);
    }
  }

  function _writeAllToFd(fd, buf, signal, cb) {
    if (signal?.aborted) {
      process.nextTick(cb, new AbortError(undefined, { cause: signal.reason }));
      return;
    }
    let off = 0;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      cb(new AbortError(undefined, { cause: signal.reason }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    function finish(err) {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) return;
      cb(err || null);
    }
    function step() {
      if (aborted) return;
      binding.write(fd, buf, off, buf.length - off, null, (err, written) => {
        if (aborted) return;
        if (err) return finish(err);
        off += written;
        if (off < buf.length && written > 0) return step();
        finish(null);
      });
    }
    step();
  }

  // Wrap readFile / readFileSync / writeFile / writeFileSync / appendFile / appendFileSync
  const _rawReadFile = fs.readFile;
  const _rawReadFileSync = fs.readFileSync;
  const _rawWriteFile = fs.writeFile;
  const _rawWriteFileSync = fs.writeFileSync;
  const _rawAppendFile = fs.appendFile;
  const _rawAppendFileSync = fs.appendFileSync;

  fs.readFile = function readFile(path_, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = undefined;
    }
    const cb = _maybeCallback(callback);
    const opts = _getOptions(options, { flag: 'r' }, false);
    if (typeof path_ === 'number') {
      const fd = _validateFd(path_, 'fd');
      return _readAllFromFd(fd, opts.encoding, opts.signal, cb);
    }
    const p = getPathFromURL(path_);
    if (opts.signal?.aborted) {
      process.nextTick(cb, new AbortError(undefined, { cause: opts.signal.reason }));
      return;
    }
    try {
      const st = binding.statSync(p, {});
      if (st && st.size > 2147483647) {
        process.nextTick(cb, new ERR_FS_FILE_TOO_LARGE(st.size));
        return;
      }
    } catch {}
    if (!opts.signal) return _rawReadFile(p, opts, cb);
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      cb(new AbortError(undefined, { cause: opts.signal.reason }));
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    _rawReadFile(p, opts, (err, data) => {
      opts.signal.removeEventListener('abort', onAbort);
      if (!done) {
        done = true;
        cb(err, data);
      }
    });
  };

  fs.readFileSync = function readFileSync(path_, options) {
    const opts = _getOptions(options, { flag: 'r' }, false);
    if (typeof path_ === 'number') {
      const fd = _validateFd(path_, 'fd');
      return _readAllFromFdSync(fd, opts.encoding);
    }
    const p = getPathFromURL(path_);
    try {
      const st = binding.statSync(p, {});
      if (st && st.size > 2147483647) {
        throw new ERR_FS_FILE_TOO_LARGE(st.size);
      }
    } catch (e) {
      if (e && e.code === 'ERR_FS_FILE_TOO_LARGE') throw e;
    }
    return _rawReadFileSync(p, opts);
  };

  function _writeOrAppend(isAppend, path_, data, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = undefined;
    }
    const cb = _maybeCallback(callback);
    const opts = _getOptions(options, { encoding: 'utf8', mode: 0o666, flag: isAppend ? 'a' : 'w' }, false);
    if (opts.flush !== undefined && opts.flush !== null && typeof opts.flush !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.flush', 'boolean', opts.flush);
    }
    _validateWriteData(data);
    opts.mode = _parseMode(opts.mode, 0o666);
    const buf = _toWriteBuffer(data, opts.encoding || 'utf8');
    if (typeof path_ === 'number') {
      const fd = _validateFd(path_, 'fd');
      return _writeAllToFd(fd, buf, opts.signal, (err) => {
        if (err || !opts.flush) return cb(err);
        fs.fsync(fd, cb);
      });
    }
    const p = getPathFromURL(path_);
    if (opts.signal?.aborted) {
      process.nextTick(cb, new AbortError(undefined, { cause: opts.signal.reason }));
      return;
    }
    if (opts.flush) {
      fs.open(p, opts.flag || (isAppend ? 'a' : 'w'), opts.mode, (openErr, fd) => {
        if (openErr) return cb(openErr);
        _writeAllToFd(fd, buf, opts.signal, (writeErr) => {
          if (writeErr) return fs.close(fd, () => cb(writeErr));
          fs.fsync(fd, (syncErr) => {
            fs.close(fd, (closeErr) => cb(syncErr || closeErr || null));
          });
        });
      });
      return;
    }
    const fn = isAppend ? _rawAppendFile : _rawWriteFile;
    if (!opts.signal) return fn(p, buf, opts, cb);
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      cb(new AbortError(undefined, { cause: opts.signal.reason }));
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    fn(p, buf, opts, (err) => {
      opts.signal.removeEventListener('abort', onAbort);
      if (!done) {
        done = true;
        cb(err);
      }
    });
  }

  function _writeOrAppendSync(isAppend, path_, data, options) {
    const opts = _getOptions(options, { encoding: 'utf8', mode: 0o666, flag: isAppend ? 'a' : 'w' }, false);
    if (opts.flush !== undefined && opts.flush !== null && typeof opts.flush !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.flush', 'boolean', opts.flush);
    }
    _validateWriteData(data);
    opts.mode = _parseMode(opts.mode, 0o666);
    const buf = _toWriteBuffer(data, opts.encoding || 'utf8');
    if (typeof path_ === 'number') {
      const fd = _validateFd(path_, 'fd');
      _writeAllToFdSync(fd, buf);
      if (opts.flush) fs.fsyncSync(fd);
      return;
    }
    const p = getPathFromURL(path_);
    if (opts.flush) {
      const fd = fs.openSync(p, opts.flag || (isAppend ? 'a' : 'w'), opts.mode);
      try {
        _writeAllToFdSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return;
    }
    if (isAppend) binding.appendFileSync(p, buf, opts);
    else _rawWriteFileSync(p, buf, opts);
  }

  fs.writeFile = (p, d, o, c) => _writeOrAppend(false, p, d, o, c);
  fs.writeFileSync = (p, d, o) => _writeOrAppendSync(false, p, d, o);
  fs.appendFile = (p, d, o, c) => _writeOrAppend(true, p, d, o, c);
  fs.appendFileSync = (p, d, o) => _writeOrAppendSync(true, p, d, o);

  // Path & encoding validation on readdir / readlink / realpath / mkdtemp / access / stat
  const _rawReaddir = fs.readdir;
  const _rawReaddirSync = fs.readdirSync;
  const _rawReadlink = fs.readlink;
  const _rawReadlinkSync = fs.readlinkSync;
  const _rawRealpath = fs.realpath;
  const _rawRealpathSync = fs.realpathSync;
  const _rawMkdtemp = fs.mkdtemp;
  const _rawMkdtempSync = fs.mkdtempSync;
  const _rawAccess = fs.access;
  const _rawAccessSync = fs.accessSync;
  const _rawOpen = fs.open;
  const _rawOpenSync = fs.openSync;

  fs.readdir = function readdir(p, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    const callback = _maybeCallback(cb);
    const o = _getOptions(opts, { encoding: 'utf8', withFileTypes: false }, true);
    return _rawReaddir(getPathFromURL(p), o, callback);
  };
  fs.readdirSync = function readdirSync(p, opts) {
    const o = _getOptions(opts, { encoding: 'utf8', withFileTypes: false }, true);
    return _rawReaddirSync(getPathFromURL(p), o);
  };
  fs.readlink = function readlink(p, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    const callback = _maybeCallback(cb);
    const o = _getOptions(opts, { encoding: 'utf8' }, true);
    return _rawReadlink(getPathFromURL(p), o, callback);
  };
  fs.readlinkSync = function readlinkSync(p, opts) {
    const o = _getOptions(opts, { encoding: 'utf8' }, true);
    return _rawReadlinkSync(getPathFromURL(p), o);
  };
  fs.realpath = function realpath(p, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    const callback = _maybeCallback(cb);
    const o = _getOptions(opts, { encoding: 'utf8' }, true);
    return _rawRealpath(getPathFromURL(p), o, callback);
  };
  fs.realpathSync = function realpathSync(p, opts) {
    const o = _getOptions(opts, { encoding: 'utf8' }, true);
    return _rawRealpathSync(getPathFromURL(p), o);
  };
  fs.realpath.native = fs.realpath;
  fs.realpathSync.native = fs.realpathSync;
  fs.mkdtemp = function mkdtemp(prefix, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    const callback = _maybeCallback(cb);
    const o = _getOptions(opts, { encoding: 'utf8' }, true);
    return _rawMkdtemp(getPathFromURL(prefix), o, callback);
  };
  fs.mkdtempSync = function mkdtempSync(prefix, opts) {
    const o = _getOptions(opts, { encoding: 'utf8' }, true);
    return _rawMkdtempSync(getPathFromURL(prefix), o);
  };
  fs.access = function access(p, mode, cb) {
    if (typeof mode === 'function') { cb = mode; mode = undefined; }
    const callback = _maybeCallback(cb);
    return _rawAccess(getPathFromURL(p), mode, callback);
  };
  fs.accessSync = function accessSync(p, mode) {
    return _rawAccessSync(getPathFromURL(p), mode);
  };
  fs.open = function open(p, flags, mode, cb) {
    if (typeof flags === 'function') { cb = flags; flags = undefined; mode = undefined; }
    else if (typeof mode === 'function') { cb = mode; mode = undefined; }
    const callback = _maybeCallback(cb);
    const m = _parseMode(mode, 0o666);
    return _rawOpen(p instanceof Uint8Array ? p : getPathFromURL(p), flags, m, callback);
  };
  fs.openSync = function openSync(p, flags, mode) {
    const m = _parseMode(mode, 0o666);
    return _rawOpenSync(p instanceof Uint8Array ? p : getPathFromURL(p), flags, m);
  };
  const _rawClose = fs.close;
  const _rawCloseSync = fs.closeSync;
  const _rawRead = fs.read;
  const _rawReadSync = fs.readSync;
  const _rawWrite = fs.write;
  const _rawWriteSync = fs.writeSync;
  const _rawMkdir = fs.mkdir;
  const _rawMkdirSync = fs.mkdirSync;
  const _rawStat = fs.stat;
  const _rawStatSync = fs.statSync;
  const _rawLstat = fs.lstat;
  const _rawLstatSync = fs.lstatSync;
  const _rawFstat = fs.fstat;
  const _rawFstatSync = fs.fstatSync;
  fs.close = (fd, cb) => _rawClose(_validateFd(fd, 'fd'), cb === undefined ? () => {} : _maybeCallback(cb));
  fs.closeSync = (fd) => _rawCloseSync(_validateFd(fd, 'fd'));
  fs.read = function read(fd, bufferOrOpts, offset, length, position, cb) {
    _validateFd(fd, 'fd');
    if (typeof bufferOrOpts === 'function') {
      const buf = Buffer.alloc(16384);
      return _rawRead(fd, buf, 0, buf.byteLength, null, bufferOrOpts);
    }
    if (bufferOrOpts === null && typeof offset === 'function') {
      const buf = Buffer.alloc(16384);
      return _rawRead(fd, buf, 0, buf.byteLength, null, offset);
    }
    if (bufferOrOpts != null && typeof bufferOrOpts === 'object' && !ArrayBuffer.isView(bufferOrOpts)) {
      cb = offset;
      const buf = bufferOrOpts.buffer === undefined ? Buffer.alloc(16384) : bufferOrOpts.buffer;
      if (!ArrayBuffer.isView(buf)) throw new ERR_INVALID_ARG_TYPE('buffer', ['Buffer', 'TypedArray', 'DataView'], buf);
      const off = bufferOrOpts.offset ?? 0;
      const len = bufferOrOpts.length ?? (buf.byteLength - off);
      let pos = bufferOrOpts.position ?? null;
      if (typeof pos === 'bigint') pos = Number(pos);
      validateInteger(off, 'offset', 0, buf.byteLength);
      validateInteger(len, 'length', 0, buf.byteLength - off);
      return _rawRead(fd, buf, off, len, pos, _maybeCallback(cb));
    }
    if (!ArrayBuffer.isView(bufferOrOpts)) throw new ERR_INVALID_ARG_TYPE('buffer', ['Buffer', 'TypedArray', 'DataView'], bufferOrOpts);
    if (typeof offset === 'function') {
      return _rawRead(fd, bufferOrOpts, 0, bufferOrOpts.byteLength, null, offset);
    }
    if (offset === null && typeof length === 'function') {
      return _rawRead(fd, bufferOrOpts, 0, bufferOrOpts.byteLength, null, length);
    }
    if (offset != null && typeof offset === 'object' && !Array.isArray(offset)) {
      const opts = offset;
      cb = length;
      const off = opts.offset ?? 0;
      const len = opts.length ?? (bufferOrOpts.byteLength - off);
      let pos = opts.position ?? null;
      if (typeof pos === 'bigint') pos = Number(pos);
      validateInteger(off, 'offset', 0, bufferOrOpts.byteLength);
      validateInteger(len, 'length', 0, bufferOrOpts.byteLength - off);
      return _rawRead(fd, bufferOrOpts, off, len, pos, _maybeCallback(cb));
    }
    if (typeof length === 'function') {
      cb = length;
      length = undefined;
      position = null;
    } else if (typeof position === 'function' && cb === undefined) {
      cb = position;
      position = null;
    }
    if (offset === undefined || offset === null) offset = 0;
    if (length === undefined || length === null) length = bufferOrOpts.byteLength - offset;
    if (position === undefined) position = null;
    if (position !== null) {
      if (typeof position === 'bigint') {
        if (position < -1n || position > 9223372036854775807n) {
          throw new ERR_OUT_OF_RANGE('position', '>= -1 && <= 9223372036854775807', position);
        }
        position = Number(position);
      } else if (typeof position === 'number') {
        validateInteger(position, 'position', -1, 9007199254740991);
      } else {
        throw new ERR_INVALID_ARG_TYPE('position', ['integer', 'bigint'], position);
      }
    }
    validateInteger(offset, 'offset', 0, bufferOrOpts.byteLength);
    validateInteger(length, 'length', 0);
    if (length > bufferOrOpts.byteLength - offset) {
      throw new ERR_OUT_OF_RANGE('length', `<= ${bufferOrOpts.byteLength - offset}`, length);
    }
    return _rawRead(fd, bufferOrOpts, offset, length, position, _maybeCallback(cb));
  };
  fs.readSync = function readSync(fd, buffer, offset, length, position) {
    _validateFd(fd, 'fd');
    if (!ArrayBuffer.isView(buffer)) throw new ERR_INVALID_ARG_TYPE('buffer', ['Buffer', 'TypedArray', 'DataView'], buffer);
    if (offset != null && typeof offset === 'object' && !Array.isArray(offset)) {
      const opts = offset;
      const off = opts.offset ?? 0;
      const len = opts.length ?? (buffer.byteLength - off);
      let pos = opts.position ?? null;
      if (pos !== null) {
        if (typeof pos === 'bigint') {
          if (pos < -1n || pos > 9223372036854775807n) {
            throw new ERR_OUT_OF_RANGE('position', '>= -1 && <= 9223372036854775807', pos);
          }
          pos = Number(pos);
        } else if (typeof pos === 'number') {
          validateInteger(pos, 'position', -1, 9007199254740991);
        } else {
          throw new ERR_INVALID_ARG_TYPE('position', ['integer', 'bigint'], pos);
        }
      }
      validateInteger(off, 'offset', 0, buffer.byteLength);
      validateInteger(len, 'length', 0);
      if (len > buffer.byteLength - off) {
        throw new ERR_OUT_OF_RANGE('length', `<= ${buffer.byteLength - off}`, len);
      }
      return _rawReadSync(fd, buffer, off, len, pos);
    }
    if (offset !== undefined && offset !== null && (typeof offset !== 'number' || (arguments.length <= 3 && !Number.isFinite(offset)))) {
      throw new ERR_INVALID_ARG_TYPE('offset', ['integer', 'Object'], offset);
    }
    if (offset === undefined || offset === null) offset = 0;
    validateInteger(offset, 'offset', 0, buffer.byteLength);
    if (length === undefined || length === null) length = buffer.byteLength - offset;
    if (position === undefined) position = null;
    if (position !== null) {
      if (typeof position === 'bigint') {
        if (position < -1n || position > 9223372036854775807n) {
          throw new ERR_OUT_OF_RANGE('position', '>= -1 && <= 9223372036854775807', position);
        }
        position = Number(position);
      } else if (typeof position === 'number') {
        validateInteger(position, 'position', -1, 9007199254740991);
      } else {
        throw new ERR_INVALID_ARG_TYPE('position', ['integer', 'bigint'], position);
      }
    }
    validateInteger(length, 'length', 0);
    if (length > buffer.byteLength - offset) {
      throw new ERR_OUT_OF_RANGE('length', `<= ${buffer.byteLength - offset}`, length);
    }
    return _rawReadSync(fd, buffer, offset, length, position);
  };
  fs.write = function write(fd, buffer, offset, length, position, cb) {
    _validateFd(fd, 'fd');
    if (typeof buffer !== 'string' && !ArrayBuffer.isView(buffer)) {
      throw new ERR_INVALID_ARG_TYPE('buffer', ['string', 'Buffer', 'TypedArray', 'DataView'], buffer);
    }
    if (ArrayBuffer.isView(buffer)) {
      if (typeof offset === 'function') {
        cb = offset; offset = 0; length = buffer.byteLength; position = null;
      } else if (offset != null && typeof offset === 'object' && !Array.isArray(offset)) {
        cb = length;
        const opts = offset;
        offset = opts.offset ?? 0;
        length = opts.length ?? (buffer.byteLength - offset);
        position = opts.position ?? null;
      } else {
        if (typeof length === 'function') { cb = length; length = undefined; position = null; }
        else if (typeof position === 'function') { cb = position; position = null; }
        if (offset !== undefined && offset !== null && typeof offset !== 'number') {
          throw new ERR_INVALID_ARG_TYPE('offset', ['integer', 'Object'], offset);
        }
        if (offset === undefined || offset === null) offset = 0;
        if (length === undefined || length === null) length = buffer.byteLength - offset;
        if (position === undefined) position = null;
      }
      if (typeof position === 'bigint') position = Number(position);
      validateInteger(offset, 'offset', 0, buffer.byteLength);
      validateInteger(length, 'length', 0, buffer.byteLength - offset);
      return _rawWrite(fd, buffer, offset, length, position, _maybeCallback(cb));
    }
    let pos = null;
    let enc = 'utf8';
    let callback = cb;
    if (typeof offset === 'function') {
      callback = offset;
    } else if (typeof length === 'function') {
      callback = length;
      if (typeof offset === 'string') enc = offset;
      else pos = offset ?? null;
    } else if (typeof position === 'function') {
      callback = position;
      pos = offset ?? null;
      if (length !== undefined && length !== null) enc = length;
    } else {
      pos = offset ?? null;
      if (length !== undefined && length !== null) enc = length;
    }
    if (typeof pos === 'bigint') pos = Number(pos);
    const strBuf = Buffer.from(buffer, enc);
    const finalCb = _maybeCallback(callback);
    return _rawWrite(fd, strBuf, 0, strBuf.byteLength, pos, (err, written) => {
      finalCb(err, written, buffer);
    });
  };
  fs.writeSync = function writeSync(fd, buffer, offset, length, position) {
    _validateFd(fd, 'fd');
    if (typeof buffer !== 'string' && !ArrayBuffer.isView(buffer)) {
      throw new ERR_INVALID_ARG_TYPE('buffer', ['string', 'Buffer', 'TypedArray', 'DataView'], buffer);
    }
    if (ArrayBuffer.isView(buffer)) {
      if (offset != null && typeof offset === 'object' && !Array.isArray(offset)) {
        const opts = offset;
        offset = opts.offset ?? 0;
        length = opts.length ?? (buffer.byteLength - offset);
        position = opts.position ?? null;
      } else {
        if (offset !== undefined && offset !== null && typeof offset !== 'number') {
          throw new ERR_INVALID_ARG_TYPE('offset', ['integer', 'Object'], offset);
        }
        if (offset === undefined || offset === null) offset = 0;
        if (length === undefined || length === null) length = buffer.byteLength - offset;
        if (position === undefined) position = null;
      }
      if (typeof position === 'bigint') position = Number(position);
      validateInteger(offset, 'offset', 0, buffer.byteLength);
      validateInteger(length, 'length', 0, buffer.byteLength - offset);
      return _rawWriteSync(fd, buffer, offset, length, position);
    }
    let pos = offset ?? null;
    let enc = length ?? 'utf8';
    if (typeof pos === 'string') {
      enc = pos;
      pos = null;
    }
    if (typeof pos === 'bigint') pos = Number(pos);
    const strBuf = Buffer.from(buffer, enc);
    return _rawWriteSync(fd, strBuf, 0, strBuf.byteLength, pos);
  };
  function _normalizeMkdirOpts(options) {
    if (options === undefined || options === null) return { recursive: false, mode: 0o777 };
    if (typeof options === 'number' || typeof options === 'string') return { recursive: false, mode: _parseMode(options, 0o777) };
    if (typeof options !== 'object' || Array.isArray(options)) throw new ERR_INVALID_ARG_TYPE('options', ['integer', 'Object'], options);
    if (options.recursive !== undefined && typeof options.recursive !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.recursive', 'boolean', options.recursive);
    }
    return { ...options, mode: _parseMode(options.mode, 0o777) };
  }
  function _mkdirRecursiveSync(targetPath, mode) {
    const parts = [];
    let cur = targetPath.length > 1 && targetPath.endsWith('/') ? targetPath.slice(0, -1) : targetPath;
    while (cur && cur !== '.' && cur !== '/') {
      try {
        const st = _rawStatSync(cur);
        if (!st.isDirectory()) {
          throw lazyUvException('EEXIST', 'file already exists', 'mkdir', cur);
        }
        break;
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          if (err.code === 'ENOTDIR') {
            throw lazyUvException('ENOTDIR', 'not a directory', 'mkdir', cur);
          }
          throw err;
        }
        parts.push(cur);
        const idx = cur.lastIndexOf('/');
        if (idx <= 0) break;
        cur = cur.slice(0, idx);
      }
    }
    let firstCreated;
    for (let i = parts.length - 1; i >= 0; i--) {
      const dir = parts[i];
      try {
        _rawMkdirSync(dir, { recursive: false, mode });
        if (firstCreated === undefined) firstCreated = dir;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          const st = _rawStatSync(dir);
          if (st.isDirectory()) continue;
        }
        throw err;
      }
    }
    return firstCreated;
  }
  fs.mkdir = function mkdir(p, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    const target = getPathFromURL(p);
    const opts = _normalizeMkdirOpts(options);
    const callback = _maybeCallback(cb);
    if (opts.recursive) {
      process.nextTick(() => {
        try {
          const first = _mkdirRecursiveSync(target, opts.mode);
          callback(null, first);
        } catch (err) {
          callback(err);
        }
      });
      return;
    }
    return _rawMkdir(target, opts, callback);
  };
  fs.mkdirSync = function mkdirSync(p, options) {
    const target = getPathFromURL(p);
    const opts = _normalizeMkdirOpts(options);
    if (opts.recursive) {
      return _mkdirRecursiveSync(target, opts.mode);
    }
    return _rawMkdirSync(target, opts);
  };
  fs.exists = function exists(p, cb) {
    validateFunction(cb, 'cb');
    try {
      const resolved = getPathFromURL(p);
      _rawAccess(resolved, 0, (err) => cb(!err));
    } catch {
      process.nextTick(cb, false);
    }
  };
  const _rawExistsSync = fs.existsSync;
  let _warnedExistsSync = false;
  fs.existsSync = function existsSync(p) {
    if (typeof p !== 'string' && !Buffer.isBuffer(p) && !(p instanceof URL)) {
      if (!_warnedExistsSync) {
        _warnedExistsSync = true;
        process.emitWarning(
          'Passing invalid argument types to fs.existsSync is deprecated',
          'DeprecationWarning',
          'DEP0187'
        );
      }
      return false;
    }
    return _rawExistsSync(p);
  };
  fs.cp = function cp(src, dest, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    const callback = _maybeCallback(cb);
    process.nextTick(() => {
      try {
        fs.cpSync(src, dest, options);
        callback(null);
      } catch (err) {
        callback(err);
      }
    });
  };
  const _statWatchers = new Map();
  class StatWatcher extends EventEmitter {
    constructor(filename, id = -1) {
      super();
      this._filename = filename;
      this._id = id;
      this._stopped = false;
    }
    stop() {
      if (this._stopped) return;
      this._stopped = true;
      binding.unwatchFile(this._filename);
      _statWatchers.delete(this._filename);
      process.nextTick(() => this.emit('stop'));
    }
    ref() {
      if (this._id >= 0 && !this._stopped) binding.watchRef(this._id);
      return this;
    }
    unref() {
      if (this._id >= 0 && !this._stopped) binding.watchUnref(this._id);
      return this;
    }
  }
  const _rawWatchFile = fs.watchFile;
  const _rawUnwatchFile = fs.unwatchFile;
  const _watchFileWrappers = new WeakMap();
  fs.watchFile = function watchFile(p, options, listener) {
    if (typeof options === 'function') { listener = options; options = {}; }
    validateFunction(listener, 'listener');
    const resolved = getPathFromURL(p);
    const bigint = Boolean(options && typeof options === 'object' && options.bigint);
    let wrapped = _watchFileWrappers.get(listener);
    if (!wrapped) {
      wrapped = (curr, prev) => listener(makeStats(curr, bigint), makeStats(prev, bigint));
      _watchFileWrappers.set(listener, wrapped);
    }
    const id = _rawWatchFile(resolved, options, wrapped);
    let watcher = _statWatchers.get(resolved);
    if (!watcher || watcher._stopped) {
      watcher = new StatWatcher(resolved, typeof id === 'number' ? id : -1);
      _statWatchers.set(resolved, watcher);
    } else if (typeof id === 'number' && id >= 0) {
      watcher._id = id;
    }
    watcher.on('change', listener);
    return watcher;
  };
  fs.unwatchFile = function unwatchFile(p, listener) {
    const resolved = getPathFromURL(p);
    const wrapped = listener ? (_watchFileWrappers.get(listener) || listener) : undefined;
    _rawUnwatchFile(resolved, wrapped);
    const w = _statWatchers.get(resolved);
    if (w) {
      if (listener) {
        w.removeListener('change', listener);
        if (w.listenerCount('change') === 0) w.stop();
      } else {
        w.stop();
      }
    }
  };
  fs.stat = (p, o, c) => typeof o === 'function' ? _rawStat(getPathFromURL(p), o) : _rawStat(getPathFromURL(p), o, c);
  fs.statSync = (p, o) => {
    const resolved = getPathFromURL(p);
    try {
      return _rawStatSync(resolved, o);
    } catch (err) {
      if (o && o.throwIfNoEntry === false && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return undefined;
      }
      throw err;
    }
  };
  fs.lstat = (p, o, c) => typeof o === 'function' ? _rawLstat(getPathFromURL(p), o) : _rawLstat(getPathFromURL(p), o, c);
  fs.lstatSync = (p, o) => {
    const resolved = getPathFromURL(p);
    try {
      return _rawLstatSync(resolved, o);
    } catch (err) {
      if (o && o.throwIfNoEntry === false && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return undefined;
      }
      throw err;
    }
  };
  fs.fstat = (fd, o, c) => typeof o === 'function' ? _rawFstat(_validateFd(fd, 'fd'), o) : _rawFstat(_validateFd(fd, 'fd'), o, c);
  fs.fstatSync = (fd, o) => _rawFstatSync(_validateFd(fd, 'fd'), o);

  // POSIX ops already implemented in binding_fs.cpp
  fs.chmod = function chmod(p, mode, cb) {
    const callback = _maybeCallback(cb);
    binding.chmod(getPathFromURL(p), _parseMode(mode), callback);
  };
  fs.chmodSync = function chmodSync(p, mode) {
    binding.chmodSync(getPathFromURL(p), _parseMode(mode));
  };
  fs.fchmod = function fchmod(fd, mode, cb) {
    const validFd = _validateFd(fd, 'fd');
    const validMode = _parseMode(mode);
    const callback = _maybeCallback(cb);
    binding.fchmod(validFd, validMode, callback);
  };
  fs.fchmodSync = function fchmodSync(fd, mode) {
    binding.fchmodSync(_validateFd(fd, 'fd'), _parseMode(mode));
  };
  fs.chown = function chown(p, uid, gid, cb) {
    const callback = _maybeCallback(cb);
    validateInteger(uid, 'uid', -1, 4294967295);
    validateInteger(gid, 'gid', -1, 4294967295);
    binding.chown(getPathFromURL(p), uid, gid, callback);
  };
  fs.chownSync = function chownSync(p, uid, gid) {
    validateInteger(uid, 'uid', -1, 4294967295);
    validateInteger(gid, 'gid', -1, 4294967295);
    binding.chownSync(getPathFromURL(p), uid, gid);
  };
  fs.lchown = function lchown(p, uid, gid, cb) {
    const callback = _maybeCallback(cb);
    validateInteger(uid, 'uid', -1, 4294967295);
    validateInteger(gid, 'gid', -1, 4294967295);
    binding.lchown(getPathFromURL(p), uid, gid, callback);
  };
  fs.lchownSync = function lchownSync(p, uid, gid) {
    validateInteger(uid, 'uid', -1, 4294967295);
    validateInteger(gid, 'gid', -1, 4294967295);
    binding.lchownSync(getPathFromURL(p), uid, gid);
  };
  fs.fchown = function fchown(fd, uid, gid, cb) {
    _validateFd(fd, 'fd');
    validateInteger(uid, 'uid', -1, 4294967295);
    validateInteger(gid, 'gid', -1, 4294967295);
    const callback = _maybeCallback(cb);
    binding.fchown(fd, uid, gid, callback);
  };
  fs.fchownSync = function fchownSync(fd, uid, gid) {
    _validateFd(fd, 'fd');
    validateInteger(uid, 'uid', -1, 4294967295);
    validateInteger(gid, 'gid', -1, 4294967295);
    binding.fchownSync(fd, uid, gid);
  };
  fs.truncate = function truncate(p, len, cb) {
    if (typeof p === 'number') return fs.ftruncate(p, len, cb);
    if (typeof len === 'function') { cb = len; len = 0; }
    let l = len === undefined ? 0 : (validateInteger(len, 'len'), len);
    if (l < 0) l = 0;
    const callback = _maybeCallback(cb);
    binding.truncate(getPathFromURL(p), l, callback);
  };
  fs.truncateSync = function truncateSync(p, len = 0) {
    if (typeof p === 'number') return fs.ftruncateSync(p, len);
    validateInteger(len, 'len');
    binding.truncateSync(getPathFromURL(p), len < 0 ? 0 : len);
  };
  fs.ftruncate = function ftruncate(fd, len, cb) {
    if (typeof len === 'function') { cb = len; len = 0; }
    _validateFd(fd, 'fd');
    let l = len === undefined ? 0 : (validateInteger(len, 'len'), len);
    if (l < 0) l = 0;
    const callback = _maybeCallback(cb);
    binding.ftruncate(fd, l, callback);
  };
  fs.ftruncateSync = function ftruncateSync(fd, len = 0) {
    _validateFd(fd, 'fd');
    validateInteger(len, 'len');
    binding.ftruncateSync(fd, len < 0 ? 0 : len);
  };
  fs.utimes = function utimes(p, atime, mtime, cb) {
    const callback = _maybeCallback(cb);
    binding.utimes(getPathFromURL(p), _toUnixTimestamp(atime, 'atime'), _toUnixTimestamp(mtime, 'mtime'), callback);
  };
  fs.utimesSync = function utimesSync(p, atime, mtime) {
    binding.utimesSync(getPathFromURL(p), _toUnixTimestamp(atime, 'atime'), _toUnixTimestamp(mtime, 'mtime'));
  };
  fs.lutimes = function lutimes(p, atime, mtime, cb) {
    const callback = _maybeCallback(cb);
    binding.lutimes(getPathFromURL(p), _toUnixTimestamp(atime, 'atime'), _toUnixTimestamp(mtime, 'mtime'), callback);
  };
  fs.lutimesSync = function lutimesSync(p, atime, mtime) {
    binding.lutimesSync(getPathFromURL(p), _toUnixTimestamp(atime, 'atime'), _toUnixTimestamp(mtime, 'mtime'));
  };
  fs.futimes = function futimes(fd, atime, mtime, cb) {
    const callback = _maybeCallback(cb);
    binding.futimes(_validateFd(fd, 'fd'), _toUnixTimestamp(atime, 'atime'), _toUnixTimestamp(mtime, 'mtime'), callback);
  };
  fs.futimesSync = function futimesSync(fd, atime, mtime) {
    binding.futimesSync(_validateFd(fd, 'fd'), _toUnixTimestamp(atime, 'atime'), _toUnixTimestamp(mtime, 'mtime'));
  };
  fs._toUnixTimestamp = _toUnixTimestamp;
  fs.link = function link(existingPath, newPath, cb) {
    const callback = _maybeCallback(cb);
    binding.link(getPathFromURL(existingPath), getPathFromURL(newPath), callback);
  };
  fs.linkSync = function linkSync(existingPath, newPath) {
    binding.linkSync(getPathFromURL(existingPath), getPathFromURL(newPath));
  };
  fs.fsync = function fsync(fd, cb) {
    binding.fsync(_validateFd(fd, 'fd'), _maybeCallback(cb));
  };
  fs.fsyncSync = function fsyncSync(fd) {
    binding.fsyncSync(_validateFd(fd, 'fd'));
  };
  fs.fdatasync = function fdatasync(fd, cb) {
    binding.fdatasync(_validateFd(fd, 'fd'), _maybeCallback(cb));
  };
  fs.fdatasyncSync = function fdatasyncSync(fd) {
    binding.fdatasyncSync(_validateFd(fd, 'fd'));
  };
  fs.writev = function writev(fd, buffers, position, cb) {
    if (typeof position === 'function') { cb = position; position = null; }
    const callback = _maybeCallback(cb);
    _validateFd(fd, 'fd');
    if (!Array.isArray(buffers) || !buffers.every((b) => ArrayBuffer.isView(b))) {
      throw new ERR_INVALID_ARG_TYPE('buffers', 'ArrayBufferView[]', buffers);
    }
    binding.writev(fd, buffers, position == null ? null : Number(position), callback);
  };
  fs.writevSync = function writevSync(fd, buffers, position = null) {
    _validateFd(fd, 'fd');
    if (!Array.isArray(buffers) || !buffers.every((b) => ArrayBuffer.isView(b))) {
      throw new ERR_INVALID_ARG_TYPE('buffers', 'ArrayBufferView[]', buffers);
    }
    return binding.writevSync(fd, buffers, position == null ? null : Number(position));
  };
  fs.readv = function readv(fd, buffers, position, cb) {
    if (typeof position === 'function') { cb = position; position = null; }
    _validateFd(fd, 'fd');
    if (!Array.isArray(buffers) || !buffers.every((b) => ArrayBuffer.isView(b))) {
      throw new ERR_INVALID_ARG_TYPE('buffers', 'ArrayBufferView[]', buffers);
    }
    const callback = _maybeCallback(cb);
    let pos = position == null ? null : Number(position);
    let idx = 0;
    let total = 0;
    function next() {
      while (idx < buffers.length && buffers[idx].byteLength === 0) idx++;
      if (idx >= buffers.length) {
        process.nextTick(callback, null, total, buffers);
        return;
      }
      const buf = buffers[idx++];
      binding.read(fd, buf, 0, buf.byteLength, pos, (err, n) => {
        if (err) { callback(err); return; }
        total += n;
        if (pos !== null) pos += n;
        if (n < buf.byteLength || idx >= buffers.length) {
          callback(null, total, buffers);
        } else {
          next();
        }
      });
    }
    next();
  };
  const _utilForPromisify = require('util');
  if (_utilForPromisify?.promisify?.custom) {
    fs.write[_utilForPromisify.promisify.custom] = function writePromisified(fd, ...args) {
      return new Promise((resolve, reject) => {
        fs.write(fd, ...args, (err, bytesWritten, buffer) => {
          if (err) reject(err);
          else resolve({ bytesWritten, buffer });
        });
      });
    };
    fs.exists[_utilForPromisify.promisify.custom] = function existsPromisified(p) {
      return new Promise((resolve) => {
        fs.exists(p, resolve);
      });
    };
    fs.read[_utilForPromisify.promisify.custom] = function readPromisified(fd, ...args) {
      return new Promise((resolve, reject) => {
        fs.read(fd, ...args, (err, bytesRead, buffer) => {
          if (err) reject(err);
          else resolve({ bytesRead, buffer });
        });
      });
    };
    fs.readv[_utilForPromisify.promisify.custom] = function readvPromisified(fd, buffers, position = null) {
      return new Promise((resolve, reject) => {
        fs.readv(fd, buffers, position, (err, bytesRead, bufs) => {
          if (err) reject(err);
          else resolve({ bytesRead, buffers: bufs });
        });
      });
    };
  }
  fs.readvSync = function readvSync(fd, buffers, position = null) {
    _validateFd(fd, 'fd');
    if (!Array.isArray(buffers) || !buffers.every((b) => ArrayBuffer.isView(b))) {
      throw new ERR_INVALID_ARG_TYPE('buffers', 'ArrayBufferView[]', buffers);
    }
    let pos = position == null ? null : Number(position);
    let total = 0;
    for (let i = 0; i < buffers.length; i++) {
      const buf = buffers[i];
      if (buf.byteLength === 0) continue;
      const n = binding.readSync(fd, buf, 0, buf.byteLength, pos);
      total += n;
      if (pos !== null) pos += n;
      if (n < buf.byteLength) break;
    }
    return total;
  };

  // Dirent & Dir + opendir / opendirSync
  class Dirent {
    constructor(name, type, parentPath) {
      if (typeof type === 'string' && typeof parentPath === 'number') {
        const tmp = type;
        type = parentPath;
        parentPath = tmp;
      }
      this.name = name;
      this.parentPath = parentPath;
      this.path = parentPath;
      this._type = type;
    }
    isFile() { return this._type === 1; }
    isDirectory() { return this._type === 2; }
    isSymbolicLink() { return this._type === 3; }
    isFIFO() { return this._type === 4; }
    isSocket() { return this._type === 5; }
    isCharacterDevice() { return this._type === 6; }
    isBlockDevice() { return this._type === 7; }
  }
  fs.Dirent = Dirent;
  if (typeof binding.initialize === 'function') binding.initialize(Dirent);

  function _wrapDirent(ent, parentPath) {
    if (!ent || ent instanceof Dirent) return ent;
    const flag = (k) => (typeof ent[k] === 'function' ? ent[k]() : Boolean(ent[k]));
    const type = typeof ent._type === 'number' ? ent._type : (
      flag('isFile') ? 1 :
      flag('isDirectory') ? 2 :
      flag('isSymbolicLink') ? 3 :
      flag('isFIFO') ? 4 :
      flag('isSocket') ? 5 :
      flag('isCharacterDevice') ? 6 :
      flag('isBlockDevice') ? 7 : 0
    );
    return new Dirent(ent.name, type, ent.parentPath ?? ent.path ?? parentPath);
  }
  fs._wrapDirent = _wrapDirent;
  module.exports._wrapDirent = _wrapDirent;

  class Dir {
    constructor(handle) {
      if (handle === undefined) {
        throw new ERR_MISSING_ARGS('handle');
      }
      this._handle = handle;
      this._closed = false;
      this._pendingOps = 0;
      this._path = handle ? handle.path : '';
    }
    get path() {
      if (!this || !('_handle' in this)) {
        throw new ERR_INVALID_THIS('Dir');
      }
      return this._path;
    }
    _ensureOpen() {
      if (this._closed || !this._handle) {
        throw new ERR_DIR_CLOSED();
      }
    }
    read(cb) {
      if (cb !== undefined) {
        validateFunction(cb, 'callback');
        if (this._closed || !this._handle) {
          process.nextTick(cb, new ERR_DIR_CLOSED());
          return;
        }
        this._pendingOps++;
        process.nextTick(() => {
          this._pendingOps--;
          if (this._closed || !this._handle) {
            cb(new ERR_DIR_CLOSED());
            return;
          }
          try {
            const ent = _wrapDirent(binding.readDirSync(this._handle.id, 1), this._path);
            cb(null, ent);
          } catch (err) {
            cb(err);
          }
        });
        return;
      }
      if (this._closed || !this._handle) {
        return Promise.reject(new ERR_DIR_CLOSED());
      }
      this._pendingOps++;
      return new Promise((resolve, reject) => {
        process.nextTick(() => {
          this._pendingOps--;
          try {
            this._ensureOpen();
            resolve(_wrapDirent(binding.readDirSync(this._handle.id, 1), this._path));
          } catch (err) {
            reject(err);
          }
        });
      });
    }
    readSync() {
      this._ensureOpen();
      if (this._pendingOps > 0) {
        throw new ERR_DIR_CONCURRENT_OPERATION();
      }
      return _wrapDirent(binding.readDirSync(this._handle.id, 1), this._path);
    }
    close(cb) {
      if (cb !== undefined) {
        validateFunction(cb, 'callback');
        if (this._closed || !this._handle) {
          process.nextTick(cb, new ERR_DIR_CLOSED());
          return;
        }
        this._pendingOps++;
        process.nextTick(() => {
          this._pendingOps--;
          try {
            this.closeSync();
            cb(null);
          } catch (err) {
            cb(err);
          }
        });
        return;
      }
      if (this._closed || !this._handle) {
        return Promise.reject(new ERR_DIR_CLOSED());
      }
      this._pendingOps++;
      return new Promise((resolve, reject) => {
        process.nextTick(() => {
          this._pendingOps--;
          try {
            this.closeSync();
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });
    }
    closeSync() {
      if (this._closed || !this._handle) throw new ERR_DIR_CLOSED();
      if (this._pendingOps > 0) {
        throw new ERR_DIR_CONCURRENT_OPERATION();
      }
      this._closed = true;
      binding.closeDirSync(this._handle.id);
      this._handle = null;
    }
    _closeQuietly() {
      if (!this._closed && this._handle) {
        this._closed = true;
        try { binding.closeDirSync(this._handle.id); } catch {}
        this._handle = null;
      }
    }
    async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          const ent = await this.read();
          if (ent === null) return;
          yield ent;
        }
      } finally {
        this._closeQuietly();
      }
    }
  }
  if (Symbol.dispose) Dir.prototype[Symbol.dispose] = Dir.prototype._closeQuietly;
  if (Symbol.asyncDispose) Dir.prototype[Symbol.asyncDispose] = async function() { this._closeQuietly(); };
  fs.Dir = Dir;

  function _validateOpendirOptions(options) {
    const opts = _getOptions(options, { encoding: 'utf8', bufferSize: 32 }, true);
    if (opts.bufferSize !== undefined) {
      validateInteger(opts.bufferSize, 'options.bufferSize', 1, 4294967295);
    }
    return opts;
  }

  fs.opendir = function opendir(path_, options, cb) {
    if (typeof options === 'function') { cb = options; options = undefined; }
    const callback = normalizeCallback(cb);
    const p = getPathFromURL(path_);
    const opts = _validateOpendirOptions(options);
    binding.opendir(p, opts, (err, handle) => {
      if (err) return callback(err);
      callback(null, new Dir(handle));
    });
  };
  fs.opendirSync = function opendirSync(path_, options) {
    const p = getPathFromURL(path_);
    const opts = _validateOpendirOptions(options);
    return new Dir(binding.opendirSync(p, opts));
  };

  // FSWatcher + fs.watch
  class FSWatcher extends EventEmitter {
    constructor() {
      super();
      this._id = -1;
      this._childIds = new Map();
      this._activeIds = new Map();
      this._knownDirs = new Set();
      this._knownFiles = new Map();
      this._refed = true;
      this._closed = false;
      this._onAbort = null;
      this._signal = null;
    }
    _registerWatch(id) {
      if (this._refed && id >= 0 && !this._activeIds.has(id)) {
        this._activeIds.set(id, processBinding.registerActiveResource(this, 'FSEventWrap', true));
      }
    }
    _unregisterWatch(id) {
      const rid = this._activeIds.get(id);
      if (rid !== undefined) {
        this._activeIds.delete(id);
        processBinding.unregisterActiveResource(rid);
      }
    }
    _encodeFilename(relUtf8, encoding) {
      if (relUtf8 == null) return null;
      if (encoding === 'buffer') return Buffer.from(relUtf8, 'utf8');
      if (!encoding || encoding === 'utf8' || encoding === 'utf-8') return relUtf8;
      return Buffer.from(relUtf8, 'utf8').toString(encoding);
    }
    _addSymlinkWatch(rootDir, linkPath, persistent, encoding, ignoreMatcher) {
      if (this._closed || this._childIds.has(linkPath)) return;
      const rel = path.relative(rootDir, linkPath);
      try {
        const id = binding.watch(linkPath, persistent ? 1 : 0, 0, 'utf8', (_ev, _fn) => {
          if (this._closed) return;
          if (ignoreMatcher && ignoreMatcher(rel)) return;
          this.emit('change', 'rename', this._encodeFilename(rel, encoding));
        });
        this._childIds.set(linkPath, id);
        this._registerWatch(id);
      } catch {}
    }
    _addDirWatch(rootDir, dirPath, persistent, encoding, ignoreMatcher) {
      if (this._closed || this._childIds.has(dirPath)) return;
      const relPrefix = path.relative(rootDir, dirPath);
      this._knownDirs.add(dirPath);
      if (!this._knownFiles.has(dirPath)) this._knownFiles.set(dirPath, new Set());
      const id = binding.watch(dirPath, persistent ? 1 : 0, 0, 'utf8', (ev, fn) => {
        if (this._closed) return;
        if (dirPath === rootDir && fn === path.basename(rootDir) && !fs.existsSync(rootDir)) {
          this.emit('change', 'rename', this._encodeFilename('', encoding));
          return;
        }
        if (dirPath !== rootDir && (fn == null || fn === '')) return;
        const relUtf8 = fn == null ? null : (relPrefix ? path.join(relPrefix, fn) : fn);
        if (ignoreMatcher && relUtf8 != null && ignoreMatcher(relUtf8)) return;
        let outEv = ev;
        if (fn != null) {
          const full = path.join(dirPath, fn);
          if (ev === 'change' && this._knownDirs.has(full)) return;
          const known = this._knownFiles.get(dirPath);
          if (ev === 'rename') {
            let st = null;
            try { st = fs.lstatSync(full); } catch {}
            if (st) {
              if (st.isDirectory()) {
                const alreadyKnown = this._knownDirs.has(full);
                this._scanRecursive(rootDir, full, persistent, encoding, ignoreMatcher, true);
                if (alreadyKnown) return;
              } else if (st.isSymbolicLink()) {
                this._addSymlinkWatch(rootDir, full, persistent, encoding, ignoreMatcher);
              } else if (known && known.has(fn)) {
                outEv = 'change';
              } else if (known) {
                known.add(fn);
              }
            } else {
              if (known) known.delete(fn);
              this._knownDirs.delete(full);
            }
          }
        }
        this.emit('change', outEv, this._encodeFilename(relUtf8, encoding));
      });
      this._childIds.set(dirPath, id);
      this._registerWatch(id);
    }
    _scanRecursive(rootDir, dirPath, persistent, encoding, ignoreMatcher, emitNewEntries = false) {
      if (this._closed) return;
      const alreadyWatched = this._childIds.has(dirPath);
      this._addDirWatch(rootDir, dirPath, persistent, encoding, ignoreMatcher);
      const known = this._knownFiles.get(dirPath);
      try {
        const entries = fs.readdirSync(dirPath);
        for (const name of entries) {
          const sub = path.join(dirPath, name);
          const rel = path.relative(rootDir, sub);
          if (ignoreMatcher && ignoreMatcher(rel)) continue;
          if (emitNewEntries && !alreadyWatched) {
            this.emit('change', 'rename', this._encodeFilename(rel, encoding));
          }
          let st = null;
          try { st = fs.lstatSync(sub); } catch {}
          if (st && st.isDirectory()) {
            this._scanRecursive(rootDir, sub, persistent, encoding, ignoreMatcher, emitNewEntries);
          } else if (st && st.isSymbolicLink()) {
            this._addSymlinkWatch(rootDir, sub, persistent, encoding, ignoreMatcher);
          } else if (known) {
            known.add(name);
          }
        }
      } catch {}
    }
    _start(filename, persistent, recursive, encoding, signal, ignoreMatcher) {
      this._refed = !!persistent;
      const enc = encoding || 'utf8';
      let isDir = false;
      if (recursive) {
        try { isDir = fs.statSync(filename).isDirectory(); } catch {}
      }
      if (recursive && isDir) {
        this._scanRecursive(filename, filename, persistent, enc, ignoreMatcher);
      } else {
        this._id = binding.watch(filename, persistent ? 1 : 0, 0, enc, (ev, fn) => {
          if (this._closed) return;
          if (recursive && ev === 'rename' && !fs.existsSync(filename)) {
            this.emit('change', 'rename', this._encodeFilename('', enc));
            return;
          }
          if (fn != null && enc === 'buffer' && !Buffer.isBuffer(fn)) {
            fn = Buffer.from(fn.buffer, fn.byteOffset, fn.byteLength);
          }
          if (ignoreMatcher && fn != null) {
            const name = Buffer.isBuffer(fn) ? fn.toString('utf8') : fn;
            if (ignoreMatcher(name)) return;
          }
          this.emit('change', ev, fn);
        });
        this._registerWatch(this._id);
      }
      if (signal) {
        this._signal = signal;
        this._onAbort = () => this.close();
        signal.addEventListener('abort', this._onAbort, { once: true });
      }
    }
    close() {
      if (this._closed) return this;
      this._closed = true;
      if (this._signal && this._onAbort) {
        this._signal.removeEventListener('abort', this._onAbort);
        this._onAbort = null;
        this._signal = null;
      }
      let closedAny = false;
      if (this._id >= 0) {
        const id = this._id;
        this._id = -1;
        this._unregisterWatch(id);
        binding.unwatch(id);
        closedAny = true;
      }
      if (this._childIds.size > 0) {
        for (const id of this._childIds.values()) {
          if (id >= 0) {
            this._unregisterWatch(id);
            binding.unwatch(id);
          }
        }
        this._childIds.clear();
        closedAny = true;
      }
      if (closedAny) {
        process.nextTick(() => this.emit('close'));
      }
      return this;
    }
    ref() {
      this._refed = true;
      if (this._id >= 0) {
        binding.watchRef(this._id);
        this._registerWatch(this._id);
      }
      for (const id of this._childIds.values()) {
        if (id >= 0) {
          binding.watchRef(id);
          this._registerWatch(id);
        }
      }
      return this;
    }
    unref() {
      this._refed = false;
      if (this._id >= 0) {
        binding.watchUnref(this._id);
        this._unregisterWatch(this._id);
      }
      for (const id of this._childIds.values()) {
        if (id >= 0) {
          binding.watchUnref(id);
          this._unregisterWatch(id);
        }
      }
      return this;
    }
    [Symbol.dispose]() {
      this.close();
    }
  }
  fs.FSWatcher = FSWatcher;

  fs.watch = function watch(filename, options, listener) {
    if (typeof options === 'function') {
      listener = options;
      options = undefined;
    }
    const p = getPathFromURL(filename);
    const opts = _getOptions(options, { persistent: true, recursive: false, encoding: 'utf8' }, true);
    if (opts.recursive !== undefined && typeof opts.recursive !== 'boolean') throw new ERR_INVALID_ARG_TYPE('options.recursive', 'boolean', opts.recursive);
    if (listener !== undefined) validateFunction(listener, 'listener');
    let ignoreMatcher = null;
    if (opts.ignore !== undefined) {
      const patterns = Array.isArray(opts.ignore) ? opts.ignore : [opts.ignore];
      const matchers = patterns.map((pat) => {
        if (typeof pat === 'string') {
          if (pat.length === 0) throw new ERR_INVALID_ARG_VALUE('options.ignore', opts.ignore, 'must not be an empty string');
          return (name) => path.matchesGlob(name, pat) || (!pat.includes('/') && !pat.includes('\\') && path.matchesGlob(path.basename(name), pat));
        }
        if (pat instanceof RegExp) {
          return (name) => {
            if (pat.global || pat.sticky) pat.lastIndex = 0;
            return pat.test(name);
          };
        }
        if (typeof pat === 'function') {
          return (name) => Boolean(pat(name));
        }
        throw new ERR_INVALID_ARG_TYPE('options.ignore', ['string', 'RegExp', 'Function', 'Array'], opts.ignore);
      });
      ignoreMatcher = (name) => matchers.some((m) => m(name));
    }
    const watcher = new FSWatcher();
    if (listener) watcher.on('change', listener);
    if (opts.signal?.aborted) {
      process.nextTick(() => watcher.emit('error', new AbortError(undefined, { cause: opts.signal.reason })));
      return watcher;
    }
    try {
      watcher._start(p, opts.persistent !== false, !!opts.recursive, opts.encoding || 'utf8', opts.signal, ignoreMatcher);
    } catch (err) {
      process.nextTick(() => watcher.emit('error', err));
    }
    return watcher;
  };

  // ReadStream / WriteStream wrappers (callable without `new`, validating encoding, FileHandle fd)
  const _OrigReadStream = fs.ReadStream;
  const _OrigWriteStream = fs.WriteStream;

  function _normalizeStreamOptions(options, isWrite) {
    if (options === undefined || options === null) return {};
    if (typeof options === 'string') {
      _validateEncoding(options, false);
      return { encoding: options };
    }
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new ERR_INVALID_ARG_TYPE('options', ['string', 'Object'], options);
    }
    if (options.fd !== undefined && options.fd !== null) {
      if (typeof options.fd !== 'object' || typeof options.fd[isWrite ? 'write' : 'read'] !== 'function') {
        _validateFd(options.fd, 'fd');
      }
    }
    if (options.encoding !== undefined && options.encoding !== null) {
      _validateEncoding(options.encoding, false);
    }
    if (options.signal !== undefined) {
      validateAbortSignal(options.signal, 'options.signal');
    }
    if (options.start !== undefined) {
      if (typeof options.start !== 'number') {
        throw new ERR_INVALID_ARG_TYPE('start', 'number', options.start);
      }
      if (!Number.isInteger(options.start)) {
        throw new ERR_OUT_OF_RANGE('start', 'an integer', options.start);
      }
      if (options.start < 0 || options.start > Number.MAX_SAFE_INTEGER) {
        throw new ERR_OUT_OF_RANGE('start', '>= 0 && <= 9007199254740991', options.start);
      }
    }
    if (options.end !== undefined) {
      if (typeof options.end !== 'number') {
        throw new ERR_INVALID_ARG_TYPE('end', 'number', options.end);
      }
      if (Number.isNaN(options.end) || options.end < 0) {
        throw new ERR_OUT_OF_RANGE('end', '>= 0', options.end);
      }
      if (options.end !== Infinity) {
        if (!Number.isInteger(options.end)) {
          throw new ERR_OUT_OF_RANGE('end', 'an integer', options.end);
        }
        if (options.end > Number.MAX_SAFE_INTEGER) {
          throw new ERR_OUT_OF_RANGE('end', '>= 0 && <= 9007199254740991', options.end);
        }
      }
    }
    if (!isWrite && options.start !== undefined && options.end !== undefined && options.start > options.end) {
      throw new ERR_OUT_OF_RANGE('start', `<= "end" (here: ${options.end})`, options.start);
    }
    return options;
  }

  function _createHandleReadStream(path_, opts) {
    const handle = opts.fd;
    if (opts.fs) throw new ERR_METHOD_NOT_IMPLEMENTED('FileHandle with fs');
    if (typeof handle._refCount === 'number') handle._refCount++;
    const autoClose = opts.autoClose !== false;
    const hwm = opts.highWaterMark || 64 * 1024;
    let pos = opts.start !== undefined ? opts.start : null;
    const end = opts.end !== undefined ? opts.end : Infinity;
    let bytesRead = 0;
    let reading = false;

    const rs = new Readable({
      highWaterMark: hwm,
      encoding: opts.encoding || null,
      autoDestroy: autoClose,
    });
    rs.path = path_;
    rs.fd = handle.fd;
    rs.bytesRead = 0;
    rs.pending = false;

    const closeOnHandleClose = () => {
      rs.fd = null;
      if (!rs.destroyed) rs.destroy();
    };
    handle.once('close', closeOnHandleClose);

    if (opts.signal) {
      const onAbort = () => rs.destroy(new AbortError(undefined, { cause: opts.signal.reason }));
      if (opts.signal.aborted) process.nextTick(onAbort);
      else opts.signal.addEventListener('abort', onAbort, { once: true });
      rs.once('close', () => opts.signal.removeEventListener('abort', onAbort));
    }

    rs._read = function _read(size) {
      if (reading || rs.destroyed) return;
      if (handle.fd === -1) {
        rs.push(null);
        return;
      }
      reading = true;
      let toRead = Math.min(size || hwm, hwm);
      if (Number.isFinite(end)) {
        const cur = (pos !== null ? pos : bytesRead);
        const rem = end - cur + 1;
        if (rem <= 0) {
          reading = false;
          rs.push(null);
          return;
        }
        toRead = Math.min(toRead, rem);
      }
      const buf = Buffer.allocUnsafe(toRead);
      handle.read(buf, 0, toRead, pos).then(
        (res) => {
          reading = false;
          const n = res.bytesRead;
          if (n > 0) {
            bytesRead += n;
            rs.bytesRead = bytesRead;
            if (pos !== null) pos += n;
            rs.push(res.buffer.subarray(0, n));
          } else {
            rs.push(null);
          }
        },
        (err) => {
          reading = false;
          rs.destroy(err);
        }
      );
    };

    const _origDestroy = rs._destroy.bind(rs);
    let unrefed = false;
    const decRef = () => { if (!unrefed && typeof handle._refCount === 'number') { unrefed = true; handle._refCount = Math.max(0, handle._refCount - 1); } };
    rs._destroy = function _destroy(err, cb) {
      decRef();
      handle.removeListener('close', closeOnHandleClose);
      if (autoClose && handle.fd !== -1) {
        handle.close().then(
          () => { rs.fd = null; _origDestroy(err, cb); },
          (e) => { rs.fd = null; _origDestroy(err || e, cb); }
        );
      } else {
        _origDestroy(err, cb);
      }
    };
    rs.close = function close(cb) {
      if (typeof cb === 'function') rs.once('close', cb);
      rs.destroy();
    };
    return rs;
  }

  function _createHandleWriteStream(path_, opts) {
    const handle = opts.fd;
    if (opts.fs) throw new ERR_METHOD_NOT_IMPLEMENTED('FileHandle with fs');
    if (typeof handle._refCount === 'number') handle._refCount++;
    const autoClose = opts.autoClose !== false;
    let pos = opts.start !== undefined ? opts.start : null;
    const ws = new Writable({
      highWaterMark: opts.highWaterMark || 16384,
      defaultEncoding: opts.encoding || 'utf8',
      autoDestroy: autoClose,
    });
    ws.path = path_;
    ws.fd = handle.fd;
    ws.bytesWritten = 0;
    ws.pending = false;

    const closeOnHandleClose = () => {
      ws.fd = null;
      if (!ws.destroyed) ws.destroy();
    };
    handle.once('close', closeOnHandleClose);

    if (opts.signal) {
      const onAbort = () => ws.destroy(new AbortError(undefined, { cause: opts.signal.reason }));
      if (opts.signal.aborted) process.nextTick(onAbort);
      else opts.signal.addEventListener('abort', onAbort, { once: true });
      ws.once('close', () => opts.signal.removeEventListener('abort', onAbort));
    }

    ws._write = function _write(chunk, encoding, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding || 'utf8');
      handle.write(buf, 0, buf.length, pos).then(
        (res) => {
          ws.bytesWritten += res.bytesWritten;
          if (pos !== null) pos += res.bytesWritten;
          cb(null);
        },
        (err) => cb(err)
      );
    };
    ws._final = function _final(cb) {
      if (autoClose && handle.fd !== -1) {
        handle.close().then(() => { ws.fd = null; cb(null); }, (err) => cb(err));
      } else {
        cb(null);
      }
    };
    const _origDestroy = ws._destroy.bind(ws);
    ws._destroy = function _destroy(err, cb) {
      handle.removeListener('close', closeOnHandleClose);
      if (autoClose && handle.fd !== -1) {
        handle.close().then(
          () => { ws.fd = null; _origDestroy(err, cb); },
          (e) => { ws.fd = null; _origDestroy(err || e, cb); }
        );
      } else {
        _origDestroy(err, cb);
      }
    };
    ws.close = function close(cb) {
      if (typeof cb === 'function') ws.once('close', cb);
      ws.destroy();
    };
    return ws;
  }

  function ReadStreamCompat(path_, options) {
    if (!(this instanceof ReadStreamCompat)) return new ReadStreamCompat(path_, options);
    const opts = _normalizeStreamOptions(options, false);
    _validateStreamFsOptions(opts, false);
    if (opts.fd && typeof opts.fd === 'object' && typeof opts.fd.read === 'function') {
      return _createHandleReadStream(path_ == null ? null : getPathFromURL(path_), opts);
    }
    const p = (opts.fd !== undefined && path_ == null) ? undefined : getPathFromURL(path_);
    if (_OrigReadStream) {
      return _OrigReadStream.call(this, p, opts) || this;
    }
    throw new ERR_METHOD_NOT_IMPLEMENTED('ReadStream');
  }
  if (_OrigReadStream) {
    ReadStreamCompat.prototype = _OrigReadStream.prototype;
    Object.setPrototypeOf(ReadStreamCompat, _OrigReadStream);
  }

  function WriteStreamCompat(path_, options) {
    if (!(this instanceof WriteStreamCompat)) return new WriteStreamCompat(path_, options);
    const opts = _normalizeStreamOptions(options, true);
    _validateStreamFsOptions(opts, true);
    if (opts.fd && typeof opts.fd === 'object' && typeof opts.fd.write === 'function') {
      return _createHandleWriteStream(path_ == null ? null : getPathFromURL(path_), opts);
    }
    const p = (opts.fd !== undefined && path_ == null) ? undefined : getPathFromURL(path_);
    if (_OrigWriteStream) {
      return _OrigWriteStream.call(this, p, opts) || this;
    }
    throw new ERR_METHOD_NOT_IMPLEMENTED('WriteStream');
  }
  if (_OrigWriteStream) {
    WriteStreamCompat.prototype = _OrigWriteStream.prototype;
    Object.setPrototypeOf(WriteStreamCompat, _OrigWriteStream);
  }

  fs.ReadStream = ReadStreamCompat;
  fs.WriteStream = WriteStreamCompat;
  fs.createReadStream = function createReadStream(p, o) { return new ReadStreamCompat(p, o); };
  fs.createWriteStream = function createWriteStream(p, o) { return new WriteStreamCompat(p, o); };

  // FileHandle + complete fs.promises
  function _promisify(fn, ...args) {
    return new Promise((resolve, reject) => {
      fn(...args, (err, res) => (err ? reject(err) : resolve(res)));
    });
  }

  const fhRegistry = typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry((info) => {
        if (!info || info.closed || info.fd < 0) return;
        const fd = info.fd;
        info.closed = true;
        info.fd = -1;
        try { binding.closeSync(fd); } catch {}
        setImmediate(() => {
          process.emitWarning(`Closing file descriptor ${fd} on garbage collection`, 'Warning');
          process.emitWarning(
            'Closing a FileHandle object on garbage collection is deprecated. ' +
            'Please close FileHandle objects explicitly using ' +
            'FileHandle.prototype.close(). In the future, an error will be ' +
            'thrown if a file descriptor is closed during garbage collection.',
            'DeprecationWarning',
            'DEP0137'
          );
        });
      })
    : null;

  function _ensureOpenHandle(self, syscall = 'fstat') {
    if (!(self instanceof FileHandle)) {
      return Promise.reject(new ERR_INTERNAL_ASSERTION('handle must be an instance of FileHandle'));
    }
    return self._ensureOpen(syscall);
  }
  class FileHandle extends EventEmitter {
    #fd;
    #pulling = false;
    #closing = null;
    #closed = false;
    #gcInfo = null;
    _refCount = 0;
    constructor(fd) {
      super();
      this.#fd = fd;
      this.#gcInfo = { fd, closed: false };
      if (fhRegistry && fd >= 0) fhRegistry.register(this, this.#gcInfo, this.#gcInfo);
    }
    _detachForTransfer() {
      if (this.#closed || this.#fd < 0 || this._refCount > 0) {
        const err = new Error('Cannot transfer FileHandle while in use or closed');
        err.name = 'DataCloneError';
        err.code = 25;
        throw err;
      }
      const fd = this.#fd;
      this.#fd = -1;
      this.#closed = true;
      if (this.#gcInfo) {
        this.#gcInfo.closed = true;
        this.#gcInfo.fd = -1;
        if (fhRegistry) fhRegistry.unregister(this.#gcInfo);
      }
      return { __corkFileHandleTransfer: true, fd };
    }
    get fd() {
      return this.#closed ? -1 : this.#fd;
    }
    _ensureOpen(syscall = 'fstat') {
      if (!(this instanceof FileHandle)) {
        return Promise.reject(new ERR_INTERNAL_ASSERTION('handle must be an instance of FileHandle'));
      }
      if (this.#closed || this.#fd < 0) {
        return Promise.reject(lazyUvException('EBADF', 'bad file descriptor', syscall));
      }
      return null;
    }
    close() {
      if (this.#closed) return Promise.resolve();
      if (this.#closing) return this.#closing;
      const fd = this.#fd;
      if (this.#gcInfo) {
        this.#gcInfo.closed = true;
        this.#gcInfo.fd = -1;
        if (fhRegistry) fhRegistry.unregister(this.#gcInfo);
      }
      this.#closing = new Promise((resolve, reject) => {
        binding.close(fd, (err) => {
          this.#closed = true;
          this.#fd = -1;
          this.#closing = null;
          this.emit('close');
          if (err) reject(err);
          else resolve();
        });
      });
      return this.#closing;
    }
    [Symbol.asyncDispose]() {
      return this.close();
    }
    read(bufferOrOpts, offset, length, position) {
      const closedErr = _ensureOpenHandle(this, 'read');
      if (closedErr) return closedErr;
      let buffer = bufferOrOpts;
      if (bufferOrOpts && typeof bufferOrOpts === 'object' && !ArrayBuffer.isView(bufferOrOpts)) {
        buffer = bufferOrOpts.buffer;
        offset = bufferOrOpts.offset;
        length = bufferOrOpts.length;
        position = bufferOrOpts.position;
      } else if (offset && typeof offset === 'object') {
        const o = offset;
        offset = o.offset;
        length = o.length;
        position = o.position;
      }
      if (buffer === undefined || buffer === null) {
        buffer = Buffer.alloc(16384);
      }
      if (!ArrayBuffer.isView(buffer)) {
        return Promise.reject(new ERR_INVALID_ARG_TYPE('buffer', ['Buffer', 'TypedArray', 'DataView'], buffer));
      }
      const off = offset ?? 0;
      const len = length ?? (buffer.byteLength - off);
      const pos = position === undefined ? null : position;
      if (typeof pos === 'number' && pos > 0xffffffff && false) { /* valid int64 */ }
      return new Promise((resolve, reject) => {
        binding.read(this.#fd, buffer, off, len, pos == null ? null : Number(pos), (err, bytesRead, buf) => {
          if (err) reject(err);
          else resolve({ bytesRead, buffer: buf });
        });
      });
    }
    write(data, offsetOrPos, length, position) {
      const closedErr = _ensureOpenHandle(this, 'write');
      if (closedErr) return closedErr;
      if (typeof data === 'string') {
        const enc = typeof length === 'string' ? length : 'utf8';
        const pos = typeof offsetOrPos === 'number' ? offsetOrPos : null;
        if (enc === 'hex' && data.length % 2 !== 0) {
          return Promise.reject(new ERR_INVALID_ARG_VALUE('encoding', enc, `is invalid for data of length ${data.length}`));
        }
        const buf = Buffer.from(data, enc);
        if (enc === 'hex' && buf.length * 2 !== data.length) {
          return Promise.reject(new ERR_INVALID_ARG_VALUE('encoding', enc, `is invalid for data of length ${data.length}`));
        }
        return new Promise((resolve, reject) => {
          binding.write(this.#fd, buf, 0, buf.length, pos == null ? null : Number(pos), (err, bytesWritten) => {
            if (err) reject(err);
            else resolve({ bytesWritten, buffer: data });
          });
        });
      }
      if (!ArrayBuffer.isView(data)) {
        return Promise.reject(new ERR_INVALID_ARG_TYPE('buffer', ['string', 'Buffer', 'TypedArray', 'DataView'], data));
      }
      let off = offsetOrPos;
      let len = length;
      let pos = position;
      if (offsetOrPos && typeof offsetOrPos === 'object') {
        off = offsetOrPos.offset ?? 0;
        len = offsetOrPos.length ?? (data.byteLength - off);
        pos = offsetOrPos.position ?? null;
      } else {
        off = off ?? 0;
        len = len ?? (data.byteLength - off);
        pos = pos === undefined ? null : pos;
      }
      if (typeof off !== 'number') {
        return Promise.reject(new ERR_INVALID_ARG_TYPE('offset', 'number', off));
      }
      if (typeof len !== 'number') {
        return Promise.reject(new ERR_INVALID_ARG_TYPE('length', 'number', len));
      }
      if (!Number.isInteger(off) || off < 0 || off > data.byteLength) {
        return Promise.reject(new ERR_OUT_OF_RANGE('offset', `>= 0 && <= ${data.byteLength}`, off));
      }
      if (!Number.isInteger(len) || len < 0 || off + len > data.byteLength) {
        return Promise.reject(new ERR_OUT_OF_RANGE('length', `>= 0 && <= ${data.byteLength - off}`, len));
      }
      return new Promise((resolve, reject) => {
        binding.write(this.#fd, data, off, len, pos == null ? null : Number(pos), (err, bytesWritten, buf) => {
          if (err) reject(err);
          else resolve({ bytesWritten, buffer: buf });
        });
      });
    }
    writev(buffers, position = null) {
      const closedErr = _ensureOpenHandle(this, 'writev');
      if (closedErr) return closedErr;
      if (!Array.isArray(buffers) || !buffers.every((b) => ArrayBuffer.isView(b))) {
        return Promise.reject(new ERR_INVALID_ARG_TYPE('buffers', 'ArrayBufferView[]', buffers));
      }
      if (buffers.length === 0 || buffers.every((b) => b.byteLength === 0)) {
        return new Promise((resolve) => {
          process.nextTick(() => resolve({ bytesWritten: 0, buffers }));
        });
      }
      return new Promise((resolve, reject) => {
        binding.writev(this.#fd, buffers, position == null ? null : Number(position), (err, bytesWritten, bufs) => {
          if (err) reject(err);
          else resolve({ bytesWritten, buffers: bufs });
        });
      });
    }
    readv(buffers, position = null) {
      const closedErr = _ensureOpenHandle(this, 'readv');
      if (closedErr) return closedErr;
      if (!Array.isArray(buffers) || !buffers.every((b) => ArrayBuffer.isView(b))) {
        return Promise.reject(new ERR_INVALID_ARG_TYPE('buffers', 'ArrayBufferView[]', buffers));
      }
      return new Promise((resolve, reject) => {
        fs.readv(this.#fd, buffers, position, (err, bytesRead, bufs) => {
          if (err) reject(err);
          else resolve({ bytesRead, buffers: bufs });
        });
      });
    }
    async readFile(options) {
      const err = _ensureOpenHandle(this, 'read');
      if (err) return err;
      const opts = _getOptions(options, {}, false);
      return _promisify((cb) => _readAllFromFd(this.#fd, opts.encoding, opts.signal, cb));
    }
    async writeFile(data, options) {
      const err = _ensureOpenHandle(this, 'write');
      if (err) return err;
      const opts = _getOptions(options, { encoding: 'utf8' }, false);
      if (opts.flush !== undefined && opts.flush !== null && typeof opts.flush !== 'boolean') {
        throw new ERR_INVALID_ARG_TYPE('options.flush', 'boolean', opts.flush);
      }
      const signal = opts.signal;
      if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
      const enc = opts.encoding || 'utf8';
      if (typeof data === 'string' || ArrayBuffer.isView(data)) {
        const buf = _toWriteBuffer(data, enc);
        return _promisify((cb) => _writeAllToFd(this.#fd, buf, signal, cb));
      }
      if (data && typeof data[Symbol.asyncIterator] === 'function') {
        for await (const chunk of data) {
          if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
          const buf = _toWriteBuffer(chunk, enc);
          await _promisify((cb) => _writeAllToFd(this.#fd, buf, signal, cb));
        }
        return;
      }
      if (data && typeof data[Symbol.iterator] === 'function') {
        for (const chunk of data) {
          if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
          const buf = _toWriteBuffer(chunk, enc);
          await _promisify((cb) => _writeAllToFd(this.#fd, buf, signal, cb));
        }
        return;
      }
      throw new ERR_INVALID_ARG_TYPE('data', ['string', 'Buffer', 'TypedArray', 'DataView', 'Iterable', 'AsyncIterable'], data);
    }
    appendFile(data, options) {
      return this.writeFile(data, options);
    }
    stat(options) {
      const err = _ensureOpenHandle(this, 'fstat');
      if (err) return err;
      return _promisify(fs.fstat, this.#fd, options || {});
    }
    chmod(mode) {
      const err = _ensureOpenHandle(this, 'fchmod');
      if (err) return err;
      return _promisify(fs.fchmod, this.#fd, mode);
    }
    chown(uid, gid) {
      const err = _ensureOpenHandle(this, 'fchown');
      if (err) return err;
      return _promisify(fs.fchown, this.#fd, uid, gid);
    }
    truncate(len = 0) {
      const err = _ensureOpenHandle(this, 'ftruncate');
      if (err) return err;
      return _promisify(fs.ftruncate, this.#fd, len);
    }
    utimes(atime, mtime) {
      const err = _ensureOpenHandle(this, 'futime');
      if (err) return err;
      return _promisify(fs.futimes, this.#fd, atime, mtime);
    }
    sync() {
      const err = _ensureOpenHandle(this, 'fsync');
      if (err) return err;
      return _promisify(fs.fsync, this.#fd);
    }
    datasync() {
      const err = _ensureOpenHandle(this, 'fdatasync');
      if (err) return err;
      return _promisify(fs.fdatasync, this.#fd);
    }
    createReadStream(options = {}) {
      return fs.createReadStream(null, { ...options, fd: this });
    }
    createWriteStream(options = {}) {
      return fs.createWriteStream(null, { ...options, fd: this });
    }
    _parsePullArgs(args) {
      let options = {};
      const transforms = [];
      if (args.length > 0) {
        const last = args[args.length - 1];
        if (last !== undefined && last !== null && typeof last === 'object' && typeof last.transform !== 'function') {
          options = args[args.length - 1];
          for (let i = 0; i < args.length - 1; i++) transforms.push(args[i]);
        } else {
          for (let i = 0; i < args.length; i++) transforms.push(args[i]);
        }
      }
      if (options.autoClose !== undefined && typeof options.autoClose !== 'boolean') {
        throw new ERR_INVALID_ARG_TYPE('options.autoClose', 'boolean', options.autoClose);
      }
      for (const k of ['start', 'limit', 'chunkSize']) {
        if (options[k] !== undefined) {
          if (typeof options[k] !== 'number') {
            throw new ERR_INVALID_ARG_TYPE(`options.${k}`, 'number', options[k]);
          }
          if (!Number.isSafeInteger(options[k]) || (k === 'chunkSize' ? options[k] <= 0 : options[k] < 0)) {
            throw new ERR_OUT_OF_RANGE(`options.${k}`, k === 'chunkSize' ? '> 0' : '>= 0', options[k]);
          }
        }
      }
      if (options.signal !== undefined && (!options.signal || typeof options.signal !== 'object' || typeof options.signal.aborted !== 'boolean' || typeof options.signal.addEventListener !== 'function')) {
        throw new ERR_INVALID_ARG_TYPE('options.signal', 'AbortSignal', options.signal);
      }
      return { options, transforms };
    }
    pull(...args) {
      if (this.#fd === -1) throw new ERR_INVALID_STATE('FileHandle is closed');
      if (this.#pulling) throw new ERR_INVALID_STATE('FileHandle is already locked by an active pull');
      const { options, transforms } = this._parsePullArgs(args);
      const fh = this;
      const chunkSize = options.chunkSize || 65536;
      const signal = options.signal;
      const autoClose = options.autoClose === true;
      let pos = options.start !== undefined ? options.start : (options.position ?? null);
      let remaining = options.limit !== undefined ? options.limit : Infinity;
      this.#pulling = true;
      const gen = (async function* () {
        try {
          while (remaining > 0) {
            if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
            const toRead = Math.min(chunkSize, remaining);
            const buf = new Uint8Array(toRead);
            const res = await fh.read(buf, 0, toRead, pos);
            if (res.bytesRead === 0) break;
            if (pos !== null) pos += res.bytesRead;
            if (remaining !== Infinity) remaining -= res.bytesRead;
            yield [res.bytesRead === toRead ? buf : buf.subarray(0, res.bytesRead)];
          }
        } finally {
          fh.#pulling = false;
          if (autoClose && fh.#fd !== -1) {
            try { await fh.close(); } catch {}
          }
        }
      })();
      if (transforms.length > 0) {
        return require('stream/iter').pull(gen, ...transforms, signal ? { signal } : {});
      }
      return gen;
    }
    pullSync(...args) {
      if (this.#fd === -1) throw new ERR_INVALID_STATE('FileHandle is closed');
      if (this.#pulling) throw new ERR_INVALID_STATE('FileHandle is already locked by an active pullSync');
      const { options, transforms } = this._parsePullArgs(args);
      const fh = this;
      const chunkSize = options.chunkSize || 65536;
      const autoClose = options.autoClose === true;
      let pos = options.start !== undefined ? options.start : (options.position ?? null);
      let remaining = options.limit !== undefined ? options.limit : Infinity;
      this.#pulling = true;
      const gen = (function* () {
        try {
          while (remaining > 0) {
            const toRead = Math.min(chunkSize, remaining);
            const buf = new Uint8Array(toRead);
            const bytesRead = fs.readSync(fh.#fd, buf, 0, toRead, pos);
            if (bytesRead === 0) break;
            if (pos !== null) pos += bytesRead;
            if (remaining !== Infinity) remaining -= bytesRead;
            yield [bytesRead === toRead ? buf : buf.subarray(0, bytesRead)];
          }
        } finally {
          fh.#pulling = false;
          if (autoClose && fh.#fd !== -1) {
            try { fs.closeSync(fh.#fd); fh.#fd = -1; } catch {}
          }
        }
      })();
      if (transforms.length > 0) {
        return require('stream/iter').pullSync(gen, ...transforms);
      }
      return gen;
    }
    writer(options = {}) {
      const fh = this;
      let totalBytes = 0;
      let closed = false;
      let pos = options?.position ?? null;
      const writerChunkSize = options?.chunkSize ?? 65536;
      const enc = new TextEncoder();
      const toU8 = (c) => (c instanceof Uint8Array ? c : typeof c === 'string' ? enc.encode(c) : ArrayBuffer.isView(c) ? new Uint8Array(c.buffer, c.byteOffset, c.byteLength) : new Uint8Array(c));
      return {
        async write(chunk) {
          if (closed) throw new Error('Writer is closed');
          const u8 = toU8(chunk);
          let off = 0;
          while (off < u8.byteLength) {
            const res = await fh.write(u8, off, u8.byteLength - off, pos);
            off += res.bytesWritten;
            totalBytes += res.bytesWritten;
            if (pos !== null) pos += res.bytesWritten;
          }
        },
        async writev(chunks) {
          for (const c of chunks) await this.write(c);
        },
        writeSync(chunk) {
          if (closed) throw new Error('Writer is closed');
          const u8 = toU8(chunk);
          let off = 0;
          while (off < u8.byteLength) {
            const n = fs.writeSync(fh.#fd, u8, off, u8.byteLength - off, pos);
            off += n;
            totalBytes += n;
            if (pos !== null) pos += n;
          }
          return u8.byteLength <= writerChunkSize;
        },
        writevSync(chunks) {
          for (const c of chunks) this.writeSync(c);
          return true;
        },
        async end() { closed = true; return totalBytes; },
        endSync() { closed = true; return totalBytes; },
        fail() { closed = true; },
      };
    }
    readableWebStream(options = {}) {
      const autoClose = options?.autoClose !== false;
      const fh = this;
      return new ReadableStream({
        async pull(controller) {
          const res = await fh.read(Buffer.allocUnsafe(16384), 0, 16384, null);
          if (res.bytesRead === 0) {
            controller.close();
            if (autoClose) await fh.close();
          } else {
            controller.enqueue(res.buffer.subarray(0, res.bytesRead));
          }
        },
        cancel() {
          if (autoClose) return fh.close();
        },
      });
    }
    readLines(options = {}) {
      const readline = require('readline');
      const stream = this.createReadStream(options);
      return readline.createInterface({ input: stream, crlfDelay: Infinity });
    }
  }
  fs.FileHandle = FileHandle;

  promises.constants = fs.constants;
  promises.open = async function open(path_, flags = 'r', mode = 0o666) {
    const p = getPathFromURL(path_);
    const m = _parseMode(mode, 0o666);
    const fd = await _promisify(fs.open, p, flags, m);
    return new FileHandle(fd);
  };
  promises.readFile = async function readFile(path_, options) {
    const opts = _getOptions(options, { flag: 'r' }, false);
    if (opts.signal?.aborted) throw new AbortError(undefined, { cause: opts.signal.reason });
    if (path_ instanceof FileHandle) return path_.readFile(opts);
    const p = getPathFromURL(path_);
    return _promisify(fs.readFile, p, opts);
  };
  promises.writeFile = async function writeFile(path_, data, options) {
    const opts = _getOptions(options, { encoding: 'utf8', mode: 0o666, flag: 'w' }, false);
    if (opts.flush !== undefined && opts.flush !== null && typeof opts.flush !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.flush', 'boolean', opts.flush);
    }
    if (opts.signal?.aborted) throw new AbortError(undefined, { cause: opts.signal.reason });
    if (path_ instanceof FileHandle) {
      await path_.writeFile(data, opts);
      if (opts.flush) await path_.sync();
      return;
    }
    const p = getPathFromURL(path_);
    const fh = await promises.open(p, opts.flag || 'w', opts.mode ?? 0o666);
    try {
      await fh.writeFile(data, opts);
      if (opts.flush) await fh.sync();
    } finally {
      await fh.close();
    }
  };
  promises.appendFile = async function appendFile(path_, data, options) {
    const opts = _getOptions(options, { encoding: 'utf8', mode: 0o666, flag: 'a' }, false);
    if (opts.flush !== undefined && opts.flush !== null && typeof opts.flush !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.flush', 'boolean', opts.flush);
    }
    if (opts.signal?.aborted) throw new AbortError(undefined, { cause: opts.signal.reason });
    if (path_ instanceof FileHandle) {
      await path_.appendFile(data, opts);
      if (opts.flush) await path_.sync();
      return;
    }
    const p = getPathFromURL(path_);
    const fh = await promises.open(p, opts.flag || 'a', opts.mode ?? 0o666);
    try {
      await fh.writeFile(data, opts);
      if (opts.flush) await fh.sync();
    } finally {
      await fh.close();
    }
  };
  promises.opendir = (p, o) => _promisify(fs.opendir, p, o);
  promises.chmod = (p, m) => _promisify(fs.chmod, p, m);
  promises.chown = (p, u, g) => _promisify(fs.chown, p, u, g);
  promises.lchown = (p, u, g) => _promisify(fs.lchown, p, u, g);
  promises.truncate = (p, l) => _promisify(fs.truncate, p, l);
  promises.utimes = (p, a, m) => _promisify(fs.utimes, p, a, m);
  promises.lutimes = (p, a, m) => _promisify(fs.lutimes, p, a, m);
  promises.link = (a, b) => _promisify(fs.link, a, b);
  promises.symlink = (target, path_, type) => _promisify(fs.symlink, target, path_, type);
  promises.rm = (p, o) => _promisify(fs.rm, p, o);
  promises.statfs = (p, o) => new Promise((res, rej) => {
    try { res(fs.statfsSync(getPathFromURL(p), o)); } catch (e) { rej(e); }
  });
  promises.mkdtempDisposable = async function mkdtempDisposable(prefix, options) {
    const dirPath = await promises.mkdtemp(prefix, options);
    const resolvedPath = path.resolve(typeof dirPath === 'string' ? dirPath : dirPath.toString());
    const remove = async () => {
      await promises.rm(resolvedPath, { recursive: true, force: true });
    };
    return {
      path: dirPath,
      remove,
      [Symbol.asyncDispose]: remove,
    };
  };
  promises.mkdir = async function mkdir(path_, options) {
    return _promisify(fs.mkdir, path_, options);
  };
  promises.lchmod = async function lchmod(path_, mode) {
    throw new ERR_METHOD_NOT_IMPLEMENTED('lchmod()');
  };
  fs._adoptFileHandle = function _adoptFileHandle(info) {
    return new FileHandle(info.fd);
  };
  promises.watch = async function* watch(filename, options) {
    const opts = _getOptions(options, { persistent: true, recursive: false, encoding: 'utf8' }, true);
    if (opts.persistent !== undefined && typeof opts.persistent !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.persistent', 'boolean', opts.persistent);
    }
    if (opts.recursive !== undefined && typeof opts.recursive !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.recursive', 'boolean', opts.recursive);
    }
    if (opts.maxQueue !== undefined) {
      if (typeof opts.maxQueue !== 'number') {
        throw new ERR_INVALID_ARG_TYPE('options.maxQueue', 'number', opts.maxQueue);
      }
      if (!Number.isInteger(opts.maxQueue) || opts.maxQueue < 0) {
        throw new ERR_OUT_OF_RANGE('options.maxQueue', 'a non-negative integer', opts.maxQueue);
      }
    }
    if (opts.overflow !== undefined && opts.overflow !== 'ignore' && opts.overflow !== 'throw') {
      throw new ERR_INVALID_ARG_VALUE('options.overflow', opts.overflow, "must be 'ignore' or 'throw'");
    }
    if (opts.signal?.aborted) throw new AbortError(undefined, { cause: opts.signal.reason });
    const queue = [];
    let waiter = null;
    let done = false;
    let failed = null;
    const watcher = fs.watch(filename, opts, (eventType, fname) => {
      const evt = { eventType, filename: fname };
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve({ value: evt, done: false });
      } else {
        queue.push(evt);
      }
    });
    watcher.on('error', (err) => {
      failed = err;
      done = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.reject(err);
      }
    });
    watcher.on('close', () => {
      done = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve({ value: undefined, done: true });
      }
    });
    const onAbort = () => {
      failed = new AbortError(undefined, { cause: opts.signal.reason });
      done = true;
      watcher.close();
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.reject(failed);
      }
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (failed) throw failed;
        if (done) return;
        const step = await new Promise((resolve, reject) => {
          waiter = { resolve, reject };
        });
        if (step.done) return;
        yield step.value;
      }
    } finally {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      watcher.close();
    }
  };
})();
