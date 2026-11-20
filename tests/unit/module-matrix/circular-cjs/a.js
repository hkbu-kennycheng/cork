// Circular CJS require: a -> b -> a. Node semantics: when b re-requires a
// mid-evaluation, b receives a's partially-populated exports (cache-before-eval).
exports.before = true;
const b = require('./b');
exports.after = true;
exports.name = 'a';
exports.nameOfB = b.name;                      // 'b': b finished before we resumed
exports.bSawBefore = b.aHadBefore === true;    // true: exports.before was set
exports.bSawPartial = b.aHadAfter === undefined;  // true: partial view
exports.bRefIsA = b.aRef === exports;          // true: same object identity
