'use strict';

// Cork — WHATWG fetch stack: Headers, Blob, FormData, Body, Request,
// Response, fetch().
//
// Scope:
//   * Full WHATWG Headers (get/append/set/delete/has/forEach/iterators,
//     Set-Cookie multi-value semantics, name validation).
//   * Blob with text()/arrayBuffer()/bytes()/stream()/slice().
//   * FormData with multipart/form-data serialisation and parsing.
//   * Body mixin (text/json/arrayBuffer/bytes/formData, single use).
//   * Request/Response with constructor semantics, clone(), redirect().
//   * fetch(): data: URLs fully supported; http/https/... delegated to
//     node:http / node:https when those modules are available (they expose
//     a request() with a Node-compatible ClientRequest); otherwise the
//     promise rejects with a TypeError, matching Node's fetch for
//     unsupported transports.

const { Buffer } = require('buffer');
const { URL, URLSearchParams } = require('url');
const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_URL },
} = require('internal/errors');
const { TextEncoder, TextDecoder } = require('internal/text-encoding');
const { ReadableStream } = require('internal/webstreams');
const { AbortError } = require('internal/abort');

const utf8Encode = (s) => new TextEncoder().encode(s);
const utf8Decode = (bytes) => new TextDecoder('utf-8').decode(bytes);

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

const kHeadersList = Symbol('headersList');
const kHeaders = Symbol('headers');

const invalidNameToken = /[^\t\x20-\x7e\x80-\xff]/;
const invalidValueToken = /[^\t\x20-\x7e\x80-\xff\r\n]/;

function validateHeaderName(name) {
  name = String(name);
  if (name.length === 0 || invalidNameToken.test(name)) {
    throw new TypeError(`Invalid header name: "${name}"`);
  }
  return name.toLowerCase();
}

function validateHeaderValue(name, value) {
  value = String(value);
  if (invalidValueToken.test(value)) {
    throw new TypeError(`Invalid header value: "${value}"`);
  }
  return value;
}

class Headers {
  constructor(init = undefined) {
    this[kHeadersList] = new Map();
    if (init === null || init === undefined) return;
    if (init instanceof Headers) {
      for (const [name, values] of init[kHeadersList]) {
        for (const v of values) this.append(name, v);
      }
      return;
    }
    if (typeof init[Symbol.iterator] === 'function') {
      for (const pair of init) {
        if (typeof pair !== 'object' || typeof pair[Symbol.iterator] !== 'function') {
          throw new TypeError('Each header pair must be an iterable');
        }
        const arr = Array.from(pair);
        if (arr.length !== 2) {
          throw new TypeError('Each header pair must be a name/value tuple');
        }
        this.append(arr[0], arr[1]);
      }
      return;
    }
    if (typeof init === 'object') {
      for (const key of Object.keys(init)) {
        this.append(key, init[key]);
      }
      return;
    }
    throw new ERR_INVALID_ARG_TYPE('init',
      ['sequence<sequence<ByteString>>', 'record<ByteString, ByteString>'],
      init);
  }

  get(name) {
    name = validateHeaderName(name);
    const list = this[kHeadersList];
    if (name === 'set-cookie') {
      const arr = list.get('set-cookie');
      return arr && arr.length ? arr.join('\n') : null;
    }
    const arr = list.get(name);
    return arr && arr.length ? arr.join(', ') : null;
  }

  set(name, value) {
    name = validateHeaderName(name);
    value = validateHeaderValue(name, value);
    if (name === 'set-cookie') {
      this[kHeadersList].set('set-cookie', [value]);
    } else {
      this[kHeadersList].set(name, [value]);
    }
  }

  append(name, value) {
    name = validateHeaderName(name);
    value = validateHeaderValue(name, value);
    const list = this[kHeadersList];
    if (name === 'set-cookie') {
      const arr = list.get('set-cookie') || [];
      arr.push(value);
      list.set('set-cookie', arr);
    } else {
      const arr = list.get(name) || [];
      arr.push(value);
      list.set(name, arr);
    }
  }

  delete(name) {
    name = validateHeaderName(name);
    this[kHeadersList].delete(name);
  }

  has(name) {
    name = validateHeaderName(name);
    return this[kHeadersList].has(name);
  }

  getSetCookie() {
    return (this[kHeadersList].get('set-cookie') || []).slice();
  }

