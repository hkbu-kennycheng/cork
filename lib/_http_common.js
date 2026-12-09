'use strict';

// Cork — port of Node's lib/_http_common.js.
//
// Cork has NO C http_parser binding, so this module ships a pure-JS HTTP/1.x
// message parser exposed behind a Node-HTTPParser-compatible interface:
//   parser.initialize(type, resource, maxHeaderSize, lenientFlags)
//   parser.execute(buffer)            -> bytes consumed (>=0) or Error
//   parser.finish()                   -> signal end-of-input
//   parser.close()
//   events: onMessageBegin, onHeaders(headersArray, url),
//           onHeadersComplete(versionMajor, versionMinor, headersArray,
//                             method, url, statusCode, statusMessage,
//                             upgrade, shouldKeepAlive),
//           onBody(buffer), onMessageComplete()
//   fields: .socket, .incoming, .outgoing, .maxHeaderPairs,
//           .joinDuplicateHeaders, .onIncoming, ._headers, ._url
//
// Everything above the parser (IncomingMessage/ServerResponse/Agent/Client
// Request/Server) is a faithful port of Node v24 so the parallel test suite
// sees identical event ordering.

const { Buffer } = require('buffer');

const kSkipPendingData = Symbol('SkipPendingData');
const kIncomingMessage = Symbol('IncomingMessage');

const MAX_HEADER_PAIRS = 2000;

const tokenRegExp = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;

