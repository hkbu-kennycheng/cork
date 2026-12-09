'use strict';

// Cork internal/process/warning — Node-compatible process.emitWarning.
// Faithful port of Node's lib/internal/process/warning.js (v24) adapted to
// Cork's module system (no primordials; process is this process object).
//
// emitWarning creates an Error-based warning object, schedules a nextTick
// 'warning' emit, and (via the default onWarning listener registered by
// lib/process.js) prints `(cork:pid) [CODE] Warning: msg` to stderr, once
// per type with the --trace-warnings hint.

const { codes } = require('internal/errors');
const { validateString } = require('internal/validators');
// `path` is required lazily inside onWarning: requiring it at module scope
// runs path.js during process.js bootstrap, before the global `process`
// exists (path.js reads process.platform at load time).

const { ERR_INVALID_ARG_TYPE } = codes;

let traceWarningHelperShown = false;

function doEmitWarning(warning) {
  process.emit('warning', warning);
}

// Default 'warning' listener: prints the warning to stderr, Node-style.
// Node enforces --no-warnings natively (V8/metadata); Cork gates printing at
// the default listener. The 'warning' event is emitted either way. Read
// process.execArgv lazily: this module loads during process.js bootstrap,
// before the global `process` exists.
function onWarning(warning) {
  if ((process.execArgv || []).includes('--no-warnings')) return;
  // Output is skipped if the argument is not an Error object.
  if (!(warning instanceof Error)) return;

  const isDeprecation = warning.name === 'DeprecationWarning';
  if (isDeprecation && process.noDeprecation) return;

  let msg = `(${process.release.name}:${process.pid}) `;
  if (warning.code) msg += `[${warning.code}] `;
  // Node: `typeof warning.toString === 'function' ? warning.toString() :
  // ErrorPrototypeToString(warning)` — a non-callable toString falls back to
  // Error.prototype.toString (never the value's own broken toString).
  msg += typeof warning.toString === 'function'
    ? String(warning.toString())
    : String(Error.prototype.toString.call(warning));
  if (typeof warning.detail === 'string') {
    msg += `\n${warning.detail}`;
  }
  const traceThis = (process.execArgv || []).includes('--trace-warnings') ||
    (isDeprecation && ((process.execArgv || []).includes('--trace-deprecation') || process.traceDeprecation));
  if (traceThis && warning.stack) {
    const fs = require('fs');
    const rawLines = String(warning.stack).split('\n');
    // Skip leading error message header line(s) in V8-formatted stacks
    // (e.g. "Warning: ...\n    at ...") so they are not emitted as frames.
    const firstFrameIdx = rawLines.findIndex(
      (l) => /^\s*at\s/.test(l) || /:\d+:\d+\)?$/.test(l)
    );
    const frameLines = firstFrameIdx > 0 ? rawLines.slice(firstFrameIdx) : rawLines;
    const stackLines = frameLines.map((line) => {
      let fn = '';
      let file = '';
      let ln = 0;
      let col = 0;
      const v8Paren = /^\s*at\s+(.*?)\s+\((.*?):(\d+):(\d+)\)$/.exec(line);
      const v8Bare = !v8Paren && /^\s*at\s+(.*?):(\d+):(\d+)$/.exec(line);
      const jsc = !v8Paren && !v8Bare && /^\s*(?:(.*?)@)?(.*?):(\d+):(\d+)$/.exec(line);
      if (v8Paren) {
        fn = v8Paren[1] || 'Object.<anonymous>';
        file = v8Paren[2];
        ln = Number(v8Paren[3]);
        col = Number(v8Paren[4]);
      } else if (v8Bare) {
        fn = 'Object.<anonymous>';
        file = v8Bare[1];
        ln = Number(v8Bare[2]);
        col = Number(v8Bare[3]);
      } else if (jsc) {
        fn = jsc[1] || 'Object.<anonymous>';
        file = jsc[2];
        ln = Number(jsc[3]);
        col = Number(jsc[4]);
      } else {
        return line.startsWith('    at ') ? line : `    at ${line}`;
      }
      if (file && !file.startsWith('node:') && file !== '<bootstrap>' && ln > 0) {
        try {
          const content = fs.readFileSync(file, 'utf8');
          const srcLine = content.split('\n')[ln - 1];
          if (srcLine !== undefined) {
            if (ln === 1 && col > 62) col -= 62;
            if (srcLine[col - 1] === '(') {
              let i = col - 2;
              while (i >= 0 && /[A-Za-z0-9_$]/.test(srcLine[i])) i--;
              col = i + 2;
            }
          }
        } catch {}
      }
      return `    at ${fn} (${file}:${ln}:${col})`;
    });
    msg += `\n${stackLines.join('\n')}`;
  } else if (!traceWarningHelperShown) {
    const flag = isDeprecation ? '--trace-deprecation' : '--trace-warnings';
    // Lazy require: see the module-scope comment above.
    const { basename } = require('path');
    const argv0 = basename(process.argv0 || 'node', '.exe');
    msg += `\n(Use \`${argv0} ${flag} ...\` to show where the warning ` +
           'was created)';
    traceWarningHelperShown = true;
  }
  let redirectFile = process.env.NODE_REDIRECT_WARNINGS;
  if (!redirectFile && Array.isArray(process.execArgv)) {
    const flag = process.execArgv.find((f) => f.startsWith('--redirect-warnings='));
    if (flag) redirectFile = flag.slice('--redirect-warnings='.length);
  }
  if (redirectFile) {
    try {
      require('fs').appendFileSync(redirectFile, `${msg}\n`);
      return;
    } catch {
      // Fall back to stderr if the target cannot be written.
    }
  }
  process.stderr.write(`${msg}\n`);
}

