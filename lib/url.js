// Copyright Joyent, Inc. and other Node contributors.
//
// Permission is hereby granted, free of charge, to any person obtaining a
// copy of this software and associated documentation files (the
// "Software"), to deal in the Software without restriction, including
// without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to permit
// persons to whom the Software is furnished to do so, subject to the
// following conditions:
//
// The above copyright notice and this permission notice shall be included
// in all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
// OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
// MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
// NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
// OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
// USE OR OTHER DEALINGS IN THE SOFTWARE.

'use strict';

// Cork url module — Node-compatible WHATWG URL + legacy url.parse/format.
//
// JSCOnly (Cork's engine) ships no native URL binding, so a JavaScript
// implementation of the WHATWG "basic URL parser" lives here. The legacy
// `Url` / `url.parse` / `url.format` / `url.resolve` surface is a faithful
// port of Node v24's lib/url.js (minus internal bindings: `toASCII` is
// provided by lib/punycode.js and the WHATWG format of a URL instance is
// implemented in JS on top of Cork's URL class).

const path = require('path');
const punycode = require('punycode');
const querystring = require('querystring');

const {
  ERR_CONSTRUCT_CALL_REQUIRED,
  ERR_INVALID_ARG_TYPE,
  ERR_INVALID_ARG_VALUE,
  ERR_INVALID_FILE_URL_HOST,
  ERR_INVALID_FILE_URL_PATH,
  ERR_INVALID_URL,
  ERR_INVALID_URL_PATTERN,
  ERR_INVALID_URL_SCHEME,
  ERR_MISSING_ARGS,
  ERR_OPERATION_FAILED,
} = require('internal/errors').codes;
const { validateString, validateObject } = require('internal/validators');
const { encodeStr, hexTable } = require('internal/querystring');

const {
  CHAR_SPACE,
  CHAR_TAB,
  CHAR_CARRIAGE_RETURN,
  CHAR_LINE_FEED,
  CHAR_NO_BREAK_SPACE,
  CHAR_ZERO_WIDTH_NOBREAK_SPACE,
  CHAR_HASH,
  CHAR_FORWARD_SLASH,
  CHAR_LEFT_SQUARE_BRACKET,
  CHAR_RIGHT_SQUARE_BRACKET,
  CHAR_LEFT_ANGLE_BRACKET,
  CHAR_RIGHT_ANGLE_BRACKET,
  CHAR_LEFT_CURLY_BRACKET,
  CHAR_RIGHT_CURLY_BRACKET,
  CHAR_QUESTION_MARK,
  CHAR_DOUBLE_QUOTE,
  CHAR_SINGLE_QUOTE,
  CHAR_PERCENT,
  CHAR_SEMICOLON,
  CHAR_BACKWARD_SLASH,
  CHAR_CIRCUMFLEX_ACCENT,
  CHAR_GRAVE_ACCENT,
  CHAR_VERTICAL_LINE,
  CHAR_AT,
  CHAR_COLON,
  CHAR_LOWERCASE_A,
  CHAR_LOWERCASE_Z,
} = require('internal/constants');

// ---------------------------------------------------------------------------
// UTF-8 helpers
// ---------------------------------------------------------------------------

function utf8Encode(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return out;
}

function utf8Decode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    const b1 = bytes[i];
    if (b1 < 0x80) {
      s += String.fromCharCode(b1);
    } else if (b1 >= 0xf0) {
      const cp =
        ((b1 & 0x07) << 18) |
        ((bytes[++i] & 0x3f) << 12) |
        ((bytes[++i] & 0x3f) << 6) |
        (bytes[++i] & 0x3f);
      cp -= 0x10000;
      s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else if (b1 >= 0xe0) {
      const cp =
        ((b1 & 0x0f) << 12) | ((bytes[++i] & 0x3f) << 6) | (bytes[++i] & 0x3f);
      s += String.fromCharCode(cp);
    } else {
      const cp = ((b1 & 0x1f) << 6) | (bytes[++i] & 0x3f);
      s += String.fromCharCode(cp);
    }
  }
  return s;
}

const HEX = /^[0-9a-fA-F]$/;
function isHex(c) {
  return HEX.test(c);
}

// Decode percent-encoded byte sequences in `str` (as UTF-8 text). Used by
// URLSearchParams' form-urlencoded parser; does not decode '+' here.
function percentDecode(str) {
  const bytes = utf8Encode(str);
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x25 && i + 2 < bytes.length && isHex(String.fromCharCode(bytes[i + 1])) &&
        isHex(String.fromCharCode(bytes[i + 2]))) {
      out.push(parseInt(String.fromCharCode(bytes[i + 1], bytes[i + 2]), 16));
      i += 2;
    } else {
      out.push(b);
    }
  }
  return utf8Decode(out);
}

// Percent-encode the code points of `str` that appear in `set`. Existing
// '%' signs are left alone (so already-encoded input is not double-encoded),
// matching the WHATWG spec's byte-level behaviour for valid URLs.
function percentEncode(str, set) {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    out += set.has(cp) ? encodeURIComponent(ch) : ch;
  }
  return out;
}

// application/x-www-form-urlencoded percent-encode (space -> '+').
const FORM_UNENCODED = /^[a-zA-Z0-9*\-._]$/;
function formUrlEncodeComponent(s) {
  let out = '';
  for (const ch of s) {
    if (FORM_UNENCODED.test(ch)) out += ch;
    else if (ch === ' ') out += '+';
    else out += encodeURIComponent(ch).replace(/[!'()~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  }
  return out;
}

// application/x-www-form-urlencoded percent-decode ('+' -> ' ').
function formUrlDecodeComponent(s) {
  return percentDecode(s.replace(/\+/g, ' '));
}

// ---------------------------------------------------------------------------
// Percent-encode sets (WHATWG URL spec, code points)
// ---------------------------------------------------------------------------

const USERINFO_ENCODE_SET = new Set(
  [...' ":<>?`{}/\\[]@^|'].map((c) => c.codePointAt(0))
);
const COMPONENT_ENCODE_SET = new Set(
  [...' ":<>?`{}/\\[]@^#%\\'].map((c) => c.codePointAt(0))
);
const PATH_ENCODE_SET = new Set([...COMPONENT_ENCODE_SET, 0x3f]);
const FRAGMENT_ENCODE_SET = new Set([0x20, 0x22, 0x3c, 0x3e, 0x60, 0x7b, 0x7d]);
const SPECIAL_QUERY_ENCODE_SET = new Set([0x20, 0x22, 0x23, 0x3c, 0x3e, 0x27]);
const QUERY_ENCODE_SET = new Set([0x20, 0x22, 0x23, 0x3c, 0x3e]);

// ---------------------------------------------------------------------------
// WHATWG URL implementation
// ---------------------------------------------------------------------------

const SPECIAL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:', 'file:']);
const DEFAULT_PORTS = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21' };
const OPAQUE_ORIGIN_SCHEMES = new Set(['file:', 'about:', 'data:', 'blob:']);
const ASCII_LOWER = /[A-Z]/;

function isASCIISpace(ch) {
  const c = ch.charCodeAt(0);
  return c === 0x20 || (c >= 0x09 && c <= 0x0d);
}

// Strip leading/trailing C0-control-or-space per WHATWG URL spec.
function trimControl(str) {
  let start = 0;
  let end = str.length;
  while (start < end && isASCIISpace(str[start])) start++;
  while (end > start && isASCIISpace(str[end - 1])) end--;
  // Drop tab/LF/CR anywhere.
  let out = '';
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c === 0x09 || c === 0x0a || c === 0x0d) continue;
    out += str[i];
  }
  return out;
}

// Split authority (userinfo@host:port) off the front of `rest`.
function extractAuthority(rest, isSpecial) {
  // rest begins with '//'
  let s = rest.slice(2);
  // authority ends at the first '/', '?', '#' (and '\\' for special schemes).
  let end = s.length;
  let inBrackets = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '[') inBrackets = true;
    else if (c === ']') inBrackets = false;
    else if (!inBrackets && (c === '/' || c === '?' || c === '#' || (isSpecial && c === '\\'))) {
      end = i;
      break;
    }
  }
  let tail = s.slice(end);
  if (isSpecial && tail.startsWith('\\')) {
    tail = '/' + tail.slice(1);
  }
  return { authority: s.slice(0, end), rest: tail };
}

// Split '?query' and '#fragment' off the front of `rest`, returning the path.
function splitQueryFragment(rest) {
  let query = null;
  let fragment = null;
  let path = rest;
  const h = path.indexOf('#');
  if (h !== -1) {
    fragment = path.slice(h + 1);
    path = path.slice(0, h);
  }
  const q = path.indexOf('?');
  if (q !== -1) {
    query = path.slice(q + 1);
    path = path.slice(0, q);
  }
  return { path, query, fragment };
}

function removeDotSegments(path) {
  let inBuf = path;
  let out = '';
  while (inBuf.length > 0) {
    if (inBuf.startsWith('../')) {
      inBuf = inBuf.slice(3);
      continue;
    }
    if (inBuf.startsWith('./')) {
      inBuf = inBuf.slice(2);
      continue;
    }
    if (inBuf.startsWith('/./')) {
      inBuf = '/' + inBuf.slice(3);
      continue;
    }
    if (inBuf === '/.') {
      inBuf = '/';
      continue;
    }
    if (inBuf.startsWith('/../')) {
      inBuf = '/' + inBuf.slice(4);
      const ls = out.lastIndexOf('/');
      out = ls < 0 ? '' : out.slice(0, ls);
      continue;
    }
    if (inBuf === '/..') {
      inBuf = '/';
      const ls = out.lastIndexOf('/');
      out = ls < 0 ? '' : out.slice(0, ls);
      continue;
    }
    if (inBuf === '.' || inBuf === '..') {
      inBuf = '';
      continue;
    }
    const start = inBuf.charCodeAt(0) === 0x2f ? 1 : 0;
    const next = inBuf.indexOf('/', start);
    if (next === -1) {
      out += inBuf;
      inBuf = '';
    } else {
      out += inBuf.slice(0, next);
      inBuf = inBuf.slice(next);
    }
  }
  return out;
}