function checkIsHttpToken(val) {
  if (val.length >= 10) {
    return tokenRegExp.test(val);
  }
  if (val.length === 0) return false;
  for (let i = 0; i < val.length; i++) {
    const c = val.charCodeAt(i);
    if (
      (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x21 || c === 0x23 || c === 0x24 || c === 0x25 || c === 0x26 ||
      c === 0x27 || c === 0x2a || c === 0x2b || c === 0x2d || c === 0x2e ||
      c === 0x5e || c === 0x5f || c === 0x60 || c === 0x7c || c === 0x7e
    ) continue;
    return false;
  }
  return true;
}

const strictHeaderCharRegex = /[^\t\x20-\x7e\x80-\xff]/;
const lenientHeaderCharRegex = /[\x00\x0a\x0d]|[^\x00-\xff]/;

function checkInvalidHeaderChar(val, lenient = false) {
  return (lenient ? lenientHeaderCharRegex : strictHeaderCharRegex).test(val);
}

const RESPONSE = 1;
const REQUEST = 2;

// The JS HTTP/1.x parser.
//
// Feed bytes with execute(buffer). The parser keeps a latin1 string buffer of
// unprocessed bytes, so framing (Content-Length / chunked) survives partial
// delivery across calls. State machine:
//   IDLE -> (head complete) HEAD -> BODY/HEAD-DONE -> IDLE (message complete)
// Body modes: 'length' (Content-Length), 'chunked', 'eof' (until close),
// 'none' (HEAD / informational / CONNECT / upgrade / 304).
class JSHTTPParser {
  constructor() {
    this.type = null;
    this.socket = null;
    this.incoming = null;
    this.outgoing = null;
    this.maxHeaderPairs = MAX_HEADER_PAIRS;
    this.joinDuplicateHeaders = null;
    this._errorCode = null;
    this.onIncoming = null;
    this._headers = [];
    this._url = '';
    this._consumed = false;

    this.onMessageBegin = null;
    this.onHeaders = null;
    this.onHeadersComplete = null;
    this.onBody = null;
    this.onMessageComplete = null;
    this.onTimeout = null;

    this._buf = '';
    this._state = 'IDLE';
    this._bodyMode = 'none';
    this._remaining = 0;
    this._headMeta = null;
    this._trailerLines = null;
    this._trailerMaxPairs = undefined;
    // chunked incremental state
    this._chunkState = 'size';
    this._chunkRemaining = 0;
    this._reason = '';
  }
  get 1() { return this.onHeaders; }
  set 1(v) { this.onHeaders = v; }
  get 2() { return this.onHeadersComplete; }
  set 2(v) { this.onHeadersComplete = v; }
  get 3() { return this.onBody; }
  set 3(v) { this.onBody = v; }
  get 4() { return this.onMessageComplete; }
  set 4(v) { this.onMessageComplete = v; }

  initialize(type, resource, maxHeaderSize, lenientFlags) {
    this.type = type;
    this._stopped = false;
    this.maxHeaderSize = (typeof maxHeaderSize === 'number' && maxHeaderSize > 0) ? maxHeaderSize : getDefaultMaxHeaderSize();
    this._insecure = Boolean(lenientFlags || this.insecureHTTPParser);
    this._buf = '';
    this._state = 'IDLE';
    this._headers = [];
    this._url = '';
    this.incoming = null;
    this.outgoing = null;
    this._trailerLines = null;
    this._trailerMaxPairs = undefined;
    this._chunkState = 'size';
    this._chunkRemaining = 0;
  }

  execute(buffer, start, length) {
    if (buffer && buffer.length > 0) {
      const slice = (start !== undefined || length !== undefined)
        ? buffer.subarray(start || 0, length !== undefined ? (start || 0) + length : buffer.length)
        : buffer;
      if (slice.length > 0) this._buf += slice.toString('latin1');
    }
    if (this._state !== 'ERROR') {
      this._errorCode = null;
      this._errorOffset = null;
    }
    const n = this._run();
    if (n === -1) {
      const err = new Error('Parse Error: ' + (this._reason || 'Parse error'));
      err.code = this._errorCode || 'HPE_PARSE_ERROR';
      err.reason = this._reason;
      err.bytesParsed = this._errorOffset != null ? this._errorOffset : 0;
      if (buffer) err.rawPacket = buffer;
      return err;
    }
    return n;
  }

  // End of input: complete any 'eof' body.
  finish() {
    if (this._state === 'BODY' && this._bodyMode === 'eof') {
      if (this._buf.length > 0) {
        if (this.onBody) this.onBody(Buffer.from(this._buf, 'latin1'));
        this._buf = '';
      }
      this._finishIncoming();
    } else if ((this._state === 'IDLE' && this._buf.length > 0) ||
               (this._state === 'BODY' && this._bodyMode !== 'eof')) {
      this._state = 'ERROR';
      const err = new Error('Parse Error: Invalid EOF state');
      err.code = 'HPE_INVALID_EOF_STATE';
      return err;
    }
    this._state = 'FINISHED';
  }

  close() {}
  free() {
    if (parsers.free(this) === false) {
      this.close();
    }
  }

  // Node's parser.getCurrentBuffer(): bytes consumed so far (we track the
  // tail for upgrade/CONNECT bodyHead). Not critical; return 0.
  getCurrentBuffer() { return this._buf; }
  resume() {}
  pause() {}
  consume() {}
  unconsume() {}

  _fail(reason, code) {
    this._reason = reason;
    if (code) this._errorCode = code;
    this._state = 'ERROR';
    return -1;
  }

  // Process the buffer; returns the number of bytes of input consumed (0 when
  // more data is needed). Consumes whole messages; partial head/body data
  // remains in _buf.
  _run() {
    let consumedOffset = 0;
    for (;;) {
      if (this._stopped) return consumedOffset;
      if (this._state === 'IDLE') {
        const trimmed = this._buf.replace(/^[\r\n]+/, '');
        const skipped = this._buf.length - trimmed.length;
        if (skipped > 0) {
          this._buf = trimmed;
          consumedOffset += skipped;
        }
        if (this._buf.length === 0) return consumedOffset;
        if (this.type === RESPONSE) {
          const valid = 'HTTP/'.startsWith(this._buf.slice(0, 5)) ||
                        'RTSP/'.startsWith(this._buf.slice(0, 5)) ||
                        'ICE/'.startsWith(this._buf.slice(0, 4));
          if (!valid &&
              !this._buf.startsWith('HTTP/') &&
              !this._buf.startsWith('RTSP/') &&
              !this._buf.startsWith('ICE/')) {
            this._reason = 'Expected HTTP/, RTSP/ or ICE/';
            this._errorCode = 'HPE_INVALID_CONSTANT';
            this._state = 'ERROR';
            return -1;
          }
        }
        if (this.type === REQUEST) {
          const sp = this._buf.indexOf(' ');
          if (sp === 0) {
            this._reason = 'Invalid method encountered';
            this._errorCode = 'HPE_INVALID_METHOD';
            this._errorOffset = consumedOffset;
            this._state = 'ERROR';
            return -1;
          }
          const methodPrefix = sp === -1 ? this._buf : this._buf.slice(0, sp);
          for (let mi = 0; mi < methodPrefix.length; mi++) {
            const ch = methodPrefix[mi];
            if (!((ch >= 'A' && ch <= 'Z') || ch === '-')) {
              this._reason = 'Invalid method encountered';
              this._errorCode = 'HPE_INVALID_METHOD';
              this._errorOffset = consumedOffset + mi;
              this._state = 'ERROR';
              return -1;
            }
          }
          const firstCrLf = this._buf.indexOf('\r\n');
          if (firstCrLf !== -1) {
            const firstLine = this._buf.slice(0, firstCrLf);
            if (!/^([A-Z-]+) ([^ ]+) HTTP\/(\d+)\.(\d+)$/.test(firstLine)) {
              this._reason = 'Invalid method encountered';
              this._errorCode = 'HPE_INVALID_METHOD';
              this._errorOffset = consumedOffset + 1;
              this._state = 'ERROR';
              return -1;
            }
          }
        }
        if (!this._insecure) {
          const lf = this._buf.indexOf('\n');
          if (lf !== -1 && (lf === 0 || this._buf[lf - 1] !== '\r')) {
            this._reason = 'Missing expected CR after line';
            this._errorCode = 'HPE_CR_EXPECTED';
            this._errorOffset = consumedOffset + lf;
            this._state = 'ERROR';
            return -1;
          }
        }
        let sep = this._buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sep === -1 && this._insecure) {
          sep = this._buf.indexOf('\n\n');
          sepLen = 2;
        }
        if (sep === -1) {
          if (this._buf.length > this.maxHeaderSize) {
            this._reason = 'Header overflow';
            this._errorCode = 'HPE_HEADER_OVERFLOW';
            this._errorOffset = this._buf.length;
            this._state = 'ERROR';
            return -1;
          }
          return consumedOffset; // head not complete yet
        }
        if (sep > this.maxHeaderSize) {
          this._reason = 'Header overflow';
          this._errorCode = 'HPE_HEADER_OVERFLOW';
          this._errorOffset = this._buf.length;
          this._state = 'ERROR';
          return -1;
        }
        const headStr = this._buf.slice(0, sep);
        const rest = this._buf.slice(sep + sepLen);
        const lines = this._insecure ? headStr.split(/\r?\n/) : headStr.split('\r\n');
        const startLine = lines.shift();

        let meta;
        if (this.type === RESPONSE) {
          const m = /^HTTP\/(\d)\.(\d+) (\d{3})(?: (.*))?$/.exec(startLine);
          if (!m) return this._fail('Invalid status line');
          meta = {
            versionMajor: +m[1], versionMinor: +m[2],
            statusCode: +m[3], statusMessage: m[4] === undefined ? '' : m[4],
            method: undefined, url: '',
          };
        } else {
          const sp1 = startLine.indexOf(' ');
          const sp2 = startLine.lastIndexOf(' ');
          if (sp1 <= 0 || sp2 <= sp1) return this._fail('Invalid request line');
          const method = startLine.slice(0, sp1);
          const url = startLine.slice(sp1 + 1, sp2);
          const ver = startLine.slice(sp2 + 1);
          const vm = /^HTTP\/(\d)\.(\d+)$/.exec(ver);
          if (!vm) return this._fail('Invalid request version');
          meta = {
            versionMajor: +vm[1], versionMinor: +vm[2],
            statusCode: undefined, statusMessage: undefined,
            method, url,
          };
        }

        if (startLine.includes('\r')) {
          this._reason = 'Expected LF after CR';
          this._errorCode = 'HPE_LF_EXPECTED';
          this._state = 'ERROR';
          return -1;
        }
        const maxPairs = this.maxHeaderPairs;
        const headers = [];
        const insecure = Boolean(this._insecure || this.insecureHTTPParser);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line.includes('\r')) {
            this._reason = 'Expected LF after CR';
            this._errorCode = 'HPE_LF_EXPECTED';
            this._state = 'ERROR';
            return -1;
          }
          if (line.length === 0) continue;
          if (insecure && (line[0] === ' ' || line[0] === '\t') && headers.length >= 2) {
            headers[headers.length - 1] += ' ' + line.trimStart();
            continue;
          }
          const idx = line.indexOf(':');
          if (idx <= 0) {
            this._reason = 'Invalid header token';
            this._errorCode = 'HPE_INVALID_HEADER_TOKEN';
            this._state = 'ERROR';
            return -1;
          }
          const hName = line.slice(0, idx);
          const hVal = line.slice(idx + 1).replace(/^[ \t]+|[ \t]+$/g, '');
          const badVal = this.lenientHeaderValueRelaxed ? /[\x00\r\n]/.test(hVal) : checkInvalidHeaderChar(hVal);
          if (!insecure && (!checkIsHttpToken(hName) || badVal)) {
            this._reason = 'Invalid header value char';
            this._errorCode = 'HPE_INVALID_HEADER_TOKEN';
            this._state = 'ERROR';
            return -1;
          }
          headers.push(hName, hVal);
        }
        this._headers = headers;
        this._url = meta.url;

        let contentLength = null;
        let chunked = false;
        let unknownTe = false;
        let firstFraming = null;
        let connection = '';
        for (let i = 0; i < headers.length; i += 2) {
          const name = headers[i].toLowerCase();
          const value = headers[i + 1];
          if (name === 'content-length') {
            if (contentLength !== null) {
              this._reason = 'Duplicate Content-Length';
              this._errorCode = 'HPE_UNEXPECTED_CONTENT_LENGTH';
              this._state = 'ERROR';
              return -1;
            }
            if (!/^\d+$/.test(value)) {
              this._reason = 'Invalid Content-Length';
              this._errorCode = 'HPE_INVALID_CONTENT_LENGTH';
              this._state = 'ERROR';
              return -1;
            }
            contentLength = parseInt(value, 10);
            if (!firstFraming) firstFraming = 'cl';
          } else if (name === 'transfer-encoding') {
            const parts = value.toLowerCase().split(',').map((pt) => pt.trim()).filter(Boolean);
            const validCodings = new Set(['chunked', 'gzip', 'x-gzip', 'deflate', 'compress', 'identity']);
            const chunkCount = parts.filter((pt) => pt === 'chunked').length;
            const hasUnknown = parts.some((pt) => !validCodings.has(pt));
            if (!insecure && this.type === REQUEST && hasUnknown && chunkCount === 0 && !chunked) {
              unknownTe = true;
            } else if (!insecure && (parts.length === 0 || hasUnknown || chunkCount > 1 || (chunkCount === 1 && chunked))) {
              this._reason = 'Duplicate Transfer-Encoding';
              this._errorCode = 'HPE_INVALID_TRANSFER_ENCODING';
              this._state = 'ERROR';
              return -1;
            }
            if (chunkCount === 1) {
              chunked = true;
              if (!firstFraming) firstFraming = 'te';
            }
          } else if (name === 'connection') {
            connection = value.toLowerCase();
          }
        }

        const status = meta.statusCode;
        if (chunked && contentLength !== null) {
          if (firstFraming === 'cl') {
            this._reason = "Transfer-Encoding can't be present with Content-Length";
            const teIdx = this._buf.toLowerCase().indexOf('transfer-encoding');
            this._errorOffset = teIdx >= 0 ? teIdx : 0;
          } else {
            this._reason = "Content-Length can't be present with Transfer-Encoding";
            const clIdx = this._buf.toLowerCase().indexOf('content-length');
            this._errorOffset = clIdx >= 0 ? clIdx : 0;
          }
          this._errorCode = 'HPE_INVALID_TRANSFER_ENCODING';
          this._state = 'ERROR';
          return -1;
        }
        let bodyMode = 'none';
        if (this.type === RESPONSE &&
            (status === 204 || status === 304 || (status >= 100 && status < 200))) {
          bodyMode = 'none';
        } else if (chunked) {
          bodyMode = 'chunked';
          this._chunkState = 'size';
          this._chunkRemaining = 0;
        } else if (contentLength !== null) {
          bodyMode = 'length';
          this._remaining = contentLength;
        } else if (this.type === RESPONSE) {
          bodyMode = 'eof';
        }

        let shouldKeepAlive = true;
        if (meta.versionMajor === 1 && meta.versionMinor === 0) {
          shouldKeepAlive = /(?:^|\W)keep-alive(?:$|\W)/i.test(connection);
        }
        if (/(?:^|\W)close(?:$|\W)/i.test(connection)) {
          shouldKeepAlive = false;
        }

        // Advance past the head.
        const headLen = sep + 4;
        this._buf = rest;
        consumedOffset += headLen;

        this._headMeta = meta;
        this._bodyMode = bodyMode;

        if (this.onMessageBegin) this.onMessageBegin();
        let hasUpgradeHeader = false;
        for (let hi = 0; hi < headers.length; hi += 2) {
          if (headers[hi].toLowerCase() === 'upgrade') { hasUpgradeHeader = true; break; }
        }
        const upgrade = (this.type === RESPONSE && meta.statusCode === 101 && hasUpgradeHeader) ||
                        (this.type === REQUEST && hasUpgradeHeader && /(?:^|\W)upgrade(?:$|\W)/i.test(connection));
        let bodySkip = false;
        let upgradeStop = false;
        this._currentMaxHeaderPairs = maxPairs;
        if (this.onHeadersComplete) {
          const methodIdx = typeof meta.method === 'string' ? methods.indexOf(meta.method) : meta.method;
          const ret = this.onHeadersComplete(
            meta.versionMajor, meta.versionMinor, headers,
            methodIdx, this.type === RESPONSE ? '' : meta.url,
            meta.statusCode, meta.statusMessage, upgrade, shouldKeepAlive);
          if (ret === -1) return -1;
          if (this._stopped) return consumedOffset;
          this._headers = [];
          this._url = '';
          if (ret === 2) {
            this._state = 'IDLE';
            this._bodyMode = 'none';
            return consumedOffset;
          }
          if (ret === 1) bodySkip = true;
        }
        if (unknownTe) {
          this._reason = 'Invalid Transfer-Encoding';
          this._errorCode = 'HPE_INVALID_TRANSFER_ENCODING';
          this._state = 'ERROR';
          return -1;
        }
        if (upgradeStop) return consumedOffset;

        if (bodySkip || bodyMode === 'none') {
          this._state = 'BODY-NONE';
        } else {
          this._state = 'BODY';
        }
        continue;
      }

      if (this._state === 'BODY') {
        if (this._bodyMode === 'length') {
          if (this._remaining === 0) {
            this._finishIncoming();
            continue;
          }
          if (this._buf.length === 0) return consumedOffset;
          const take = Math.min(this._remaining, this._buf.length);
          const piece = this._buf.slice(0, take);
          this._buf = this._buf.slice(take);
          this._remaining -= take;
          consumedOffset += take;
          if (this.onBody) this.onBody(Buffer.from(piece, 'latin1'));
          if (this._stopped || (this.outgoing && (this.outgoing.aborted || this.outgoing.destroyed))) return consumedOffset;
          if (this._remaining === 0) {
            this._finishIncoming();
            continue;
          }
          return consumedOffset;
        }
        if (this._bodyMode === 'chunked') {
          const r = this._runChunked(consumedOffset);
          consumedOffset = r.consumed;
          if (r.error) return this._fail(r.error, r.code);
          if (r.complete) {
            if (r.trailers.length) {
              const pairs = [];
              for (const line of r.trailers) {
                const idx = line.indexOf(':');
                if (idx > 0) pairs.push(line.slice(0, idx), line.slice(idx + 1).replace(/^ +/, ''));
              }
              // Node delivers trailer headers through onHeaders, and
              // parserOnMessageComplete moves parser._headers onto the
              // stream as trailers (stream.complete is true by then).
              this._currentMaxHeaderPairs = r.trMax;
              if (this.onHeaders) this.onHeaders(pairs, '');
            }
            this._finishIncoming();
            continue;
          }
          return consumedOffset;
        }
        // 'eof': deliver everything on hand, complete on finish().
        if (this._buf.length > 0) {
          const piece = this._buf;
          this._buf = '';
          if (this.onBody) this.onBody(Buffer.from(piece, 'latin1'));
        }
        return consumedOffset;
      }

      if (this._state === 'BODY-NONE') {
        this._finishIncoming();
        continue;
      }

      if (this._state === 'IDLE') continue;
      if (this._state === 'ERROR') return -1;
      if (this._state === 'FINISHED') return consumedOffset;
      return consumedOffset;
    }
  }

  // Incremental chunked-encoding parsing. Consumes complete chunks from
  // _buf, emitting body bytes as they become available; partial data stays
  // buffered for the next execute(). Returns {consumed, complete, error}.
  _runChunked(consumed) {
    for (;;) {
      if (this._chunkState === 'trailers') {
        if (this._trailerMaxPairs === undefined) {
          this._trailerMaxPairs = this.maxHeaderPairs;
        }
        const trailers = this._trailerLines || [];
        let tp = 0;
        for (;;) {
          const te = this._buf.indexOf('\r\n', tp);
          if (te === -1) {
            if (tp > 0) {
              this._buf = this._buf.slice(tp);
              consumed += tp;
            }
            this._trailerLines = trailers;
            return { consumed, complete: false };
          }
          if (te === tp) {
            this._buf = this._buf.slice(te + 2);
            consumed += te + 2;
            const trMax = this._trailerMaxPairs;
            this._trailerLines = trailers;
            this._trailerMaxPairs = undefined;
            this._chunkState = 'size';
            return { consumed, complete: true, trailers, trMax };
          }
          const line = this._buf.slice(tp, te);
          const idx = line.indexOf(':');
          if (idx > 0) trailers.push(line);
          tp = te + 2;
        }
      }
      if (this._chunkState === 'size') {
        const nl = this._buf.indexOf('\r\n');
        if (nl === -1) {
          const semiPre = this._buf.indexOf(';');
          if (semiPre !== -1 && (this._buf.length - semiPre - 1) > 16384) {
            return { consumed, complete: false, error: 'Chunk extensions overflow', code: 'HPE_CHUNK_EXTENSIONS_OVERFLOW' };
          }
          return { consumed, complete: false };
        }
        const sizeLine = this._buf.slice(0, nl);
        if (sizeLine.includes('\r') || sizeLine.includes('\n')) {
          return { consumed, complete: false, error: 'Expected LF after CR' };
        }
        const semi = sizeLine.indexOf(';');
        if (semi !== -1 && (sizeLine.length - semi - 1) > 16384) {
          return { consumed, complete: false, error: 'Chunk extensions overflow', code: 'HPE_CHUNK_EXTENSIONS_OVERFLOW' };
        }
        const rawSize = semi === -1 ? sizeLine : sizeLine.slice(0, semi);
        if (!/^[0-9a-fA-F]+$/.test(rawSize)) {
          return { consumed, complete: false, error: 'Invalid chunk size' };
        }
        const size = parseInt(rawSize, 16);
        if (Number.isNaN(size) || size < 0) {
          return { consumed, complete: false, error: 'Invalid chunk size' };
        }
        this._buf = this._buf.slice(nl + 2);
        consumed += nl + 2;
        if (size === 0) {
          this._trailerLines = [];
          this._chunkState = 'trailers';
          continue;
        }
        this._chunkRemaining = size;
        this._chunkState = 'data';
        continue;
      }

      // 'data': consume up to _chunkRemaining bytes, then the trailing CRLF.
      const avail = Math.min(this._chunkRemaining, this._buf.length);
      if (avail > 0) {
        const piece = this._buf.slice(0, avail);
        this._buf = this._buf.slice(avail);
        consumed += avail;
        this._chunkRemaining -= avail;
        if (this.onBody) this.onBody(Buffer.from(piece, 'latin1'));
        if (this._stopped || (this.outgoing && (this.outgoing.aborted || this.outgoing.destroyed))) {
          return { consumed, complete: false };
        }
      }
      if (this._chunkRemaining > 0) {
        return { consumed, complete: false };
      }
      // Consume the CRLF that follows the chunk data.
      if (this._buf.length < 2) return { consumed, complete: false };
      if (!this._buf.startsWith('\r\n')) {
        return { consumed, complete: false, error: 'Invalid character in chunk size' };
      }
      this._buf = this._buf.slice(2);
      consumed += 2;
      this._chunkState = 'size';
    }
  }

  _finishIncoming() {
    const stream = this.incoming;
    this._state = 'IDLE';
    this._bodyMode = 'none';
    this._chunkState = 'size';
    this._chunkRemaining = 0;
    if (stream !== null && !stream[kSkipPendingData]) {
      if (this._pendingTrailers && this._pendingTrailers.length) {
        stream._addHeaderLines(this._pendingTrailers, this._pendingTrailers.length);
        this._pendingTrailers = null;
      }
      stream.complete = true;
      const sock = this.socket;
      if (sock && typeof sock.cork === 'function') sock.cork();
      try {
        if (this.onMessageComplete) this.onMessageComplete();
        stream.push(null);
      } finally {
        if (sock && typeof sock.uncork === 'function') sock.uncork();
      }
    } else {
      if (stream === null && this.onMessageComplete) this.onMessageComplete();
      this.incoming = null;
    }
    this._headers = [];
    this._url = '';
  }
}

