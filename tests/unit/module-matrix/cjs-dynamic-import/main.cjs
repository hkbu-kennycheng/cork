// CJS using dynamic import() of an ESM module. The CJS module itself stays
// synchronous; the import() promise resolves to the ESM namespace.
//
// Cork semantics (matching Node): require() of ESM is rejected; dynamic
// import() from CJS is the supported path.
'use strict';

module.exports.load = function load() {
  return import('./dep.mjs').then((ns) => ({
    greeting: ns.greeting,
    add: ns.add(1, 2),
    defaultValue: ns.default,
  }));
};