  _sortedEntries() {
    return Array.from(this[kHeadersList].entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  forEach(callback, thisArg = undefined) {
    for (const [name, value] of this.entries()) {
      callback.call(thisArg, value, name, this);
    }
  }

  *keys() {
    for (const [name] of this.entries()) yield name;
  }

  *values() {
    for (const [, value] of this.entries()) yield value;
  }

  *entries() {
    for (const [name, values] of this._sortedEntries()) {
      if (name === 'set-cookie') {
        for (const v of values) yield [name, v];
      } else {
        yield [name, values.join(', ')];
      }
    }
  }

  [Symbol.iterator]() { return this.entries(); }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    const obj = {};
    for (const [name, values] of this[kHeadersList]) {
      obj[name] = values.length === 1 ? values[0] : values;
    }
    return `Headers ${JSON.stringify(obj, null, 2)}`;
  }

  // Internal: build a Headers from a plain object (used by the http
  // transport adapter and Request/Response init).
  static _fromRecord(record) {
    const h = new Headers();
    if (record) {
      for (const key of Object.keys(record)) {
        const v = record[key];
        if (Array.isArray(v)) for (const item of v) h.append(key, item);
        else h.append(key, v);
      }
    }
    return h;
  }
}

// ---------------------------------------------------------------------------
// Blob
// ---------------------------------------------------------------------------

class Blob {
  #bytes = new Uint8Array(0);
  #type = '';

  constructor(blobParts = [], options = {}) {
    if (options !== undefined && options !== null && typeof options !== 'object' && typeof options !== 'function') {
      throw new TypeError("Failed to construct 'Blob': parameter 2 ('options') is not an object.");
    }
    const parts = [];
    if (blobParts !== undefined) {
      if ((typeof blobParts !== 'object' && typeof blobParts !== 'function') || blobParts === null ||
          typeof blobParts[Symbol.iterator] !== 'function') {
        throw new TypeError('Failed to construct \'Blob\': The provided value cannot be converted to a sequence.');
      }
      for (const part of blobParts) {
        if (typeof part === 'string') {
          parts.push(utf8Encode(part));
        } else if (part instanceof Blob) {
          parts.push(part._bytes());
        } else if (part instanceof ArrayBuffer) {
          parts.push(new Uint8Array(part));
        } else if (ArrayBuffer.isView(part)) {
          parts.push(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
        } else {
          // Spec: stringify with USV-encode.
          parts.push(utf8Encode(usvString(String(part))));
        }
      }
    }
    let type = options && options.type !== undefined ? String(options.type) : '';
    type = normalizeBlobType(type);
    let total = 0;
    for (const p of parts) total += p.length;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) { bytes.set(p, offset); offset += p.length; }
    this.#bytes = bytes;
    this.#type = type;
  }