function matchToken(value, token) {
  const parts = value.split(',');
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].trim().toLowerCase() === token) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Node-compatible parser event plumbing
// ---------------------------------------------------------------------------

const { IncomingMessage, readStart, readStop } = require('_http_incoming');

function parserOnHeaders(headers, url) {
  const capacity = this.maxHeaderPairs - this._headers.length;
  if (this.maxHeaderPairs <= 0 || capacity >= headers.length) {
    this._headers.push(...headers);
  } else if (capacity > 0) {
    this._headers.push(...headers.slice(0, capacity));
  }
  this._url += url;
}

function parserOnHeadersComplete(versionMajor, versionMinor, headers, method,
                                 url, statusCode, statusMessage, upgrade,
                                 shouldKeepAlive) {
  const parser = this;
  const { socket } = parser;

  if (headers === undefined) {
    headers = parser._headers;
    parser._headers = [];
  }
  if (url === undefined) {
    url = parser._url;
    parser._url = '';
  }

  const ParserIncomingMessage = (socket && socket.server && socket.server[kIncomingMessage]) ||
                                 IncomingMessage;

  const incoming = parser.incoming = new ParserIncomingMessage(socket);
  incoming.httpVersionMajor = versionMajor;
  incoming.httpVersionMinor = versionMinor;
  incoming.httpVersion = versionMajor === 1 && versionMinor === 1 ? '1.1' : `${versionMajor}.${versionMinor}`;
  incoming.joinDuplicateHeaders = (socket && socket.server && socket.server.joinDuplicateHeaders) ||
                                  parser.joinDuplicateHeaders;
  incoming.url = url;
  incoming.upgrade = upgrade;

  let n = headers.length;
  const maxPairs = '_currentMaxHeaderPairs' in parser ? parser._currentMaxHeaderPairs : parser.maxHeaderPairs;
  if (maxPairs > 0) {
    if (parser.type === REQUEST && n > maxPairs) {
      return parser._fail('Header overflow', 'HPE_HEADER_OVERFLOW');
    }
    n = Math.min(n, maxPairs);
  }

  incoming._addHeaderLines(headers, n);

  if (typeof method === 'number') {
    incoming.method = methods[method] || null;
  } else if (typeof method === 'string') {
    incoming.method = method;
  }
  incoming.statusCode = statusCode;
  incoming.statusMessage = statusMessage;

  return parser.onIncoming(incoming, shouldKeepAlive);
}

