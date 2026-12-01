'use strict';

const { EventEmitter } = require('events');
const net = require('net');
const { validateNumber, validateOneOf } = require('internal/validators');
const { codes: { ERR_INVALID_ARG_TYPE, ERR_OUT_OF_RANGE } } = require('internal/errors');

function normalizeBuffer(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return val;
  }
  return 1000;
}

function freeSocketErrorListener(err) {
  const socket = this;
  socket.destroy();
}

class Agent extends EventEmitter {
  constructor(options) {
    super();
    if (!(this instanceof Agent)) return new Agent(options);
    this.options = { __proto__: null, ...options };
    this.defaultPort = this.options.defaultPort || 80;
    this.protocol = this.options.protocol || 'http:';
    if (this.options.noDelay === undefined) this.options.noDelay = true;
    this.requests = { __proto__: null };
    this.sockets = { __proto__: null };
    this.freeSockets = { __proto__: null };
    this.keepAliveMsecs = this.options.keepAliveMsecs || 1000;
    this.keepAlive = Boolean(this.options.keepAlive);
    this.maxSockets = this.options.maxSockets || Agent.defaultMaxSockets;
    this.maxFreeSockets = this.options.maxFreeSockets || 256;
    if (this.options.maxTotalSockets !== undefined) {
      if (typeof this.options.maxTotalSockets !== 'number') {
        throw new ERR_INVALID_ARG_TYPE('maxTotalSockets', 'number', this.options.maxTotalSockets);
      }
      if (Number.isNaN(this.options.maxTotalSockets) || this.options.maxTotalSockets <= 0) {
        throw new ERR_OUT_OF_RANGE('maxTotalSockets', '>= 1', this.options.maxTotalSockets);
      }
      this.maxTotalSockets = this.options.maxTotalSockets;
    } else {
      this.maxTotalSockets = Infinity;
    }
    this.totalSocketCount = 0;
    this.agentKeepAliveTimeoutBuffer = normalizeBuffer(this.options.agentKeepAliveTimeoutBuffer);
    this.maxCachedSessions = this.options.maxCachedSessions;
    if (this.options.scheduling === undefined) {
      this.scheduling = 'lifo';
    } else {
      validateOneOf(this.options.scheduling, 'scheduling', ['fifo', 'lifo']);
      this.scheduling = this.options.scheduling;
    }
    this._keylogEnabled = false;
    this._onKeylog = null;
    this.on('newListener', (event) => {
      if (event === 'keylog' && !this._keylogEnabled) {
        this._enableKeylog();
      }
    });
    this.on('free', (socket, options) => {
      if (socket._handle && typeof socket._handle.hasPendingRead === 'function' && socket._handle.hasPendingRead()) {
        this.removeSocket(socket, options);
        socket.destroy();
        return;
      }
      const name = this.getName(options);
      if (socket.writable && this.requests[name] && this.requests[name].length) {
        let req;
        while (this.requests[name].length) {
          const candidate = this.requests[name].shift();
          if (!candidate.destroyed && !candidate.aborted) {
            req = candidate;
            break;
          }
        }
        if (this.requests[name].length === 0) delete this.requests[name];
        if (req) {
          if (!this.sockets[name]) this.sockets[name] = [];
          if (!this.sockets[name].includes(socket)) this.sockets[name].push(socket);
          req.onSocket(socket);
          return;
        }
      }
      let reqsLen = this.requests[name] ? this.requests[name].length : 0;
      if (reqsLen === 0 && this.totalSocketCount >= this.maxTotalSockets && Object.keys(this.requests).length > 0) {
        this.removeSocket(socket, options);
        socket.destroy();
        return;
      }
      if (reqsLen === 0 && socket._httpMessage === null && this.keepAlive && socket.writable && !socket.destroyed && !socket.writableNeedDrain && socket.writableLength === 0) {
        let free = this.freeSockets[name];
        if (!free) { free = []; this.freeSockets[name] = free; }
        if (free.length >= this.maxFreeSockets) {
          this.removeSocket(socket, options);
          socket.destroy();
          return;
        }
        if (this.keepSocketAlive(socket)) {
          this._removeFromSockets(socket, name, false);
          free.push(socket);
          socket._httpAgentFree = true;
          socket.on('error', freeSocketErrorListener);
          return;
        }
      }
      this.removeSocket(socket, options);
      socket.destroy();
    });
  }

  getName(options = {}) {
    let name = options.host || options.hostname || 'localhost';
    name += ':';
    if (options.port !== undefined) name += options.port;
    name += ':';
    if (options.localAddress) name += options.localAddress;
    if (options.family === 4 || options.family === 6) name += `:${options.family}`;
    if (options.socketPath) name += `:${options.socketPath}`;
    return name;
  }

  createConnection(options, cb) {
    if (typeof options.createConnection === 'function') {
      return options.createConnection(options, cb);
    }
    return net.createConnection(options, cb);
  }