// process.emitWarning(error)
// process.emitWarning(str[, type[, code]][, ctor])
// process.emitWarning(str[, options])
function emitWarning(warning, type, code, ctor) {
  // Fast path to avoid memory allocation.
  if (process.noDeprecation && type === 'DeprecationWarning') {
    return;
  }
  let detail;
  if (type !== null && typeof type === 'object' && !Array.isArray(type)) {
    ctor = type.ctor;
    code = type.code;
    if (typeof type.detail === 'string') detail = type.detail;
    type = type.type || 'Warning';
  } else if (typeof type === 'function') {
    ctor = type;
    code = undefined;
    type = 'Warning';
  }
  if (type !== undefined) validateString(type, 'type');
  if (typeof code === 'function') {
    ctor = code;
    code = undefined;
  } else if (code !== undefined) {
    validateString(code, 'code');
  }
  if (typeof warning === 'string') {
    warning = createWarningObject(warning, type, code, ctor, detail);
  } else if (!(warning instanceof Error)) {
    throw new ERR_INVALID_ARG_TYPE('warning', ['Error', 'string'], warning);
  }
  if (warning.name === 'DeprecationWarning') {
    if (process.noDeprecation) return;
    if (process.throwDeprecation) {
      // Delay throwing the error to guarantee that all former warnings were
      // properly logged.
      return process.nextTick(() => {
        throw warning;
      });
    }
  }
  process.nextTick(doEmitWarning, warning);
}

function emitWarningSync(warning, type, code, ctor) {
  process.emit('warning', createWarningObject(warning, type, code, ctor));
}

function createWarningObject(warning, type, code, ctor, detail) {
  const tmpStackLimit = Error.stackTraceLimit;
  try { Error.stackTraceLimit = 0; } catch { /* non-writable stackTraceLimit */ }
  warning = new Error(warning);
  try { Error.stackTraceLimit = tmpStackLimit; } catch { /* ignore */ }
  warning.name = String(type || 'Warning');
  if (code !== undefined) warning.code = code;
  if (detail !== undefined) warning.detail = detail;
  if (Error.captureStackTrace) {
    Error.captureStackTrace(warning, ctor || process.emitWarning);
  }
  return warning;
}

module.exports = {
  emitWarning,
  emitWarningSync,
  onWarning,
};