function parserOnBody(b) {
  const stream = this.incoming;
  if (stream === null || stream[kSkipPendingData]) return;
  if (!stream._dumped) {
    const ret = stream.push(b);
    if (!ret) readStop(this.socket);
  }
}

function parserOnMessageComplete() {
  const parser = this;
  const stream = parser.incoming;

  if (stream !== null && !stream[kSkipPendingData]) {
    stream.complete = true;
    const headers = parser._headers;
    if (headers.length) {
      stream._addHeaderLines(headers, headers.length);
      parser._headers = [];
      parser._url = '';
    }
    stream.prependOnceListener('end', () => {
      process.nextTick(() => {
        if (parser.incoming === stream) parser.incoming = null;
      });
    });
    stream.push(null);
  }
  readStart(parser.socket);
}

const parsers = {
  _pool: [],
  max: 1000,
  alloc() {
    const parser = this._pool.pop() || new JSHTTPParser();
    parser._inPool = false;
    cleanParser(parser);
    parser.onMessageBegin = null;
    parser.onHeaders = parserOnHeaders;
    parser.onHeadersComplete = parserOnHeadersComplete;
    parser.onBody = parserOnBody;
    parser.onMessageComplete = parserOnMessageComplete;
    return parser;
  },
  free(parser) {
    if (parser._inPool) return false;
    if (this._pool.length < this.max) {
      parser._inPool = true;
      this._pool.push(parser);
      return true;
    }
    return false;
  },
};

