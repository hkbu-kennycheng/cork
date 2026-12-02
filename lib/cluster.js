'use strict';

// Cork cluster module — minimal Node-compatible cluster.
//
// Node's cluster forks workers over native IPC (stdio fd 3 with libuv pipe
// handles, including net.Server handle passing). Cork's spawn binding has no
// IPC channel, so this implementation runs the IPC channel over a Unix domain
// socket: the primary listens on a socket path in tmpdir, the forked child
// (spawned as `cork <script>`, with NODE_UNIQUE_ID + NODE_IPC_SOCK in env)
// connects and exchanges newline-delimited JSON messages.
//
// Supported: cluster.fork, setupPrimary/setupMaster, isPrimary/isMaster/
// isWorker, cluster.Workers/workers, Worker events (fork, online, listening,
// message, exit, disconnect), worker.send/kill, process.send in workers,
// 'message' and 'internalMessage' events, worker-side net.Server.listen
// notification ('internalMessage' act 'listen' + primary ack), disconnect.
//
// NOT supported (needs native handle passing / fd inheritance):
//   - passing a net.Server handle via worker.send(msg, server) — the handle
//     arrives as null, so tests asserting `server instanceof net.Server` in
//     the worker fail (test-net-listen-handle-in-cluster-1).
//   - stdio fd slots beyond 0-2 (test-net-socket-constructor passes fds 4-6
//     to the worker; the spawn binding only wires 0-2).
//   - real listenInCluster round-robin: workers bind locally; the primary
//     just acknowledges 'listen' internal messages.

const { EventEmitter } = require('events');
const childProcess = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// Role detection
// ---------------------------------------------------------------------------

const uniqueId = process.env.NODE_UNIQUE_ID;
const isWorker = uniqueId !== undefined && uniqueId !== '';
const workerId = isWorker ? Number(uniqueId) : undefined;

const isPrimary = !isWorker;
const isMaster = isPrimary;

// ---------------------------------------------------------------------------
// Worker (primary-side representation)
// ---------------------------------------------------------------------------

class Worker extends EventEmitter {
  constructor(id, proc) {
    super();
    this.id = id;
    this.process = proc;
    this.sending = false;
    this.isConnected = false;
    this.isDead = false;
    this.ref = () => { proc.ref(); return this; };
    this.unref = () => { proc.unref(); return this; };
    this._socket = null;
    this._buffer = '';
    this._queue = [];
  }

  send(message, handle, options, callback) {
    if (typeof handle === 'function') {
      callback = handle;
      handle = null;
      options = null;
    } else if (typeof options === 'function') {
      callback = options;
      options = null;
    }
    // Native handle passing is not supported: the handle is dropped (arrives
    // as null on the worker side).
    const payload = JSON.stringify({
      type: 'message',
      data: message,
      handle: handle ? null : null,
    });
    this._writeLine(payload, callback);
    return true;
  }

  _sendInternal(data) {
    const payload = JSON.stringify({ type: 'internal', data });
    this._writeLine(payload, null);
  }

  _writeLine(payload, callback) {
    if (this._socket && this.isConnected) {
      this._socket.write(payload + '\n');
      if (callback) process.nextTick(callback, true);
      return;
    }
    this._queue.push([payload, callback]);
  }

  _flush() {
    for (const [payload, cb] of this._queue) {
      this._socket.write(payload + '\n');
      if (cb) process.nextTick(cb, true);
    }
    this._queue = [];
  }

  _onData(chunk) {
    this._buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx;
    while ((idx = this._buffer.indexOf('\n')) >= 0) {
      const line = this._buffer.slice(0, idx);
      this._buffer = this._buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'message') {
        this.emit('message', msg.data, this);
        cluster.emit('message', this, msg.data);
      } else if (msg.type === 'internal') {
        this.emit('internalMessage', msg.data, this);
        primaryHandleInternal(this, msg.data);
      }
    }
  }

  kill(signal) {
    this.isDead = true;
    return this.process.kill(signal || 'SIGTERM');
  }

  disconnect() {
    if (this._socket) this._socket.end();
  }
}

// Primary-side handling of worker internal messages ('NODE_CLUSTER' acts).
// We ack 'listen' so worker-side net.Server.listen() (patched below) gets
// its internalMessage reply — the shape the upstream net tests assert.
const primaryDgramServers = new Map();

