'use strict';

const { validateObject, validateString } = require('internal/validators');
const { codes: { ERR_INVALID_ARG_TYPE } } = require('internal/errors');

const CHAR_UPPERCASE_A = 65;
const CHAR_UPPERCASE_Z = 90;
const CHAR_LOWERCASE_A = 97;
const CHAR_LOWERCASE_Z = 122;
const CHAR_DOT = 46;
const CHAR_FORWARD_SLASH = 47;
const CHAR_BACKWARD_SLASH = 92;
const CHAR_COLON = 58;
const CHAR_QUESTION_MARK = 63;

function isPosixPathSeparator(code) {
  return code === CHAR_FORWARD_SLASH;
}

function isPathSeparator(code) {
  return code === CHAR_FORWARD_SLASH || code === CHAR_BACKWARD_SLASH;
}

function isWindowsDeviceRoot(code) {
  return (code >= CHAR_UPPERCASE_A && code <= CHAR_UPPERCASE_Z) ||
         (code >= CHAR_LOWERCASE_A && code <= CHAR_LOWERCASE_Z);
}

function normalizeString(path, allowAboveRoot, separator, isSep) {
  let res = '';
  let lastSegmentLength = 0;
  let lastSlash = -1;
  let dots = 0;
  let code = 0;
  let colonAnchored = false;
  for (let i = 0; i <= path.length; ++i) {
    if (i < path.length) {
      code = path.charCodeAt(i);
    } else if (isSep(code)) {
      break;
    } else {
      code = CHAR_FORWARD_SLASH;
    }

    if (isSep(code)) {
      if (lastSlash === i - 1 || dots === 1) {
        // NOOP
      } else if (dots === 2) {
        if (res.length < 2 || lastSegmentLength !== 2 ||
            res.charCodeAt(res.length - 1) !== CHAR_DOT ||
            res.charCodeAt(res.length - 2) !== CHAR_DOT) {
          if (res.length > 2) {
            const lastSlashIndex = res.lastIndexOf(separator);
            const lastSeg = lastSlashIndex === -1 ? res : res.slice(lastSlashIndex + 1);
            if (separator === '\\' && lastSeg.indexOf(':') > 1) {
              colonAnchored = true;
              res += `${separator}..`;
              lastSegmentLength = 2;
              lastSlash = i;
              dots = 0;
              continue;
            }
            if (lastSlashIndex === -1) {
              res = '';
              lastSegmentLength = 0;
            } else {
              res = res.slice(0, lastSlashIndex);
              lastSegmentLength = res.length - 1 - res.lastIndexOf(separator);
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
        if (allowAboveRoot || colonAnchored) {
          res += res.length > 0 ? `${separator}..` : '..';
          lastSegmentLength = 2;
        }
      } else {
        if (res.length > 0) res += `${separator}${path.slice(lastSlash + 1, i)}`;
        else res = path.slice(lastSlash + 1, i);
        lastSegmentLength = i - lastSlash - 1;
      }
      lastSlash = i;
      dots = 0;
    } else if (code === CHAR_DOT && dots !== -1) {
      ++dots;
    } else {
      dots = -1;
    }
  }
  return res;
}

function _format(sep, pathObject) {
  validateObject(pathObject, 'pathObject');
  const dir = pathObject.dir || pathObject.root;
  const rawExt = pathObject.ext || '';
  const ext = rawExt && !rawExt.startsWith('.') ? `.${rawExt}` : rawExt;
  const base = pathObject.base || `${pathObject.name || ''}${ext}`;
  if (!dir) return base;
  return dir === pathObject.root ? `${dir}${base}` : `${dir}${sep}${base}`;
}

function _basenameCore(path, startLimit, suffix, isSep) {
  let start = startLimit;
  let end = -1;
  let matchedSlash = true;
  let sawSep = false;
  for (let i = path.length - 1; i >= startLimit; --i) {
    if (isSep(path.charCodeAt(i))) {
      if (!matchedSlash) {
        start = i + 1;
        sawSep = true;
        break;
      }
    } else if (end === -1) {
      matchedSlash = false;
      end = i + 1;
    }
  }
  if (end === -1) return '';
  if (suffix !== undefined && suffix.length > 0 && end - start >= suffix.length) {
    let match = true;
    for (let j = 0; j < suffix.length; j++) {
      if (path.charCodeAt(end - suffix.length + j) !== suffix.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match && (!sawSep || end - start > suffix.length)) {
      end -= suffix.length;
    }
  }
  return path.slice(start, end);
}

function _extnameCore(path, startLimit, isSep) {
  let startDot = -1;
  let startPart = startLimit;
  let end = -1;
  let matchedSlash = true;
  let preDotState = 0;
  for (let i = path.length - 1; i >= startLimit; --i) {
    const code = path.charCodeAt(i);
    if (isSep(code)) {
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
    if (code === CHAR_DOT) {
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

// ---------------------------------------------------------------------------
// POSIX
// ---------------------------------------------------------------------------

function posixResolve(...args) {
  let resolvedPath = '';
  let resolvedAbsolute = false;
  for (let i = args.length - 1; i >= -1 && !resolvedAbsolute; i--) {
    const path = i >= 0 ? args[i] : process.cwd();
    validateString(path, `paths[${i}]`);
    if (path.length === 0) continue;
    resolvedPath = `${path}/${resolvedPath}`;
    resolvedAbsolute = path.charCodeAt(0) === CHAR_FORWARD_SLASH;
  }
  resolvedPath = normalizeString(resolvedPath, !resolvedAbsolute, '/', isPosixPathSeparator);
  if (resolvedAbsolute) return `/${resolvedPath}`;
  return resolvedPath.length > 0 ? resolvedPath : '.';
}

function posixNormalize(path) {
  validateString(path, 'path');
  if (path.length === 0) return '.';
  const isAbsolute = path.charCodeAt(0) === CHAR_FORWARD_SLASH;
  const trailingSeparator = path.charCodeAt(path.length - 1) === CHAR_FORWARD_SLASH;
  path = normalizeString(path, !isAbsolute, '/', isPosixPathSeparator);
  if (path.length === 0) {
    if (isAbsolute) return '/';
    return trailingSeparator ? './' : '.';
  }
  if (trailingSeparator) path += '/';
  return isAbsolute ? `/${path}` : path;
}

function posixIsAbsolute(path) {
  validateString(path, 'path');
  return path.length > 0 && path.charCodeAt(0) === CHAR_FORWARD_SLASH;
}

function posixJoin(...args) {
  if (args.length === 0) return '.';
  let joined;
  for (let i = 0; i < args.length; ++i) {
    const arg = args[i];
    validateString(arg, 'path');
    if (arg.length > 0) {
      if (joined === undefined) joined = arg;
      else joined += `/${arg}`;
    }
  }
  if (joined === undefined) return '.';
  return posixNormalize(joined);
}

function posixRelative(from, to) {
  validateString(from, 'from');
  validateString(to, 'to');
  if (from === to) return '';
  from = posixResolve(from);
  to = posixResolve(to);
  if (from === to) return '';
  const fromStart = 1;
  const fromEnd = from.length;
  const fromLen = fromEnd - fromStart;
  const toStart = 1;
  const toLen = to.length - toStart;
  const length = fromLen < toLen ? fromLen : toLen;
  let lastCommonSep = -1;
  let i = 0;
  for (; i < length; ++i) {
    const fromCode = from.charCodeAt(fromStart + i);
    if (fromCode !== to.charCodeAt(toStart + i)) break;
    else if (fromCode === CHAR_FORWARD_SLASH) lastCommonSep = i;
  }
  if (i === length) {
    if (toLen > length) {
      if (to.charCodeAt(toStart + i) === CHAR_FORWARD_SLASH) return to.slice(toStart + i + 1);
      if (i === 0) return to.slice(toStart + i);
    } else if (fromLen > length) {
      if (from.charCodeAt(fromStart + i) === CHAR_FORWARD_SLASH) lastCommonSep = i;
      else if (i === 0) lastCommonSep = 0;
    }
  }
  let out = '';
  for (i = fromStart + lastCommonSep + 1; i <= fromEnd; ++i) {
    if (i === fromEnd || from.charCodeAt(i) === CHAR_FORWARD_SLASH) {
      out += out.length === 0 ? '..' : '/..';
    }
  }
  return `${out}${to.slice(toStart + lastCommonSep)}`;
}

function posixDirname(path) {
  validateString(path, 'path');
  if (path.length === 0) return '.';
  const hasRoot = path.charCodeAt(0) === CHAR_FORWARD_SLASH;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    if (path.charCodeAt(i) === CHAR_FORWARD_SLASH) {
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

function posixBasename(path, suffix) {
  validateString(path, 'path');
  if (suffix !== undefined) validateString(suffix, 'ext');
  return _basenameCore(path, 0, suffix, isPosixPathSeparator);
}

function posixExtname(path) {
  validateString(path, 'path');
  return _extnameCore(path, 0, isPosixPathSeparator);
}

function posixParse(path) {
  validateString(path, 'path');
  const ret = { root: '', dir: '', base: '', ext: '', name: '' };
  if (path.length === 0) return ret;
  const isAbsolute = path.charCodeAt(0) === CHAR_FORWARD_SLASH;
  let start;
  if (isAbsolute) {
    ret.root = '/';
    start = 1;
  } else {
    start = 0;
  }
  let startDot = -1;
  let startPart = 0;
  let end = -1;
  let matchedSlash = true;
  let i = path.length - 1;
  let preDotState = 0;
  for (; i >= start; --i) {
    const code = path.charCodeAt(i);
    if (code === CHAR_FORWARD_SLASH) {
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
    if (code === CHAR_DOT) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (end !== -1) {
    const startSlice = startPart === 0 && isAbsolute ? 1 : startPart;
    if (startDot === -1 || preDotState === 0 ||
        (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
      ret.base = ret.name = path.slice(startSlice, end);
    } else {
      ret.name = path.slice(startSlice, startDot);
      ret.base = path.slice(startSlice, end);
      ret.ext = path.slice(startDot, end);
    }
  }
  if (startPart > 0) ret.dir = path.slice(0, startPart - 1);
  else if (isAbsolute) ret.dir = '/';
  return ret;
}

// ---------------------------------------------------------------------------
// Win32
// ---------------------------------------------------------------------------

function win32Resolve(...args) {
  let resolvedDevice = '';
  let resolvedTail = '';
  let resolvedAbsolute = false;

  for (let i = args.length - 1; i >= -1; i--) {
    let path;
    if (i >= 0) {
      path = args[i];
      validateString(path, `paths[${i}]`);
      if (path.length === 0) continue;
    } else if (!resolvedDevice) {
      path = process.cwd();
    } else {
      path = process.env[`=${resolvedDevice}`] || process.cwd();
      if (path === undefined ||
          (path.slice(0, 2).toLowerCase() !== resolvedDevice.toLowerCase() &&
          path.charCodeAt(2) === CHAR_BACKWARD_SLASH)) {
        path = `${resolvedDevice}\\`;
      }
    }

    const len = path.length;
    let rootEnd = 0;
    let device = '';
    let isAbsolute = false;
    const code = path.charCodeAt(0);

    if (len === 1) {
      if (isPathSeparator(code)) {
        rootEnd = 1;
        isAbsolute = true;
      }
    } else if (isPathSeparator(code)) {
      isAbsolute = true;
      if (isPathSeparator(path.charCodeAt(1))) {
        let j = 2;
        let last = j;
        while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
        if (j < len && j !== last) {
          const firstPart = path.slice(last, j);
          last = j;
          while (j < len && isPathSeparator(path.charCodeAt(j))) j++;
          if (j < len && j !== last) {
            last = j;
            while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
            if (j === len || j !== last) {
              if (firstPart !== '.' && firstPart !== '?') {
                device = `\\\\${firstPart}\\${path.slice(last, j)}`;
                rootEnd = j;
              } else {
                device = `\\\\${firstPart}`;
                rootEnd = 4;
              }
            }
          }
        }
      } else {
        rootEnd = 1;
      }
    } else if (isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON) {
      device = path.slice(0, 2);
      rootEnd = 2;
      if (len > 2 && isPathSeparator(path.charCodeAt(2))) {
        isAbsolute = true;
        rootEnd = 3;
      }
    }

    if (device.length > 0) {
      if (resolvedDevice.length > 0) {
        if (device.toLowerCase() !== resolvedDevice.toLowerCase()) continue;
      } else {
        resolvedDevice = device;
      }
    }

    if (resolvedAbsolute) {
      if (resolvedDevice.length > 0) break;
    } else {
      resolvedTail = `${path.slice(rootEnd)}\\${resolvedTail}`;
      resolvedAbsolute = isAbsolute;
      if (isAbsolute && resolvedDevice.length > 0) break;
    }
  }

  resolvedTail = normalizeString(resolvedTail, !resolvedAbsolute, '\\', isPathSeparator);
  return resolvedAbsolute ? `${resolvedDevice}\\${resolvedTail}` : (`${resolvedDevice}${resolvedTail}` || '.');
}

function win32Normalize(path) {
  validateString(path, 'path');
  const len = path.length;
  if (len === 0) return '.';
  let rootEnd = 0;
  let device;
  let isAbsolute = false;
  const code = path.charCodeAt(0);

  if (len === 1) return isPosixPathSeparator(code) ? '\\' : path;
  if (isPathSeparator(code)) {
    isAbsolute = true;
    if (isPathSeparator(path.charCodeAt(1))) {
      let j = 2;
      let last = j;
      while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
      if (j < len && j !== last) {
        const firstPart = path.slice(last, j);
        last = j;
        while (j < len && isPathSeparator(path.charCodeAt(j))) j++;
        if (firstPart === '.' || firstPart === '?') {
          device = `\\\\${firstPart}`;
          rootEnd = j < len ? 4 : len;
          if (j === len) return device;
        } else if (j < len && j !== last) {
          last = j;
          while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
          if (j === len) return `\\\\${firstPart}\\${path.slice(last)}\\`;
          if (j !== last) {
            device = `\\\\${firstPart}\\${path.slice(last, j)}`;
            rootEnd = j;
          }
        }
      }
      if (device === undefined) rootEnd = 1;
    } else {
      rootEnd = 1;
    }
  } else if (isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON) {
    device = path.slice(0, 2);
    rootEnd = 2;
    if (len > 2 && isPathSeparator(path.charCodeAt(2))) {
      isAbsolute = true;
      rootEnd = 3;
    }
  }

  let tail = rootEnd < len ? normalizeString(path.slice(rootEnd), !isAbsolute, '\\', isPathSeparator) : '';
  if (tail.length === 0 && !isAbsolute) tail = '.';
  if (tail.length > 0 && isPathSeparator(path.charCodeAt(len - 1))) tail += '\\';
  if (!isAbsolute && device === undefined &&
      ((tail.length >= 2 && isWindowsDeviceRoot(tail.charCodeAt(0)) && tail.charCodeAt(1) === CHAR_COLON) ||
       tail.startsWith('??\\'))) {
    tail = `.\\${tail}`;
  }
  if (device === undefined) return isAbsolute ? `\\${tail}` : tail;
  return isAbsolute ? `${device}\\${tail}` : `${device}${tail}`;
}

function win32IsAbsolute(path) {
  validateString(path, 'path');
  const len = path.length;
  if (len === 0) return false;
  const code = path.charCodeAt(0);
  return isPathSeparator(code) ||
         (len > 2 && isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON && isPathSeparator(path.charCodeAt(2)));
}

function win32Join(...args) {
  if (args.length === 0) return '.';
  let joined;
  let firstPart;
  for (let i = 0; i < args.length; ++i) {
    const arg = args[i];
    validateString(arg, 'path');
    if (arg.length > 0) {
      if (joined === undefined) joined = firstPart = arg;
      else joined += `\\${arg}`;
    }
  }
  if (joined === undefined) return '.';
  let needsReplace = true;
  let slashCount = 0;
  if (isPathSeparator(firstPart.charCodeAt(0))) {
    ++slashCount;
    const firstLen = firstPart.length;
    if (firstLen > 1 && isPathSeparator(firstPart.charCodeAt(1))) {
      ++slashCount;
      if (firstLen > 2) {
        if (isPathSeparator(firstPart.charCodeAt(2))) ++slashCount;
        else needsReplace = false;
      }
    }
  }
  if (needsReplace) {
    while (slashCount < joined.length && isPathSeparator(joined.charCodeAt(slashCount))) slashCount++;
    if (slashCount >= 2) joined = `\\${joined.slice(slashCount)}`;
  }
  return win32Normalize(joined);
}

function _win32PrefixLen(p) {
  if (p.startsWith('\\\\')) return 2;
  if (p.length >= 2 && p[1] === ':') {
    return p.length >= 3 && p[2] === '\\' ? 3 : 2;
  }
  if (p.startsWith('\\')) return 1;
  return 0;
}

function win32Relative(from, to) {
  validateString(from, 'from');
  validateString(to, 'to');
  if (from === to) return '';
  const fromOrig = win32Resolve(from);
  const toOrig = win32Resolve(to);
  if (fromOrig === toOrig) return '';
  const fpLen = _win32PrefixLen(fromOrig);
  const tpLen = _win32PrefixLen(toOrig);
  if (fromOrig.slice(0, fpLen).toLowerCase() !== toOrig.slice(0, tpLen).toLowerCase()) {
    return toOrig;
  }
  const fromTail = fromOrig.slice(fpLen);
  const toTail = toOrig.slice(tpLen);
  const fromSegs = fromTail ? fromTail.split('\\').filter(Boolean) : [];
  const toSegs = toTail ? toTail.split('\\').filter(Boolean) : [];
  let common = 0;
  const minLen = Math.min(fromSegs.length, toSegs.length);
  while (common < minLen && fromSegs[common].toLowerCase() === toSegs[common].toLowerCase()) {
    common++;
  }
  if (common === fromSegs.length && common === toSegs.length) return '';
  const parts = [];
  for (let i = common; i < fromSegs.length; i++) parts.push('..');
  for (let i = common; i < toSegs.length; i++) parts.push(toSegs[i]);
  return parts.join('\\');
}

function win32ToNamespacedPath(path) {
  if (typeof path !== 'string' || path.length === 0) return path;
  const resolvedPath = win32Resolve(path);
  if (resolvedPath.length <= 2) return path;
  if (resolvedPath.charCodeAt(0) === CHAR_BACKWARD_SLASH) {
    if (resolvedPath.charCodeAt(1) === CHAR_BACKWARD_SLASH) {
      const code = resolvedPath.charCodeAt(2);
      if (code !== CHAR_QUESTION_MARK && code !== CHAR_DOT) {
        return `\\\\?\\UNC\\${resolvedPath.slice(2)}`;
      }
      if (code === CHAR_QUESTION_MARK) return resolvedPath;
    }
  } else if (isWindowsDeviceRoot(resolvedPath.charCodeAt(0)) &&
             resolvedPath.charCodeAt(1) === CHAR_COLON &&
             resolvedPath.charCodeAt(2) === CHAR_BACKWARD_SLASH) {
    return `\\\\?\\${resolvedPath}`;
  }
  return path;
}

function win32Dirname(path) {
  validateString(path, 'path');
  const len = path.length;
  if (len === 0) return '.';
  let rootEnd = -1;
  let offset = 0;
  const code = path.charCodeAt(0);
  if (len === 1) return isPathSeparator(code) ? path : '.';
  if (isPathSeparator(code)) {
    rootEnd = offset = 1;
    if (isPathSeparator(path.charCodeAt(1))) {
      let j = 2;
      let last = j;
      while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
      if (j < len && j !== last) {
        last = j;
        while (j < len && isPathSeparator(path.charCodeAt(j))) j++;
        if (j < len && j !== last) {
          last = j;
          while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
          if (j === len) return path;
          if (j !== last) rootEnd = offset = j + 1;
        }
      }
    }
  } else if (isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON) {
    rootEnd = len > 2 && isPathSeparator(path.charCodeAt(2)) ? 3 : 2;
    offset = rootEnd;
  }
  let end = -1;
  let matchedSlash = true;
  for (let i = len - 1; i >= offset; --i) {
    if (isPathSeparator(path.charCodeAt(i))) {
      if (!matchedSlash) { end = i; break; }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) {
    if (rootEnd === -1) return '.';
    return path.slice(0, rootEnd);
  }
  return path.slice(0, end);
}

function win32Basename(path, suffix) {
  validateString(path, 'path');
  if (suffix !== undefined) validateString(suffix, 'ext');
  let start = 0;
  if (path.length >= 2 && isWindowsDeviceRoot(path.charCodeAt(0)) && path.charCodeAt(1) === CHAR_COLON) {
    start = 2;
  }
  return _basenameCore(path, start, suffix, isPathSeparator);
}

function win32Extname(path) {
  validateString(path, 'path');
  let start = 0;
  if (path.length >= 2 && isWindowsDeviceRoot(path.charCodeAt(0)) && path.charCodeAt(1) === CHAR_COLON) {
    start = 2;
  }
  return _extnameCore(path, start, isPathSeparator);
}

function win32Parse(path) {
  validateString(path, 'path');
  const ret = { root: '', dir: '', base: '', ext: '', name: '' };
  if (path.length === 0) return ret;
  const len = path.length;
  let rootEnd = 0;
  let code = path.charCodeAt(0);
  if (len === 1) {
    if (isPathSeparator(code)) {
      ret.root = ret.dir = path;
      return ret;
    }
    ret.base = ret.name = path;
    return ret;
  }
  if (isPathSeparator(code)) {
    rootEnd = 1;
    if (isPathSeparator(path.charCodeAt(1))) {
      let j = 2;
      let last = j;
      while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
      if (j < len && j !== last) {
        last = j;
        while (j < len && isPathSeparator(path.charCodeAt(j))) j++;
        if (j < len && j !== last) {
          last = j;
          while (j < len && !isPathSeparator(path.charCodeAt(j))) j++;
          if (j === len) rootEnd = j;
          else if (j !== last) rootEnd = j + 1;
        }
      }
    }
  } else if (isWindowsDeviceRoot(code) && path.charCodeAt(1) === CHAR_COLON) {
    if (len <= 2) {
      ret.root = ret.dir = path;
      return ret;
    }
    rootEnd = 2;
    if (isPathSeparator(path.charCodeAt(2))) {
      if (len === 3) {
        ret.root = ret.dir = path;
        return ret;
      }
      rootEnd = 3;
    }
  }
  if (rootEnd > 0) ret.root = path.slice(0, rootEnd);
  let startDot = -1;
  let startPart = rootEnd;
  let end = -1;
  let matchedSlash = true;
  let preDotState = 0;
  for (let i = len - 1; i >= rootEnd; --i) {
    code = path.charCodeAt(i);
    if (isPathSeparator(code)) {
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
    if (code === CHAR_DOT) {
      if (startDot === -1) startDot = i;
      else if (preDotState !== 1) preDotState = 1;
    } else if (startDot !== -1) {
      preDotState = -1;
    }
  }
  if (end !== -1) {
    if (startDot === -1 || preDotState === 0 ||
        (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
      ret.base = ret.name = path.slice(startPart, end);
    } else {
      ret.name = path.slice(startPart, startDot);
      ret.base = path.slice(startPart, end);
      ret.ext = path.slice(startDot, end);
    }
  }
  if (startPart > 0 && startPart !== rootEnd) ret.dir = path.slice(0, startPart - 1);
  else ret.dir = ret.root;
  return ret;
}

// ---------------------------------------------------------------------------
// matchesGlob
// ---------------------------------------------------------------------------

const globCaches = { posix: new Map(), win32: new Map() };

function compileGlobToRegex(pattern, isWin32) {
  const cache = isWin32 ? globCaches.win32 : globCaches.posix;
  const cached = cache.get(pattern);
  if (cached) return cached;

  const normPat = isWin32 ? pattern.replaceAll('\\', '/') : pattern;
  const sepClass = '[^/]';
  let re = '^';
  let i = 0;

  function readBrace(pos) {
    let depth = 1;
    let j = pos + 1;
    const alts = [];
    let cur = '';
    while (j < normPat.length && depth > 0) {
      const c = normPat[j];
      if (c === '{') { depth++; cur += c; }
      else if (c === '}') { depth--; if (depth === 0) break; cur += c; }
      else if (c === ',' && depth === 1) { alts.push(cur); cur = ''; }
      else cur += c;
      j++;
    }
    if (depth !== 0) return null;
    alts.push(cur);
    return { alts, nextIndex: j + 1 };
  }

  function convertSegment(pat) {
    let out = '';
    for (let k = 0; k < pat.length; k++) {
      const ch = pat[k];
      if (!isWin32 && ch === '\\' && k + 1 < pat.length) {
        out += pat[++k].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        continue;
      }
      if (ch === '*') {
        if (pat[k + 1] === '*') {
          while (pat[k + 1] === '*') k++;
          if (pat[k + 1] === '/') { k++; out += '(?:.*/)?'; }
          else out += '.*';
        } else {
          out += `${sepClass}*`;
        }
      } else if (ch === '?') {
        out += sepClass;
      } else if (ch === '[') {
        let end = k + 1;
        let body = '';
        if (end < pat.length && (pat[end] === '!' || pat[end] === '^')) {
          body += '^';
          end++;
        }
        let closed = false;
        while (end < pat.length) {
          if (pat[end] === ']' && (body !== '' && body !== '^')) { closed = true; break; }
          body += pat[end] === '\\' && isWin32 ? '\\\\' : pat[end];
          end++;
        }
        if (closed) {
          out += `[${body}]`;
          k = end;
        } else {
          out += '\\[';
        }
      } else if (ch === '!' && pat[k + 1] === '(') {
        const close = pat.indexOf(')', k + 2);
        if (close !== -1) {
          const inner = pat.slice(k + 2, close).split('|').map(convertSegment).join('|');
          out += `(?!${inner})${sepClass}*`;
          k = close;
          continue;
        }
        out += '!';
      } else if (ch === '{') {
        const saved = normPat;
        // Handle simple non-nested braces locally.
        const close = pat.indexOf('}', k + 1);
        if (close !== -1) {
          const inner = pat.slice(k + 1, close).split(',').map(convertSegment).join('|');
          out += `(?:${inner})`;
          k = close;
          void saved;
          continue;
        }
        out += '\\{';
      } else {
        out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }
    }
    return out;
  }

  void readBrace;
  // Support top-level negative segment prefix `!seg` in path glob tests if present,
  // plus standard segment-by-segment conversion.
  if (normPat.includes('/!')) {
    const segs = normPat.split('/');
    let neg = false;
    for (const s of segs) {
      if (s.startsWith('!') && s.length > 1 && !s.startsWith('!(')) { neg = true; break; }
    }
    if (neg) {
      const parts = segs.map((s) => {
        if (s === '**') return '.*';
        if (s.startsWith('!') && !s.startsWith('!(')) {
          return `(?!${convertSegment(s.slice(1))}(?:/|$))[^/]+`;
        }
        return convertSegment(s);
      });
      re += parts.join('/');
      i = normPat.length;
    }
  }
  if (i === 0) re += convertSegment(normPat);
  re += '$';
  const compiled = new RegExp(re);
  cache.set(pattern, compiled);
  return compiled;
}

function makeMatchesGlob(isWin32) {
  return function matchesGlob(path, pattern) {
    validateString(path, 'path');
    validateString(pattern, 'pattern');
    const target = isWin32 ? path.replaceAll('\\', '/') : path;
    return compileGlobToRegex(pattern, isWin32).test(target);
  };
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
  format: (obj) => _format('/', obj),
  parse: posixParse,
  matchesGlob: makeMatchesGlob(false),
  _makeLong: (p) => p,
};

const win32 = {
  sep: '\\',
  delimiter: ';',
  resolve: win32Resolve,
  normalize: win32Normalize,
  isAbsolute: win32IsAbsolute,
  join: win32Join,
  relative: win32Relative,
  toNamespacedPath: win32ToNamespacedPath,
  dirname: win32Dirname,
  basename: win32Basename,
  extname: win32Extname,
  format: (obj) => _format('\\', obj),
  parse: win32Parse,
  matchesGlob: makeMatchesGlob(true),
  _makeLong: win32ToNamespacedPath,
};

posix.posix = posix;
posix.win32 = win32;
win32.posix = posix;
win32.win32 = win32;

const isWindows = process.platform === 'win32';
module.exports = isWindows ? win32 : posix;
