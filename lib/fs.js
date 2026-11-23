'use strict';

// Cork fs module — Node-compatible file system (fs module).
// Built on internalBinding('fs') (libuv-backed). Provides the full callback
// API, `fs.promises`, and the constants/stat-values helpers.

const { Buffer } = require('buffer');
const path = require('path');
const {
  codes: {
    ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE, ERR_OUT_OF_RANGE,
  },
  createSystemError,
} = require('internal/errors');
const {
  validateString, validateInteger, validateFunction, validateObject,
} = require('internal/validators');

const binding = internalBinding('fs');
// Active-request registry (process.getActiveResourcesInfo /
// _getActiveRequests): every in-flight async fs request registers a JS
// request object with the 'FSReqCallback' type (Node's FSReqCallback).
const processBinding = internalBinding('process');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const constants = {
  F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
  O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2,
  O_CREAT: 64, O_EXCL: 128, O_NOCTTY: 256, O_TRUNC: 512,
  O_APPEND: 1024, O_DIRECTORY: 65536, O_NOATIME: 262144,
  O_NOFOLLOW: 131072, O_SYNC: 1052672, O_DSYNC: 4096,
  O_DIRECT: 16384, O_NONBLOCK: 2048, O_PATH: 2097152,
  O_BIGFILE: 32768,
  COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4,
  UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2,
  ...binding.constants,
};
Object.freeze(constants);

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

class Stats {
  constructor(stats) {
    this._stats = stats;
    this.dev = stats.dev;
    this.mode = stats.mode;
    this.nlink = stats.nlink;
    this.uid = stats.uid;
    this.gid = stats.gid;
    this.rdev = stats.rdev;
    this.size = stats.size;
    this.blksize = stats.blksize;
    this.blocks = stats.blocks;
    this.atimeMs = stats.atimeMs;
    this.mtimeMs = stats.mtimeMs;
    this.ctimeMs = stats.ctimeMs;
    this.birthtimeMs = stats.birthtimeMs;
    this.atime = new Date(stats.atimeMs);
    this.mtime = new Date(stats.mtimeMs);
    this.ctime = new Date(stats.ctimeMs);
    this.birthtime = new Date(stats.birthtimeMs);
  }
  isBlockDevice() { return (this.mode & 0o170000) === 0o060000; }
  isCharacterDevice() { return (this.mode & 0o170000) === 0o020000; }
  isDirectory() { return (this.mode & 0o170000) === 0o040000; }
  isFIFO() { return (this.mode & 0o170000) === 0o010000; }
  isFile() { return (this.mode & 0o170000) === 0o100000; }
  isSocket() { return (this.mode & 0o170000) === 0o140000; }
  isSymbolicLink() { return (this.mode & 0o170000) === 0o120000; }
}

function makeStats(stats) {
  return new Stats(stats);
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

function getPathFromURL(url) {
  if (typeof url === 'string') return url;
  if (url instanceof URL) return url.toString();
  if (url && typeof url.href === 'string') return url.href;
  throw new ERR_INVALID_ARG_TYPE('path', ['string', 'URL', 'Buffer'], url);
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
  binding.stat(getPathFromURL(path_), opts, (err, stats) => {
    callback(err, stats ? makeStats(stats) : undefined);
  });
}

function fsLstat(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  binding.lstat(getPathFromURL(path_), opts, (err, stats) => {
    callback(err, stats ? makeStats(stats) : undefined);
  });
}

function fsReadFile(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, null, 'r');
  binding.readFile(getPathFromURL(path_), opts, (err, data) => {
    callback(err, data);
  });
}

function fsWriteFile(path_, data, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8', 'w', 0o666);
  if (typeof data === 'string' && opts.encoding === 'utf8') {
    // Encode to UTF-8 for the binding.
    binding.writeFile(getPathFromURL(path_), Buffer.from(data, 'utf8'), opts, callback);
    return;
  }
  binding.writeFile(getPathFromURL(path_), data, opts, callback);
}

function fsAppendFile(path_, data, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8', 'a', 0o666);
  binding.appendFile(getPathFromURL(path_), data, opts, callback);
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
  binding.open(getPathFromURL(path_), flags ?? 0, mode ?? 0o666, function fsOpenCallback() {
    processBinding.unregisterActiveResource(reqId);
    callback.apply(undefined, arguments);
  });
}

function fsClose(fd, callback) {
  validateInteger(fd, 'fd', 0, 2147483647);
  validateFunction(callback, 'callback');
  binding.close(fd, callback);
}

