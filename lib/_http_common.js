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
    // chunked incremental state
    this._chunkState = 'size';
    this._chunkRemaining = 0;
    this._reason = '';
  }

  initialize(type) {
    this.type = type;
    this._buf = '';
    this._state = 'IDLE';
    this._headers = [];
    this._url = '';
    this.incoming = null;
    this.outgoing = null;
    this._trailerLines = null;
    this._chunkState = 'size';
    this._chunkRemaining = 0;
  }

  execute(buffer) {
    if (buffer && buffer.length > 0) {
      this._buf += buffer.toString('latin1');
    }
    const n = this._run();
    if (n === -1) {
      const err = new Error('Parse Error: ' + this._reason);
      err.code = 'HPE_PARSE_ERROR';
      err.reason = this._reason;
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
    }
    this._state = 'FINISHED';
  }

  close() {}

  // Node's parser.getCurrentBuffer(): bytes consumed so far (we track the
  // tail for upgrade/CONNECT bodyHead). Not critical; return 0.
  getCurrentBuffer() { return this._buf; }
  resume() {}
  pause() {}
  consume() {}
  unconsume() {}

  _fail(reason) {
    this._reason = reason;
    this._state = 'ERROR';
    return -1;
  }

  // Process the buffer; returns the number of bytes of input consumed (0 when
  // more data is needed). Consumes whole messages; partial head/body data
  // remains in _buf.
  _run() {
    let consumedOffset = 0;
    for (;;) {
      if (this._state === 'IDLE') {
        if (this._buf.length === 0) return consumedOffset;
        const sep = this._buf.indexOf('\r\n\r\n');
        if (sep === -1) return consumedOffset; // head not complete yet
        const headStr = this._buf.slice(0, sep);
        const rest = this._buf.slice(sep + 4);
        const lines = headStr.split('\r\n');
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

        const headers = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line.length === 0) continue;
          const idx = line.indexOf(':');
          if (idx <= 0) continue;
          headers.push(line.slice(0, idx), line.slice(idx + 1).replace(/^ +/, ''));
        }
        this._headers = headers;
        this._url = meta.url;

        let contentLength = null;
        let chunked = false;
        let connection = '';
        for (let i = 0; i < headers.length; i += 2) {
          const name = headers[i].toLowerCase();
          const value = headers[i + 1];
          if (name === 'content-length') {
            contentLength = parseInt(value, 10);
            if (Number.isNaN(contentLength)) return this._fail('Invalid Content-Length');
          } else if (name === 'transfer-encoding') {
            if (matchToken(value, 'chunked')) chunked = true;
          } else if (name === 'connection') {
            connection = value.toLowerCase();
          }
        }

        const status = meta.statusCode;
        let bodyMode = 'none';
        if (chunked) {
          bodyMode = 'chunked';
          this._chunkState = 'size';
          this._chunkRemaining = 0;
        } else if (contentLength !== null) {
          bodyMode = 'length';
          this._remaining = contentLength;
        } else if (this.type === RESPONSE &&
                   status !== 204 && status !== 304 &&
                   !(status >= 100 && status < 200)) {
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
        if (this.onHeaders) {
          this.onHeaders(headers, this.type === RESPONSE ? '' : meta.url);
        }
        const upgrade = (this.type === RESPONSE && meta.statusCode === 101) ||
                        (this.type === REQUEST && /(?:^|\W)upgrade(?:$|\W)/i.test(connection));
        let bodySkip = false;
        if (this.onHeadersComplete) {
          const ret = this.onHeadersComplete(
            meta.versionMajor, meta.versionMinor, headers,
            meta.method, this.type === RESPONSE ? '' : meta.url,
            meta.statusCode, meta.statusMessage, upgrade, shouldKeepAlive);
          if (ret === 1 || ret === 2) bodySkip = true;
        }

        if (bodySkip || bodyMode === 'none') {
          this._state = 'BODY-NONE';
        } else if (bodyMode === 'length' && this._remaining === 0) {
          this._state = 'BODY';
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
          if (this._remaining === 0) {
            this._finishIncoming();
            continue;
          }
          return consumedOffset;
        }
        if (this._bodyMode === 'chunked') {
          const r = this._runChunked(consumedOffset);
          consumedOffset = r.consumed;
          if (r.error) return this._fail(r.error);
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
        this._state = 'IDLE';
        this._bodyMode = 'none';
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
      if (this._chunkState === 'size') {
        const nl = this._buf.indexOf('\r\n');
        if (nl === -1) return { consumed, complete: false };
        const sizeLine = this._buf.slice(0, nl);
        const semi = sizeLine.indexOf(';');
        const sizeStr = (semi === -1 ? sizeLine : sizeLine.slice(0, semi)).trim();
        const size = parseInt(sizeStr, 16);
        if (Number.isNaN(size) || size < 0) {
          return { consumed, complete: false, error: 'Invalid chunk size' };
        }
        this._buf = this._buf.slice(nl + 2);
        consumed += nl + 2;
        if (size === 0) {
          // Final chunk: consume trailers through the blank line.
          let tp = 0;
          const trailers = [];
          for (;;) {
            const te = this._buf.indexOf('\r\n', tp);
            if (te === -1) {
              // Incomplete trailer section: keep it pending; the size line
              // and chunk data are consumed.
              this._trailerLines = trailers;
              this._chunkState = 'size';
              return { consumed, complete: false };
            }
            if (te === tp) {
              this._buf = this._buf.slice(te + 2);
              consumed += te + 2;
              this._trailerLines = trailers;
              this._chunkState = 'size';
              return { consumed, complete: true };
            }
            const line = this._buf.slice(tp, te);
            const idx = line.indexOf(':');
            if (idx > 0) trailers.push(line);
            tp = te + 2;
          }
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
      }
      if (this._chunkRemaining > 0) {
        return { consumed, complete: false };
      }
      // Consume the CRLF that follows the chunk data.
      if (this._buf.length < 2) return { consumed, complete: false };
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
    this._headers = [];
    this._url = '';
    if (stream !== null && !stream[kSkipPendingData]) {
      if (this._pendingTrailers && this._pendingTrailers.length) {
        stream._addHeaderLines(this._pendingTrailers, this._pendingTrailers.length);
        this._pendingTrailers = null;
      }
      stream.complete = true;
      if (this.onMessageComplete) this.onMessageComplete();
      stream.push(null);
    }
    this.incoming = null;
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
  if (parser.maxHeaderPairs > 0) n = Math.min(n, parser.maxHeaderPairs);

  incoming._addHeaderLines(headers, n);

  if (typeof method === 'string') {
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
    stream.push(null);
  }
  readStart(parser.socket);
}

const parsers = {
  _pool: [],
  alloc() {
    const parser = this._pool.pop() || new JSHTTPParser();
    cleanParser(parser);
    parser.onMessageBegin = null;
    parser.onHeaders = parserOnHeaders;
    parser.onHeadersComplete = parserOnHeadersComplete;
    parser.onBody = parserOnBody;
    parser.onMessageComplete = parserOnMessageComplete;
    return parser;
  },
  free(parser) {
    if (this._pool.length < 1000) {
      this._pool.push(parser);
      return true;
    }
    return false;
  },
};

function cleanParser(parser) {
  parser._headers = [];
  parser._url = '';
  parser.socket = null;
  parser.incoming = null;
  parser.outgoing = null;
  parser.maxHeaderPairs = MAX_HEADER_PAIRS;
  parser.onMessageBegin = null;
  parser.onTimeout = null;
  parser._consumed = false;
  parser.onIncoming = null;
  parser.joinDuplicateHeaders = null;
}

function freeParser(parser, req, socket) {
  if (parser) {
    parser.onHeaders = null;
    parser.onHeadersComplete = null;
    parser.onBody = null;
    parser.onMessageComplete = null;
    cleanParser(parser);
    if (parsers.free(parser) === false) {
      // Let the GC collect it; close() is a no-op in our parser.
    }
  }
  if (req) req.parser = null;
  if (socket) socket.parser = null;
}

module.exports = {
  _checkInvalidHeaderChar: checkInvalidHeaderChar,
  _checkIsHttpToken: checkIsHttpToken,
  chunkExpression: /(?:^|\W)chunked(?:$|\W)/i,
  continueExpression: /(?:^|\W)100-continue(?:$|\W)/i,
  CRLF: '\r\n',
  freeParser,
  parsers,
  kIncomingMessage,
  kSkipPendingData,
  HTTPParser: { REQUEST, RESPONSE },
  JSHTTPParser,
};