function primaryHandleInternal(worker, data) {
  if (data && data.cmd === 'NODE_CLUSTER' && data.act === 'queryDgramServer') {
    const key = `${data.addressType}:${data.address}:${data.port}`;
    const reply = (err, port) => {
      if (worker._socket && worker.isConnected) {
        const payload = JSON.stringify({
          type: 'internal',
          data: { cmd: 'NODE_CLUSTER', act: 'dgramServer', seq: data.seq, err, port },
        });
        worker._socket.write(payload + '\n');
      }
    };
    let entry = primaryDgramServers.get(key);
    if (entry) {
      if (entry.ready) {
        reply(entry.err, entry.port);
      } else {
        entry.waiters.push(reply);
      }
      return;
    }
    const dgram = require('dgram');
    const sock = dgram.createSocket({ type: data.addressType, reusePort: true });
    entry = { socket: sock, ready: false, err: 0, port: 0, waiters: [reply] };
    primaryDgramServers.set(key, entry);
    sock.once('error', (err) => {
      primaryDgramServers.delete(key);
      entry.ready = true;
      entry.err = err.errno || -1;
      for (const w of entry.waiters) w(entry.err, 0);
      entry.waiters.length = 0;
      try { sock.close(); } catch {}
    });
    sock.once('listening', () => {
      entry.ready = true;
      entry.port = sock.address().port;
      sock.unref();
      for (const w of entry.waiters) w(0, entry.port);
      entry.waiters.length = 0;
    });
    sock.bind({ address: data.address, port: data.port });
    return;
  }
  if (data && data.cmd === 'NODE_CLUSTER' && data.act === 'listen') {
    // Acknowledge the listen request. The worker bound locally; we reply so
    // its process.on('internalMessage') counter advances like Node's.
    worker._sendInternal({
      cmd: 'NODE_CLUSTER',
      act: 'listen',
      address: data.address,
      port: data.port,
    });
  }
}

// ---------------------------------------------------------------------------
// cluster object
// ---------------------------------------------------------------------------

const cluster = new EventEmitter();

cluster.isPrimary = isPrimary;
cluster.isMaster = isMaster;
cluster.isWorker = isWorker;
cluster.schedulingPolicy = 0; // ROUND_ROBIN placeholder

const workers = {};
cluster.workers = workers;

let nextWorkerId = 1;

const primarySettings = {
  exec: process.argv[1],
  args: process.argv.slice(2),
  stdio: 'inherit',
  env: {},
};

cluster.setupPrimary = function setupPrimary(options) {
  if (options === undefined || options === null) return;
  Object.assign(primarySettings, options);
};
cluster.setupMaster = cluster.setupPrimary;
cluster.setup = cluster.setupPrimary;

cluster.fork = function fork(env, options) {
  if (isWorker) {
    throw new Error('Cannot fork() from a cluster worker (nested workers unsupported)');
  }
  const id = nextWorkerId++;
  options = { ...options };

  // One UDS socket path per worker, cleaned of stale files.
  const sockPath = path.join(
    os.tmpdir(),
    `cork-ipc-${process.pid}-${id}.sock`,
  );
  try { fs.unlinkSync(sockPath); } catch { /* no stale socket */ }

  const worker = new Worker(id, null);

  // IPC server for this worker.
  const ipc = net.createServer((socket) => {
    worker._socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => worker._onData(chunk));
    socket.on('close', () => {
      worker.isConnected = false;
      worker.isDead = true;
      worker.emit('disconnect');
      cluster.emit('disconnect', worker);
    });
    socket.on('error', () => {});
    worker.isConnected = true;
    worker._flush();
    process.nextTick(() => {
      worker.emit('online');
      cluster.emit('online', worker);
    });
  });
  ipc.on('error', () => {});
  ipc.unref();
  // net.js's Server.listen(path) doesn't set the handle type to 'pipe'
  // (upstream bug, lib/net.js is owned by another agent); set it explicitly
  // so uv_pipe_bind is used for the IPC socket.
  ipc._type = 'pipe';
  ipc.listen(sockPath);

  // Spawn the worker: re-exec cork with the same script + preload execArgs.
  const childEnv = { ...process.env, ...primarySettings.env, ...env };
  childEnv.NODE_UNIQUE_ID = String(id);
  childEnv.NODE_IPC_SOCK = sockPath;

  // Spawn: `cork [execArgv] <script> [args]` — the worker re-runs the same
  // entry script with NODE_UNIQUE_ID set, mirroring Node's cluster.fork.
  const script = primarySettings.exec || process.argv[1];
  const child = childProcess.spawn(
    process.execPath,
    [...(process.execArgv || []), script, ...(primarySettings.args || [])],
    {
      env: childEnv,
      stdio: primarySettings.stdio || 'inherit',
    },
  );
  worker.process = child;
  workers[id] = worker;

  process.nextTick(() => {
    cluster.emit('fork', worker);
  });

  child.on('exit', (code, signal) => {
    delete workers[id];
    worker.isDead = true;
    process.nextTick(() => {
      worker.emit('exit', code, signal);
      cluster.emit('exit', worker, code, signal);
    });
    try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
  });

  return worker;
};

