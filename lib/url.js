'use strict';

// Cork url module — Node-compatible WHATWG URL + legacy url.parse/format.
//
// JSCOnly (Cork's engine) ships no native URL binding, so a JavaScript
// implementation of the WHATWG "basic URL parser" lives here. It powers
// `url.resolve`, `url.parse`/`url.format`, `pathToFileURL`/`fileURLToPath`,
// `domainToASCII`/`domainToUnicode`, and the global `URL`/`URLSearchParams`
// constructors that the bootstrap installs onto `globalThis`.

const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_URL, ERR_INVALID_URL_SCHEME },
} = require('internal/errors');
const { validateString } = require('internal/validators');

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
    else out += encodeURIComponent(ch);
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
function extractAuthority(rest) {
  // rest begins with '//'
  let s = rest.slice(2);
  // authority ends at the first '/', '?' (unescaped), or '#'.
  let end = s.length;
  let inBrackets = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '[') inBrackets = true;
    else if (c === ']') inBrackets = false;
    else if (!inBrackets && (c === '/' || c === '?' || c === '#')) {
      end = i;
      break;
    }
  }
  return { authority: s.slice(0, end), rest: s.slice(end) };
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

function parseIPv4Number(s) {
  if (s.length === 0) return null;
  const parts = s.split('.');
  if (parts.length > 4) return null;
  if (parts.length === 1) {
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    if (n > 4294967295) return null;
    return s;
  }
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    if (Number(p) > 255) return null;
  }
  return s.toLowerCase();
}