  _enableKeylog() {
    if (this._keylogEnabled) return;
    this._keylogEnabled = true;
    const onKeylog = (line, tlsSocket) => {
      this.emit('keylog', line, tlsSocket);
    };
    this._onKeylog = onKeylog;
    for (const set of [this.freeSockets, this.sockets]) {
      for (const bucket of Object.values(set)) {
        for (const socket of bucket) {
          socket.on('keylog', onKeylog);
        }
      }
    }
  }

  keepSocketAlive(socket) {
    socket.setKeepAlive(true, this.keepAliveMsecs);
    socket.unref();
    if (this.options.timeout) {
      socket.setTimeout(this.options.timeout);
      if (socket._agentOnTimeout && !socket.listeners('timeout').includes(socket._agentOnTimeout)) {
        socket.on('timeout', socket._agentOnTimeout);
      }
    }
    return true;
  }

  reuseSocket(socket, req) {
    if (socket && socket._handle && typeof socket.ref === 'function') socket.ref();
    if (socket && socket._agentOnTimeout) {
      socket.removeListener('timeout', socket._agentOnTimeout);
    }
  }

  addRequest(req, options, port, localAddress) {
    if (typeof options === 'string') {
      options = { host: options, port, localAddress };
    }
    options = Object.assign({ __proto__: null }, this.options, options);
    if (options.socketPath) options.path = options.socketPath;
    if (!options.servername && options.servername !== '') {
      options.servername = calculateServerName(options, req);
    }
    let name = this.getName(options);
    let free = this.freeSockets[name];
    if (!options.socketPath && !options.path && options.port === undefined) {
      options.port = this.defaultPort || 80;
      if (!free || !free.length) {
        name = this.getName(options);
        free = this.freeSockets[name];
      }
    }
    while (free && free.length) {
      const socket = this.scheduling === 'fifo' ? free.shift() : free.pop();
      if (free.length === 0) delete this.freeSockets[name];
      if (socket._handle && typeof socket._handle.hasPendingRead === 'function' && socket._handle.hasPendingRead()) {
        socket.destroy();
        continue;
      }
      if (!socket.destroyed && socket.writable) {
        socket._httpAgentFree = false;
        socket.removeListener('error', freeSocketErrorListener);
        if (options.highWaterMark !== undefined && socket._writableState) {
          socket._writableState.highWaterMark = options.highWaterMark;
        }
        this.reuseSocket(socket, req);
        if (!this.sockets[name]) this.sockets[name] = [];
        this.sockets[name].push(socket);
        req.onSocket(socket);
        return;
      }
    }

    const sockCount = this.sockets[name] ? this.sockets[name].length : 0;
    if (sockCount < this.maxSockets && this.totalSocketCount >= this.maxTotalSockets) {
      for (const fName of Object.keys(this.freeSockets)) {
        const fList = this.freeSockets[fName];
        if (fList && fList.length > 0) {
          const victim = fList.shift();
          this.totalSocketCount = Math.max(0, this.totalSocketCount - 1);
          victim.removeListener('error', freeSocketErrorListener);
          if (fList.length === 0) delete this.freeSockets[fName];
          victim.destroy();
          break;
        }
      }
    }
    if (sockCount >= this.maxSockets || this.totalSocketCount >= this.maxTotalSockets) {
      if (!this.requests[name]) this.requests[name] = [];
      req._agentPendingOptions = options;
      this.requests[name].push(req);
      return;
    }

    this.createSocket(req, options, (err, socket) => {
      if (err) {
        process.nextTick(() => req.destroy(err));
        return;
      }
      if (socket) req.onSocket(socket);
    });
  }

  createSocket(req, options, cb) {
    options = Object.assign({ __proto__: null }, this.options, options);
    if (options.socketPath) options.path = options.socketPath;
    if (!options.socketPath && !options.path && options.port === undefined) {
      options.port = this.defaultPort || 80;
    }
    if (!options.servername && options.servername !== '') {
      options.servername = calculateServerName(options, req);
    }
    const name = this.getName(options);
    options._agentKey = name;
    options.encoding = null;
    if (options.noDelay === undefined) options.noDelay = true;
    if (this.keepAlive) {
      options.keepAlive = true;
      options.keepAliveInitialDelay = this.keepAliveMsecs;
    }
    let handled = false;
    const onFree = () => {
      this.emit('free', socket, options);
    };
    const onClose = () => {
      this.removeSocket(socket, options);
    };
    const onTimeout = () => {
      if (!socket._httpMessage || socket._httpAgentFree || socket._httpMessage.listenerCount('timeout') === 0) {
        socket.destroy();
      }
    };
    const onRemove = () => {
      this.removeSocket(socket, options);
      socket.removeListener('close', onClose);
      socket.removeListener('free', onFree);
      socket.removeListener('timeout', onTimeout);
      if (this._onKeylog) socket.removeListener('keylog', this._onKeylog);
      socket.removeListener('agentRemove', onRemove);
    };
    let socket;
    const finishSocket = (err, sock) => {
      if (handled) return;
      handled = true;
      if (err) { cb(err); return; }
      socket = sock;
      if (!socket) {
        cb(new ERR_INVALID_ARG_TYPE('socket', 'object', socket));
        return;
      }
      if (!this.sockets[name]) this.sockets[name] = [];
      this.sockets[name].push(socket);
      this.totalSocketCount++;
      if (this.options.noDelay && typeof socket.setNoDelay === 'function') {
        socket.setNoDelay(true);
      }
      socket._agentOnTimeout = onTimeout;
      if (this._keylogEnabled && this._onKeylog) {
        socket.on('keylog', this._onKeylog);
      }
      if (this.options.timeout) {
        socket.setTimeout(this.options.timeout);
        if (!this.keepAlive) {
          socket.on('timeout', onTimeout);
        }
      }
      socket.on('free', onFree);
      socket.on('close', onClose);
      socket.on('agentRemove', onRemove);
      cb(null, socket);
    };
    const ret = this.createConnection(options, finishSocket);
    if (ret !== undefined) finishSocket(null, ret);
  }