cluster.disconnect = function disconnect(cb) {
  if (isWorker) return;
  const live = Object.values(workers);
  if (live.length === 0) {
    if (typeof cb === 'function') process.nextTick(cb);
    return;
  }
  let remaining = live.length;
  const onDone = () => {
    remaining--;
    if (remaining === 0 && typeof cb === 'function') cb();
  };
  for (const w of live) {
    w.once('disconnect', onDone);
    w.disconnect();
  }
};

// ---------------------------------------------------------------------------
// Worker-side wiring: process.send, 'message'/'internalMessage', disconnect.
// ---------------------------------------------------------------------------

let ipcSocket = null;

if (isWorker) {
  const sockPath = process.env.NODE_IPC_SOCK;

  const sendQueue = [];
  let connected = false;

  // Send over the internal (NODE_CLUSTER) channel — matches Node, where
  // cluster bookkeeping messages ride the internal IPC channel and surface
  // as process 'internalMessage' on the primary.
  function sendInternalMessage(data) {
    const payload = JSON.stringify({ type: 'internal', data });
    if (connected) {
      ipcSocket.write(payload + '\n');
    } else {
      sendQueue.push(payload);
    }
  }

  process.send = function send(message, handle, options, callback) {
    if (typeof handle === 'function') { callback = handle; handle = null; }
    else if (typeof options === 'function') { callback = options; }
    const payload = JSON.stringify({ type: 'message', data: message, handle: null });
    if (connected) {
      ipcSocket.write(payload + '\n');
      if (callback) process.nextTick(callback, true);
    } else {
      sendQueue.push(payload);
      if (callback) process.nextTick(callback, true);
    }
    return true;
  };
  cluster.worker = {
    id: Number(process.env.NODE_UNIQUE_ID),
    process,
    isConnected() { return connected; },
    isDead() { return false; },
    disconnect() { process.disconnect(); },
    kill(sig) { process.kill(sig); },
    send(...args) { return process.send(...args); },
  };
  const dgramWaiters = new Map();
  let dgramSeq = 1;
  process.on('internalMessage', (data) => {
    if (data && data.cmd === 'NODE_CLUSTER' && data.act === 'dgramServer') {
      const cb = dgramWaiters.get(data.seq);
      if (cb) {
        dgramWaiters.delete(data.seq);
        cb(data.err, data.port);
      }
    }
  });
  cluster._getServer = function _getServer(self, options, cb) {
    const seq = dgramSeq++;
    dgramWaiters.set(seq, (err, port) => {
      if (err) return cb(err);
      const { newHandle } = require('internal/dgram');
      const handle = newHandle(options.addressType);
      const bindMethod = options.addressType === 'udp6' ? 'bind6' : 'bind';
      const flags = (options.flags || 0) | 64; // UV_UDP_REUSEPORT
      const bindRc = typeof handle[bindMethod] === 'function'
        ? handle[bindMethod](options.address, port, flags)
        : handle.bind(options.address, port, flags);
      if (bindRc) {
        try { handle.close(); } catch {}
        return cb(bindRc);
      }
      cb(0, handle);
    });
    const payload = JSON.stringify({
      type: 'internal',
      data: {
        cmd: 'NODE_CLUSTER',
        act: 'queryDgramServer',
        seq,
        address: options.address,
        port: options.port || 0,
        addressType: options.addressType,
        flags: options.flags || 0,
      },
    });
    if (connected) {
      ipcSocket.write(payload + '\n');
    } else {
      sendQueue.push(payload);
    }
  };

  const clusterServers = new Set();
  const clusterDgramSockets = new Set();
  let workerDisconnected = false;

  process.send.disconnect = function disconnect() { process.disconnect(); };
  process.disconnect = function disconnect(cb) {
    if (ipcSocket) {
      try { ipcSocket.end(); } catch {}
      ipcSocket = null;
    }
    if (!workerDisconnected) {
      workerDisconnected = true;
      for (const s of clusterServers) {
        try { if (s.listening) s.close(); } catch {}
      }
      clusterServers.clear();
      for (const d of clusterDgramSockets) {
        try { d.close(); } catch {}
      }
      clusterDgramSockets.clear();
      process.emit('disconnect');
    }
    if (cb) process.nextTick(cb);
  };

  let ipcBuffer = '';

  function onIpcData(chunk) {
    ipcBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx;
    while ((idx = ipcBuffer.indexOf('\n')) >= 0) {
      const line = ipcBuffer.slice(0, idx);
      ipcBuffer = ipcBuffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === 'message') {
        process.emit('message', msg.data, null);
      } else if (msg.type === 'internal') {
        process.emit('internalMessage', msg.data);
      }
    }
  }

  // The primary's IPC server binds asynchronously; the child can connect
  // before the socket exists. Retry with backoff (up to ~5s) so early
  // sends (queued in sendQueue) land once the channel is up.
  let ipcTries = 0;
  function connectIpc() {
    ipcSocket = net.connect(sockPath, () => {
      connected = true;
      for (const p of sendQueue) ipcSocket.write(p + '\n');
      sendQueue.length = 0;
      process.emit('connect');
    });
    ipcSocket.setEncoding('utf8');
    ipcSocket.on('data', onIpcData);
    ipcSocket.on('end', () => process.disconnect());
    ipcSocket.on('close', () => process.disconnect());
    ipcSocket.on('error', (err) => {
      connected = false;
      ipcSocket = null;
      const retryable = err && (err.code === 'ECONNREFUSED' || err.code === 'ENOENT');
      if (retryable && ipcTries < 250) {
        ipcTries++;
        setTimeout(connectIpc, 20);
        return;
      }
      // The primary closed our channel (e.g. after worker.kill()); treat as
      // disconnect so listeners can react.
      process.emit('disconnect');
    });
    // Keep the IPC socket ref'd until disconnect (matches Node.js cluster worker lifecycle).
  }
  connectIpc();

  // Worker-side net.Server.listen(): notify the primary (act 'listen') so
  // `process.on('internalMessage', ...)` sees the NODE_CLUSTER acks the
  // upstream cluster tests expect. Sent before the real listen() so the
  // message reaches the primary even when the listen throws (e.g. listening
  // twice in test-net-listen-twice).
  const netServer = net.Server;
  const originalListen = netServer.prototype.listen;
  netServer.prototype.listen = function patchedListen(...args) {
    let address;
    let port;
    const opts = args[0];
    if (opts && typeof opts === 'object' && !Array.isArray(opts) && typeof opts !== 'function') {
      port = opts.port;
      address = opts.host;
    }
    try {
      sendInternalMessage({
        cmd: 'NODE_CLUSTER',
        act: 'listen',
        address,
        port,
      });
    } catch {
      // IPC not established yet; skip.
    }
    if (!(opts && typeof opts === 'object' && opts.exclusive)) {
      clusterServers.add(this);
      this.once('close', () => clusterServers.delete(this));
    }
    if (this.listening) {
      return originalListen.apply(this, args);
    }
    if (this._clusterPending) {
      return this;
    }
    this._clusterPending = true;
    process.nextTick(() => {
      this._clusterPending = false;
      if (!this.listening) {
        originalListen.apply(this, args);
      }
    });
    return this;
  };

  try {
    const dgram = require('dgram');
    const origBind = dgram.Socket.prototype.bind;
    dgram.Socket.prototype.bind = function patchedBind(...args) {
      const first = args[0];
      const exclusive = !!(first && typeof first === 'object' && first.exclusive);
      if (!exclusive) {
        clusterDgramSockets.add(this);
        this.once('close', () => clusterDgramSockets.delete(this));
      }
      return origBind.apply(this, args);
    };
  } catch { /* ignore */ }
}

module.exports = cluster;
module.exports.Worker = Worker;
module.exports.setupPrimary = cluster.setupPrimary;
module.exports.setupMaster = cluster.setupMaster;
module.exports.isPrimary = isPrimary;
module.exports.isMaster = isMaster;
module.exports.isWorker = isWorker;
