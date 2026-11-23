'use strict';
// Cork port of Node's lib/internal/util/colors.js.
//
// Cork adaptation: `internal/tty` is not available in the stdlib bundle for
// this layer (lib/tty.js is a public module), so shouldColorize falls back to
// the stream's isTTY flag + env-based color depth. The default color depth is
// 24-bit when a TTY, matching Node's default when NO_COLOR/FORCE_COLOR are
// unset.

function getColorDepthFromStream(stream) {
  // Node's tty.getColorDepth(): env FORCE_COLOR (1-4 bits of color depth)
  // wins; NO_COLOR disables; otherwise 1 bit for non-TTY, 4+ bits for a TTY.
  const force = process.env.FORCE_COLOR;
  if (force !== undefined) {
    if (force === '0' || String.prototype.toLowerCase.call(force).includes('false')) return 1;
    const n = Number(force);
    if (Number.isFinite(n)) {
      if (n >= 3) return 24;
      if (n >= 2) return 8;
      if (n >= 1) return 4;
    }
    return 4;
  }
  if (process.env.NO_COLOR !== undefined) return 1;
  if (stream && stream.isTTY) return 24;
  return 1;
}

const ESC = '[';

module.exports = {
  blue: '',
  green: '',
  white: '',
  yellow: '',
  red: '',
  gray: '',
  clear: '',
  reset: '',
  hasColors: false,
  shouldColorize(stream) {
    return getColorDepthFromStream(stream) > 2;
  },
  refresh() {
    if (module.exports.shouldColorize(process.stderr)) {
      module.exports.blue = `${ESC}34m`;
      module.exports.green = `${ESC}32m`;
      module.exports.white = `${ESC}39m`;
      module.exports.yellow = `${ESC}33m`;
      module.exports.red = `${ESC}31m`;
      module.exports.gray = `${ESC}90m`;
      module.exports.clear = `${ESC}bc`;
      module.exports.reset = `${ESC}0m`;
      module.exports.hasColors = true;
    } else {
      module.exports.blue = '';
      module.exports.green = '';
      module.exports.white = '';
      module.exports.yellow = '';
      module.exports.red = '';
      module.exports.gray = '';
      module.exports.clear = '';
      module.exports.reset = '';
      module.exports.hasColors = false;
    }
  },
};

module.exports.refresh();