  _removeFromSockets(socket, name, decrementTotal = true) {
    const list = this.sockets[name];
    if (!list) return;
    const idx = list.indexOf(socket);
    if (idx !== -1) {
      list.splice(idx, 1);
      if (decrementTotal) this.totalSocketCount = Math.max(0, this.totalSocketCount - 1);
      if (list.length === 0) delete this.sockets[name];
    }
  }

  removeSocket(socket, options) {
    const name = this.getName(options);
    this._removeFromSockets(socket, name);
    const free = this.freeSockets[name];
    if (free) {
      const idx = free.indexOf(socket);
      if (idx !== -1) {
        free.splice(idx, 1);
        this.totalSocketCount = Math.max(0, this.totalSocketCount - 1);
        socket.removeListener('error', freeSocketErrorListener);
        if (free.length === 0) delete this.freeSockets[name];
      }
    }
    const wakeOrigin = (targetName, targetOpts) => {
      const req = this.requests[targetName][0];
      const sockLen = this.sockets[targetName] ? this.sockets[targetName].length : 0;
      if (sockLen < this.maxSockets && this.totalSocketCount < this.maxTotalSockets) {
        this.createSocket(req, targetOpts, (err, newSock) => {
          if (err) {
            const idx = this.requests[targetName] ? this.requests[targetName].indexOf(req) : -1;
            if (idx !== -1) {
              this.requests[targetName].splice(idx, 1);
              if (this.requests[targetName].length === 0) delete this.requests[targetName];
            }
            process.nextTick(() => req.destroy(err));
            return;
          }
          if (newSock) newSock.emit('free');
        });
        return true;
      }
      return false;
    };
    if (this.requests[name] && this.requests[name].length) {
      wakeOrigin(name, options);
    } else if (this.totalSocketCount < this.maxTotalSockets) {
      for (const otherName of Object.keys(this.requests)) {
        const list = this.requests[otherName];
        if (list && list.length > 0 && list[0]._agentPendingOptions) {
          if (wakeOrigin(otherName, list[0]._agentPendingOptions)) break;
        }
      }
    }
  }

  destroy() {
    for (const set of [this.freeSockets, this.sockets]) {
      for (const key of Object.keys(set)) {
        for (const s of set[key].slice()) s.destroy();
      }
    }
    this.sockets = { __proto__: null };
    this.freeSockets = { __proto__: null };
    this.requests = { __proto__: null };
    this.totalSocketCount = 0;
  }
}

Agent.defaultMaxSockets = Infinity;

function calculateServerName(options, req) {
  let servername = options.host;
  let hostHeader = req.getHeader && req.getHeader('host');
  if (Array.isArray(hostHeader)) hostHeader = hostHeader[0];
  if (typeof hostHeader === 'string' && hostHeader) {
    if (hostHeader.startsWith('[')) {
      const idx = hostHeader.indexOf(']');
      servername = idx !== -1 ? hostHeader.slice(1, idx) : hostHeader;
    } else {
      servername = hostHeader.split(':', 1)[0];
    }
  }
  return servername;
}

function makeCallableAgent(ClassImpl) {
  function Callable(...args) {
    if (new.target) return Reflect.construct(ClassImpl, args, new.target);
    return new ClassImpl(...args);
  }
  Callable.prototype = ClassImpl.prototype;
  Object.defineProperty(Callable, 'name', { value: ClassImpl.name, configurable: true });
  Object.defineProperty(Callable, 'length', { value: ClassImpl.length, configurable: true });
  Callable.defaultMaxSockets = Infinity;
  return Callable;
}

const ExportAgent = makeCallableAgent(Agent);
let _globalAgent = new ExportAgent({ keepAlive: true, scheduling: 'lifo', timeout: 5000 });

module.exports = {
  Agent: ExportAgent,
  get globalAgent() { return _globalAgent; },
  set globalAgent(v) { _globalAgent = v; },
};
