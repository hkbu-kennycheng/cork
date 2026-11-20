'use strict';

// Cork console module — Node-compatible console built on process.stdout/
// stderr and util.inspect. Implements the Node Console API.

// The real Console class lives in internal/console/constructor so it can be
// shared with the global console and user-constructed Console instances.
const { Console } = require('internal/console/constructor');

// ---------------------------------------------------------------------------
// Global console (bound to process.stdout/stderr)
// ---------------------------------------------------------------------------

const globalConsole = new Console({
  stdout: process.stdout,
  stderr: process.stderr,
});

// Node exposes the global console's methods as bound functions.
const methods = ['assert', 'clear', 'count', 'countReset', 'debug', 'dir',
  'dirxml', 'error', 'group', 'groupCollapsed', 'groupEnd', 'info', 'log',
  'table', 'time', 'timeEnd', 'timeLog', 'trace', 'warn'];

const consoleObj = Object.create(globalConsole);
for (const m of methods) {
  consoleObj[m] = globalConsole[m].bind(globalConsole);
}

module.exports = consoleObj;
module.exports.Console = Console;
