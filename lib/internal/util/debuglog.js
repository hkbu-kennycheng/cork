'use strict';
// Cork port of Node's lib/internal/util/debuglog.js (trimmed: trace_events
// integration omitted — Cork has no trace_events binding).
//
// Ported from Node.js (MIT licensed).

const {
  RegExpPrototypeExec,
  StringPrototypeReplaceAll,
  StringPrototypeToUpperCase,
} = require('internal/primordials');

const { inspect, format, formatWithOptions } = require('internal/util/inspect');

let debugImpls;
let testEnabled;

function initializeDebugEnv(debugEnv) {
  debugImpls = { __proto__: null };
  if (debugEnv) {
    const escaped = StringPrototypeReplaceAll(
      StringPrototypeReplaceAll(
        StringPrototypeReplaceAll(debugEnv, /([|\\{}()[\]^$+?.])/g, '\\$1'),
        '*', '.*',
      ),
      ',', '$|^',
    );
    const debugEnvRegex = new RegExp(`^${escaped}$`, 'i');
    testEnabled = (str) => RegExpPrototypeExec(debugEnvRegex, str) !== null;
  } else {
    testEnabled = () => false;
  }
}

const noop = () => {};

function debuglogImpl(enabled, set) {
  if (debugImpls[set] === undefined) {
    if (enabled) {
      const pid = process.pid;
      debugImpls[set] = function debug(...args) {
        const msg = formatWithOptions({ colors: false }, ...args);
        process.stderr.write(`${format('%s %s: %s\n', set, inspect(pid, { colors: false }), msg)}`);
      };
    } else {
      debugImpls[set] = noop;
    }
  }
  return debugImpls[set];
}

// Mirror Node's lazy init: the cb (and the NODE_DEBUG check) only run when
// the returned function is first invoked — avoids TDZ when the caller
// assigns the debuglog result to a `let` it references from its cb.
function debuglog(set, cb) {
  let enabled;
  let fn;
  function init() {
    set = StringPrototypeToUpperCase(set);
    enabled = testEnabled(set);
    fn = debuglogImpl(enabled, set);
    fn.test = testEnabled.bind(null, set);
    if (typeof cb === 'function') {
      cb(fn);
    }
    return fn;
  }
  return function debug(...args) {
    if (fn === undefined) init();
    return fn(...args);
  };
}

initializeDebugEnv(process.env.NODE_DEBUG);

module.exports = { debuglog, initializeDebugEnv };