function parseHost(raw, isSpecial) {
  if (raw.startsWith('[')) return raw; // IPv6 literal kept as-is (with brackets)
  if (isSpecial) {
    // Remove tabs/LF/CR already done in trimControl; lowercase for the common
    // (ASCII) case. IDNA/punycode of non-ASCII domains is not supported.
    let h = raw.toLowerCase();
    const ipv4 = parseIPv4Number(h);
    if (ipv4 !== null) return ipv4;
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
  const s = trimControl(input);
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

  let authority = '';
  let hasAuthority = false;
  if (rest.startsWith('//')) {
    hasAuthority = true;
    const a = extractAuthority(rest);
    authority = a.authority;
    rest = a.rest;
  }

  const { path, query, fragment } = splitQueryFragment(rest);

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
    if (!hasAuthority && (scheme === 'file:')) {
      // file: URLs always have an empty authority in serialization.
    }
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
    const a = extractAuthority(ref);
    const { path, query, fragment } = splitQueryFragment(a.rest);
    return {
      ...base,
      host: parseHost(a.authority, base.isSpecial),
      username: '',
      password: '',
      port: '',
      pathname: removeDotSegments(path),
      query,
      fragment,
      hasAuthority: true,
    };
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
  if (base.pathname === '' && base.host !== '') {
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
    this._parsed = parsed;
    this._searchParams = null;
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
// Legacy url.parse / url.format
// ---------------------------------------------------------------------------

const protocolPattern = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/;
const authorityPattern = /^\/\/([^/?#]*)(.*)$/;

function parseUrlComponent(str) {
  const out = {};
  let rest = str;
  const proto = protocolPattern.exec(rest);
  if (proto) {
    out.protocol = proto[1];
    rest = rest.slice(proto[1].length);
  }
  const auth = authorityPattern.exec(rest);
  if (auth) {
    const authority = auth[1];
    rest = auth[2];
    const at = authority.lastIndexOf('@');
    let hostpart = authority;
    if (at !== -1) {
      out.auth = authority.slice(0, at);
      hostpart = authority.slice(at + 1);
    }
    let host = hostpart;
    const slash = host.indexOf('/');
    let port = '';
    if (slash !== -1) host = host.slice(0, slash);
    const colon = host.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) {
      port = host.slice(colon + 1);
      host = host.slice(0, colon);
    }
    out.host = host + (port ? `:${port}` : '');
    out.hostname = host;
    out.port = port;
  }
  const q = rest.indexOf('?');
  const h = rest.indexOf('#');
  let path = rest;
  let search = '';
  let hash = '';
  if (h !== -1) {
    hash = rest.slice(h);
    path = rest.slice(0, h);
  }
  if (q !== -1) {
    search = path.slice(q);
    path = path.slice(0, q);
  }
  out.path = path + search + hash;
  out.pathname = path;
  out.search = search;
  out.hash = hash;
  return out;
}

function urlParse(url, parseQueryString = false, slashesAreEmpty = false) {
  validateString(url, 'url');
  const parsed = parseUrlComponent(url);
  parsed.href = url;
  if (parseQueryString && parsed.search) {
    parsed.query = new URLSearchParams(parsed.search.slice(1));
  }
  parsed.slashes = /^\/\/[^/?#]/.test(url) || url.startsWith('//');
  return parsed;
}

function urlFormat(urlObject) {
  if (typeof urlObject === 'string') {
    urlObject = urlParse(urlObject);
  }
  if (urlObject === null || typeof urlObject !== 'object') {
    throw new ERR_INVALID_ARG_TYPE('urlObject', ['string', 'Object'], urlObject);
  }
  let protocol = urlObject.protocol ?? '';
  let auth = urlObject.auth ? `${urlObject.auth}@` : '';
  let host = urlObject.host ?? urlObject.hostname ?? '';
  let pathname = urlObject.pathname ?? '';
  let search = urlObject.search ?? '';
  let hash = urlObject.hash ?? '';
  let result = '';
  if (protocol) {
    result += protocol;
    if (!protocol.endsWith(':')) result += ':';
  }
  if (urlObject.slashes && host) {
    result += `//${auth}${host}`;
  }
  result += pathname + search + hash;
  return result;
}

function urlResolve(base, resolve) {
  validateString(base, 'base');
  validateString(resolve, 'resolve');
  try {
    return new URL(resolve, base).href;
  } catch (e) {
    throw new ERR_INVALID_URL(`Invalid URL: ${base}`);
  }
}

// ---------------------------------------------------------------------------
// file: URL <-> path helpers
// ---------------------------------------------------------------------------

// Path characters that pathToFileURL percent-encodes (see Node's
// internal/url pathToFileURL: encodes a fixed set plus all non-ASCII bytes).
const FILE_PATH_ENCODE_SET = new Set([
  ...'#?^{}|',
  ...'"<>%\\[\\]`',
  ...'\'$&+,;=@',
  ' ',
  '!',
  '~',
].map((c) => c.codePointAt(0)));

function pathToFileURL(path) {
  validateString(path, 'path');
  if (path.length === 0) {
    return new URL('file://');
  }
  const encoded = path
    .split('/')
    .map((seg) => {
      let out = '';
      for (const ch of seg) {
        const cp = ch.codePointAt(0);
        if (cp < 0x80) {
          out += FILE_PATH_ENCODE_SET.has(cp) ? encodeURIComponent(ch) : ch;
        } else {
          out += encodeURIComponent(ch);
        }
      }
      return out;
    })
    .join('/');
  const prefix = encoded.startsWith('/') ? 'file://' : 'file:///';
  return new URL(`${prefix}${encoded}`);
}

function fileURLToPath(url) {
  if (typeof url === 'string') {
    try {
      url = new URL(url);
    } catch {
      throw new ERR_INVALID_URL(url);
    }
  }
  if (!(url instanceof URL)) {
    throw new ERR_INVALID_ARG_TYPE('url', ['string', 'URL'], url);
  }
  if (url.protocol !== 'file:') {
    throw new ERR_INVALID_URL_SCHEME('file')(url.href);
  }
  if (url.host !== '' && url.host !== 'localhost') {
    throw new RangeError(
      `File URL host must be "localhost" or empty, got ${url.host}`
    );
  }
  const path = decodeURIComponent(url.pathname);
  if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(path)) {
    return path.slice(1);
  }
  return path;
}

// ---------------------------------------------------------------------------
// domainToASCII / domainToUnicode (Node uses ada/icu; we use the URL parser
// and an ASCII lowercase approximation — punycode for non-ASCII is not
// supported, matching Cork's JSCOnly scope).
// ---------------------------------------------------------------------------

function domainToASCII(domain) {
  validateString(domain, 'domain');
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return '';
  }
}

function domainToUnicode(domain) {
  return domain;
}

module.exports = {
  URL,
  URLSearchParams,
  Url: class Url {
    constructor() {
      return urlParse('');
    }
  },
  parse: urlParse,
  format: urlFormat,
  resolve: urlResolve,
  resolveObject: (base, resolve) => {
    try {
      return new URL(resolve, base);
    } catch {
      return null;
    }
  },
  fileURLToPath,
  pathToFileURL,
  domainToASCII,
  domainToUnicode,
};
