// Circular ESM import: b -> a (cycle). Live bindings make `name` available
// after evaluation completes.
import { name as aName } from './a.mjs';

export const name = 'b';

export function check() {
  return aName;  // 'a' via the live binding (post-evaluation)
}