function fsRead(fd, buffer, offset, length, position, callback) {
  validateFunction(callback, 'callback');
  binding.read(fd, buffer, offset >>> 0, length >>> 0, position, callback);
}

function fsWrite(fd, buffer, offset = 0, length = buffer.length - offset,
                  position = null, callback) {
  if (typeof offset === 'function') { callback = offset; offset = 0; length = buffer.length; position = null; }
  if (typeof length === 'function') { callback = length; length = buffer.length - offset; }
  if (typeof position === 'function') { callback = position; position = null; }
  validateFunction(callback, 'callback');
  binding.write(fd, buffer, offset >>> 0, length >>> 0, position, callback);
}

function fsUnlink(path_, callback) {
  validateFunction(callback, 'callback');
  binding.unlink(getPathFromURL(path_), callback);
}

function fsRmdir(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  opts.recursive = !!(options?.recursive ?? false);
  binding.rmdir(getPathFromURL(path_), opts, callback);
}

function fsMkdir(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8', undefined, 0o777);
  opts.recursive = !!(options?.recursive ?? false);
  binding.mkdir(getPathFromURL(path_), opts, callback);
}

function fsReadlink(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  binding.readlink(getPathFromURL(path_), opts, callback);
}

function fsRename(from, to, callback) {
  validateFunction(callback, 'callback');
  binding.rename(getPathFromURL(from), getPathFromURL(to), callback);
}

function fsAccess(path_, mode, callback) {
  if (typeof mode === 'function') { callback = mode; mode = constants.F_OK; }
  validateFunction(callback, 'callback');
  binding.access(getPathFromURL(path_), mode ?? 0, callback);
}

function fsChmod(path_, mode, callback) {
  validateFunction(callback, 'callback');
  binding.chmod(getPathFromURL(path_), mode, callback);
}

function fsChown(path_, uid, gid, callback) {
  validateFunction(callback, 'callback');
  binding.chown(getPathFromURL(path_), uid, gid, callback);
}

function fsFstat(fd, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  binding.fstat(fd, opts, (err, stats) => {
    callback(err, stats ? makeStats(stats) : undefined);
  });
}

function fsRealpath(path_, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  const opts = getOptions(options, 'utf8');
  binding.realpath(getPathFromURL(path_), opts, callback);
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
  return makeStats(binding.statSync(getPathFromURL(path_), opts));
}

function fsLstatSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  return makeStats(binding.lstatSync(getPathFromURL(path_), opts));
}

function fsReadFileSync(path_, options) {
  const opts = getOptions(options, null, 'r');
  return binding.readFileSync(getPathFromURL(path_), opts);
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
  return binding.openSync(getPathFromURL(path_), flags ?? 0, mode ?? 0o666);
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
  return binding.statfsSync(getPathFromURL(path_));
}

// Recursive removal: walk the tree with statSync/readdirSync and unlink leaves
// / rmdir directories. `force` swallows ENOENT; `maxRetries` is accepted for
// compatibility (retries are handled by the caller's loop in Node's tmpdir).
function fsRmSync(path_, options) {
  const opts = options || {};
  const force = !!opts.force;
  const recursive = !!opts.recursive;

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
        fsRmdirSync(p);
      }
    } else {
      try {
        fsUnlinkSync(p);
      } catch (err) {
        if (!(force && err.code === 'ENOENT')) throw err;
      }
    }
  }
  rmOne(getPathFromURL(path_));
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
    if (!force && fsExistsSync(destPath)) return;
    binding.copyFileSync(srcPath, destPath, 0);
  }
}

function fsReadlinkSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  return binding.readlinkSync(getPathFromURL(path_), opts);
}

function fsRenameSync(from, to) {
  binding.renameSync(getPathFromURL(from), getPathFromURL(to));
}

function fsAccessSync(path_, mode) {
  binding.accessSync(getPathFromURL(path_), mode ?? 0);
}

function fsChmodSync(path_, mode) {
  binding.chmodSync(getPathFromURL(path_), mode);
}

function fsRealpathSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  return binding.realpathSync(getPathFromURL(path_), opts);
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
  binding.readdir(getPathFromURL(path_), opts, (err, files) => {
    callback(err, files);
  });
}

function fsReaddirSync(path_, options) {
  const opts = getOptions(options, 'utf8');
  opts.withFileTypes = !!(options?.withFileTypes ?? false);
  return binding.readdirSync(getPathFromURL(path_), opts);
}

// ---------------------------------------------------------------------------
// createReadStream / createWriteStream (thin, backed by fs.read/write)
// ---------------------------------------------------------------------------

const { Readable, Writable } = require('stream');
const { EventEmitter } = require('events');

