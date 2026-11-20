// Circular CJS require: b -> a (cycle). The require of './a' returns a's
// partially-initialized exports (cache-before-eval, Node semantics).
const a = require('./a');
exports.name = 'b';
exports.aHadBefore = a.before;  // true: a.js set exports.before before requiring b
exports.aHadAfter = a.after;    // undefined: a.js had not reached exports.after
exports.aRef = a;               // identity: the same exports object a.js sees