function cleanParser(parser) {
  parser._buf = '';
  parser._headers = [];
  parser._url = '';
  parser._stopped = true;
  parser._insecure = false;
  parser.insecureHTTPParser = process.execArgv.includes('--insecure-http-parser');
  parser.lenientHeaderValueRelaxed = false;
  parser.socket = null;
  parser.incoming = null;
  parser.outgoing = null;
  parser.maxHeaderPairs = MAX_HEADER_PAIRS;
  parser.onMessageBegin = null;
  parser.onTimeout = null;
  parser[5] = null;
  parser._consumed = false;
  parser.onIncoming = null;
  parser.joinDuplicateHeaders = null;
}

function freeParser(parser, req, socket) {
  if (socket && socket.parser === parser) socket.parser = null;
  if (parser) {
    parser.onHeaders = null;
    parser.onHeadersComplete = null;
    parser.onBody = null;
    parser.onMessageComplete = null;
    cleanParser(parser);
    if (typeof parser.free === 'function') {
      parser.free();
    } else if (parsers.free(parser) === false) {
      parser.close();
    }
  }
  if (req) req.parser = null;
  if (socket) socket.parser = null;
}

JSHTTPParser.REQUEST = REQUEST;
JSHTTPParser.RESPONSE = RESPONSE;
JSHTTPParser.kOnHeaders = 1;
JSHTTPParser.kOnHeadersComplete = 2;
JSHTTPParser.kOnBody = 3;
JSHTTPParser.kOnMessageComplete = 4;
JSHTTPParser.kOnTimeout = 5;
JSHTTPParser.kLenientHeaderValueRelaxed = 1;
const methods = [
  'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD',
  'LINK', 'LOCK', 'M-SEARCH', 'MERGE', 'MKACTIVITY', 'MKCALENDAR', 'MKCOL',
  'MOVE', 'NOTIFY', 'OPTIONS', 'PATCH', 'POST', 'PROPFIND', 'PROPPATCH',
  'PURGE', 'PUT', 'QUERY', 'REBIND', 'REPORT', 'SEARCH', 'SOURCE', 'SUBSCRIBE',
  'TRACE', 'UNBIND', 'UNLINK', 'UNLOCK', 'UNSUBSCRIBE',
];

function getDefaultMaxHeaderSize() {
  if (typeof process !== 'undefined' && Array.isArray(process.execArgv)) {
    let val = 16384;
    for (let i = 0; i < process.execArgv.length; i++) {
      const arg = process.execArgv[i];
      if (typeof arg === 'string' && arg.startsWith('--max-http-header-size=')) {
        const n = Number(arg.slice(23));
        if (Number.isInteger(n) && n >= 0) val = n;
      }
    }
    return val;
  }
  return 16384;
}

module.exports = {
  getDefaultMaxHeaderSize,
  _checkInvalidHeaderChar: checkInvalidHeaderChar,
  _checkIsHttpToken: checkIsHttpToken,
  chunkExpression: /(?:^|\W)chunked(?:$|\W)/i,
  continueExpression: /(?:^|\W)100-continue(?:$|\W)/i,
  CRLF: '\r\n',
  freeParser,
  parsers,
  kIncomingMessage,
  kSkipPendingData,
  methods,
  HTTPParser: JSHTTPParser,
  JSHTTPParser,
};