function parseIPv4Part(part) {
  if (part.length === 0) return null;
  let radix = 10;
  let digits = part;
  if (part.length >= 2 && part[0] === '0' && (part[1] === 'x' || part[1] === 'X')) {
    radix = 16;
    digits = part.slice(2);
    if (digits.length === 0) return 0;
    if (!/^[0-9a-fA-F]+$/.test(digits)) return null;
  } else if (part.length >= 2 && part[0] === '0') {
    radix = 8;
    digits = part.slice(1);
    if (!/^[0-7]+$/.test(digits)) return null;
  } else {
    if (!/^[0-9]+$/.test(digits)) return null;
  }
  const n = parseInt(digits, radix);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function parseIPv4Number(s) {
  if (s.length === 0) return null;
  const parts = s.split('.');
  if (parts[parts.length - 1] === '') {
    if (parts.length > 1) parts.pop();
    else return null;
  }
  if (parts.length > 4) return null;
  const numbers = [];
  for (const p of parts) {
    const n = parseIPv4Part(p);
    if (n === null) return null;
    numbers.push(n);
  }
  for (let i = 0; i < numbers.length - 1; i++) {
    if (numbers[i] > 255) return null;
  }
  const last = numbers[numbers.length - 1];
  if (last >= Math.pow(256, 5 - numbers.length)) return null;
  let ipv4 = last;
  for (let i = 0; i < numbers.length - 1; i++) {
    ipv4 += numbers[i] * Math.pow(256, 3 - i);
  }
  return `${(ipv4 >>> 24) & 255}.${(ipv4 >>> 16) & 255}.${(ipv4 >>> 8) & 255}.${ipv4 & 255}`;
}

function parseIPv6(raw) {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return null;
  const inner = raw.slice(1, -1);
  if (inner.length === 0) return null;
  const parts = inner.split('::');
  if (parts.length > 2) return null;

  const parseGroups = (seg) => {
    if (seg === '') return [];
    const tokens = seg.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = tok.split('.');
        if (octets.length !== 4) return null;
        const nums = [];
        for (const o of octets) {
          if (!/^(0|[1-9]\d*)$/.test(o)) return null;
          const n = Number(o);
          if (n > 255) return null;
          nums.push(n);
        }
        out.push((nums[0] << 8) | nums[1]);
        out.push((nums[2] << 8) | nums[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  let groups;
  if (parts.length === 2) {
    const left = parseGroups(parts[0]);
    const right = parseGroups(parts[1]);
    if (left === null || right === null) return null;
    if (left.length + right.length >= 8) return null;
    const zeros = new Array(8 - left.length - right.length).fill(0);
    groups = [...left, ...zeros, ...right];
  } else {
    groups = parseGroups(parts[0]);
    if (groups === null || groups.length !== 8) return null;
  }

  // RFC 5952 / WHATWG IPv6 serializer: compress longest run of >= 2 zeros.
  let bestStart = -1;
  let bestLen = 1;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  let out = '[';
  let ignoreZero = false;
  for (let i = 0; i < 8; i++) {
    if (ignoreZero && groups[i] === 0) continue;
    if (ignoreZero) ignoreZero = false;
    if (bestStart === i) {
      out += i === 0 ? '::' : ':';
      ignoreZero = true;
      continue;
    }
    out += groups[i].toString(16);
    if (i !== 7) out += ':';
  }
  return out + ']';
}

const FORBIDDEN_HOST_RE = /[\u0000\t\n\r #%/:<>?@[\\\]^|]/;

function parseHost(raw, isSpecial) {
  if (raw.startsWith('[')) return parseIPv6(raw);
  if (isSpecial) {
    // Remove tabs/LF/CR already done in trimControl; lowercase for the common
    // (ASCII) case. IDNA of non-ASCII domains is handled by punycode.toASCII
    // in the legacy parser; the WHATWG class keeps the lowercased host.
    let h = raw.toLowerCase();
    if (FORBIDDEN_HOST_RE.test(h)) return null;
    const ipv4 = parseIPv4Number(h);
    if (ipv4 !== null) return ipv4;
    // WHATWG URL §3.5: if domain ends in a number, IPv4 parsing failure is a host error.
    const labels = h.split('.');
    if (labels.length > 1 && labels[labels.length - 1] === '') labels.pop();
    const last = labels[labels.length - 1];
    if (last && (/^\d+$/.test(last) || /^0x[0-9a-f]*$/i.test(last))) return null;
    return h;
  }
  return percentDecode(raw);
}

function parsePortNumber(port) {
  if (!/^\d+$/.test(port)) return null;
  const n = Number(port);
  if (n > 65535) return -1;
  return n;
}

function parseURL(input, base) {
  const s = trimControl(input).replace(/[\t\r\n]/g, '');
  if (s.length === 0 && base == null) return null;

  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+\-.]*:/.exec(s);

  if (!schemeMatch) {
    if (base == null) return null;
    const b = parseURL(base, null);
    if (b === null) return null;
    return resolveRelative(b, s);
  }

  const scheme = schemeMatch[0].toLowerCase();
  let rest = s.slice(scheme.length);
  const isSpecial = SPECIAL_SCHEMES.has(scheme);

  // WHATWG URL spec: same-scheme special URL without '//' resolves relative to base
  // (e.g. new URL('file:.', 'file:///a/b/') -> 'file:///a/b/').
  if (isSpecial && base != null && !rest.startsWith('//') && !rest.startsWith('\\')) {
    const b = parseURL(base, null);
    if (b !== null && b.scheme === scheme) {
      if (scheme !== 'file:' || (!rest.startsWith('/') && !rest.startsWith('\\'))) {
        return resolveRelative(b, rest);
      }
    }
  }

  let authority = '';
  let hasAuthority = false;
  if (rest.startsWith('//')) {
    hasAuthority = true;
    const a = extractAuthority(rest, isSpecial);
    authority = a.authority;
    rest = a.rest;
  }

  const split = splitQueryFragment(rest);
  const path = isSpecial ? split.path.replace(/\\/g, '/') : split.path;
  const query = split.query;
  const fragment = split.fragment;

  // Split authority into userinfo / host / port.
  let username = '';
  let password = '';
  let host = '';
  let port = '';
  if (authority.length > 0) {
    const at = authority.lastIndexOf('@');
    let hostPort = authority;
    if (at !== -1) {
      const userinfo = authority.slice(0, at);
      hostPort = authority.slice(at + 1);
      const colon = userinfo.indexOf(':');
      if (colon === -1) {
        username = percentEncode(userinfo, USERINFO_ENCODE_SET);
      } else {
        username = percentEncode(userinfo.slice(0, colon), USERINFO_ENCODE_SET);
        password = percentEncode(userinfo.slice(colon + 1), USERINFO_ENCODE_SET);
      }
    }
    // host[:port], IPv6 in brackets.
    if (hostPort.startsWith('[')) {
      const rb = hostPort.indexOf(']');
      if (rb === -1) return null;
      host = hostPort.slice(0, rb + 1);
      const after = hostPort.slice(rb + 1);
      if (after.startsWith(':')) port = after.slice(1);
      else if (after.length > 0) return null;
    } else {
      const colon = hostPort.indexOf(':');
      if (colon === -1) {
        host = hostPort;
      } else {
        host = hostPort.slice(0, colon);
        port = hostPort.slice(colon + 1);
      }
    }
  }

  host = parseHost(host, isSpecial);
  if (host === null) return null;
  if (isSpecial && scheme !== 'file:' && hasAuthority && host.length === 0) return null;

  if (port.length > 0) {
    const n = parsePortNumber(port);
    if (n === -1) return null;
    if (n === null) {
      if (isSpecial) return null;
      port = '';
    } else {
      const def = DEFAULT_PORTS[scheme];
      port = def !== undefined && String(n) === def ? '' : String(n);
    }
  }

  let pathname = path;
  if (isSpecial) {
    pathname = '/' + removeDotSegments(pathname.startsWith('/') ? pathname.slice(1) : pathname);
  } else {
    pathname = removeDotSegments(pathname);
  }

  return {
    scheme,
    username,
    password,
    host,
    port,
    pathname,
    query,
    fragment,
    hasAuthority,
    isSpecial,
  };
}

// RFC 3986-style relative resolution against a parsed base URL.
function resolveRelative(base, ref) {
  if (ref.length === 0) {
    return { ...base, query: base.query, fragment: null };
  }
  if (ref.startsWith('//')) {
    return parseURL(base.scheme + ref, null);
  }
  if (ref[0] === '?') {
    const { path, query, fragment } = splitQueryFragment(ref.slice(1));
    return { ...base, query, fragment: fragment, pathname: base.pathname };
  }
  if (ref[0] === '#') {
    return { ...base, fragment: ref.slice(1) };
  }

  const { path, query, fragment } = splitQueryFragment(ref);
  let merged;
  if (path.startsWith('/')) {
    merged = path;
  } else if (base.pathname === '' && base.host !== '') {
    merged = '/' + path;
  } else {
    const lastSlash = base.pathname.lastIndexOf('/');
    merged =
      (lastSlash === -1 ? '/' : base.pathname.slice(0, lastSlash + 1)) + path;
  }
  return {
    ...base,
    pathname: removeDotSegments(merged),
    query,
    fragment,
  };
}

function serializeHost(parsed) {
  const p = parsed.port ? ':' + parsed.port : '';
  return parsed.host + p;
}

function buildHref(parsed) {
  let href = parsed.scheme;
  if (parsed.isSpecial || parsed.hasAuthority) {
    href += '//';
    if (parsed.username) {
      href += parsed.username;
      if (parsed.password) href += ':' + parsed.password;
      href += '@';
    }
    href += serializeHost(parsed);
  } else if (parsed.host) {
    href += parsed.host;
  }
  let path = parsed.pathname;
  if ((parsed.isSpecial || parsed.hasAuthority) && !path.startsWith('/')) {
    path = '/' + path;
  }
  href += path;
  if (parsed.query !== null) href += '?' + parsed.query;
  if (parsed.fragment !== null) href += '#' + parsed.fragment;
  return href;
}

class URL {
  // Node's WHATWG URL (native binding) exposes Symbol.toStringTag 'URL';
  // comparisons.js relies on it for cross-realm type detection.
  get [Symbol.toStringTag]() {
    return 'URL';
  }

  constructor(input, base) {
    const parsed = parseURL(String(input), base == null ? null : String(base));
    if (parsed === null) {
      throw new ERR_INVALID_URL(String(input));
    }
    // Non-enumerable internal slots, matching Node's internal-slot URL (its
    // data lives in C++ slots that a spread `{...url}` does not expose).
    Object.defineProperty(this, '_parsed', { value: parsed, writable: true });
    Object.defineProperty(this, '_searchParams', { value: null, writable: true });
  }

  // Static URL.parse (Node 19+): returns null on failure instead of throwing.
  static parse(input, base) {
    try {
      return new URL(input, base);
    } catch {
      return null;
    }
  }

  // Node's URL.createObjectURL / URL.revokeObjectURL stubs. The real object-URL
  // registry lives in the Blob implementation; here we only implement the
  // argument validation the upstream tests exercise.
  static createObjectURL(type) {
    if (type === undefined)
      throw new ERR_MISSING_ARGS('type');
    // No Blob support: a real implementation returns a blob: URL here.
    throw new ERR_INVALID_ARG_TYPE('type', ['Blob', 'File'], type);
  }

  static revokeObjectURL(url) {
    if (url === undefined)
      throw new ERR_MISSING_ARGS('url');
    // No-op: Cork has no object-URL registry to revoke from.
  }

  get href() {
    return buildHref(this._parsed);
  }
  set href(v) {
    const parsed = parseURL(String(v), null);
    if (parsed === null) throw new ERR_INVALID_URL(String(v));
    this._parsed = parsed;
    this._searchParams = null;
  }

  get origin() {
    const p = this._parsed;
    if (OPAQUE_ORIGIN_SCHEMES.has(p.scheme)) return 'null';
    return `${p.scheme}//${serializeHost(p)}`;
  }

  get protocol() {
    return this._parsed.scheme;
  }
  set protocol(v) {
    let s = String(v).toLowerCase();
    if (!s.endsWith(':')) s += ':';
    this._parsed.scheme = s;
  }

  get username() {
    return this._parsed.username;
  }
  set username(v) {
    this._parsed.username = percentEncode(String(v), USERINFO_ENCODE_SET);
  }

  get password() {
    return this._parsed.password;
  }
  set password(v) {
    this._parsed.password = percentEncode(String(v), USERINFO_ENCODE_SET);
  }

  get host() {
    return serializeHost(this._parsed);
  }
  set host(v) {
    const s = String(v);
    const colon = s.lastIndexOf(':');
    if (colon !== -1 && !s.startsWith('[')) {
      this._parsed.host = parseHost(s.slice(0, colon), this._parsed.isSpecial);
      this._parsed.port = s.slice(colon + 1);
    } else {
      this._parsed.host = parseHost(s, this._parsed.isSpecial);
      this._parsed.port = '';
    }
  }

  get hostname() {
    return this._parsed.host;
  }
  set hostname(v) {
    this._parsed.host = parseHost(String(v), this._parsed.isSpecial);
  }

  get port() {
    return this._parsed.port;
  }
  set port(v) {
    const s = String(v);
    if (s === '') {
      this._parsed.port = '';
      return;
    }
    const n = parsePortNumber(s);
    if (n === null || n === -1) return;
    const def = DEFAULT_PORTS[this._parsed.scheme];
    this._parsed.port = def !== undefined && String(n) === def ? '' : String(n);
  }

  get pathname() {
    return this._parsed.pathname;
  }
  set pathname(v) {
    this._parsed.pathname = String(v);
  }

  get search() {
    return this._parsed.query === null ? '' : '?' + this._parsed.query;
  }
  set search(v) {
    let s = String(v);
    if (s[0] === '?') s = s.slice(1);
    this._parsed.query = s.length === 0 ? null : s;
    this._searchParams = null;
  }

  get searchParams() {
    if (this._searchParams === null) {
      this._searchParams = new URLSearchParams(this._parsed.query || '');
      this._searchParams._owner = this;
    }
    return this._searchParams;
  }

  get hash() {
    return this._parsed.fragment === null ? '' : '#' + this._parsed.fragment;
  }
  set hash(v) {
    let s = String(v);
    if (s[0] === '#') s = s.slice(1);
    this._parsed.fragment = s.length === 0 ? null : s;
  }

  toJSON() {
    return this.href;
  }

  toString() {
    return this.href;
  }

  _syncSearch() {
    if (this._searchParams) {
      this._parsed.query =
        this._searchParams.size === 0 ? null : this._searchParams.toString();
    }
  }
}

// ---------------------------------------------------------------------------
// WHATWG URLSearchParams
// ---------------------------------------------------------------------------

class URLSearchParams {
  constructor(init) {
    this._pairs = [];
    this._owner = null;
    if (typeof init === 'string') {
      let qs = init;
      if (qs.startsWith('?')) qs = qs.slice(1);
      if (qs.length === 0) return;
      for (const part of qs.split('&')) {
        if (part.length === 0) continue;
        const eq = part.indexOf('=');
        const key = eq === -1 ? part : part.slice(0, eq);
        const value = eq === -1 ? '' : part.slice(eq + 1);
        this._pairs.push([formUrlDecodeComponent(key), formUrlDecodeComponent(value)]);
      }
    } else if (init != null) {
      if (typeof init[Symbol.iterator] === 'function') {
        for (const pair of init) {
          const arr = Array.from(pair);
          this._pairs.push([String(arr[0]), String(arr[1])]);
        }
      } else if (typeof init === 'object') {
        for (const key of Object.keys(init)) {
          this._pairs.push([String(key), String(init[key])]);
        }
      }
    }
  }

  _sync() {
    if (this._owner) this._owner._syncSearch();
  }

  append(name, value) {
    this._pairs.push([String(name), String(value)]);
    this._sync();
  }

  delete(name, value) {
    if (value === undefined) {
      this._pairs = this._pairs.filter((p) => p[0] !== String(name));
    } else {
      this._pairs = this._pairs.filter((p) => p[0] !== String(name) || p[1] !== String(value));
    }
    this._sync();
  }

  get(name) {
    for (const p of this._pairs) {
      if (p[0] === String(name)) return p[1];
    }
    return null;
  }

  getAll(name) {
    const key = String(name);
    return this._pairs.filter((p) => p[0] === key).map((p) => p[1]);
  }

  has(name, value) {
    const key = String(name);
    if (value === undefined) return this._pairs.some((p) => p[0] === key);
    return this._pairs.some((p) => p[0] === key && p[1] === String(value));
  }

  set(name, value) {
    const key = String(name);
    const val = String(value);
    let placed = false;
    this._pairs = this._pairs.reduce((acc, p) => {
      if (p[0] !== key) {
        acc.push(p);
        return acc;
      }
      if (!placed) {
        acc.push([key, val]);
        placed = true;
      }
      return acc;
    }, []);
    if (!placed) this._pairs.push([key, val]);
    this._sync();
  }

  sort() {
    this._pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    this._sync();
  }

  get size() {
    return this._pairs.length;
  }

  forEach(fn, thisArg) {
    for (const [key, value] of this._pairs) {
      fn.call(thisArg, value, key, this);
    }
  }

  *keys() {
    for (const p of this._pairs) yield p[0];
  }

  *values() {
    for (const p of this._pairs) yield p[1];
  }

  *entries() {
    for (const p of this._pairs) yield [p[0], p[1]];
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  toString() {
    return this._pairs
      .map(([k, v]) => `${formUrlEncodeComponent(k)}=${formUrlEncodeComponent(v)}`)
      .join('&');
  }
}

// ---------------------------------------------------------------------------
// Legacy url.parse / url.format / url.resolve (Node v24 lib/url.js)
// ---------------------------------------------------------------------------

// Original url.parse() API

function Url() {
  this.protocol = null;
  this.slashes = null;
  this.auth = null;
  this.host = null;
  this.port = null;
  this.hostname = null;
  this.hash = null;
  this.search = null;
  this.query = null;
  this.pathname = null;
  this.path = null;
  this.href = null;
}

// Reference: RFC 3986, RFC 1808, RFC 2396

// define these here so at least they only have to be
// compiled once on the first module load.
const protocolPattern = /^[a-z0-9.+-]+:/i;
const portPattern = /:[0-9]*$/;
const hostPattern = /^\/\/[^@/]+@[^@/]+/;

// Special case for a simple path URL
const simplePathPattern = /^(\/\/?(?!\/)[^?\s]*)(\?[^\s]*)?$/;

const hostnameMaxLen = 255;

const unsafeProtocol = new Set(['javascript:', 'vbscript:']);
const hostlessProtocol = new Set(['javascript:', 'data:']);
const slashedProtocol = new Set([
  'http:', 'https:', 'ftp:', 'gopher:', 'file:', 'ws:', 'wss:',
]);

let urlParseWarned = false;

function urlParse(url, parseQueryString, slashesDenoteHost) {
  if (!urlParseWarned && typeof process !== 'undefined' && process.emitWarning) {
    urlParseWarned = true;
    // Node suppresses this warning when url.parse() is called from inside
    // node_modules (isInsideNodeModules); Cork has no call-stack inspection,
    // so the warning is always emitted on the first call.
    process.emitWarning(
      '`url.parse()` behavior is not standardized and prone to ' +
      'errors that have security implications. Use the WHATWG URL API ' +
      'instead. CVEs are not issued for `url.parse()` vulnerabilities.',
      'DeprecationWarning',
      'DEP0169',
    );
  }

  if (url instanceof Url) return url;

  const urlObject = new Url();
  urlObject.parse(url, parseQueryString, slashesDenoteHost);
  return urlObject;
}

function isIpv6Hostname(hostname) {
  return (
    hostname.charCodeAt(0) === CHAR_LEFT_SQUARE_BRACKET &&
    hostname.charCodeAt(hostname.length - 1) === CHAR_RIGHT_SQUARE_BRACKET
  );
}

// This prevents some common spoofing bugs due to IDNA toASCII. For
// compatibility, the set of characters we use here is the *intersection* of
// "forbidden host code point" in the WHATWG URL Standard and the characters
// in the host parsing loop in Url.prototype.parse, with the following
// additions: ':' / '@' / '[' / ']'.
const forbiddenHostChars = /[\0\t\n\r #%/:<>?@[\\\]^|]/;
// For IPv6, permit '[', ']', and ':'.
const forbiddenHostCharsIpv6 = /[\0\t\n\r #%/<>?@\\^|]/;

Url.prototype.parse = function parse(url, parseQueryString, slashesDenoteHost) {
  validateString(url, 'url');

  // Copy chrome, IE, opera backslash-handling behavior.
  // Back slashes before the query string get converted to forward slashes
  // See: https://code.google.com/p/chromium/issues/detail?id=25916
  let hasHash = false;
  let hasAt = false;
  let start = -1;
  let end = -1;
  let rest = '';
  let lastPos = 0;
  for (let i = 0, inWs = false, split = false; i < url.length; ++i) {
    const code = url.charCodeAt(i);

    // Find first and last non-whitespace characters for trimming
    const isWs = code < 33 ||
                 code === CHAR_NO_BREAK_SPACE ||
                 code === CHAR_ZERO_WIDTH_NOBREAK_SPACE;
    if (start === -1) {
      if (isWs)
        continue;
      lastPos = start = i;
    } else if (inWs) {
      if (!isWs) {
        end = -1;
        inWs = false;
      }
    } else if (isWs) {
      end = i;
      inWs = true;
    }

    // Only convert backslashes while we haven't seen a split character
    if (!split) {
      switch (code) {
        case CHAR_AT:
          hasAt = true;
          break;
        case CHAR_HASH:
          hasHash = true;
        // Fall through
        case CHAR_QUESTION_MARK:
          split = true;
          break;
        case CHAR_BACKWARD_SLASH:
          if (i - lastPos > 0)
            rest += url.slice(lastPos, i);
          rest += '/';
          lastPos = i + 1;
          break;
      }
    } else if (!hasHash && code === CHAR_HASH) {
      hasHash = true;
    }
  }

  // Check if string was non-empty (including strings with only whitespace)
  if (start !== -1) {
    if (lastPos === start) {
      // We didn't convert any backslashes

      if (end === -1) {
        if (start === 0)
          rest = url;
        else
          rest = url.slice(start);
      } else {
        rest = url.slice(start, end);
      }
    } else if (end === -1 && lastPos < url.length) {
      // We converted some backslashes and have only part of the entire string
      rest += url.slice(lastPos);
    } else if (end !== -1 && lastPos < end) {
      // We converted some backslashes and have only part of the entire string
      rest += url.slice(lastPos, end);
    }
  }

  if (!slashesDenoteHost && !hasHash && !hasAt) {
    // Try fast path regexp
    const simplePath = simplePathPattern.exec(rest);
    if (simplePath) {
      this.path = rest;
      this.href = rest;
      this.pathname = simplePath[1];
      if (simplePath[2]) {
        this.search = simplePath[2];
        if (parseQueryString) {
          this.query = querystring.parse(this.search.slice(1));
        } else {
          this.query = this.search.slice(1);
        }
      } else if (parseQueryString) {
        this.search = null;
        this.query = { __proto__: null };
      }
      return this;
    }
  }

  let proto = protocolPattern.exec(rest);
  let lowerProto;
  if (proto) {
    proto = proto[0];
    lowerProto = proto.toLowerCase();
    this.protocol = lowerProto;
    rest = rest.slice(proto.length);
  }

  // Figure out if it's got a host
  // user@server is *always* interpreted as a hostname, and url
  // resolution will treat //foo/bar as host=foo,path=bar because that's
  // how the browser resolves relative URLs.
  let slashes;
  if (slashesDenoteHost || proto || hostPattern.test(rest)) {
    slashes = rest.charCodeAt(0) === CHAR_FORWARD_SLASH &&
              rest.charCodeAt(1) === CHAR_FORWARD_SLASH;
    if (slashes && !(proto && hostlessProtocol.has(lowerProto))) {
      rest = rest.slice(2);
      this.slashes = true;
    }
  }

  if (!hostlessProtocol.has(lowerProto) &&
      (slashes || (proto && !slashedProtocol.has(proto)))) {

    // there's a hostname.
    // the first instance of /, ?, ;, or # ends the host.
    //
    // If there is an @ in the hostname, then non-host chars *are* allowed
    // to the left of the last @ sign, unless some host-ending character
    // comes *before* the @-sign.
    // URLs are obnoxious.
    //
    // ex:
    // http://a@b@c/ => user:a@b host:c
    // http://a@b?@c => user:a host:b path:/?@c

    let hostEnd = -1;
    let atSign = -1;
    let nonHost = -1;
    for (let i = 0; i < rest.length; ++i) {
      switch (rest.charCodeAt(i)) {
        case CHAR_TAB:
        case CHAR_LINE_FEED:
        case CHAR_CARRIAGE_RETURN:
          // WHATWG URL removes tabs, newlines, and carriage returns.
          rest = rest.slice(0, i) + rest.slice(i + 1);
          i -= 1;
          break;
        case CHAR_SPACE:
        case CHAR_DOUBLE_QUOTE:
        case CHAR_PERCENT:
        case CHAR_SINGLE_QUOTE:
        case CHAR_SEMICOLON:
        case CHAR_LEFT_ANGLE_BRACKET:
        case CHAR_RIGHT_ANGLE_BRACKET:
        case CHAR_BACKWARD_SLASH:
        case CHAR_CIRCUMFLEX_ACCENT:
        case CHAR_GRAVE_ACCENT:
        case CHAR_LEFT_CURLY_BRACKET:
        case CHAR_VERTICAL_LINE:
        case CHAR_RIGHT_CURLY_BRACKET:
          // Characters that are never ever allowed in a hostname from RFC 2396
          if (nonHost === -1)
            nonHost = i;
          break;
        case CHAR_HASH:
        case CHAR_FORWARD_SLASH:
        case CHAR_QUESTION_MARK:
          // Find the first instance of any host-ending characters
          if (nonHost === -1)
            nonHost = i;
          hostEnd = i;
          break;
        case CHAR_AT:
          // At this point, either we have an explicit point where the
          // auth portion cannot go past, or the last @ char is the decider.
          atSign = i;
          nonHost = -1;
          break;
      }
      if (hostEnd !== -1)
        break;
    }
    start = 0;
    if (atSign !== -1) {
      this.auth = decodeURIComponent(rest.slice(0, atSign));
      start = atSign + 1;
    }
    if (nonHost === -1) {
      this.host = rest.slice(start);
      rest = '';
    } else {
      this.host = rest.slice(start, nonHost);
      rest = rest.slice(nonHost);
    }

    // pull out port.
    this.parseHost();

    // We've indicated that there is a hostname,
    // so even if it's empty, it has to be present.
    if (typeof this.hostname !== 'string')
      this.hostname = '';

    const hostname = this.hostname;

    // If hostname begins with [ and ends with ]
    // assume that it's an IPv6 address.
    const ipv6Hostname = isIpv6Hostname(hostname);

    // validate a little.
    if (!ipv6Hostname) {
      rest = getHostname(this, rest, hostname, url);
    }

    if (this.hostname.length > hostnameMaxLen) {
      this.hostname = '';
    } else {
      // Hostnames are always lower case.
      this.hostname = this.hostname.toLowerCase();
    }

    if (this.hostname !== '') {
      if (ipv6Hostname) {
        if (forbiddenHostCharsIpv6.test(this.hostname)) {
          throw new ERR_INVALID_URL(url);
        }
      } else {
        // IDNA Support: Returns a punycoded representation of "domain".
        // It only converts parts of the domain name that
        // have non-ASCII characters, i.e. it doesn't matter if
        // you call it with a domain that already is ASCII-only.
        this.hostname = punycode.toASCII(this.hostname);

        // Prevent two potential routes of hostname spoofing.
        // 1. If this.hostname is empty, it must have become empty due to
        //    toASCII since we checked this.hostname above.
        // 2. If any of forbiddenHostChars appears in this.hostname, it must
        //    have also gotten in due to toASCII.
        if (this.hostname === '' || forbiddenHostChars.test(this.hostname)) {
          throw new ERR_INVALID_URL(url);
        }
      }
    }

    const p = this.port ? ':' + this.port : '';
    const h = this.hostname || '';
    this.host = h + p;

    // strip [ and ] from the hostname
    // the host field still retains them, though
    if (ipv6Hostname) {
      this.hostname = this.hostname.slice(1, -1);
      if (rest[0] !== '/') {
        rest = '/' + rest;
      }
    }
  }

  // Now rest is set to the post-host stuff.
  // Chop off any delim chars.
  if (!unsafeProtocol.has(lowerProto)) {
    // First, make 100% sure that any "autoEscape" chars get
    // escaped, even if encodeURIComponent doesn't think they
    // need to be.
    rest = autoEscapeStr(rest);
  }

  let questionIdx = -1;
  let hashIdx = -1;
  for (let i = 0; i < rest.length; ++i) {
    const code = rest.charCodeAt(i);
    if (code === CHAR_HASH) {
      this.hash = rest.slice(i);
      hashIdx = i;
      break;
    } else if (code === CHAR_QUESTION_MARK && questionIdx === -1) {
      questionIdx = i;
    }
  }

  if (questionIdx !== -1) {
    if (hashIdx === -1) {
      this.search = rest.slice(questionIdx);
      this.query = rest.slice(questionIdx + 1);
    } else {
      this.search = rest.slice(questionIdx, hashIdx);
      this.query = rest.slice(questionIdx + 1, hashIdx);
    }
    if (parseQueryString) {
      this.query = querystring.parse(this.query);
    }
  } else if (parseQueryString) {
    // No query string, but parseQueryString still requested
    this.search = null;
    this.query = { __proto__: null };
  }

  const useQuestionIdx =
    questionIdx !== -1 && (hashIdx === -1 || questionIdx < hashIdx);
  const firstIdx = useQuestionIdx ? questionIdx : hashIdx;
  if (firstIdx === -1) {
    if (rest.length > 0)
      this.pathname = rest;
  } else if (firstIdx > 0) {
    this.pathname = rest.slice(0, firstIdx);
  }
  if (slashedProtocol.has(lowerProto) &&
      this.hostname && !this.pathname) {
    this.pathname = '/';
  }

  // To support http.request
  if (this.pathname || this.search) {
    const p = this.pathname || '';
    const s = this.search || '';
    this.path = p + s;
  }

  // Finally, reconstruct the href based on what has been validated.
  this.href = this.format();
  return this;
};

let warnInvalidPort = true;
function getHostname(self, rest, hostname, url) {
  for (let i = 0; i < hostname.length; ++i) {
    const code = hostname.charCodeAt(i);
    const isValid = (code !== CHAR_FORWARD_SLASH &&
                     code !== CHAR_BACKWARD_SLASH &&
                     code !== CHAR_HASH &&
                     code !== CHAR_QUESTION_MARK &&
                     code !== CHAR_COLON);

    if (!isValid) {
      // If leftover starts with :, then it represents an invalid port.
      // But url.parse() is lenient about it for now.
      // Issue a warning and continue.
      if (warnInvalidPort && typeof process !== 'undefined' && process.emitWarning &&
          code === CHAR_COLON) {
        const detail = `The URL ${url} is invalid. Future versions of Node.js will throw an error.`;
        process.emitWarning(detail, 'DeprecationWarning', 'DEP0170');
        warnInvalidPort = false;
      }
      self.hostname = hostname.slice(0, i);
      return `/${hostname.slice(i)}${rest}`;
    }
  }
  return rest;
}

// Escaped characters. Use empty strings to fill up unused entries.
// Using Array is faster than Object/Map
const escapedCodes = [
  /* 0 - 9 */ '', '', '', '', '', '', '', '', '', '%09',
  /* 10 - 19 */ '%0A', '', '', '%0D', '', '', '', '', '', '',
  /* 20 - 29 */ '', '', '', '', '', '', '', '', '', '',
  /* 30 - 39 */ '', '', '%20', '', '%22', '', '', '', '', '%27',
  /* 40 - 49 */ '', '', '', '', '', '', '', '', '', '',
  /* 50 - 59 */ '', '', '', '', '', '', '', '', '', '',
  /* 60 - 69 */ '%3C', '', '%3E', '', '', '', '', '', '', '',
  /* 70 - 79 */ '', '', '', '', '', '', '', '', '', '',
  /* 80 - 89 */ '', '', '', '', '', '', '', '', '', '',
  /* 90 - 99 */ '', '', '%5C', '', '%5E', '', '%60', '', '', '',
  /* 100 - 109 */ '', '', '', '', '', '', '', '', '', '',
  /* 110 - 119 */ '', '', '', '', '', '', '', '', '', '',
  /* 120 - 125 */ '', '', '', '%7B', '%7C', '%7D',
];

// Automatically escape all delimiters and unwise characters from RFC 2396.
// Also escape single quotes in case of an XSS attack.
// Return the escaped string.
function autoEscapeStr(rest) {
  let escaped = '';
  let lastEscapedPos = 0;
  for (let i = 0; i < rest.length; ++i) {
    // `escaped` contains substring up to the last escaped character.
    const escapedChar = escapedCodes[rest.charCodeAt(i)];
    if (escapedChar) {
      // Concat if there are ordinary characters in the middle.
      if (i > lastEscapedPos)
        escaped += rest.slice(lastEscapedPos, i);
      escaped += escapedChar;
      lastEscapedPos = i + 1;
    }
  }
  if (lastEscapedPos === 0)  // Nothing has been escaped.
    return rest;

  // There are ordinary characters at the end.
  if (lastEscapedPos < rest.length)
    escaped += rest.slice(lastEscapedPos);

  return escaped;
}

// These characters do not need escaping:
// ! - . _ ~
// ' ( ) * :
// digits
// alpha (uppercase)
// alpha (lowercase)
const noEscapeAuth = new Int8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // 0x00 - 0x0F
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // 0x10 - 0x1F
  0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1, 0, // 0x20 - 0x2F
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, // 0x30 - 0x3F
  0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, // 0x40 - 0x4F
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 1, // 0x50 - 0x5F
  0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, // 0x60 - 0x6F
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, // 0x70 - 0x7F
]);

Url.prototype.format = function format() {
  let auth = this.auth || '';
  if (auth) {
    auth = encodeStr(auth, noEscapeAuth, hexTable);
    auth += '@';
  }

  let protocol = this.protocol || '';
  if (protocol && protocol.charCodeAt(protocol.length - 1) !== 58 /* : */) {
    protocol += ':';
  }

  let pathname = this.pathname || '';
  let hash = this.hash || '';
  let host = '';
  let query = '';

  if (this.host) {
    host = auth + this.host;
  } else if (this.hostname) {
    host = auth + (
      this.hostname.indexOf(':') !== -1 && !isIpv6Hostname(this.hostname) ?
        '[' + this.hostname + ']' :
        this.hostname
    );
    if (this.port) {
      host += ':' + this.port;
    }
  }

  if (this.query !== null && typeof this.query === 'object') {
    query = querystring.stringify(this.query);
  }
  let search = this.search || (query && ('?' + query)) || '';

  if (pathname.includes('#') || pathname.includes('?')) {
    let newPathname = '';
    let lastPos = 0;
    const len = pathname.length;
    for (let i = 0; i < len; i++) {
      const code = pathname.charCodeAt(i);
      if (code === CHAR_HASH || code === CHAR_QUESTION_MARK) {
        if (i > lastPos) {
          newPathname += pathname.slice(lastPos, i);
        }
        newPathname += (code === CHAR_HASH ? '%23' : '%3F');
        lastPos = i + 1;
      }
    }
    if (lastPos < len) {
      newPathname += pathname.slice(lastPos);
    }
    pathname = newPathname;
  }

  // Only the slashedProtocols get the //.  Not mailto:, xmpp:, etc.
  // unless they had them to begin with.
  if (this.slashes || slashedProtocol.has(protocol)) {
    if (this.slashes || host) {
      if (pathname && pathname.charCodeAt(0) !== CHAR_FORWARD_SLASH)
        pathname = '/' + pathname;
      host = '//' + host;
    } else if (protocol.length >= 4 &&
               protocol.charCodeAt(0) === 102/* f */ &&
               protocol.charCodeAt(1) === 105/* i */ &&
               protocol.charCodeAt(2) === 108/* l */ &&
               protocol.charCodeAt(3) === 101/* e */) {
      host = '//';
    }
  }

  // Escape '#' in search.
  if (search.includes('#')) {
    search = search.replaceAll('#', '%23');
  }

  if (hash && hash.charCodeAt(0) !== CHAR_HASH) {
    hash = '#' + hash;
  }
  if (search && search.charCodeAt(0) !== CHAR_QUESTION_MARK) {
    search = '?' + search;
  }

  return protocol + host + pathname + search + hash;
};

// Format a parsed object into a url string
function urlFormat(urlObject, options) {
  // Ensure it's an object, and not a string url.
  // If it's an object, this is a no-op.
  // this way, you can call urlParse() on strings
  // to clean up potentially wonky urls.
  if (typeof urlObject === 'string') {
    urlObject = urlParse(urlObject);
  } else if (typeof urlObject !== 'object' || urlObject === null) {
    throw new ERR_INVALID_ARG_TYPE('urlObject',
                                   ['Object', 'string'], urlObject);
  } else if (isURL(urlObject)) {
    // Node delegates WHATWG-format to the native ada binding; Cork formats
    // the URL component model directly, honoring the options flags.
    let fragment = true;
    let unicode = false;
    let search = true;
    let auth = true;

    if (options) {
      validateObject(options, 'options');

      if (options.fragment != null) {
        fragment = Boolean(options.fragment);
      }

      if (options.unicode != null) {
        unicode = Boolean(options.unicode);
      }

      if (options.search != null) {
        search = Boolean(options.search);
      }

      if (options.auth != null) {
        auth = Boolean(options.auth);
      }
    }

    return formatWhatwgURL(urlObject, { fragment, unicode, search, auth });
  }

  return Url.prototype.format.call(urlObject);
}

// Serialize a Cork WHATWG URL with the url.format(options) flags applied.
function formatWhatwgURL(urlObject, options) {
  const parsed = urlObject._parsed;
  let href = parsed.scheme;
  const hasAuthority = parsed.isSpecial || parsed.hasAuthority;
  if (hasAuthority) {
    href += '//';
    if (options.auth && parsed.username) {
      href += parsed.username;
      if (parsed.password) href += ':' + parsed.password;
      href += '@';
    }
    href += options.unicode ? punycode.toUnicode(parsed.host) : parsed.host;
    href += parsed.port ? ':' + parsed.port : '';
  }
  let pathname = parsed.pathname;
  if (hasAuthority && pathname && !pathname.startsWith('/'))
    pathname = '/' + pathname;
  href += pathname;
  if (options.search && parsed.query !== null) href += '?' + parsed.query;
  if (options.fragment && parsed.fragment !== null) href += '#' + parsed.fragment;
  return href;
}

function urlResolve(source, relative) {
  return urlParse(source, false, true).resolve(relative);
}

Url.prototype.resolve = function resolve(relative) {
  return this.resolveObject(urlParse(relative, false, true)).format();
};

function urlResolveObject(source, relative) {
  if (!source) return relative;
  return urlParse(source, false, true).resolveObject(relative);
}

Url.prototype.resolveObject = function resolveObject(relative) {
  if (typeof relative === 'string') {
    const rel = new Url();
    rel.parse(relative, false, true);
    relative = rel;
  }

  const result = new Url();
  Object.assign(result, this);

  // Hash is always overridden, no matter what.
  // even href="" will remove it.
  result.hash = relative.hash;

  // If the relative url is empty, then there's nothing left to do here.
  if (relative.href === '') {
    result.href = result.format();
    return result;
  }

  // Hrefs like //foo/bar always cut to the protocol.
  if (relative.slashes && !relative.protocol) {
    // Take everything except the protocol from relative
    const relativeWithoutProtocol = Object.keys(relative).reduce((acc, key) => {
      if (key !== 'protocol') {
        acc[key] = relative[key];
      }
      return acc;
    }, {});
    Object.assign(result, relativeWithoutProtocol);

    // urlParse appends trailing / to urls like http://www.example.com
    if (slashedProtocol.has(result.protocol) &&
        result.hostname && !result.pathname) {
      result.path = result.pathname = '/';
    }

    result.href = result.format();
    return result;
  }

  if (relative.protocol && relative.protocol !== result.protocol) {
    // If it's a known url protocol, then changing
    // the protocol does weird things
    // first, if it's not file:, then we MUST have a host,
    // and if there was a path
    // to begin with, then we MUST have a path.
    // if it is file:, then the host is dropped,
    // because that's known to be hostless.
    // anything else is assumed to be absolute.
    if (!slashedProtocol.has(relative.protocol)) {
      Object.assign(result, relative);
      result.href = result.format();
      return result;
    }

    result.protocol = relative.protocol;
    if (!relative.host &&
        !/^file:?$/.test(relative.protocol) &&
        !hostlessProtocol.has(relative.protocol)) {
      const relPath = (relative.pathname || '').split('/');
      while (relPath.length && !(relative.host = relPath.shift()));
      relative.host = relative.host || '';
      relative.hostname = relative.hostname || '';
      if (relPath[0] !== '') relPath.unshift('');
      if (relPath.length < 2) relPath.unshift('');
      result.pathname = relPath.join('/');
    } else {
      result.pathname = relative.pathname;
    }
    result.search = relative.search;
    result.query = relative.query;
    result.host = relative.host || '';
    result.auth = relative.auth;
    result.hostname = relative.hostname || relative.host;
    result.port = relative.port;
    // To support http.request
    if (result.pathname || result.search) {
      const p = result.pathname || '';
      const s = result.search || '';
      result.path = p + s;
    }
    result.slashes = result.slashes || relative.slashes;
    result.href = result.format();
    return result;
  }

  const isSourceAbs = (result.pathname && result.pathname.charAt(0) === '/');
  const isRelAbs = (
    relative.host || (relative.pathname && relative.pathname.charAt(0) === '/')
  );
  let mustEndAbs = (isRelAbs || isSourceAbs ||
                    (result.host && relative.pathname));
  const removeAllDots = mustEndAbs;
  let srcPath = (result.pathname && result.pathname.split('/')) || [];
  const relPath = (relative.pathname && relative.pathname.split('/')) || [];
  const noLeadingSlashes = result.protocol &&
      !slashedProtocol.has(result.protocol);

  // If the url is a non-slashed url, then relative
  // links like ../.. should be able
  // to crawl up to the hostname, as well.  This is strange.
  // result.protocol has already been set by now.
  // Later on, put the first path part into the host field.
  if (noLeadingSlashes) {
    result.hostname = '';
    result.port = null;
    if (result.host) {
      if (srcPath[0] === '') srcPath[0] = result.host;
      else srcPath.unshift(result.host);
    }
    result.host = '';
    if (relative.protocol) {
      relative.hostname = null;
      relative.port = null;
      result.auth = null;
      if (relative.host) {
        if (relPath[0] === '') relPath[0] = relative.host;
        else relPath.unshift(relative.host);
      }
      relative.host = null;
    }
    mustEndAbs &&= (relPath[0] === '' || srcPath[0] === '');
  }

  if (isRelAbs) {
    // it's absolute.
    if (relative.host || relative.host === '') {
      if (result.host !== relative.host) result.auth = null;
      result.host = relative.host;
      result.port = relative.port;
    }
    if (relative.hostname || relative.hostname === '') {
      if (result.hostname !== relative.hostname) result.auth = null;
      result.hostname = relative.hostname;
    }
    result.search = relative.search;
    result.query = relative.query;
    srcPath = relPath;
    // Fall through to the dot-handling below.
  } else if (relPath.length) {
    // it's relative
    // throw away the existing file, and take the new path instead.
    srcPath = srcPath || [];
    srcPath.pop();
    srcPath = srcPath.concat(relPath);
    result.search = relative.search;
    result.query = relative.query;
  } else if (relative.search !== null && relative.search !== undefined) {
    // Just pull out the search.
    // like href='?foo'.
    // Put this after the other two cases because it simplifies the booleans
    if (noLeadingSlashes) {
      result.hostname = result.host = srcPath.shift();
      // Occasionally the auth can get stuck only in host.
      // This especially happens in cases like
      // url.resolveObject('mailto:local1@domain1', 'local2@domain2')
      const authInHost =
        result.host && result.host.indexOf('@') > 0 && result.host.split('@');
      if (authInHost) {
        result.auth = authInHost.shift();
        result.host = result.hostname = authInHost.shift();
      }
    }
    result.search = relative.search;
    result.query = relative.query;
    // To support http.request
    if (result.pathname !== null || result.search !== null) {
      result.path = (result.pathname ? result.pathname : '') +
                    (result.search ? result.search : '');
    }
    result.href = result.format();
    return result;
  }

  if (!srcPath.length) {
    // No path at all. All other things were already handled above.
    result.pathname = null;
    // To support http.request
    if (result.search) {
      result.path = '/' + result.search;
    } else {
      result.path = null;
    }
    result.href = result.format();
    return result;
  }

  // If a url ENDs in . or .., then it must get a trailing slash.
  // however, if it ends in anything else non-slashy,
  // then it must NOT get a trailing slash.
  let last = srcPath[srcPath.length - 1];
  const hasTrailingSlash = (
    ((result.host || relative.host || srcPath.length > 1) &&
    (last === '.' || last === '..')) || last === '');

  // Strip single dots, resolve double dots to parent dir
  // if the path tries to go above the root, `up` ends up > 0
  let up = 0;
  for (let i = srcPath.length - 1; i >= 0; i--) {
    last = srcPath[i];
    if (last === '.') {
      srcPath.splice(i, 1);
    } else if (last === '..') {
      srcPath.splice(i, 1);
      up++;
    } else if (up) {
      srcPath.splice(i, 1);
      up--;
    }
  }

  // If the path is allowed to go above the root, restore leading ..s
  if (!mustEndAbs && !removeAllDots) {
    while (up--) {
      srcPath.unshift('..');
    }
  }

  if (mustEndAbs && srcPath[0] !== '' &&
      (!srcPath[0] || srcPath[0].charAt(0) !== '/')) {
    srcPath.unshift('');
  }

  if (hasTrailingSlash && srcPath.join('/').slice(-1) !== '/') {
    srcPath.push('');
  }

  const isAbsolute = srcPath[0] === '' ||
      (srcPath[0] && srcPath[0].charAt(0) === '/');

  // put the host back
  if (noLeadingSlashes) {
    result.hostname =
      result.host = isAbsolute ? '' : srcPath.length ? srcPath.shift() : '';
    // Occasionally the auth can get stuck only in host.
    // This especially happens in cases like
    // url.resolveObject('mailto:local1@domain1', 'local2@domain2')
    const authInHost = result.host && result.host.indexOf('@') > 0 ?
      result.host.split('@') : false;
    if (authInHost) {
      result.auth = authInHost.shift();
      result.host = result.hostname = authInHost.shift();
    }
  }

  mustEndAbs = mustEndAbs || (result.host && srcPath.length);

  if (mustEndAbs && !isAbsolute) {
    srcPath.unshift('');
  }

  if (!srcPath.length) {
    result.pathname = null;
    result.path = null;
  } else {
    result.pathname = srcPath.join('/');
  }

  // To support request.http
  if (result.pathname !== null || result.search !== null) {
    result.path = (result.pathname ? result.pathname : '') +
                  (result.search ? result.search : '');
  }
  result.auth = relative.auth || result.auth;
  result.slashes = result.slashes || relative.slashes;
  result.href = result.format();
  return result;
};

Url.prototype.parseHost = function parseHost() {
  let host = this.host;
  let port = portPattern.exec(host);
  if (port) {
    port = port[0];
    if (port !== ':') {
      this.port = port.slice(1);
    }
    host = host.slice(0, host.length - port.length);
  }
  if (host) this.hostname = host;
};

// ---------------------------------------------------------------------------
// file: URL <-> path helpers
// ---------------------------------------------------------------------------

function isURL(maybeURL) {
  return maybeURL instanceof URL;
}

// Path characters pathToFileURL percent-encodes. This is Node/ada's Windows
// and POSIX file path set: C0 controls + space, '"', '#', '%', '<', '>',
// '?', '[', '\', ']', '^', '{', '|', '}', '~', DEL, plus all non-ASCII.
const FILE_PATH_ENCODE_SET = new Set(
  Array.from({ length: 0x21 }, (_, i) => i) // 0x00 - 0x20
);
for (const ch of '"#%<>?[\\]^{|}~`') FILE_PATH_ENCODE_SET.add(ch.codePointAt(0));
FILE_PATH_ENCODE_SET.add(0x7f); // DEL

function encodeFilePathComponent(s) {
  // Percent-encode using ada's file-path set. Non-ASCII code units are
  // encoded as CESU-8 (UTF-8 per UTF-16 code unit), matching Node/ada, which
  // encodes lone surrogates instead of throwing.
  const pct = (b) => `%${(b & 0xFF).toString(16).toUpperCase().padStart(2, '0')}`;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp < 0x80) {
      out += FILE_PATH_ENCODE_SET.has(cp) ? pct(cp) : s[i];
    } else if (cp < 0x800) {
      out += pct(0xC0 | (cp >> 6)) + pct(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
      out += pct(0xE0 | (cp >> 12)) +
             pct(0x80 | ((cp >> 6) & 0x3F)) +
             pct(0x80 | (cp & 0x3F));
    } else {
      out += pct(0xF0 | (cp >> 18)) +
             pct(0x80 | ((cp >> 12) & 0x3F)) +
             pct(0x80 | ((cp >> 6) & 0x3F)) +
             pct(0x80 | (cp & 0x3F));
      i++; // skip the low surrogate
    }
  }
  return out;
}

function getPathFromURLPosix(url) {
  if (url.hostname !== '') {
    throw new ERR_INVALID_FILE_URL_HOST(process.platform);
  }
  const pathname = url.pathname;
  for (let n = 0; n < pathname.length; n++) {
    if (pathname[n] === '%') {
      const third = pathname.codePointAt(n + 2) | 0x20;
      if (pathname[n + 1] === '2' && third === 102) {
        throw new ERR_INVALID_FILE_URL_PATH(
          'must not include encoded / characters',
          url,
        );
      }
    }
  }
  // Fast-path: if there is no percent-encoding, avoid decodeURIComponent.
  return pathname.includes('%') ? decodeURIComponent(pathname) : pathname;
}

function getPathFromURLWin32(url) {
  const hostname = url.hostname;
  let pathname = url.pathname;
  for (let n = 0; n < pathname.length; n++) {
    if (pathname[n] === '%') {
      const third = pathname.codePointAt(n + 2) | 0x20;
      if ((pathname[n + 1] === '2' && third === 102) || // 2f 2F /
          (pathname[n + 1] === '5' && third === 99)) {  // 5c 5C \
        throw new ERR_INVALID_FILE_URL_PATH(
          'must not include encoded \\ or / characters',
        );
      }
    }
  }
  pathname = pathname.replaceAll('/', '\\');
  // Fast-path: if there is no percent-encoding, avoid decodeURIComponent.
  if (pathname.includes('%')) {
    pathname = decodeURIComponent(pathname);
  }
  if (hostname !== '') {
    // If hostname is set, then we have a UNC path
    return `\\\\${domainToUnicode(hostname)}${pathname}`;
  }
  // Otherwise, it's a local path that requires a drive letter
  const letter = pathname.codePointAt(1) | 0x20;
  const sep = pathname[2];
  if (letter < CHAR_LOWERCASE_A || letter > CHAR_LOWERCASE_Z ||   // a..z A..Z
      (sep !== ':')) {
    throw new ERR_INVALID_FILE_URL_PATH('must be absolute');
  }
  return pathname.slice(1);
}

function fileURLToPath(path, options = kEmptyObject) {
  const windows = options?.windows;
  if (typeof path === 'string')
    path = new URL(path);
  else if (!isURL(path))
    throw new ERR_INVALID_ARG_TYPE('path', ['string', 'URL'], path);
  if (path.protocol !== 'file:')
    throw new ERR_INVALID_URL_SCHEME('file');
  return (windows ?? isWindows) ? getPathFromURLWin32(path) : getPathFromURLPosix(path);
}

function pathToFileURL(filepath, options = kEmptyObject) {
  validateString(filepath, 'path');
  const windows = options?.windows ?? isWindows;
  if (windows) {
    return windowsPathToFileURL(filepath);
  }
  // path.resolve so the result is absolute; Node's pathToFileURL resolves too.
  let resolved = path.posix.resolve(filepath);
  // path.resolve strips trailing slashes so we must add them back
  const filePathLast = filepath.charCodeAt(filepath.length - 1);
  if ((filePathLast === CHAR_FORWARD_SLASH ||
       ((windows ?? isWindows) && filePathLast === CHAR_BACKWARD_SLASH)) &&
      resolved[resolved.length - 1] !== path.sep)
    resolved += '/';
  const encoded = resolved
    .split('/')
    .map(encodeFilePathComponent)
    .join('/');
  return new URL(`file://${encoded}`);
}

// Approximates ada's Windows-path file-URL creation: UNC host extraction,
// \\?\ extended-path prefix stripping, drive-letter paths, percent-encoding.
function windowsPathToFileURL(filepath) {
  let hostname = '';
  let rest = filepath;
  if (filepath.startsWith('\\\\')) {
    // UNC: \\server\share\resource (possibly \\?\UNC\... or \\?\C:\...)
    const isExtended = filepath.startsWith('\\\\?\\');
    const prefixLength = isExtended ? 8 : 2;
    if (isExtended && !filepath.startsWith('\\\\?\\UNC\\')) {
      // Extended local path: \\?\C:\...
      const drive = filepath.slice(4);
      const encoded = drive
        .replaceAll('\\', '/')
        .split('/')
        .map(encodeFilePathComponent)
        .join('/');
      return new URL(`file:///${encoded}`);
    }
    const hostnameEndIndex = filepath.indexOf('\\', prefixLength);
    if (hostnameEndIndex === -1) {
      throw new ERR_INVALID_ARG_VALUE('path', filepath, 'Missing UNC resource path');
    }
    if (hostnameEndIndex === 2) {
      throw new ERR_INVALID_ARG_VALUE('path', filepath, 'Empty UNC servername');
    }
    hostname = filepath.slice(prefixLength, hostnameEndIndex);
    // Control characters are removed; host-terminating characters end the
    // hostname state; forbidden characters make the URL invalid.
    let cleaned = '';
    let terminated = false;
    for (const ch of hostname) {
      const code = ch.codePointAt(0);
      if (code === 0x09 || code === 0x0a || code === 0x0d) continue; // ignored
      if (code === 0x23 || code === 0x3f || code === 0x2f) { terminated = true; break; }
      if (/\s/.test(ch) || ch === '@' || ch === ':' || ch === '[' || ch === ']') {
        throw new ERR_INVALID_URL(`Invalid URL: ${filepath}`);
      }
      cleaned += ch;
    }
    hostname = cleaned;
    rest = terminated ? filepath.slice(hostnameEndIndex) : filepath.slice(hostnameEndIndex + 1);
    rest = rest.replaceAll('\\', '/');
    const encoded = rest
      .split('/')
      .map(encodeFilePathComponent)
      .join('/');
    return new URL(`file://${hostname}/${encoded.replace(/^\//, '')}`);
  }
  // Drive-letter local path: C:\foo (also accepts forward slashes).
  const letter = filepath.codePointAt(0) | 0x20;
  if (filepath.length < 3 || filepath[1] !== ':' ||
      (filepath.charCodeAt(2) !== CHAR_BACKWARD_SLASH && filepath.charCodeAt(2) !== CHAR_FORWARD_SLASH) ||
      letter < CHAR_LOWERCASE_A || letter > CHAR_LOWERCASE_Z) {
    // Relative/unclear path: treat as resolved-from-cwd by the caller.
    const resolved = path.win32.resolve(filepath).replaceAll('\\', '/');
    const encoded = resolved
      .split('/')
      .map(encodeFilePathComponent)
      .join('/');
    return new URL(`file:///${encoded}`);
  }
  const driveLetter = filepath[0];
  const tail = filepath.slice(3).replaceAll('\\', '/');
  const encoded = tail
    .split('/')
    .map(encodeFilePathComponent)
    .join('/');
  return new URL(`file:///${driveLetter}:/${encoded}`);
}

// ---------------------------------------------------------------------------
// domainToASCII / domainToUnicode (Node uses ada/icu with UTS#46; Cork uses
// punycode.toASCII/toUnicode plus lowercase, which matches the common
// (ASCII + punycode) cases exercised by the test suite).
// ---------------------------------------------------------------------------

function domainToASCII(domain) {
  if (arguments.length < 1)
    throw new ERR_MISSING_ARGS('domain');
  return punycode.toASCII(`${domain}`.toLowerCase());
}

function domainToUnicode(domain) {
  if (arguments.length < 1)
    throw new ERR_MISSING_ARGS('domain');
  return punycode.toUnicode(`${domain}`);
}

// ---------------------------------------------------------------------------
// urlToHttpOptions (Node internal/url.js)
// ---------------------------------------------------------------------------

/**
 * Utility function that converts a URL object into an ordinary options object
 * as expected by the `http.request` and `https.request` APIs.
 * @param {URL} url
 * @returns {Record<string, unknown>}
 */
function urlToHttpOptions(url) {
  validateObject(url, 'url');
  const { hostname, pathname, port, username, password, search } = url;
  const options = {
    __proto__: null,
    ...url, // In case the url object was extended by the user.
    protocol: url.protocol,
    hostname: hostname && hostname[0] === '[' ?
      hostname.slice(1, -1) :
      hostname,
    hash: url.hash,
    search: search,
    pathname: pathname,
    path: `${pathname || ''}${search || ''}`,
    href: url.href,
  };
  if (port !== '') {
    options.port = Number(port);
  }
  if (username || password) {
    options.auth = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
  }
  return options;
}

const isWindows = process.platform === 'win32';
const kEmptyObject = Object.freeze({});

// ---------------------------------------------------------------------------
// WHATWG URLPattern
// ---------------------------------------------------------------------------

const kPatternData = Symbol('kPatternData');
const kSpecialPorts = { http: '80', https: '443', ws: '80', wss: '443', ftp: '21' };
const kPatternInitKeys = ['baseURL', 'hash', 'hostname', 'password', 'pathname', 'port', 'protocol', 'search', 'username'];
const kPatternComponents = [
  { name: 'protocol', prefix: '', delim: '', wildcard: '.*' },
  { name: 'username', prefix: '', delim: '', wildcard: '.*' },
  { name: 'password', prefix: '', delim: '', wildcard: '.*' },
  { name: 'hostname', prefix: '', delim: '.', wildcard: '[^.]+' },
  { name: 'port', prefix: '', delim: '', wildcard: '.*' },
  { name: 'pathname', prefix: '/', delim: '/', wildcard: '[^/]+' },
  { name: 'search', prefix: '', delim: '', wildcard: '.*' },
  { name: 'hash', prefix: '', delim: '', wildcard: '.*' },
];

function _escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _compilePatternComponent(pattern, opts, ignoreCase) {
  if (pattern === undefined) pattern = '*';
  const sep = opts.delim;
  const segWild = sep ? `[^${_escapeRegex(sep)}]+` : '.*';
  let regexStr = '^';
  let normPattern = '';
  const groups = [];
  let hasRegexpGroup = false;
  let i = 0;
  const n = pattern.length;

  function parseMod(pos) {
    const m = pattern[pos];
    return (m === '?' || m === '*' || m === '+') ? [m, pos + 1] : ['', pos];
  }

  function compileTokens(start, end, isGroup) {
    let out = '';
    let raw = '';
    let pos = start;
    while (pos < end) {
      const ch = pattern[pos];
      if (ch === '\\') {
        if (pos + 1 >= end) throw new ERR_INVALID_URL_PATTERN('Trailing backslash');
        const esc = pattern[pos + 1];
        out += _escapeRegex(esc);
        raw += '\\' + esc;
        pos += 2;
        continue;
      }
      if (ch === '{') {
        let depth = 1;
        let close = pos + 1;
        while (close < end && depth > 0) {
          if (pattern[close] === '\\') { close += 2; continue; }
          if (pattern[close] === '{') depth++;
          else if (pattern[close] === '}') depth--;
          if (depth > 0) close++;
        }
        if (depth !== 0) throw new ERR_INVALID_URL_PATTERN('Unclosed {');
        const inner = compileTokens(pos + 1, close, true);
        const [mod, nextPos] = parseMod(close + 1);
        if (mod) {
          out += `(?:${inner.out})${mod}`;
        } else {
          out += inner.out;
        }
        raw += `{${inner.raw}}${mod}`;
        pos = nextPos;
        continue;
      }
      if (ch === ':') {
        let j = pos + 1;
        while (j < end && /[A-Za-z0-9_$]/.test(pattern[j])) j++;
        if (j === pos + 1) throw new ERR_INVALID_URL_PATTERN('Missing parameter name');
        const name = pattern.slice(pos + 1, j);
        let innerRx = null;
        if (j < end && pattern[j] === '(') {
          let pdepth = 1;
          let k = j + 1;
          while (k < end && pdepth > 0) {
            if (pattern[k] === '\\') { k += 2; continue; }
            if (pattern[k] === '(') pdepth++;
            else if (pattern[k] === ')') pdepth--;
            if (pdepth > 0) k++;
          }
          if (pdepth !== 0) throw new ERR_INVALID_URL_PATTERN('Unclosed (');
          innerRx = pattern.slice(j + 1, k);
          hasRegexpGroup = true;
          j = k + 1;
        }
        const [mod, nextPos] = parseMod(j);
        const grpRx = innerRx !== null ? innerRx : `${segWild}?`;
        const bodyRx = innerRx !== null ? innerRx : segWild;
        void grpRx;
        groups.push(name);
        let prefixStr = '';
        if (!isGroup && sep && out.endsWith(_escapeRegex(sep)) && (mod === '?' || mod === '*')) {
          out = out.slice(0, -_escapeRegex(sep).length);
          prefixStr = _escapeRegex(sep);
        }
        if (mod === '?' || mod === '*') {
          out += prefixStr ? `(?:${prefixStr}(${bodyRx})${mod === '*' ? '*' : ''})?` : `(${bodyRx})?`;
        } else if (mod === '+') {
          out += `(${bodyRx}(?:${prefixStr || ''}${bodyRx})*)`;
        } else {
          out += `(${bodyRx})`;
        }
        raw += `:${name}${innerRx !== null ? `(${innerRx})` : ''}${mod}`;
        pos = nextPos;
        continue;
      }
      if (ch === '*') {
        const idx = String(groups.length);
        groups.push(idx);
        const [mod, nextPos] = parseMod(pos + 1);
        if (mod) hasRegexpGroup = false;
        out += '(.*)';
        raw += '*';
        pos = nextPos;
        continue;
      }
      if (ch === '(') {
        let pdepth = 1;
        let k = pos + 1;
        while (k < end && pdepth > 0) {
          if (pattern[k] === '\\') { k += 2; continue; }
          if (pattern[k] === '(') pdepth++;
          else if (pattern[k] === ')') pdepth--;
          if (pdepth > 0) k++;
        }
        if (pdepth !== 0) throw new ERR_INVALID_URL_PATTERN('Unclosed (');
        const innerRx = pattern.slice(pos + 1, k);
        hasRegexpGroup = true;
        groups.push(String(groups.length));
        const [mod, nextPos] = parseMod(k + 1);
        out += `(${innerRx})${mod}`;
        raw += `(${innerRx})${mod}`;
        pos = nextPos;
        continue;
      }
      out += _escapeRegex(ch);
      raw += ch;
      pos++;
    }
    return { out, raw };
  }

  const compiled = compileTokens(0, n, false);
  regexStr += compiled.out + '$';
  normPattern = compiled.raw;
  let regex;
  try {
    regex = new RegExp(regexStr, ignoreCase ? 'iu' : 'u');
  } catch (err) {
    try {
      regex = new RegExp(regexStr, ignoreCase ? 'i' : '');
    } catch (_) {
      throw new ERR_INVALID_URL_PATTERN(err.message);
    }
  }
  return {
    pattern: normPattern,
    regex,
    groups,
    hasRegexpGroup,
  };
}

function _parseURLPatternString(inputStr, baseURLStr) {
  // Try direct or base-resolved URL parsing for standard URL strings or patterns.
  const trimmed = inputStr;
  const schemeMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  if (baseURLStr !== undefined) {
    try {
      new URL(baseURLStr);
    } catch (_) {
      throw new ERR_INVALID_URL_PATTERN('Invalid baseURL');
    }
    try {
      const u = new URL(trimmed, baseURLStr);
      return {
        protocol: u.protocol.slice(0, -1),
        username: u.username,
        password: u.password,
        hostname: u.hostname,
        port: u.port,
        pathname: u.pathname,
        search: u.search.startsWith('?') ? u.search.slice(1) : u.search,
        hash: u.hash.startsWith('#') ? u.hash.slice(1) : u.hash,
      };
    } catch (_) {
      // Fall through to pattern tokenizer below.
    }
  } else if (schemeMatch && !trimmed.includes('*') && !trimmed.includes(':') || false) {
    void 0;
  }
  // Structured URL pattern parser handling wildcard/group placeholders.
  const init = {};
  let rest = trimmed;
  const hashIdx = rest.indexOf('#');
  if (hashIdx !== -1) { init.hash = rest.slice(hashIdx + 1); rest = rest.slice(0, hashIdx); }
  const searchIdx = rest.indexOf('?');
  if (searchIdx !== -1) { init.search = rest.slice(searchIdx + 1); rest = rest.slice(0, searchIdx); }
  const protoMatch = rest.match(/^([^{}/?#:\\]+):(\/\/)?(.*)$/);
  if (protoMatch) {
    init.protocol = protoMatch[1];
    rest = protoMatch[3];
    if (protoMatch[2] === '//') {
      const slashIdx = rest.indexOf('/');
      const authHost = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
      rest = slashIdx === -1 ? (init.protocol === '*' ? '*' : '/') : rest.slice(slashIdx);
      const atIdx = authHost.lastIndexOf('@');
      let hostPort = authHost;
      if (atIdx !== -1) {
        const auth = authHost.slice(0, atIdx);
        hostPort = authHost.slice(atIdx + 1);
        const colonIdx = auth.indexOf(':');
        if (colonIdx !== -1) {
          init.username = auth.slice(0, colonIdx);
          init.password = auth.slice(colonIdx + 1);
        } else {
          init.username = auth;
        }
      }
      const colonPort = hostPort.lastIndexOf(':');
      if (colonPort !== -1 && !hostPort.startsWith('[') && /^[0-9*]*$/.test(hostPort.slice(colonPort + 1))) {
        init.hostname = hostPort.slice(0, colonPort);
        init.port = hostPort.slice(colonPort + 1);
      } else {
        init.hostname = hostPort;
      }
    } else if (rest) {
      init.pathname = rest;
    }
    if (rest && !init.pathname) init.pathname = rest;
  } else {
    if (!baseURLStr) throw new ERR_INVALID_URL_PATTERN('Relative URL pattern requires baseURL');
    let base;
    try {
      base = new URL(baseURLStr);
    } catch (_) {
      throw new ERR_INVALID_URL_PATTERN('Invalid baseURL');
    }
    init.protocol = base.protocol.slice(0, -1);
    init.username = base.username;
    init.password = base.password;
    init.hostname = base.hostname;
    init.port = base.port;
    if (rest.startsWith('/')) {
      init.pathname = rest;
    } else if (rest) {
      const baseDir = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1);
      init.pathname = baseDir + rest;
    } else {
      init.pathname = base.pathname;
    }
  }
  return init;
}

function URLPattern(input, baseURLOrOptions, options) {
  if (!new.target) {
    throw new ERR_CONSTRUCT_CALL_REQUIRED('URLPattern');
  }

  let baseURL;
  let opts;
  if (arguments.length >= 3) {
    if (options !== undefined && options !== null && typeof options !== 'object') {
      throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
    }
    baseURL = String(baseURLOrOptions);
    opts = options || {};
  } else if (arguments.length === 2) {
    if (typeof baseURLOrOptions === 'string') {
      baseURL = baseURLOrOptions;
      opts = {};
    } else if (baseURLOrOptions === undefined || baseURLOrOptions === null) {
      opts = {};
    } else if (typeof baseURLOrOptions === 'object') {
      opts = baseURLOrOptions;
    } else {
      throw new ERR_INVALID_ARG_TYPE('options', ['Object', 'string'], baseURLOrOptions);
    }
  } else {
    opts = {};
  }

  const ignoreCase = Boolean(opts.ignoreCase);
  let resolvedInit = {};
  if (input === undefined || input === null) {
    resolvedInit = {};
  } else if (typeof input === 'string') {
    resolvedInit = _parseURLPatternString(input, baseURL);
  } else if (typeof input === 'object') {
    if (baseURL !== undefined) {
      throw new ERR_INVALID_URL_PATTERN('baseURL cannot be provided with URLPatternInit');
    }
    const rawInit = {};
    for (const k of kPatternInitKeys) {
      const v = input[k];
      if (v !== undefined) rawInit[k] = String(v);
    }
    if (rawInit.baseURL !== undefined) {
      let base;
      try {
        base = new URL(rawInit.baseURL);
      } catch (_) {
        throw new ERR_INVALID_URL_PATTERN('Invalid baseURL');
      }
      resolvedInit.protocol = base.protocol.slice(0, -1);
      resolvedInit.username = base.username;
      resolvedInit.password = base.password;
      resolvedInit.hostname = base.hostname;
      resolvedInit.port = base.port;
      resolvedInit.pathname = base.pathname;
      resolvedInit.search = base.search.startsWith('?') ? base.search.slice(1) : base.search;
      resolvedInit.hash = base.hash.startsWith('#') ? base.hash.slice(1) : base.hash;
      if (rawInit.protocol !== undefined) { resolvedInit.protocol = rawInit.protocol; resolvedInit.username = '*'; resolvedInit.password = '*'; resolvedInit.hostname = '*'; resolvedInit.port = '*'; resolvedInit.pathname = '*'; resolvedInit.search = '*'; resolvedInit.hash = '*'; }
      if (rawInit.username !== undefined) resolvedInit.username = rawInit.username;
      if (rawInit.password !== undefined) resolvedInit.password = rawInit.password;
      if (rawInit.hostname !== undefined) { resolvedInit.hostname = rawInit.hostname; resolvedInit.port = '*'; resolvedInit.pathname = '*'; resolvedInit.search = '*'; resolvedInit.hash = '*'; }
      if (rawInit.port !== undefined) resolvedInit.port = rawInit.port;
      if (rawInit.pathname !== undefined) resolvedInit.pathname = rawInit.pathname;
      if (rawInit.search !== undefined) resolvedInit.search = rawInit.search;
      if (rawInit.hash !== undefined) resolvedInit.hash = rawInit.hash;
    } else {
      resolvedInit = rawInit;
    }
  } else {
    throw new ERR_INVALID_ARG_TYPE('input', ['string', 'Object'], input);
  }

  if (resolvedInit.protocol !== undefined) {
    resolvedInit.protocol = resolvedInit.protocol.replace(/:$/, '').toLowerCase();
  }
  if (resolvedInit.port !== undefined && resolvedInit.protocol !== undefined &&
      kSpecialPorts[resolvedInit.protocol] === resolvedInit.port) {
    resolvedInit.port = '';
  }
  if (resolvedInit.search !== undefined && resolvedInit.search.startsWith('?')) {
    resolvedInit.search = resolvedInit.search.slice(1);
  }
  if (resolvedInit.hash !== undefined && resolvedInit.hash.startsWith('#')) {
    resolvedInit.hash = resolvedInit.hash.slice(1);
  }

  const compiled = {};
  let hasRegExpGroups = false;
  for (const spec of kPatternComponents) {
    const c = _compilePatternComponent(resolvedInit[spec.name], spec, ignoreCase);
    compiled[spec.name] = c;
    if (c.hasRegexpGroup) hasRegExpGroups = true;
  }

  Object.defineProperty(this, kPatternData, {
    value: { compiled, hasRegExpGroups, ignoreCase },
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

function _requirePattern(self) {
  if (!self || typeof self !== 'object' || !self[kPatternData]) {
    throw new TypeError('Illegal invocation');
  }
  return self[kPatternData];
}

for (const spec of kPatternComponents) {
  Object.defineProperty(URLPattern.prototype, spec.name, {
    get() { return _requirePattern(this).compiled[spec.name].pattern; },
    enumerable: true,
    configurable: true,
  });
}
Object.defineProperty(URLPattern.prototype, 'hasRegExpGroups', {
  get() { return _requirePattern(this).hasRegExpGroups; },
  enumerable: true,
  configurable: true,
});
Object.defineProperty(URLSearchParams.prototype, Symbol.toStringTag, {
  value: 'URLSearchParams',
  writable: false,
  enumerable: false,
  configurable: true,
});

Object.defineProperty(URLPattern.prototype, Symbol.toStringTag, {
  value: 'URLPattern',
  writable: false,
  enumerable: false,
  configurable: true,
});

URLPattern.prototype.exec = function exec(input, baseURL) {
  const data = _requirePattern(this);
  const hasBase = arguments.length >= 2 && baseURL !== undefined;
  if (hasBase && baseURL !== null && typeof baseURL !== 'string') {
    throw new ERR_INVALID_ARG_TYPE('baseURL', 'string', baseURL);
  }

  let values;
  let inputs;
  if (typeof input === 'string') {
    inputs = hasBase ? [input, String(baseURL)] : [input];
    let parsed;
    try {
      if (hasBase) new URL(String(baseURL));
      parsed = hasBase ? new URL(input, String(baseURL)) : new URL(input);
    } catch (_) {
      return null;
    }
    values = {
      protocol: parsed.protocol.slice(0, -1),
      username: parsed.username,
      password: parsed.password,
      hostname: parsed.hostname,
      port: parsed.port,
      pathname: parsed.pathname,
      search: parsed.search.startsWith('?') ? parsed.search.slice(1) : parsed.search,
      hash: parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash,
    };
  } else if (input === undefined || input === null || typeof input === 'object') {
    if (hasBase) {
      throw new ERR_OPERATION_FAILED('baseURL cannot be passed with URLPatternInit');
    }
    const cleanInput = {};
    if (input && typeof input === 'object') {
      for (const k of kPatternInitKeys) {
        if (k === 'baseURL' && input.baseURL !== undefined) cleanInput.baseURL = String(input.baseURL);
      }
      for (const spec of kPatternComponents) {
        const v = input[spec.name];
        if (v !== undefined) cleanInput[spec.name] = String(v);
      }
      // Dictionary keys follow WebIDL alphabetical order, omitting undefined.
      const copy = {};
      for (const key of kPatternInitKeys) {
        if (input[key] !== undefined) copy[key] = String(input[key]);
      }
      inputs = [copy];
    } else {
      inputs = [{}];
    }
    values = {
      protocol: cleanInput.protocol !== undefined ? cleanInput.protocol.replace(/:$/, '').toLowerCase() : '',
      username: cleanInput.username || '',
      password: cleanInput.password || '',
      hostname: cleanInput.hostname || '',
      port: cleanInput.port || '',
      pathname: cleanInput.pathname || '',
      search: cleanInput.search !== undefined ? cleanInput.search.replace(/^\?/, '') : '',
      hash: cleanInput.hash !== undefined ? cleanInput.hash.replace(/^#/, '') : '',
    };
    if (cleanInput.baseURL !== undefined) {
      try {
        const u = new URL(cleanInput.baseURL);
        if (cleanInput.protocol === undefined) values.protocol = u.protocol.slice(0, -1);
        if (cleanInput.username === undefined) values.username = u.username;
        if (cleanInput.password === undefined) values.password = u.password;
        if (cleanInput.hostname === undefined) values.hostname = u.hostname;
        if (cleanInput.port === undefined) values.port = u.port;
        if (cleanInput.pathname === undefined) values.pathname = u.pathname;
        if (cleanInput.search === undefined) values.search = u.search.startsWith('?') ? u.search.slice(1) : u.search;
        if (cleanInput.hash === undefined) values.hash = u.hash.startsWith('#') ? u.hash.slice(1) : u.hash;
      } catch (_) {
        return null;
      }
    }
  } else {
    throw new ERR_INVALID_ARG_TYPE('input', ['string', 'Object'], input);
  }

  const result = {};
  // Alphabetical component order matching URLPatternResult keys in test-urlpattern.
  for (const name of ['hash', 'hostname', 'inputs', 'password', 'pathname', 'port', 'protocol', 'search', 'username']) {
    if (name === 'inputs') { result.inputs = inputs; continue; }
    const comp = data.compiled[name];
    const val = values[name];
    const m = comp.regex.exec(val);
    if (!m) return null;
    const groups = {};
    for (let i = 0; i < comp.groups.length; i++) {
      groups[comp.groups[i]] = m[i + 1];
    }
    result[name] = { groups, input: val };
  }
  return result;
};

URLPattern.prototype.test = function test(input, baseURL) {
  _requirePattern(this);
  return this.exec(...arguments) !== null;
};

module.exports = {
  // Original API
  Url,
  parse: urlParse,
  resolve: urlResolve,
  resolveObject: urlResolveObject,
  format: urlFormat,

  // WHATWG API
  URL,
  URLSearchParams,
  URLPattern,
  domainToASCII,
  domainToUnicode,

  // Utilities
  pathToFileURL,
  fileURLToPath,
  urlToHttpOptions,
  isURL,
};
