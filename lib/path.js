'use strict';

// Cork path module — Node-compatible POSIX path (primary) + win32 basics.
// Faithful port of Node's lib/path.js logic (simplified where semantics are
// identical for well-formed inputs).

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');

// ---------------------------------------------------------------------------
// POSIX
// ---------------------------------------------------------------------------

const _POSIX = {
  sep: '/',
  delimiter: ':',
  _splitRe: /([^/]*)(\/|$)/g,
};

function _assertPath(path) {
  if (typeof path !== 'string') {
    throw new ERR_INVALID_ARG_TYPE('path', ['string'], path);
  }
}

function _normalizeArray(parts, allowAboveRoot) {
  const res = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (!p || p === '.') continue;
    if (p === '..') {
      if (allowAboveRoot) {
        res.push('..');
      }
    } else {
      res.push(p);
    }
    allowAboveRoot = false;
  }
  return res;
}

function _normalizeString(path, allowAboveRoot) {
  let res = '';
  let lastSegmentLength = 0;
  let lastSlash = -1;
  let dots = 0;
  let code = 0;
  for (let i = 0; i <= path.length; ++i) {
    if (i < path.length) code = path.charCodeAt(i);
    else if (code === 47 /* / */) break;
    else code = 47;
    if (code === 47) {
      if (lastSlash === i - 1 || dots === 1) {
        // NOOP
      } else if (dots === 2) {
        if (res.length < 2 || lastSegmentLength !== 2 ||
            res.charCodeAt(res.length - 1) !== 46 ||
            res.charCodeAt(res.length - 2) !== 46) {
          if (res.length > 2) {
            const lastSlashIndex = res.lastIndexOf('/');
            if (lastSlashIndex === -1) {
              res = '';
              lastSegmentLength = 0;
            } else {
              res = res.slice(0, lastSlashIndex);
              lastSegmentLength = res.length - 1 - res.lastIndexOf('/');
            }
            lastSlash = i;
            dots = 0;
            continue;
          } else if (res.length !== 0) {
            res = '';
            lastSegmentLength = 0;
            lastSlash = i;
            dots = 0;
            continue;
          }
        }
        if (allowAboveRoot) {
          res += res.length > 0 ? '/..' : '..';
          lastSegmentLength = 2;
        }
      } else {
        if (res.length > 0) {
          res += `/${path.slice(lastSlash + 1, i)}`;
        } else {
          res = path.slice(lastSlash + 1, i);
        }
        lastSegmentLength = i - lastSlash - 1;
      }
      lastSlash = i;
      dots = 0;
    } else if (code === 46 /* . */ && dots !== -1) {
      ++dots;
    } else {
      dots = -1;
    }
  }
  return res;
}

function posixResolve(...args) {
  let resolvedPath = '';
  let resolvedAbsolute = false;

  for (let i = args.length - 1; i >= -1 && !resolvedAbsolute; i--) {
    let path;
    if (i >= 0) path = args[i];
    else {
      path = process.cwd();
    }
    _assertPath(path);
    if (path.length === 0) continue;
    resolvedPath = `${path}/${resolvedPath}`;
    resolvedAbsolute = path.charCodeAt(0) === 47;
  }

  resolvedPath = _normalizeString(resolvedPath, !resolvedAbsolute);
  if (resolvedAbsolute) {
    return resolvedPath.length > 0 ? `/${resolvedPath}` : '/';
  }
  return resolvedPath.length > 0 ? resolvedPath : '.';
}

function posixNormalize(path) {
  _assertPath(path);
  if (path.length === 0) return '.';
  const isAbsolute = path.charCodeAt(0) === 47;
  const trailingSeparator = path.charCodeAt(path.length - 1) === 47;
  path = _normalizeString(path, !isAbsolute);
  if (path.length === 0) {
    return isAbsolute ? '/' : '.';
  }
  if (trailingSeparator) path += '/';
  return isAbsolute ? `/${path}` : path;
}

function posixIsAbsolute(path) {
  _assertPath(path);
  return path.length > 0 && path.charCodeAt(0) === 47;
}

function posixJoin(...args) {
  if (args.length === 0) return '.';
  let joined;
  let firstPart;
  for (let i = 0; i < args.length; ++i) {
    const arg = args[i];
    _assertPath(arg);
    if (arg.length > 0) {
      if (joined === undefined) joined = firstPart = arg;
      else joined += `/${arg}`;
    }
  }
  if (joined === undefined) return '.';
  let replaced = firstPart.length > 0 && firstPart.charCodeAt(0) === 47;
  // Normalize the joined path.
  return posixNormalize(joined);
}

