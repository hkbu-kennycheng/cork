'use strict';

// Cork url module — Node-compatible WHATWG URL + legacy url.parse/format.
// WHATWG URL/URLSearchParams are JSC builtins (globalThis.URL / URLSearchParams)
// provided by the engine; this module adds Node's `url.resolve`, `url.parse`,
// `url.format`, `url.domainToASCII`/`domainToUnicode`, and `url.fileURLToPath`
// / `url.pathToFileURL` helpers.

const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_URL, ERR_INVALID_URL_SCHEME },
} = require('internal/errors');
const { validateString } = require('internal/validators');

// ---------------------------------------------------------------------------
// WHATWG re-exports
// ---------------------------------------------------------------------------

const { URL, URLSearchParams } = globalThis;
if (!URL) {
  // The engine must install globalThis.URL; surface a clear failure if not.
  throw new Error('Cork requires globalThis.URL (engine-provided)');
}

// ---------------------------------------------------------------------------
// Legacy url.parse / url.format
// ---------------------------------------------------------------------------

const protocolPattern = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/;
const slashPattern = /^\/\/[^/?#]*[/?#]/;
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
  // path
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
  parsed.slashes = /^\/\/[^/?#]/.test(url) || (url.startsWith('//'));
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

function pathToFileURL(path) {
  validateString(path, 'path');
  if (path.length === 0) {
    return new URL('file://');
  }
  // Encode per WHATWG file URL rules.
  const encoded = path
    .split('/')
    .map((seg) => encodeURIComponent(seg)
      .replace(/'/g, '%27')
      .replace(/:/g, '%3A')
      .replace(/&/g, '%26')
      .replace(/=/g, '%3D')
      .replace(/\+/g, '%2B')
      .replace(/\$/g, '%24')
      .replace(/,/g, '%2C')
      .replace(/@/g, '%40')
      .replace(/!/g, '%21')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/\*/g, '%2A'))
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
    throw new RangeError(`File URL host must be "localhost" or empty, got ${url.host}`);
  }
  const path = decodeURIComponent(url.pathname);
  if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(path)) {
    return path.slice(1);
  }
  return path;
}

// ---------------------------------------------------------------------------
// domainToASCII / domainToUnicode (Node uses ada/icu; engine provides URL).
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
