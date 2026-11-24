'use strict';

const readline = require('readline');
const { AbortError } = require('internal/errors');
const { validateAbortSignal } = require('internal/validators');

class Interface extends readline.Interface {
  question(query, options) {
    if (options?.signal !== undefined) {
      validateAbortSignal(options.signal, 'options.signal');
      if (options.signal.aborted) {
        return Promise.reject(new AbortError(undefined, { cause: options.signal.reason }));
      }
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        this._questionCallback = null;
        reject(new AbortError(undefined, { cause: options.signal.reason }));
      };
      if (options?.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      super.question(query, (answer) => {
        if (options?.signal) options.signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve(answer);
        }
      });
    });
  }
}

class Readline {
  constructor(stream, options = {}) {
    this._stream = stream;
    this._autoCommit = !!options.autoCommit;
    this._todo = [];
  }
  cursorTo(x, y) {
    this._todo.push(() => readline.cursorTo(this._stream, x, y));
    if (this._autoCommit) this.commit();
    return this;
  }
  moveCursor(dx, dy) {
    this._todo.push(() => readline.moveCursor(this._stream, dx, dy));
    if (this._autoCommit) this.commit();
    return this;
  }
  clearLine(dir) {
    this._todo.push(() => readline.clearLine(this._stream, dir));
    if (this._autoCommit) this.commit();
    return this;
  }
  clearScreenDown() {
    this._todo.push(() => readline.clearScreenDown(this._stream));
    if (this._autoCommit) this.commit();
    return this;
  }
  commit() {
    const tasks = this._todo.splice(0, this._todo.length);
    for (const fn of tasks) fn();
    return Promise.resolve();
  }
  rollback() {
    this._todo.length = 0;
    return this;
  }
}

function createInterface(input, output, completer, terminal) {
  return new Interface(input, output, completer, terminal);
}

module.exports = {
  Interface,
  Readline,
  createInterface,
};