function posixRelative(from, to) {
  _assertPath(from);
  _assertPath(to);
  if (from === to) return '';
  from = posixResolve(from);
  to = posixResolve(to);
  if (from === to) return '';

  const fromParts = from.split('/').filter((p) => p.length > 0);
  const toParts = to.split('/').filter((p) => p.length > 0);

  const fromPartsLength = fromParts.length;
  const toPartsLength = toParts.length;

  let k = 0;
  const maxParts = Math.min(fromPartsLength, toPartsLength);
  for (; k < maxParts; ++k) {
    if (fromParts[k] !== toParts[k]) break;
  }

  let output = '';
  for (let i = k; i < fromPartsLength; ++i) {
    output += (output.length ? '/' : '') + '..';
  }
  for (let i = k; i < toPartsLength; ++i) {
    output += (output.length ? '/' : '') + toParts[i];
  }
  return output;
}

function posixDirname(path) {
  _assertPath(path);
  if (path.length === 0) return '.';
  const hasRoot = path.charCodeAt(0) === 47;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? '/' : '.';
  if (hasRoot && end === 1) return '//';
  return path.slice(0, end);
}

function posixBasename(path, ext) {
  _assertPath(path);
  if (ext !== undefined) {
    ext = `${ext}`;
  }
  let start = 0;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 0; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        start = i + 1;
        break;
      }
    } else if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
  }
  if (end === -1) return '';
  if (ext && end > start && path.endsWith(ext)) {
    end -= ext.length;
  }
  return path.slice(start, end);
}

