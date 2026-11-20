// CJS dependency with static named exports (detectable by the lexer)
// plus a dynamic export the lexer cannot see (only visible via default).
'use strict';

exports.alpha = 1;
exports.beta = function beta() { return 2; };

if (process.env.DYNAMIC_EXPORT) {
  exports.dynamic = 'hidden from the lexer';
}