  _bytes() { return this.#bytes; }

  get size() { return this.#bytes.length; }
  get type() { return this.#type; }
  get [Symbol.toStringTag]() { return 'Blob'; }

  slice(start = 0, end = this.size, contentType = '') {
    const len = this.#bytes.length;
    let s = Number(start) || 0;
    let e = Number(end);
    if (Number.isNaN(s)) s = 0;
    if (Number.isNaN(e)) e = len;
    s = s < 0 ? Math.max(0, len + s) : Math.min(s, len);
    e = e < 0 ? Math.max(0, len + e) : Math.min(e, len);
    if (e < s) e = s;
    const bytes = this.#bytes.slice(s, e);
    const blob = new Blob([], {});
    blob._setBytes(bytes, normalizeBlobType(String(contentType)));
    return blob;
  }

  _setBytes(bytes, type) {
    this.#bytes = bytes;
    this.#type = type;
  }

  async text() { return utf8Decode(this.#bytes); }
  async arrayBuffer() {
    const copy = new ArrayBuffer(this.#bytes.length);
    new Uint8Array(copy).set(this.#bytes);
    return copy;
  }
  async bytes() { return this.#bytes.slice(); }

  stream() {
    const bytes = this.#bytes;
    const chunkSize = 65536;
    let pos = 0;
    return new ReadableStream({
      pull(controller) {
        if (pos >= bytes.length) { controller.close(); return; }
        const end = Math.min(pos + chunkSize, bytes.length);
        const chunk = bytes.slice(pos, end);
        pos = end;
        controller.enqueue(chunk);
      },
    });
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `Blob { size: ${this.size}, type: '${this.#type}' }`;
  }
}

function usvString(str) {
  // Replace lone surrogates with U+FFFD (spec USVString conversion).
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) { out += str[i] + str[i + 1]; i++; }
      else out += '\uFFFD';
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      out += '\uFFFD';
    } else {
      out += str[i];
    }
  }
  return out;
}

function normalizeBlobType(type) {
  const s = String(type);
  if (!/^[\x20-\x7E]*$/.test(s)) return '';
  return s.toLowerCase();
}

// ---------------------------------------------------------------------------
// FormData
// ---------------------------------------------------------------------------

class FormData {
  #entries = [];

  append(name, value, filename = undefined) {
    name = String(name);
    if (value instanceof Blob) {
      if (filename !== undefined) {
        this.#entries.push([name, new File([value], String(filename), { type: value.type })]);
      } else {
        const fileName = value._isFile ? value.name :
          (value.type === 'application/octet-stream' ? 'blob' : 'blob');
        this.#entries.push([name, new File([value], fileName, { type: value.type })]);
      }
    } else {
      this.#entries.push([name, String(value)]);
    }
  }

  appendFile(...args) { this.append(...args); }

  delete(name) {
    name = String(name);
    this.#entries = this.#entries.filter(([k]) => k !== name);
  }

  get(name) {
    name = String(name);
    for (const [k, v] of this.#entries) if (k === name) return v;
    return null;
  }

  getAll(name) {
    name = String(name);
    return this.#entries.filter(([k]) => k === name).map(([, v]) => v);
  }

  has(name) {
    name = String(name);
    return this.#entries.some(([k]) => k === name);
  }

  set(name, value, filename = undefined) {
    name = String(name);
    this.delete(name);
    this.append(name, value, filename);
  }

  *entries() { yield* this.#entries; }
  *keys() { for (const [k] of this.#entries) yield k; }
  *values() { for (const [, v] of this.#entries) yield v; }
  [Symbol.iterator]() { return this.entries(); }

  forEach(callback, thisArg = undefined) {
    for (const [k, v] of this.#entries) callback.call(thisArg, v, k, this);
  }

  // multipart/form-data encoding. Returns { boundary, bytes }.
  _encode() {
    const boundary = `----CorkFormBoundary${Math.random().toString(36).slice(2)}`;
    const encoder = new TextEncoder();
    const parts = [];
    for (const [name, value] of this.#entries) {
      parts.push(encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapeMultipartName(name)}"`));
      if (value instanceof Blob) {
        const fileName = value._isFile ? value.name : 'blob';
        parts.push(encoder.encode(
          `; filename="${escapeMultipartName(fileName)}"\r\n` +
          `Content-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`));
        parts.push(value._bytes ? value._bytes() : value._bytes());
        parts.push(encoder.encode('\r\n'));
      } else {
        const normVal = String(value).replace(/\r(?!\n)|(?<!\r)\n/g, '\r\n');
        parts.push(encoder.encode(`\r\n\r\n${normVal}\r\n`));
      }
    }
    parts.push(encoder.encode(`--${boundary}--\r\n`));
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) { out.set(p, offset); offset += p.length; }
    return { boundary, bytes: out };
  }

  static _parseMultipart(bytes, boundary) {
    const fd = new FormData();
    const encoder = new TextEncoder();
    const delimiter = encoder.encode(`--${boundary}`);
    const text = bytes;
    let pos = indexOfBytes(text, delimiter, 0);
    if (pos < 0) return fd;
    pos += delimiter.length;
    while (pos < text.length) {
      // Skip CRLF after delimiter.
      if (text[pos] === 0x0D) pos += 2;
      if (text[pos] === 0x2D && text[pos + 1] === 0x2D) break; // closing --
      const headerEnd = indexOfBytes(text, encoder.encode('\r\n\r\n'), pos);
      if (headerEnd < 0) break;
      const headerText = utf8Decode(text.subarray(pos, headerEnd));
      pos = headerEnd + 4;
      const nextDelim = indexOfBytes(text, delimiter, pos);
      const bodyEnd = nextDelim < 0 ? text.length : nextDelim - 2; // strip CRLF
      const body = text.subarray(pos, bodyEnd);
      const disposition = /content-disposition: form-data; name="([^"]*)"/i.exec(headerText);
      const filename = /filename="([^"]*)"/i.exec(headerText);
      const ct = /content-type: ([^\r\n]+)/i.exec(headerText);
      if (disposition) {
        if (filename) {
          const file = new File([body], filename[1],
            { type: ct ? ct[1].trim() : 'application/octet-stream' });
          fd.append(disposition[1], file);
        } else {
          fd.append(disposition[1], utf8Decode(body));
        }
      }
      pos = nextDelim < 0 ? text.length : nextDelim + delimiter.length;
    }
    return fd;
  }

  get [Symbol.toStringTag]() { return 'FormData'; }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `FormData ${JSON.stringify(Array.from(this.#entries))}`;
  }
}

function escapeMultipartName(name) {
  return String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function indexOfBytes(haystack, needle, from) {
  if (needle.length === 0) return from;
  outer:
  for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

class File extends Blob {
  #name;
  #lastModified;

  constructor(fileBits, fileName, options = {}) {
    if (arguments.length < 2) {
      throw new TypeError('Failed to construct \'File\': 2 arguments required');
    }
    super(fileBits, options);
    this._isFile = true;
    this.#name = String(fileName);
    this.#lastModified = options.lastModified !== undefined
      ? Number(options.lastModified) : Date.now();
  }
  get name() { return this.#name; }
  get lastModified() { return this.#lastModified; }
  get [Symbol.toStringTag]() { return 'File'; }
}

// ---------------------------------------------------------------------------
// Body mixin
// ---------------------------------------------------------------------------

const kBody = Symbol('body');
const kBodyUsed = Symbol('bodyUsed');

function normalizeBodySource(body) {
  // Returns { stream, contentType, length } from a BodyInit.
  if (body === null || body === undefined) return null;
  const encoder = new TextEncoder();
  if (typeof body === 'string') {
    const bytes = encoder.encode(body);
    return { stream: bytesToStream(bytes), contentType: 'text/plain;charset=UTF-8', length: bytes.length };
  }
  if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return { stream: bytesToStream(bytes), contentType: null, length: bytes.length };
  }
  if (body instanceof ArrayBuffer) {
    return { stream: bytesToStream(new Uint8Array(body)), contentType: null, length: body.byteLength };
  }
  if (body instanceof Blob) {
    return {
      stream: body.stream(),
      contentType: body.type || null,
      length: body.size,
    };
  }
  if (body instanceof FormData) {
    const { boundary, bytes } = body._encode();
    return {
      stream: bytesToStream(bytes),
      contentType: `multipart/form-data; boundary=${boundary}`,
      length: bytes.length,
    };
  }
  if (body instanceof URLSearchParams) {
    const bytes = encoder.encode(body.toString());
    return {
      stream: bytesToStream(bytes),
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
      length: bytes.length,
    };
  }
  if (body instanceof ReadableStream) {
    return { stream: body, contentType: null, length: null };
  }
  if (body && typeof body === 'object' && typeof body[Symbol.asyncIterator] === 'function') {
    const it = body[Symbol.asyncIterator]();
    const rs = new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await it.next();
          if (done) { controller.close(); return; }
          if (value instanceof Uint8Array) controller.enqueue(value);
          else if (typeof value === 'string') controller.enqueue(encoder.encode(value));
          else if (ArrayBuffer.isView(value)) controller.enqueue(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
          else if (value instanceof ArrayBuffer) controller.enqueue(new Uint8Array(value));
          else controller.enqueue(encoder.encode(String(value)));
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel(reason) {
        if (typeof it.return === 'function') await it.return(reason);
      },
    });
    return { stream: rs, contentType: null, length: null };
  }
  if (body && typeof body === 'object' && typeof body.on === 'function' && typeof body.pipe === 'function') {
    let ct = null;
    if (typeof body.getBoundary === 'function') {
      ct = `multipart/form-data; boundary=${body.getBoundary()}`;
    } else if (typeof body.getHeaders === 'function') {
      const h = body.getHeaders();
      if (h && h['content-type']) ct = h['content-type'];
    }
    const rs = new ReadableStream({
      start(controller) {
        body.on('data', (chunk) => {
          const u8 = typeof chunk === 'string'
            ? encoder.encode(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          try { controller.enqueue(u8); } catch {}
        });
        body.on('end', () => { try { controller.close(); } catch {} });
        body.on('error', (err) => { try { controller.error(err); } catch {} });
        if (typeof body.resume === 'function') body.resume();
      },
      cancel() {
        if (typeof body.destroy === 'function') body.destroy();
      },
    });
    return { stream: rs, contentType: ct, length: null };
  }
  throw new ERR_INVALID_ARG_TYPE('body',
    ['ArrayBufferView', 'ArrayBuffer', 'Blob', 'string', 'FormData', 'ReadableStream', 'URLSearchParams'],
    body);
}

function bytesToStream(bytes) {
  let offset = 0;
  const chunkSize = 65536;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      const end = Math.min(offset + chunkSize, bytes.length);
      const chunk = bytes.slice(offset, end);
      offset = end;
      controller.enqueue(chunk);
    },
  });
}

function streamToBytes(stream) {
  return new Promise((resolve, reject) => {
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    function step() {
      reader.read().then(({ value, done }) => {
        if (done) {
          const out = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { out.set(c, off); off += c.length; }
          resolve(out);
          return;
        }
        const chunk = (value instanceof Uint8Array) ? value :
          (typeof value === 'string' ? utf8Encode(value) :
           (value.buffer ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) :
            new Uint8Array(value)));
        chunks.push(chunk);
        total += chunk.length;
        step();
      }, reject);
    }
    step();
  });
}

function applyBody(target, bodyInit) {
  if (bodyInit === null || bodyInit === undefined) {
    target[kBody] = null;
    target[kBodyUsed] = false;
    target._bodyLength = null;
    target._bodyContentType = null;
    return;
  }
  const { stream, contentType, length } = normalizeBodySource(bodyInit);
  target[kBody] = stream;
  target[kBodyUsed] = false;
  target._bodyLength = length;
  target._bodyContentType = contentType;
}

const BodyMixin = {
  get body() { return this[kBody]; },
  get bodyUsed() { return this[kBodyUsed]; },

  async arrayBuffer() {
    const bytes = await consumeBody(this);
    const ab = new ArrayBuffer(bytes.length);
    new Uint8Array(ab).set(bytes);
    return ab;
  },

  async bytes() {
    return consumeBody(this);
  },

  async blob() {
    const bytes = await consumeBody(this);
    const type = this.headers.get('content-type') || '';
    return new Blob([bytes], { type });
  },

  async text() {
    const bytes = await consumeBody(this);
    return utf8Decode(bytes);
  },

  async json() {
    const text = await this.text();
    return JSON.parse(text);
  },

  async formData() {
    const bytes = await consumeBody(this);
    const ct = this.headers.get('content-type') || '';
    if (ct.startsWith('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(utf8Decode(bytes));
      const fd = new FormData();
      for (const [k, v] of params) fd.append(k, v);
      return fd;
    }
    const m = /multipart\/form-data;\s*boundary=([^;\s]+)/i.exec(ct);
    if (m) {
      return FormData._parseMultipart(bytes, m[1].trim().replace(/^"|"$/g, ''));
    }
    throw new TypeError('Response body is not form data');
  },
};

async function consumeBody(target) {
  if (target[kBody] === null) return new Uint8Array(0);
  if (target[kBodyUsed]) {
    throw new TypeError('Body has already been consumed');
  }
  target[kBodyUsed] = true;
  return streamToBytes(target[kBody]);
}

function cloneBody(body) {
  if (body === null) return null;
  const [a, b] = body.tee();
  return [a, b];
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

const kRequest = Symbol('request');
const kSignal = Symbol('signal');

const standardMethods = new Set([
  'DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT',
]);

class Request {
  constructor(input, init = {}) {
    this[kBodyUsed] = false;
    this[kBody] = null;
    if (input instanceof Request) {
      // Copy the request.
      this[kRequest] = {
        method: init.method !== undefined ? String(init.method).toUpperCase() : input.method,
        url: input.url,
        headers: new Headers(input.headers),
        mode: init.mode ?? input.mode,
        credentials: init.credentials ?? input.credentials,
        cache: init.cache ?? input.cache,
        redirect: init.redirect ?? input.redirect,
        referrer: init.referrer ?? input.referrer,
        referrerPolicy: init.referrerPolicy ?? input.referrerPolicy,
        integrity: init.integrity ?? input.integrity,
        keepalive: init.keepalive ?? input.keepalive,
        signal: init.signal ?? input.signal,
        duplex: init.duplex ?? input.duplex ?? 'half',
      };
      if (init.body !== undefined && init.body !== null) {
        if (init.body instanceof ReadableStream || (typeof init.body === 'object' && typeof init.body[Symbol.asyncIterator] === 'function')) {
          if (init.duplex !== 'half') {
            throw new TypeError('RequestInit: duplex option is required when sending a body.');
          }
        }
        const normalized = normalizeBodySource(init.body);
        this[kBody] = normalized.stream;
        this._bodyLength = normalized.length;
        if (normalized.contentType && !this[kRequest].headers.has('content-type')) {
          this[kRequest].headers.set('content-type', normalized.contentType);
        }
      } else {
        this[kBody] = input[kBody];
        this._bodyLength = input._bodyLength;
      }
      this[kSignal] = this[kRequest].signal ?? null;
      return;
    }
    let url;
    try {
      url = new URL(String(input));
    } catch {
      throw new ERR_INVALID_URL(String(input));
    }
    const method = init.method !== undefined ? String(init.method).toUpperCase() : 'GET';
    if (!standardMethods.has(method) && !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) {
      throw new TypeError(`Invalid method: ${method}`);
    }
    const headers = new Headers(init.headers);
    let bodyStream = null;
    let contentType = null;
    let length = null;
    if (init.body !== null && init.body !== undefined) {
      if (method === 'GET' || method === 'HEAD') {
        throw new TypeError('Request with GET/HEAD method cannot have a body');
      }
      if (init.body instanceof ReadableStream || (typeof init.body === 'object' && typeof init.body[Symbol.asyncIterator] === 'function')) {
        if (init.duplex !== 'half') {
          throw new TypeError('RequestInit: duplex option is required when sending a body.');
        }
      }
      const normalized = normalizeBodySource(init.body);
      bodyStream = normalized.stream;
      contentType = normalized.contentType;
      length = normalized.length;
      if (contentType && !headers.has('content-type')) {
        headers.set('content-type', contentType);
      }
    }
    this[kRequest] = {
      method,
      url: url.href,
      headers,
      mode: init.mode ?? 'cors',
      credentials: init.credentials ?? 'same-origin',
      cache: init.cache ?? 'default',
      redirect: init.redirect ?? 'follow',
      referrer: init.referrer ?? 'about:client',
      referrerPolicy: init.referrerPolicy ?? '',
      integrity: init.integrity ?? '',
      keepalive: init.keepalive ?? false,
      signal: init.signal ?? null,
      duplex: init.duplex ?? 'half',
    };
    this[kBody] = bodyStream;
    this._bodyLength = length;
    this[kSignal] = init.signal ?? null;
  }

  get method() { return this[kRequest].method; }
  get url() { return this[kRequest].url; }
  get headers() { return this[kRequest].headers; }
  get destination() { return ''; }
  get referrer() { return this[kRequest].referrer; }
  get referrerPolicy() { return this[kRequest].referrerPolicy; }
  get mode() { return this[kRequest].mode; }
  get credentials() { return this[kRequest].credentials; }
  get cache() { return this[kRequest].cache; }
  get redirect() { return this[kRequest].redirect; }
  get integrity() { return this[kRequest].integrity; }
  get keepalive() { return this[kRequest].keepalive; }
  get signal() { return this[kSignal]; }
  get [Symbol.toStringTag]() { return 'Request'; }
  get duplex() { return this[kRequest].duplex; }

  clone() {
    if (this[kBodyUsed]) {
      throw new TypeError('Request body is disturbed');
    }
    const clone = new Request(this.url, {
      method: this.method,
      headers: this.headers,
      signal: this.signal,
    });
    if (this[kBody]) {
      const [a, b] = cloneBody(this[kBody]);
      this[kBody] = a;
      clone[kBody] = b;
      clone[kBodyUsed] = false;
    }
    return clone;
  }
}

Object.defineProperties(Request.prototype, Object.getOwnPropertyDescriptors(BodyMixin));
Object.defineProperty(Request.prototype, Symbol.for('nodejs.util.inspect.custom'), {
  value() {
    return `Request { method: '${this.method}', url: '${this.url}' }`;
  },
  configurable: true,
});

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

const kResponseStatus = Symbol('status');
const kResponseStatusText = Symbol('statusText');
const kResponseHeaders = Symbol('headers');
const kResponseType = Symbol('type');
const kResponseUrl = Symbol('url');
const kResponseRedirected = Symbol('redirected');

class Response {
  constructor(body = null, init = undefined) {
    this[kBodyUsed] = false;
    this[kBody] = null;
    this[kResponseHeaders] = new Headers(init && init.headers);
    let status = 200;
    let statusText = '';
    if (init) {
      if (init.status !== undefined) {
        status = Number(init.status);
        if (!Number.isInteger(status) || status < 200 || status > 599) {
          throw new RangeError(`init.status must be in the range 200-599, got ${init.status}`);
        }
      }
      if (init.statusText !== undefined) {
        statusText = String(init.statusText);
        if (/[^\t\x20-\x7e\x80-\xff]/.test(statusText)) {
          throw new TypeError('init.statusText contains invalid characters');
        }
      }
    }
    this[kResponseStatus] = status;
    this[kResponseStatusText] = statusText;
    if (body !== null && body !== undefined) {
      const normalized = normalizeBodySource(body);
      this[kBody] = normalized.stream;
      this._bodyLength = normalized.length;
      if (normalized.contentType && !this[kResponseHeaders].has('content-type')) {
        this[kResponseHeaders].set('content-type', normalized.contentType);
      }
    }
    this[kResponseUrl] = init && init.url !== undefined ? String(init.url) : '';
    this[kResponseType] = 'default';
    this[kResponseRedirected] = false;
  }

  get url() { return this[kResponseUrl]; }
  get status() { return this[kResponseStatus]; }
  get statusText() { return this[kResponseStatusText]; }
  get headers() { return this[kResponseHeaders]; }
  get ok() {
    const s = this[kResponseStatus];
    return s >= 200 && s < 300;
  }
  get redirected() { return this[kResponseRedirected]; }
  get type() { return this[kResponseType]; }
  get [Symbol.toStringTag]() { return 'Response'; }

  _setUrl(url) { this[kResponseUrl] = url; }
  _setRedirected(v) { this[kResponseRedirected] = v; }

  clone() {
    if (this[kBodyUsed]) {
      throw new TypeError('Response body is disturbed');
    }
    const clone = new Response(null, {
      status: this[kResponseStatus],
      statusText: this[kResponseStatusText],
      headers: this[kResponseHeaders],
    });
    if (this[kBody]) {
      const [a, b] = cloneBody(this[kBody]);
      this[kBody] = a;
      clone[kBody] = b;
      clone[kBodyUsed] = false;
    }
    clone._setUrl(this[kResponseUrl]);
    clone._setRedirected(this[kResponseRedirected]);
    return clone;
  }

  static error() {
    const r = new Response(null, { status: 0 });
    r[kResponseType] = 'error';
    return r;
  }

  static json(data, init = undefined) {
    const body = JSON.stringify(data);
    const headers = new Headers(init && init.headers);
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    return new Response(body, { ...init, headers });
  }

  static redirect(url, status = 302) {
    const u = new URL(String(url));
    if (![301, 302, 303, 307, 308].includes(status)) {
      throw new RangeError(`Invalid status code ${status} for redirect`);
    }
    return new Response(null, {
      status,
      headers: { location: u.href },
    });
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `Response { status: ${this.status}, statusText: '${this.statusText}' }`;
  }
}

Object.defineProperties(Response.prototype, Object.getOwnPropertyDescriptors(BodyMixin));

// ---------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------

const kResponse = Symbol('response');

async function fetch(input, init = {}) {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);

  // Abort support: if the signal is already aborted, reject with its reason.
  const signal = request.signal;
  if (signal && signal.aborted) {
    throw signal.reason ?? new AbortError();
  }

  if (url.protocol === 'data:') {
    const response = dataUrlToResponse(url.href);
    response._setUrl(url.href);
    return response;
  }

  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return httpFetchWithRedirects(request, url, signal);
  }

  throw new TypeError(`fetch: unsupported URL protocol '${url.protocol}'`);
}

function dataUrlToResponse(dataUrl) {
  // data:[<mediatype>][;base64],<data>
  const match = /^data:([^,]*)?(,(.*))?$/s.exec(dataUrl);
  if (!match) throw new TypeError('Invalid data URL');
  let meta = match[1] || 'text/plain';
  let data = match[3] ?? '';
  let isBase64 = false;
  if (/; *base64 *$/i.test(meta)) {
    meta = meta.replace(/; *base64 *$/i, '');
    isBase64 = true;
  }
  let bytes;
  if (isBase64) {
    // Buffer-based base64 decode (accepts URL-safe and standard alphabets).
    let b64 = data;
    try { b64 = decodeURIComponent(data); } catch {}
    const buf = Buffer.from(b64, 'base64');
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  } else {
    const decoded = (() => {
      try { return decodeURIComponent(data); }
      catch { return data.replace(/\+/g, ' '); }
    })();
    bytes = utf8Encode(decoded);
  }
  const headers = new Headers();
  const type = meta && meta.trim() ? meta.trim() : 'text/plain;charset=UTF-8';
  try { headers.set('content-type', type); } catch { headers.set('content-type', 'text/plain;charset=US-ASCII'); }
  headers.set('content-length', String(bytes.length));
  const response = new Response(bytes, { status: 200, headers });
  return response;
}

async function httpFetchWithRedirects(request, url, signal) {
  const redirectMode = request.redirect || 'follow';
  let currentReq = request;
  let currentUrl = url;
  for (let hops = 0; hops < 20; hops++) {
    const res = await httpFetch(currentReq, currentUrl, signal);
    const status = res.status;
    const isRedirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    const loc = isRedirect ? res.headers.get('location') : null;
    if (!isRedirect || !loc) {
      if (hops > 0) res._setRedirected(true);
      return res;
    }
    if (redirectMode === 'manual') return res;
    if (res.body && typeof res.body.cancel === 'function') {
      res.body.cancel().catch(() => {});
    }
    if (redirectMode === 'error') {
      throw new TypeError('fetch failed: unexpected redirect');
    }
    const nextUrl = new URL(loc, currentUrl);
    let nextMethod = currentReq.method;
    let nextBody = currentReq._body;
    const nextHeaders = new Headers(currentReq.headers);
    if (status === 303 || ((status === 301 || status === 302) && nextMethod === 'POST')) {
      nextMethod = 'GET';
      nextBody = null;
      nextHeaders.delete('content-length');
      nextHeaders.delete('content-type');
    }
    if (nextUrl.origin !== currentUrl.origin) {
      nextHeaders.delete('authorization');
    }
    currentUrl = nextUrl;
    currentReq = new Request(nextUrl.href, {
      method: nextMethod,
      headers: nextHeaders,
      redirect: redirectMode,
      signal,
    });
    if (nextBody && nextMethod !== 'GET' && nextMethod !== 'HEAD') {
      currentReq._body = nextBody;
    }
  }
  throw new TypeError('fetch failed: redirect count exceeded');
}

function httpFetch(request, url, signal) {
  const isHttps = url.protocol === 'https:';
  let mod;
  try {
    mod = require(isHttps ? 'https' : 'http');
  } catch {
    return Promise.reject(new TypeError(
      `fetch: ${url.protocol}// transport is not available in this Cork build`));
  }
  const headers = {};
  for (const [name, value] of request.headers) {
    headers[name] = value;
  }
  if (request.body && headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) {
    if (typeof request._bodyLength === 'number') {
      headers['content-length'] = String(request._bodyLength);
    } else {
      headers['transfer-encoding'] = 'chunked';
    }
  }
  const options = {
    method: request.method,
    headers,
    hostname: url.hostname,
    port: url.port || (isHttps ? 443 : 80),
    path: (url.pathname || '/') + (url.search || ''),
    signal: signal ?? undefined,
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let reqAborted = false;
    let activeRes = null;
    let streamController = null;
    let streamClosed = false;
    const req = mod.request(options, (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      activeRes = res;
      const responseHeaders = new Headers();
      if (Array.isArray(res.rawHeaders)) {
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          try { responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]); } catch {}
        }
      } else {
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (Array.isArray(v)) { for (const item of v) responseHeaders.append(k, item); }
          else if (v !== undefined) responseHeaders.append(k, String(v));
        }
      }
      const noBody = res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304 || request.method === 'HEAD';
      let body = null;
      if (noBody) {
        res.resume();
      } else {
        body = new ReadableStream({
          start(controller) {
            streamController = controller;
            res.on('data', (chunk) => {
              if (streamClosed) return;
              const u8 = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
              try { controller.enqueue(u8); } catch {}
              if (!res.complete && controller.desiredSize !== null && controller.desiredSize <= 0) {
                res.pause();
              }
            });
            res.on('end', () => {
              if (streamClosed) return;
              streamClosed = true;
              try { controller.close(); } catch {}
            });
            res.on('error', (e) => {
              if (streamClosed) return;
              streamClosed = true;
              try { controller.error(e); } catch {}
            });
            res.on('close', () => {
              if (streamClosed) return;
              streamClosed = true;
              if (res.complete) {
                try { controller.close(); } catch {}
              } else {
                try { controller.error(new TypeError('terminated')); } catch {}
              }
            });
          },
          pull() {
            if (!streamClosed) res.resume();
          },
          cancel() {
            streamClosed = true;
            res.destroy();
            req.destroy();
          },
        }, { highWaterMark: 16 });
      }
      const response = new Response(body, {
        status: res.statusCode,
        statusText: res.statusMessage ?? '',
        headers: responseHeaders,
      });
      response._setUrl(url.href);
      process.nextTick(() => {
        if (res._readableState && res._readableState.ended && !res._readableState.endEmitted) {
          let resolved = false;
          const done = () => {
            if (resolved) return;
            resolved = true;
            process.nextTick(() => resolve(response));
          };
          res.once('end', done);
          res.once('close', done);
        } else if (res._readableState && res._readableState.ended) {
          process.nextTick(() => resolve(response));
        } else {
          resolve(response);
        }
      });
    });
    req.on('error', (e) => {
      reqAborted = true;
      if (!settled) {
        settled = true;
        reject(new TypeError('fetch failed', { cause: e }));
      }
    });
    if (signal) {
      signal.addEventListener('abort', () => {
        const abortErr = signal.reason ?? new AbortError();
        reqAborted = true;
        req.destroy();
        if (activeRes) activeRes.destroy();
        if (streamController && !streamClosed) {
          streamClosed = true;
          try { streamController.error(abortErr); } catch {}
        }
        if (!settled) {
          settled = true;
          reject(abortErr);
        }
      }, { once: true });
    }
    if (request.body) {
      const reader = request.body.getReader();
      function pump() {
        reader.read().then(({ value, done }) => {
          if (reqAborted) return;
          if (done) { req.end(); return; }
          req.write(Buffer.from(value.buffer ?? value, value.byteOffset ?? 0, value.length ?? value.byteLength));
          pump();
        }, (e) => { reqAborted = true; if (!settled) { settled = true; reject(e); } });
      }
      pump();
    } else {
      req.end();
    }
  });
}

function concat(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c instanceof Uint8Array ? c : new Uint8Array(c), off);
    off += c.length;
  }
  return out;
}

module.exports = {
  Headers,
  Blob,
  File,
  FormData,
  Request,
  Response,
  fetch,
  kBody,
  kBodyUsed,
};
