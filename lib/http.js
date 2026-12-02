'use strict';

const agentModule = require('_http_agent');
const { Agent } = agentModule;
const { ClientRequest } = require('_http_client');
const common = require('_http_common');
if (/\bhttp\b/i.test(process.env.NODE_DEBUG || '')) {
  process.stderr.write("Setting the NODE_DEBUG environment variable to 'http' can expose sensitive data (such as passwords, tokens and authentication headers) in the resulting log.\n");
}
const { IncomingMessage } = require('_http_incoming');
const { OutgoingMessage, validateHeaderName, validateHeaderValue } = require('_http_outgoing');
const { Server, ServerResponse, STATUS_CODES } = require('_http_server');

const METHODS = [
  'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD',
  'LINK', 'LOCK', 'M-SEARCH', 'MERGE', 'MKACTIVITY', 'MKCALENDAR', 'MKCOL',
  'MOVE', 'NOTIFY', 'OPTIONS', 'PATCH', 'POST', 'PROPFIND', 'PROPPATCH',
  'PURGE', 'PUT', 'QUERY', 'REBIND', 'REPORT', 'SEARCH', 'SOURCE', 'SUBSCRIBE',
  'TRACE', 'UNBIND', 'UNLINK', 'UNLOCK', 'UNSUBSCRIBE',
];

let maxHeaderSize = common.getDefaultMaxHeaderSize();

function createServer(options, requestListener) {
  return new Server(options, requestListener);
}

function request(url, options, cb) {
  return new ClientRequest(url, options, cb);
}

function get(url, options, cb) {
  const req = request(url, options, cb);
  req.end();
  return req;
}

function setMaxIdleHTTPParsers(max) {
  // No-op hook compatibility for test-http-set-max-idle-http-parser.
  if (typeof max !== 'number' || !Number.isInteger(max) || max <= 0) {
    const { ERR_INVALID_ARG_TYPE, ERR_OUT_OF_RANGE } = require('internal/errors').codes;
    if (typeof max !== 'number') throw new ERR_INVALID_ARG_TYPE('max', 'number', max);
    throw new ERR_OUT_OF_RANGE('max', '> 0', max);
  }
  common.parsers.max = max;
}

module.exports = {
  _connectionListener: Server.prototype._onConnection,
  METHODS,
  STATUS_CODES,
  Agent,
  get globalAgent() { return agentModule.globalAgent; },
  set globalAgent(v) { agentModule.globalAgent = v; },
  ClientRequest,
  IncomingMessage,
  OutgoingMessage,
  Server,
  ServerResponse,
  createServer,
  request,
  get,
  validateHeaderName,
  validateHeaderValue,
  setMaxIdleHTTPParsers,
  get maxHeaderSize() { return maxHeaderSize; },
  _extend: Object.assign,
  parsers: common.parsers,
  kIncomingMessage: common.kIncomingMessage,
  get WebSocket() { return globalThis.WebSocket; },
  get CloseEvent() { return globalThis.CloseEvent; },
  get MessageEvent() { return globalThis.MessageEvent; },
};
