// ESM importing a CJS module: named exports come from the static named-export
// lexer (alpha, beta); the whole module.exports is the default export.
import dep, { alpha, beta } from './dep.cjs';

export const results = {
  alpha,
  beta: typeof beta,
  defaultHasAlpha: dep.alpha === 1,
  defaultIsModule: typeof dep === 'object' && dep !== null,
  namedFromDefault: dep.beta === beta,  // same function identity
};
