'use strict';

const EventEmitter = require('events');
const { StringDecoder } = require('string_decoder');
const {
  AbortError,
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_OUT_OF_RANGE,
  },
} = require('internal/errors');
const {
  validateAbortSignal,
  validateFunction,
  validateInteger,
  validateNumber,
} = require('internal/validators');

const kKeypressDecoder = Symbol('keypress-decoder');
const kKeypressActive = Symbol('keypress-active');
const kAsyncIterator = Symbol('kAsyncIterator');
const ESC = '\x1b';

function CSI(code) { return `${ESC}[${code}`; }

function clearLine(stream, dir, callback) {
  if (typeof dir === 'function') { callback = dir; dir = 0; }
  const code = dir < 0 ? '1K' : dir > 0 ? '0K' : '2K';
  if (stream && typeof stream.write === 'function') {
    return stream.write(CSI(code), callback);
  }
  if (typeof callback === 'function') process.nextTick(callback);
  return true;
}

function clearScreenDown(stream, callback) {
  if (stream && typeof stream.write === 'function') {
    return stream.write(CSI('0J'), callback);
  }
  if (typeof callback === 'function') process.nextTick(callback);
  return true;
}

function cursorTo(stream, x, y, callback) {
  if (typeof y === 'function') { callback = y; y = undefined; }
  if (typeof x !== 'number' && x !== null && x !== undefined) {
    throw new ERR_INVALID_ARG_TYPE('x', 'number', x);
  }
  if (typeof y !== 'number' && y !== null && y !== undefined) {
    throw new ERR_INVALID_ARG_TYPE('y', 'number', y);
  }
  let seq = '';
  if (x != null && y != null) seq = CSI(`${y + 1};${x + 1}H`);
  else if (x != null) seq = CSI(`${x + 1}G`);
  if (stream && typeof stream.write === 'function') {
    return stream.write(seq, callback);
  }
  if (typeof callback === 'function') process.nextTick(callback);
  return true;
}

function moveCursor(stream, dx, dy, callback) {
  let seq = '';
  if (dx < 0) seq += CSI(`${-dx}D`);
  else if (dx > 0) seq += CSI(`${dx}C`);
  if (dy < 0) seq += CSI(`${-dy}A`);
  else if (dy > 0) seq += CSI(`${dy}B`);
  if (stream && typeof stream.write === 'function') {
    return stream.write(seq, callback);
  }
  if (typeof callback === 'function') process.nextTick(callback);
  return true;
}

const kCodeMap = {
  OP: 'f1', OQ: 'f2', OR: 'f3', OS: 'f4',
  '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', '[E': 'clear', '[F': 'end', '[H': 'home',
  OA: 'up', OB: 'down', OC: 'right', OD: 'left', OE: 'clear', OF: 'end', OH: 'home',
  '[1~': 'home', '[2~': 'insert', '[3~': 'delete', '[4~': 'end', '[5~': 'pageup', '[6~': 'pagedown',
  '[7~': 'home', '[8~': 'end', '[11~': 'f1', '[12~': 'f2', '[13~': 'f3', '[14~': 'f4',
  '[15~': 'f5', '[17~': 'f6', '[18~': 'f7', '[19~': 'f8', '[20~': 'f9', '[21~': 'f10',
  '[23~': 'f11', '[24~': 'f12',
  '[Z': 'tab',
  '[[A': 'f1', '[[B': 'f2', '[[C': 'f3', '[[D': 'f4', '[[E': 'f5',
  '[[5~': 'pageup', '[[6~': 'pagedown',
  '[a': 'up', '[b': 'down', '[c': 'right', '[d': 'left', '[e': 'clear',
  'Oa': 'up', 'Ob': 'down', 'Oc': 'right', 'Od': 'left', 'Oe': 'clear',
  '[2$': 'insert', '[3$': 'delete', '[5$': 'pageup', '[6$': 'pagedown', '[7$': 'home', '[8$': 'end',
  '[2^': 'insert', '[3^': 'delete', '[5^': 'pageup', '[6^': 'pagedown', '[7^': 'home', '[8^': 'end',
};