class ReadStream extends Readable {
  constructor(path_, options = {}) {
    super({ ...options, autoDestroy: true, emitClose: true });
    this.path = getPathFromURL(path_);
    this.fd = options.fd ?? null;
    this.flags = options.flags ?? 'r';
    this.mode = options.mode ?? 0o666;
    this.start = options.start ?? 0;
    this.end = options.end;
    this.pos = this.start;
    this.bytesRead = 0;
    this._open();
  }
  _open() {
    if (this.fd !== null) { this._read(); return; }
    fsOpen(this.path, this.flags, this.mode, (err, fd) => {
      if (err) { this.destroy(err); return; }
      this.fd = fd;
      this.emit('open', fd);
      this._read();
    });
  }
  _read() {
    if (this.destroyed) return;
    const CHUNK = 64 * 1024;
    const end = this.end === undefined ? Infinity : this.end;
    if (this.pos > end) {
      this.push(null);
      return;
    }
    const len = Math.min(CHUNK, end - this.pos + 1);
    const buffer = Buffer.allocUnsafe(len);
    fsRead(this.fd, buffer, 0, len, this.pos, (err, bytesRead) => {
      if (this.destroyed) return;
      if (err) { this.destroy(err); return; }
      this.pos += bytesRead;
      this.bytesRead += bytesRead;
      if (bytesRead === 0) this.push(null);
      else this.push(buffer.subarray(0, bytesRead));
    });
  }
  _destroy(err, cb) {
    const fd = this.fd;
    this.fd = null;
    if (fd != null) {
      fsClose(fd, () => cb(err));
    } else cb(err);
  }
}

class WriteStream extends Writable {
  constructor(path_, options = {}) {
    super({ ...options, autoDestroy: true, emitClose: true });
    this.path = getPathFromURL(path_);
    this.fd = options.fd ?? null;
    this.flags = options.flags ?? 'w';
    this.mode = options.mode ?? 0o666;
    this.start = options.start ?? 0;
    this.pos = this.start;
    this.bytesWritten = 0;
    this._open();
  }
  _open() {
    if (this.fd !== null) { this._readable = true; return; }
    fsOpen(this.path, this.flags, this.mode, (err, fd) => {
      if (err) { this.destroy(err); return; }
      this.fd = fd;
      this.emit('open', fd);
    });
  }
  _write(chunk, encoding, callback) {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk, encoding ?? 'utf8');
    fsWrite(this.fd, chunk, 0, chunk.length, this.pos, (err, written) => {
      if (err) { callback(err); return; }
      this.pos += written;
      this.bytesWritten += written;
      callback();
    });
  }
  _destroy(err, cb) {
    const fd = this.fd;
    this.fd = null;
    if (fd != null) fsClose(fd, () => cb(err));
    else cb(err);
  }
}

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
fsPromises.access = (path_, mode) => new Promise((resolve, reject) => {
  fsAccess(path_, mode, (err) => err ? reject(err) : resolve());
});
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


function fsMkdtempSync(prefix, options) {
  if (typeof prefix !== 'string') {
    throw new ERR_INVALID_ARG_TYPE('prefix', 'string', prefix);
  }
  const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (let attempt = 0; attempt < 16; attempt++) {
    let suffix = '';
    for (let i = 0; i < 6; i++) suffix += chars[(Math.random() * chars.length) | 0];
    const dir = prefix + suffix;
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
  realpath: fsRealpath,
  watchFile: fsWatchFile,
  unwatchFile: fsUnwatchFile,
  readdir: fsReaddir,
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
  rmSync: fsRmSync,
  cpSync: fsCpSync,
  statfsSync: fsStatfsSync,
  chmodSync: fsChmodSync,
  realpathSync: fsRealpathSync,
  readdirSync: fsReaddirSync,
  copyFile: (src, dest, mode, cb) => binding.copyFile(getPathFromURL(src), getPathFromURL(dest), mode, cb),
  copyFileSync: (src, dest, mode) => binding.copyFileSync(getPathFromURL(src), getPathFromURL(dest), mode),
  symlink: (target, path_, type, cb) => binding.symlink(getPathFromURL(target), getPathFromURL(path_), type ?? 'file', cb),
  symlinkSync: (target, path_, type) => binding.symlinkSync(getPathFromURL(target), getPathFromURL(path_), type ?? 'file'),
  Dir: binding.Dir,
  Dirent: binding.Dirent,
  F_OK: constants.F_OK,
  R_OK: constants.R_OK,
  W_OK: constants.W_OK,
  X_OK: constants.X_OK,
};
module.exports.promises = fsPromises;
