// Circular ESM import: a -> b -> a. ES module live bindings mean the cycle
// resolves after evaluation: by the time `b.name` is accessed (async fn),
// b's evaluation completed, so both sides see fully-initialized bindings.
import { bName } from './b.mjs';

export const name = 'a';

export function check() {
  // Called after the full graph is evaluated.
  return bName;  // 'b' via the live binding
}