function emitKeys(stream, s, isFlush) {
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const code = ch.charCodeAt(0);
    if (ch === ESC) {
      const rest = s.slice(i);
      if (!isFlush && /^\x1b(\[\[[\d;]*|\[[\d;]*|O\d*)?$/.test(rest)) {
        return rest;
      }
      if (i + 1 >= s.length) {
        stream.emit('keypress', undefined, { sequence: ESC, name: 'escape', ctrl: false, meta: true, shift: false });
        i++;
        continue;
      }
      const m = rest.match(/^\x1b(\[\[[\d;]*[A-Za-z~]|\[[\d;]*[A-Za-z~$^@]|O\d*[A-Za-z]|\[?\d+)/);
      if (m) {
        const seq = m[0];
        const inner = m[1];
        let name = kCodeMap[inner] || kCodeMap[`${inner}~`];
        let keyCode = kCodeMap[inner] ? inner : (kCodeMap[`${inner}~`] ? `${inner}~` : inner);
        let ctrl = inner.endsWith('^') || (inner.startsWith('O') && inner.length === 2 && inner[1] >= 'a' && inner[1] <= 'e');
        let meta = false;
        let shift = inner === '[Z' || inner.endsWith('$') || (inner.startsWith('[') && inner.length === 2 && inner[1] >= 'a' && inner[1] <= 'e');
        if (!name && (inner.startsWith('[') || inner.startsWith('O'))) {
          if (inner.includes(';')) {
            const parts = inner.slice(1, -1).split(';');
            const mod = (Number(parts[1]) || 1) - 1;
            shift = (mod & 1) !== 0;
            meta = (mod & 2) !== 0;
            ctrl = (mod & 4) !== 0;
            const lastChar = inner[inner.length - 1];
            if (kCodeMap[`[${lastChar}`] || kCodeMap[`O${lastChar}`]) {
              name = kCodeMap[`[${lastChar}`] || kCodeMap[`O${lastChar}`];
              keyCode = `[${lastChar}`;
            } else if (kCodeMap[`[${parts[0]}${lastChar}`]) {
              name = kCodeMap[`[${parts[0]}${lastChar}`];
              keyCode = `[${parts[0]}${lastChar}`;
            } else if (kCodeMap[`[${parts[0]}~`]) {
              name = kCodeMap[`[${parts[0]}~`];
              keyCode = `[${parts[0]}~`;
            }
          } else {
            const modMatch = inner.match(/^(\[|O)(\d+)([A-Za-z])$/);
            if (modMatch) {
              const prefix = modMatch[1];
              const lastChar = modMatch[3];
              const mapped = kCodeMap[`${prefix}${lastChar}`] || kCodeMap[`[${lastChar}`] || kCodeMap[`O${lastChar}`];
              if (mapped) {
                const mod = (Number(modMatch[2]) || 1) - 1;
                shift = (mod & 1) !== 0;
                meta = (mod & 2) !== 0;
                ctrl = (mod & 4) !== 0;
                name = mapped;
                keyCode = `${prefix}${lastChar}`;
              }
            }
          }
        }
        if (name === undefined) name = 'undefined';
        const keyObj = { sequence: seq, name, ctrl, meta, shift };
        if (keyCode !== undefined) keyObj.code = keyCode;
        stream.emit('keypress', undefined, keyObj);
        i += seq.length;
        continue;
      }
      let next = s[i + 1];
      let seqLen = 2;
      let seqStr = ch + next;
      if (next === ESC && i + 2 < s.length) {
        next = s[i + 2];
        seqLen = 3;
        seqStr = ch + ESC + next;
      }
      const nCode = next.charCodeAt(0);
      let name = next;
      let ctrl = false;
      if (next === '\r') {
        name = 'return';
      } else if (next === '\n') {
        name = 'enter';
      } else if (next === '\t') {
        name = 'tab';
      } else if (next === '\b' || next === '\x7f') {
        name = 'backspace';
      } else if (next === ' ') {
        name = 'space';
      } else if (next === ESC) {
        name = 'escape';
      } else if (nCode >= 1 && nCode <= 26) {
        ctrl = true;
        name = String.fromCharCode(nCode + 96);
      } else if (next >= 'A' && next <= 'Z') {
        name = next.toLowerCase();
      } else if (!((next >= 'a' && next <= 'z') || (next >= '0' && next <= '9'))) {
        name = undefined;
      }
      stream.emit('keypress', undefined, {
        sequence: seqStr,
        name,
        ctrl,
        meta: true,
        shift: next >= 'A' && next <= 'Z',
      });
      i += seqLen;
      continue;
    }

    const key = { sequence: ch, name: undefined, ctrl: false, meta: false, shift: false };
    let str = ch;
    if (ch === '\r') {
      key.name = 'return';
    } else if (ch === '\n') {
      key.name = 'enter';
    } else if (ch === '\t') {
      key.name = 'tab';
    } else if (ch === '\b' || ch === '\x7f') {
      key.name = 'backspace';
    } else if (ch === ESC) {
      key.name = 'escape';
      key.meta = true;
    } else if (ch === ' ') {
      key.name = 'space';
    } else if (code >= 1 && code <= 26) {
      key.ctrl = true;
      key.name = String.fromCharCode(code + 96);
    } else if (ch >= 'a' && ch <= 'z') {
      key.name = ch;
    } else if (ch >= 'A' && ch <= 'Z') {
      key.name = ch.toLowerCase();
      key.shift = true;
    } else if (ch >= '0' && ch <= '9') {
      key.name = ch;
    } else {
      key.name = undefined;
    }
    stream.emit('keypress', str, key);
    i++;
  }
  return '';
}

function emitKeypressEvents(stream) {
  if (!stream) return;
  if (!stream[kKeypressDecoder]) {
    stream[kKeypressDecoder] = new StringDecoder('utf8');
  }
  if (stream[kKeypressActive]) return;
  stream[kKeypressActive] = true;
  let pending = '';
  let escapeTimer = null;
  function onData(chunk) {
    if (stream.listenerCount('keypress') === 0) return;
    if (escapeTimer) { clearTimeout(escapeTimer); escapeTimer = null; }
    const str = Buffer.isBuffer(chunk) ? stream[kKeypressDecoder].write(chunk) : String(chunk);
    const input = pending + str;
    pending = '';
    if (input) {
      pending = emitKeys(stream, input, false) || '';
      if (pending) {
        const timeout = stream.escapeCodeTimeout || 500;
        escapeTimer = setTimeout(() => {
          escapeTimer = null;
          const p = pending;
          pending = '';
          if (p) emitKeys(stream, p, true);
        }, timeout);
        if (typeof escapeTimer.unref === 'function') escapeTimer.unref();
      }
    }
  }
  stream.on('data', onData);
}

function Interface(input, output, completer, terminal) {
  if (!(this instanceof Interface)) {
    return new Interface(input, output, completer, terminal);
  }
  EventEmitter.call(this);

  let opts = {};
  if (input && typeof input === 'object' && typeof input.on !== 'function' && input.input !== undefined) {
    opts = input;
    input = opts.input;
    output = opts.output;
    completer = opts.completer;
    terminal = opts.terminal;
  } else if (input && typeof input === 'object' && typeof input.on === 'function' && input.input !== undefined) {
    opts = input;
    input = opts.input;
    output = opts.output;
    completer = opts.completer;
    terminal = opts.terminal;
  } else if (input && typeof input === 'object' && ('input' in input || 'output' in input || 'completer' in input || 'history' in input || 'tabSize' in input || 'crlfDelay' in input)) {
    opts = input;
    input = opts.input;
    output = opts.output;
    completer = opts.completer;
    terminal = opts.terminal;
  }

  if (completer !== undefined && typeof completer !== 'function') {
    throw new ERR_INVALID_ARG_VALUE('options.completer', completer);
  }
  if (opts.history !== undefined && !Array.isArray(opts.history)) {
    throw new ERR_INVALID_ARG_TYPE('options.history', 'Array', opts.history);
  }
  const historySize = opts.historySize === undefined ? 30 : opts.historySize;
  validateNumber(historySize, 'options.historySize', 0);
  const tabSize = opts.tabSize === undefined ? 8 : opts.tabSize;
  validateInteger(tabSize, 'options.tabSize', 1);
  if (opts.signal !== undefined) {
    validateAbortSignal(opts.signal, 'options.signal');
  }

  this.input = input;
  this.output = output;
  this.completer = completer;
  this.terminal = terminal === undefined ? !!(output && output.isTTY) : !!terminal;
  let escapeCodeTimeout = 500;
  if (opts.escapeCodeTimeout !== undefined) {
    if (typeof opts.escapeCodeTimeout !== 'number' || Number.isNaN(opts.escapeCodeTimeout) || opts.escapeCodeTimeout < 0) {
      throw new ERR_INVALID_ARG_VALUE('options.escapeCodeTimeout', opts.escapeCodeTimeout);
    }
    escapeCodeTimeout = opts.escapeCodeTimeout;
  }
  this.crlfDelay = Math.max(opts.crlfDelay || 100, 100);
  this.escapeCodeTimeout = escapeCodeTimeout;
  this._sawTab = false;
  this.tabSize = tabSize;
  this.historySize = historySize;
  this.removeHistoryDuplicates = !!opts.removeHistoryDuplicates;
  this.history = opts.history ? opts.history.slice(0, historySize) : [];
  this.historyIndex = -1;
  this.line = '';
  this.cursor = 0;
  this._prompt = opts.prompt !== undefined ? String(opts.prompt) : '> ';
  this._questionCallback = null;
  this.closed = false;
  this.paused = false;
  this._sawReturnAt = 0;
  this._lineBuffer = '';

  this._onData = (data) => {
    const str = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    this._normalWrite(str);
  };
  this._onKeypress = (s, key) => {
    this._ttyWrite(s, key);
  };
  this._onEnd = () => {
    if (this._lineBuffer.length > 0) {
      const rem = this._lineBuffer;
      this._lineBuffer = '';
      this._onLine(rem);
    } else if (this.terminal && this.line.length > 0) {
      const rem = this.line;
      this.line = '';
      this.cursor = 0;
      this._onLine(rem);
    }
    this.close();
  };
  this._onError = (err) => {
    this.emit('error', err);
  };

  if (input && typeof input.on === 'function') {
    if (this.terminal) {
      emitKeypressEvents(input, this);
      input.on('keypress', this._onKeypress);
      if (typeof input.setRawMode === 'function') {
        input.setRawMode(true);
      }
    } else {
      input.on('data', this._onData);
    }
    input.on('end', this._onEnd);
    input.on('error', this._onError);
    if (typeof input.resume === 'function') input.resume();
  }

  if (opts.signal) {
    if (opts.signal.aborted) {
      process.nextTick(() => this.close());
    } else {
      this._signal = opts.signal;
      this._onAbort = () => this.close();
      opts.signal.addEventListener('abort', this._onAbort, { once: true });
    }
  }
}

Object.setPrototypeOf(Interface.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Interface, EventEmitter);

Interface.prototype.setPrompt = function setPrompt(prompt) {
  this._prompt = String(prompt);
};

Interface.prototype.getPrompt = function getPrompt() {
  return this._prompt;
};

Interface.prototype._writeToOutput = function _writeToOutput(str) {
  if (this.output && typeof this.output.write === 'function') {
    this.output.write(str);
  }
};

Interface.prototype.prompt = function prompt(preserveCursor) {
  if (this.paused) this.resume();
  if (this.terminal && this.output && typeof this.output.write === 'function') {
    if (!preserveCursor) this.cursor = 0;
    this._writeToOutput(this._prompt);
  }
};

Interface.prototype._addHistory = function _addHistory() {
  if (this.line.length === 0) return '';
  if (this.historySize === 0) return this.line;
  if (this.removeHistoryDuplicates) {
    const idx = this.history.indexOf(this.line);
    if (idx !== -1) this.history.splice(idx, 1);
  }
  if (this.history[0] !== this.line) {
    this.history.unshift(this.line);
    if (this.history.length > this.historySize) {
      this.history.pop();
    }
  }
  this.historyIndex = -1;
  this.emit('history', this.history.slice());
  return this.history[0] || this.line;
};

Interface.prototype._onLine = function _onLine(line) {
  if (this._questionCallback) {
    const cb = this._questionCallback;
    this._questionCallback = null;
    this.setPrompt(this._oldPrompt || '> ');
    cb(line);
    return;
  }
  this.emit('line', line);
};

Interface.prototype._normalWrite = function _normalWrite(b) {
  if (this.closed) return;
  const text = this._lineBuffer + b;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r') {
      this._onLine(text.slice(start, i));
      if (i + 1 < text.length && text[i + 1] === '\n') {
        i++;
      } else {
        this._sawReturnAt = Date.now();
      }
      start = i + 1;
    } else if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      if (ch === '\n' && this._sawReturnAt && i === start && (Date.now() - this._sawReturnAt) <= this.crlfDelay) {
        this._sawReturnAt = 0;
        start = i + 1;
        continue;
      }
      this._sawReturnAt = 0;
      this._onLine(text.slice(start, i));
      start = i + 1;
    } else {
      this._sawReturnAt = 0;
    }
  }
  this._lineBuffer = text.slice(start);
};

Interface.prototype._insertString = function _insertString(c) {
  if (this.cursor < this.line.length) {
    this.line = this.line.slice(0, this.cursor) + c + this.line.slice(this.cursor);
  } else {
    this.line += c;
  }
  this.cursor += c.length;
  if (this.terminal) this._writeToOutput(c);
};

function _commonPrefix(strings) {
  if (!strings || strings.length === 0) return '';
  if (strings.length === 1) return strings[0];
  let prefix = strings[0];
  for (let i = 1; i < strings.length; i++) {
    const s = strings[i];
    while (prefix.length > 0 && !s.startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
    }
    if (!prefix) break;
  }
  return prefix;
}

Interface.prototype._ttyWrite = function _ttyWrite(s, key = {}) {
  if (this.closed) return;
  if (key.name !== 'tab') this._sawTab = false;
  if (key.ctrl) {
    if (key.name === 'a') { this.cursor = 0; return; }
    if (key.name === 'e') { this.cursor = this.line.length; return; }
    if (key.name === 'c') {
      if (this.listenerCount('SIGINT') > 0) this.emit('SIGINT');
      else this.close();
      return;
    }
    if (key.name === 'd') {
      if (this.line.length === 0) this.close();
      return;
    }
    if (key.name === 'u') {
      this.line = this.line.slice(this.cursor);
      this.cursor = 0;
      return;
    }
    if (key.name === 'k') {
      this.line = this.line.slice(0, this.cursor);
      return;
    }
    if (key.name === 'n' || key.name === 'p') {
      key = { ...key, name: key.name === 'p' ? 'up' : 'down' };
    }
  }
  if (key.meta) {
    if (key.name === 'b') {
      const m = this.line.slice(0, this.cursor).match(/\s*\S+\s*$/);
      this.cursor = m ? this.cursor - m[0].length : 0;
      return;
    }
    if (key.name === 'f') {
      const m = this.line.slice(this.cursor).match(/^\s*\S+/);
      this.cursor = m ? this.cursor + m[0].length : this.line.length;
      return;
    }
  }
  if (key.name === 'home') { this.cursor = 0; return; }
  if (key.name === 'end') { this.cursor = this.line.length; return; }
  if (key.name === 'left') { if (this.cursor > 0) this.cursor--; return; }
  if (key.name === 'right') { if (this.cursor < this.line.length) this.cursor++; return; }
  if (key.name === 'up') {
    if (this.history.length > 0 && this.historyIndex + 1 < this.history.length) {
      this.historyIndex++;
      this.line = this.history[this.historyIndex];
      this.cursor = this.line.length;
    }
    return;
  }
  if (key.name === 'down') {
    if (this.historyIndex > 0) {
      this.historyIndex--;
      this.line = this.history[this.historyIndex];
      this.cursor = this.line.length;
    } else if (this.historyIndex === 0) {
      this.historyIndex = -1;
      this.line = '';
      this.cursor = 0;
    }
    return;
  }
  if (key.name === 'backspace') {
    if (this.cursor > 0) {
      this.line = this.line.slice(0, this.cursor - 1) + this.line.slice(this.cursor);
      this.cursor--;
    }
    return;
  }
  if (key.name === 'delete') {
    if (this.cursor < this.line.length) {
      this.line = this.line.slice(0, this.cursor) + this.line.slice(this.cursor + 1);
    }
    return;
  }
  if (key.name === 'return' || key.name === 'enter') {
    if (key.name === 'enter' && this._sawReturnAt && (Date.now() - this._sawReturnAt) <= this.crlfDelay) {
      this._sawReturnAt = 0;
      return;
    }
    if (key.name === 'return') this._sawReturnAt = Date.now();
    if (this.terminal) this._writeToOutput('\r\n');
    const line = this.line;
    this._addHistory();
    this.line = '';
    this.cursor = 0;
    this._onLine(line);
    return;
  }
  if (key.name === 'tab' && typeof this.completer === 'function') {
    const prevSawTab = this._sawTab;
    this._sawTab = true;
    this.completer(this.line.slice(0, this.cursor), (err, result) => {
      if (err || !Array.isArray(result) || !Array.isArray(result[0])) return;
      const matches = result[0].filter(Boolean);
      const sub = result[1];
      if (matches.length === 1 && sub !== undefined) {
        const match = matches[0];
        const added = match.slice(sub.length);
        this.line = this.line.slice(0, this.cursor - sub.length) + match + this.line.slice(this.cursor);
        this.cursor += match.length - sub.length;
        if (this.terminal && added) this._writeToOutput(added);
        this._sawTab = false;
      } else if (matches.length > 1) {
        const prefix = _commonPrefix(matches);
        if (sub !== undefined && prefix.length > sub.length) {
          const added = prefix.slice(sub.length);
          this.line = this.line.slice(0, this.cursor - sub.length) + prefix + this.line.slice(this.cursor);
          this.cursor += prefix.length - sub.length;
          if (this.terminal && added) this._writeToOutput(added);
        } else if (prevSawTab && this.terminal) {
          this._writeToOutput('\r\n' + matches.join('\r\n') + '\r\n');
          this.prompt(true);
        }
      }
    });
    return;
  }
  if (s) {
    if (this.terminal && (s.includes('\n') || s.includes('\r'))) {
      for (const ch of s) {
        if (ch === '\r') this._ttyWrite(ch, { name: 'return' });
        else if (ch === '\n') this._ttyWrite(ch, { name: 'enter' });
        else if (ch === '\t') this._ttyWrite(ch, { name: 'tab' });
        else this._insertString(ch);
      }
    } else {
      this._insertString(s);
    }
  }
};

Interface.prototype.write = function write(data, key) {
  if (this.paused) this.resume();
  if (this.terminal) {
    if (key && typeof key === 'object') {
      this._ttyWrite(data, key);
    } else if (data != null) {
      emitKeys({ emit: (_, s, k) => this._ttyWrite(s, k) }, String(data));
    }
  } else if (data != null) {
    this._normalWrite(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
  }
};

Interface.prototype.question = function question(query, options, cb) {
  if (typeof options === 'function') { cb = options; options = undefined; }
  validateFunction(cb, 'cb');
  if (options?.signal) {
    validateAbortSignal(options.signal, 'options.signal');
    if (options.signal.aborted) return;
  }
  this._oldPrompt = this._prompt;
  this.setPrompt(query);
  this._writeToOutput(String(query));
  this._questionCallback = cb;
  if (options?.signal) {
    const onAbort = () => {
      if (this._questionCallback === cb) {
        this._questionCallback = null;
        this.setPrompt(this._oldPrompt || '> ');
      }
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
  }
};

Interface.prototype.pause = function pause() {
  if (this.paused) return this;
  this.paused = true;
  if (this.input && typeof this.input.pause === 'function') this.input.pause();
  this.emit('pause');
  return this;
};

Interface.prototype.resume = function resume() {
  if (!this.paused) return this;
  this.paused = false;
  if (this.input && typeof this.input.resume === 'function') this.input.resume();
  this.emit('resume');
  return this;
};

Interface.prototype.close = function close() {
  if (this.closed) return;
  this.closed = true;
  if (this._signal && this._onAbort) {
    this._signal.removeEventListener('abort', this._onAbort);
    this._onAbort = null;
  }
  if (this.terminal && this.input && typeof this.input.setRawMode === 'function') {
    this.input.setRawMode(false);
  }
  if (this.input && typeof this.input.removeListener === 'function') {
    this.input.removeListener('data', this._onData);
    this.input.removeListener('keypress', this._onKeypress);
    this.input.removeListener('end', this._onEnd);
    this.input.removeListener('error', this._onError);
  }
  this.pause();
  this.emit('close');
};

Interface.prototype.getCursorPos = function getCursorPos() {
  const cols = (this.output && this.output.columns) || Infinity;
  const full = this._prompt + this.line.slice(0, this.cursor);
  const rows = cols === Infinity ? 0 : Math.floor(full.length / cols);
  const col = cols === Infinity ? full.length : (full.length % cols);
  return { rows, cols: col };
};

Interface.prototype[Symbol.dispose] = function() { this.close(); };
Interface.prototype[Symbol.asyncDispose] = async function() { this.close(); };

Interface.prototype[Symbol.asyncIterator] = function() {
  if (this[kAsyncIterator]) return this[kAsyncIterator];
  const queue = [];
  let waiter = null;
  let closed = this.closed;
  let failed = null;

  const onLine = (line) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve({ value: line, done: false });
    } else {
      queue.push(line);
      if (this.input && typeof this.input.pause === 'function') {
        this.pause();
      }
    }
  };
  const onClose = () => {
    closed = true;
    cleanup();
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve({ value: undefined, done: true });
    }
  };
  const onError = (err) => {
    failed = err;
    closed = true;
    cleanup();
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(err);
    }
  };
  const cleanup = () => {
    if (this[kAsyncIterator] === iterObj) this[kAsyncIterator] = null;
    this.removeListener('line', onLine);
    this.removeListener('close', onClose);
    this.removeListener('error', onError);
  };
  this.on('line', onLine);
  this.on('close', onClose);
  this.on('error', onError);

  const iterObj = {
    next: () => {
      if (queue.length > 0) {
        const line = queue.shift();
        if (queue.length === 0 && !closed && this.paused) this.resume();
        return Promise.resolve({ value: line, done: false });
      }
      if (failed) {
        const err = failed;
        failed = null;
        return Promise.reject(err);
      }
      if (closed) return Promise.resolve({ value: undefined, done: true });
      if (this.paused) this.resume();
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
      });
    },
    return: () => {
      cleanup();
      this.close();
      return Promise.resolve({ value: undefined, done: true });
    },
    [Symbol.for('nodejs.watermarkData')]: {
      get size() { return queue.length; },
      high: 16,
    },
    [Symbol.asyncIterator]() { return this; },
  };
  this[kAsyncIterator] = iterObj;
  return iterObj;
};

function createInterface(input, output, completer, terminal) {
  return new Interface(input, output, completer, terminal);
}

module.exports = {
  Interface,
  createInterface,
  emitKeypressEvents,
  clearLine,
  clearScreenDown,
  cursorTo,
  moveCursor,
  get promises() { return require('readline/promises'); },
};