function posixExtname(path) {
  _assertPath(path);
  let startDot = -1;
  let startPart = 0;
  let end = -1;
  let matchedSlash = true;
  let preDotState = 0;
  for (let i = path.length - 1; i >= 0; --i) {
    const code = path.charCodeAt(i);
    if (code === 47) {
      if (!matchedSlash) {
        startPart = i + 1;
        break;
      }
      continue;
    }
    if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
    if (code === 46) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (startDot === -1 || end === -1 || preDotState === 0 ||
      (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
    return '';
  }
  return path.slice(startDot, end);
}

function posixFormat(pathObject) {
  if (pathObject === null || typeof pathObject !== 'object') {
    throw new ERR_INVALID_ARG_TYPE('pathObject', ['Object'], pathObject);
  }
  const dir = pathObject.dir || pathObject.root;
  const base = pathObject.base ||
    `${pathObject.name || ''}${pathObject.ext || ''}`;
  if (!dir) return base;
  return dir === pathObject.root ? `${dir}${base}` : `${dir}/${base}`;
}

function posixParse(path) {
  _assertPath(path);
  const root = path.charCodeAt(0) === 47 ? '/' : '';
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  const dir = posixDirname(path);
  const base = posixBasename(path);
  const ext = posixExtname(path);
  let name = base;
  if (ext.length > 0 && base.endsWith(ext)) {
    name = base.slice(0, base.length - ext.length);
  }
  return { root, dir, base, ext, name };
}

const posix = {
  sep: '/',
  delimiter: ':',
  resolve: posixResolve,
  normalize: posixNormalize,
  isAbsolute: posixIsAbsolute,
  join: posixJoin,
  relative: posixRelative,
  toNamespacedPath: (p) => p,
  dirname: posixDirname,
  basename: posixBasename,
  extname: posixExtname,
  format: posixFormat,
  parse: posixParse,
  _makeLong: (p) => p,
};

// ---------------------------------------------------------------------------
// Win32 (basics; full drive-letter handling is a Phase 6+ concern)
// ---------------------------------------------------------------------------

function _isWindowsDeviceRoot(code) {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function win32IsPathSeparator(code) {
  return code === 0x5C || code === 0x2F;
}

function win32IsPosixPathSeparator(code) {
  return code === 0x2F;
}

function _isUNCDevicePath(path) {
  return path.length >= 4 && path.slice(0, 3).toUpperCase() === '\\\\?\\';
}

function _normalizeWin32String(path, allowAboveRoot, allowSeparators) {
  let res = '';
  let lastSegmentLength = 0;
  let lastSlash = -1;
  let dots = 0;
  let code = -1;
  for (let i = 0; i <= path.length; ++i) {
    if (i < path.length) code = path.charCodeAt(i);
    else if (win32IsPathSeparator(code)) break;
    else code = 0x2F;
    if (win32IsPathSeparator(code)) {
      if (lastSlash === i - 1 || dots === 1) {
        // NOOP
      } else if (lastSlash !== i - 1 && dots === 2) {
        if (res.length < 2 || lastSegmentLength !== 2 ||
            res.charCodeAt(res.length - 1) !== 46 ||
            res.charCodeAt(res.length - 2) !== 46) {
          if (res.length > 2) {
            const lastSlashIndex = res.lastIndexOf('\\');
            if (lastSlashIndex !== -1) {
              res = res.slice(0, lastSlashIndex);
              lastSegmentLength = res.length - 1 - res.lastIndexOf('\\');
              lastSlash = i;
              dots = 0;
              continue;
            }
          } else if (res.length === 2 || res.length === 1) {
            res = '';
            lastSegmentLength = 0;
            lastSlash = i;
            dots = 0;
            continue;
          }
        }
        if (allowAboveRoot) {
          if (res.length > 0) res += '\\..';
          else res = '..';
          lastSegmentLength = 2;
        }
      } else {
        if (res.length > 0) {
          if (lastSlash !== -1) res += `${allowSeparators ? String.fromCodePoint(code) : '\\'}${path.slice(lastSlash + 1, i)}`;
          else res = path.slice(lastSlash + 1, i);
        } else {
          res = path.slice(lastSlash + 1, i);
        }
        lastSegmentLength = i - lastSlash - 1;
      }
      lastSlash = i;
      dots = 0;
    } else if (code === 46 && dots !== -1) {
      ++dots;
    } else {
      dots = -1;
    }
  }
  return res;
}

function _formatWin32DevicePath(path) {
  const resolvedDevice = path.slice(0, 3);
  const resolvedTail = _normalizeString(path.slice(3), true);
  const resolvedPath = `${resolvedDevice}${resolvedTail}`;
  return resolvedPath;
}

function win32Resolve(...args) {
  let resolvedPath = '';
  let resolvedAbsolute = false;
  let resolvedVolume = false;
  for (let i = args.length - 1; i >= -1 && !(resolvedAbsolute && resolvedVolume); i--) {
    let path;
    if (i >= 0) {
      path = args[i];
      if (path.length === 0) continue;
    } else {
      path = process.cwd();
    }
    const firstChar = path.charCodeAt(0);
    if (win32IsPathSeparator(firstChar)) {
      if (path.length >= 2 && win32IsPathSeparator(path.charCodeAt(1))) {
        // UNC \\server\share
        const len = path.length;
        let pos = 2;
        while (pos < len && win32IsPathSeparator(path.charCodeAt(pos))) ++pos;
        let endpoint = pos;
        while (endpoint < len && !win32IsPathSeparator(path.charCodeAt(endpoint))) ++endpoint;
        const resolvedDevice = path.slice(0, endpoint);
        if (resolvedDevice.length === 2) {
          resolvedVolume = true;
        }
        resolvedAbsolute = true;
      }
    }
    resolvedPath = `${path}\\${resolvedPath}`;
    const code = path.charCodeAt(0);
    if (_isWindowsDeviceRoot(code)) {
      const second = path.charCodeAt(1);
      if (second === 0x3A /* : */) {
        resolvedVolume = true;
      }
    }
  }
  resolvedPath = _normalizeWin32String(resolvedPath, !resolvedAbsolute, true);
  return resolvedPath;
}

function win32Normalize(path) {
  _assertPath(path);
  if (path.length === 0) return '.';
  const isUNCDevicePath = _isUNCDevicePath(path);
  const isAbsolute = win32IsPathSeparator(path.charCodeAt(0)) ||
    _isWindowsDeviceRoot(path.charCodeAt(0)) && path.charCodeAt(1) === 0x3A;
  const trailingSeparator = win32IsPathSeparator(path.charCodeAt(path.length - 1));
  const isExtendedLengthPath = path.startsWith('\\\\?\\');

  if (isExtendedLengthPath) {
    return path;
  }
  if (isUNCDevicePath) {
    return _formatWin32DevicePath(path);
  }
  path = _normalizeWin32String(path, !isAbsolute, true);
  if (path.length === 0) {
    return isAbsolute ? path : '.';
  }
  if (trailingSeparator) path += '\\';
  return path;
}

function win32IsAbsolute(path) {
  _assertPath(path);
  const len = path.length;
  if (len === 0) return false;
  const code = path.charCodeAt(0);
  if (win32IsPathSeparator(code)) {
    if (len === 1) return false;
    return win32IsPathSeparator(path.charCodeAt(1));
  }
  return _isWindowsDeviceRoot(code) && len > 2 && path.charCodeAt(1) === 0x3A &&
    win32IsPathSeparator(path.charCodeAt(2));
}

function win32Join(...args) {
  let path = '';
  for (let i = 0; i < args.length; ++i) {
    const segment = args[i];
    _assertPath(segment);
    if (segment.length > 0) {
      if (path.length === 0) path = segment;
      else path += `\\${segment}`;
    }
  }
  if (path.length === 0) return '.';
  return win32Normalize(path);
}

function win32Dirname(path) {
  _assertPath(path);
  if (path.length === 0) return '.';
  let code = path.charCodeAt(0);
  const hasDeviceRoot = _isWindowsDeviceRoot(code) && path.charCodeAt(1) === 0x3A;
  const hasUNC = win32IsPathSeparator(code);
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    code = path.charCodeAt(i);
    if (win32IsPathSeparator(code)) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) {
    return hasUNC || hasDeviceRoot ? path.slice(0, 3) : '.';
  }
  if (hasDeviceRoot && end === 2) {
    return win32IsPathSeparator(path.charCodeAt(3)) ? '\\\\' : path.slice(0, 3);
  }
  return path.slice(0, end);
}

function win32Basename(path, ext) {
  _assertPath(path);
  if (ext !== undefined) ext = `${ext}`;
  let start = 0;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 0; --i) {
    if (win32IsPathSeparator(path.charCodeAt(i))) {
      if (!matchedSlash) {
        start = i + 1;
        break;
      }
    } else if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
  }
  if (end === -1) return '';
  if (ext && end > start && path.endsWith(ext)) {
    end -= ext.length;
  }
  return path.slice(start, end);
}

function win32Extname(path) {
  _assertPath(path);
  let startDot = -1;
  let startPart = 0;
  let end = -1;
  let matchedSlash = true;
  let preDotState = 0;
  if (path.length >= 3 &&
      _isWindowsDeviceRoot(path.charCodeAt(0)) &&
      path.charCodeAt(1) === 0x3A) {
    startPart = 2;
  }
  for (let i = path.length - 1; i >= startPart; --i) {
    const code = path.charCodeAt(i);
    if (win32IsPathSeparator(code)) {
      if (!matchedSlash) {
        startPart = i + 1;
        break;
      }
      continue;
    }
    if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
    if (code === 46) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (startDot === -1 || end === -1 || preDotState === 0 ||
      (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
    return '';
  }
  return path.slice(startDot, end);
}

const win32 = {
  sep: '\\',
  delimiter: ';',
  resolve: win32Resolve,
  normalize: win32Normalize,
  isAbsolute: win32IsAbsolute,
  join: win32Join,
  relative(from, to) {
    _assertPath(from);
    _assertPath(to);
    from = win32Resolve(from);
    to = win32Resolve(to);
    from = from.replace(/\\/g, '/');
    to = to.replace(/\\/g, '/');
    return posixRelative(from, to);
  },
  toNamespacedPath: (p) => `\\\\?\\${p}`,
  dirname: win32Dirname,
  basename: win32Basename,
  extname: win32Extname,
  format(pathObject) {
    if (pathObject === null || typeof pathObject !== 'object') {
      throw new ERR_INVALID_ARG_TYPE('pathObject', ['Object'], pathObject);
    }
    const dir = pathObject.dir || pathObject.root;
    const base = pathObject.base ||
      `${pathObject.name || ''}${pathObject.ext || ''}`;
    if (!dir) return base;
    return dir === pathObject.root ? `${dir}${base}` : `${dir}\\${base}`;
  },
  parse(path) {
    _assertPath(path);
    const dir = win32Dirname(path);
    const base = win32Basename(path);
    const ext = win32Extname(path);
    let name = base;
    if (ext.length > 0 && base.endsWith(ext)) {
      name = base.slice(0, base.length - ext.length);
    }
    return { root: path.slice(0, 3), dir, base, ext, name };
  },
};

const path = process.platform === 'win32' ? win32 : posix;
path.posix = posix;
path.win32 = win32;

module.exports = path;
