'use strict';

// Cork tty module — minimal Node-compatible tty surface.
//
// Node's tty.js exposes isatty(), ReadStream, WriteStream, and a setRawMode
// helper, all backed by internal/tty (libuv TTY handles). Cork's libuv
// bindings do not expose TTY stream handles yet, so this module provides the
// API shape that the net/child_process tests touch:
//   - isatty(fd) — synchronous fd classification via uv_guess_handle.
//   - ReadStream / WriteStream — EventEmitter-based stream shells carrying
//     the properties the tests assert on (isTTY, fd, setRawMode, setEncoding,
//     ref/unref). Data delivery through a TTY ReadStream is not implemented.

const { EventEmitter } = require('events');
const { Readable, Writable } = require('stream');

const native = internalBinding('process');

// Node uses a native isatty; map the three std fds onto the process binding's
// stdinIsTTY/stdoutIsTTY/stderrIsTTY probes. Other fds report false (no
// uv.isatty binding yet).
function isatty(fd) {
  switch (fd) {
    case 0: return native.stdinIsTTY();
    case 1: return native.stdoutIsTTY();
    case 2: return native.stderrIsTTY();
    default: return false;
  }
}

class ReadStream extends Readable {
  constructor(fd, options) {
    super(options);
    this.fd = fd;
    this.isTTY = true;
    this.isRaw = false;
    this.setEncoding = () => this;
    this._read = () => {};
  }

  setRawMode(mode) {
    this.isRaw = !!mode;
    return this;
  }

  setRawModeSync(mode) {
    return this.setRawMode(mode);
  }

  ref() { return this; }
  unref() { return this; }
}

class WriteStream extends Writable {
  constructor(fd, options) {
    super(options);
    this.fd = fd;
    this.isTTY = true;
    this.setEncoding = () => this;
    // Node's tty.WriteStream exposes `columns`/`rows`; populated lazily from
    // the TTY size query when available.
    this.columns = undefined;
    this.rows = undefined;
  }

  _write(chunk, encoding, callback) {
    // Best-effort: route std fds to the synchronous stdio writes. Other fds
    // are a no-op until TTY stream handles are bound.
    if (this.fd === 1) native.stdoutWrite(String(chunk));
    else if (this.fd === 2) native.stderrWrite(String(chunk));
    if (callback) callback();
  }

  _writev(chunks, callback) {
    for (const c of chunks) this._write(c.chunk, c.encoding, () => {});
    if (callback) callback();
  }

  ref() { return this; }
  unref() { return this; }
}

// Node exposes `tty.WriteStream.prototype.columns`/`rows` as getters; the
// prototype-level `bytesWritten` is undefined (inherited from net.Socket's
// absent property), which lib/stream.js's Writable already satisfies.

module.exports = {
  isatty,
  ReadStream,
  WriteStream,
  // Node also exposes these helpers; provide no-op stubs so requires don't
  // crash when tests poke at them.
  writeSync: (fd, string) => {
    if (fd === 1) native.stdoutWrite(String(string));
    else if (fd === 2) native.stderrWrite(String(string));
    return String(string).length;
  },
};
