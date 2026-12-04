'use strict';

// Cork node:sqlite — Node.js v24-compatible synchronous SQLite API backed by
// Cork's zero-dependency embedded Rust SQL engine (internalBinding('sqlite')).

const sqliteBinding = internalBinding('sqlite');
const { Buffer } = require('buffer');
const { codes } = require('internal/errors');
const { fileURLToPath } = require('url');

const kInternalCtor = Symbol('kInternalCtor');
const kDispose = Symbol.dispose || Symbol.for('nodejs.dispose');

const constants = Object.freeze({
  SQLITE_CHANGESET_OMIT: 0,
  SQLITE_CHANGESET_REPLACE: 1,
  SQLITE_CHANGESET_ABORT: 2,
  SQLITE_CHANGESET_DATA: 1,
  SQLITE_CHANGESET_NOTFOUND: 2,
  SQLITE_CHANGESET_CONFLICT: 3,
  SQLITE_CHANGESET_CONSTRAINT: 4,
  SQLITE_CHANGESET_FOREIGN_KEY: 5,
  SQLITE_DENY: 1,
  SQLITE_IGNORE: 2,
  SQLITE_OK: 0,
});

function makeSqliteError(errJsonStr) {
  let parsed = null;
  try {
    parsed = JSON.parse(errJsonStr);
  } catch {
    parsed = { errcode: 1, errstr: 'SQL logic error', message: String(errJsonStr) };
  }
  if (parsed.message && parsed.message.includes('statement has been finalized')) {
    return new codes.ERR_INVALID_STATE('statement has been finalized');
  }
  if (parsed.message && parsed.message.includes('database is not open')) {
    return new codes.ERR_INVALID_STATE('database is not open');
  }
  if (parsed.message && parsed.message.includes('database is already open')) {
    return new codes.ERR_INVALID_STATE('database is already open');
  }
  const err = new Error(parsed.message || parsed.errstr || 'SQLite error');
  err.code = 'ERR_SQLITE_ERROR';
  err.errcode = parsed.errcode;
  err.errstr = parsed.errstr;
  return err;
}

function encodeValue(val) {
  if (val === null || val === undefined) return { t: 'n' };
  const ty = typeof val;
  if (ty === 'bigint') return { t: 'i', v: val.toString() };
  if (ty === 'number') {
    if (Number.isInteger(val) && Number.isSafeInteger(val)) {
      return { t: 'i', v: String(val) };
    }
    if (Number.isNaN(val)) return { t: 'n' };
    return { t: 'r', v: val };
  }
  if (ty === 'string') return { t: 's', v: val };
  if (ty === 'boolean') return { t: 'i', v: val ? '1' : '0' };
  if (val instanceof Uint8Array || ArrayBuffer.isView(val)) {
    const buf = Buffer.from(val.buffer, val.byteOffset, val.byteLength);
    return { t: 'b', v: buf.toString('hex') };
  }
  throw new codes.ERR_INVALID_ARG_TYPE(
    'value',
    ['null', 'number', 'bigint', 'string', 'TypedArray', 'DataView'],
    val
  );
}

function decodeValue(cell, readBigInts) {
  if (!cell || cell.t === 'n') return null;
  if (cell.t === 'i') {
    const bi = BigInt(cell.v);
    if (readBigInts) return bi;
    if (bi >= BigInt(Number.MIN_SAFE_INTEGER) && bi <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(bi);
    }
    throw new RangeError(
      `Value is too large to be represented as a JavaScript number: ${cell.v}`
    );
  }
  if (cell.t === 'r') return cell.v;
  if (cell.t === 's') return cell.v;
  if (cell.t === 'b') return new Uint8Array(Buffer.from(cell.v, 'hex'));
  return null;
}

function encodeParams(args) {
  const pos = [];
  const named = {};
  let idx = 0;
  if (
    args.length > 0 &&
    args[0] !== null &&
    typeof args[0] === 'object' &&
    !ArrayBuffer.isView(args[0]) &&
    !(args[0] instanceof ArrayBuffer)
  ) {
    const obj = args[0];
    for (const key of Object.keys(obj)) {
      named[key] = encodeValue(obj[key]);
    }
    idx = 1;
  }
  for (; idx < args.length; idx++) {
    pos.push(encodeValue(args[idx]));
  }
  return JSON.stringify({ pos, named });
}

function formatRow(columns, rawRow, returnArrays, readBigInts) {
  if (returnArrays) {
    const arr = new Array(rawRow.length);
    for (let i = 0; i < rawRow.length; i++) {
      arr[i] = decodeValue(rawRow[i], readBigInts);
    }
    return arr;
  }
  const obj = Object.create(null);
  for (let i = 0; i < columns.length; i++) {
    obj[columns[i].name] = decodeValue(rawRow[i], readBigInts);
  }
  return obj;
}

class StatementSync {
  constructor(token, db, stmtId, opts) {
    if (token !== kInternalCtor) {
      throw new codes.ERR_ILLEGAL_CONSTRUCTOR();
    }
    this._db = db;
    this._id = stmtId;
    this._closed = false;
    this._readBigInts = Boolean(opts && opts.readBigInts);
    this._returnArrays = Boolean(opts && opts.returnArrays);
    this._allowBareNamedParameters =
      opts && opts.allowBareNamedParameters !== undefined
        ? Boolean(opts.allowBareNamedParameters)
        : true;
    this._allowUnknownNamedParameters = Boolean(
      opts && opts.allowUnknownNamedParameters
    );
    this._lastParamsJson = '{}';
  }

  _ensureOpen() {
    if (this._closed || !this._db.isOpen) {
      throw new codes.ERR_INVALID_STATE('statement has been finalized');
    }
  }

  get sourceSQL() {
    this._ensureOpen();
    const res = sqliteBinding.stmtSourceSql(this._id);
    if (!res.ok) throw makeSqliteError(res.error);
    return res.data;
  }

  get expandedSQL() {
    this._ensureOpen();
    const res = sqliteBinding.stmtExec(
      this._id,
      3,
      this._lastParamsJson,
      this._allowBareNamedParameters
    );
    if (!res.ok) throw makeSqliteError(res.error);
    return JSON.parse(res.data);
  }

  setAllowBareNamedParameters(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new codes.ERR_INVALID_ARG_TYPE('enabled', 'boolean', enabled);
    }
    this._allowBareNamedParameters = enabled;
  }

  setAllowUnknownNamedParameters(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new codes.ERR_INVALID_ARG_TYPE('enabled', 'boolean', enabled);
    }
    this._allowUnknownNamedParameters = enabled;
  }

  setReadBigInts(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new codes.ERR_INVALID_ARG_TYPE('enabled', 'boolean', enabled);
    }
    this._readBigInts = enabled;
  }

  setReturnArrays(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new codes.ERR_INVALID_ARG_TYPE('enabled', 'boolean', enabled);
    }
    this._returnArrays = enabled;
  }

  run(...args) {
    this._ensureOpen();
    const pjson = encodeParams(args);
    this._lastParamsJson = pjson;
    const res = sqliteBinding.stmtExec(
      this._id,
      0,
      pjson,
      this._allowBareNamedParameters
    );
    if (!res.ok) throw makeSqliteError(res.error);
    const parsed = JSON.parse(res.data);
    const rowid = this._readBigInts
      ? BigInt(parsed.lastInsertRowid)
      : Number(parsed.lastInsertRowid);
    const changes = this._readBigInts
      ? BigInt(parsed.changes)
      : Number(parsed.changes);
    return { changes, lastInsertRowid: rowid };
  }

  get(...args) {
    this._ensureOpen();
    const pjson = encodeParams(args);
    this._lastParamsJson = pjson;
    const res = sqliteBinding.stmtExec(
      this._id,
      1,
      pjson,
      this._allowBareNamedParameters
    );
    if (!res.ok) throw makeSqliteError(res.error);
    const parsed = JSON.parse(res.data);
    if (!parsed.rows || parsed.rows.length === 0) return undefined;
    return formatRow(
      parsed.columns,
      parsed.rows[0],
      this._returnArrays,
      this._readBigInts
    );
  }

  all(...args) {
    this._ensureOpen();
    const pjson = encodeParams(args);
    this._lastParamsJson = pjson;
    const res = sqliteBinding.stmtExec(
      this._id,
      2,
      pjson,
      this._allowBareNamedParameters
    );
    if (!res.ok) throw makeSqliteError(res.error);
    const parsed = JSON.parse(res.data);
    const out = new Array(parsed.rows.length);
    for (let i = 0; i < parsed.rows.length; i++) {
      out[i] = formatRow(
        parsed.columns,
        parsed.rows[i],
        this._returnArrays,
        this._readBigInts
      );
    }
    return out;
  }

  *iterate(...args) {
    const rows = this.all(...args);
    for (const row of rows) {
      yield row;
    }
  }

  columns() {
    this._ensureOpen();
    const res = sqliteBinding.stmtExec(
      this._id,
      4,
      '{}',
      this._allowBareNamedParameters
    );
    if (!res.ok) throw makeSqliteError(res.error);
    const parsed = JSON.parse(res.data);
    return parsed.columns || [];
  }

  close() {
    if (!this._closed) {
      this._closed = true;
      sqliteBinding.stmtClose(this._id);
    }
  }

  [kDispose]() {
    this.close();
  }
}

class SQLTagStore {
  constructor(db, capacity) {
    this._db = db;
    this._capacity = capacity;
    this._cache = new Map();
  }

  get db() {
    return this._db;
  }

  get capacity() {
    return this._capacity;
  }

  get size() {
    return this._cache.size;
  }

  clear() {
    for (const stmt of this._cache.values()) {
      stmt.close();
    }
    this._cache.clear();
  }

  _prepareTagged(strings) {
    const sql = strings.join('?');
    let stmt = this._cache.get(sql);
    if (!stmt) {
      if (this._cache.size >= this._capacity) {
        const oldestKey = this._cache.keys().next().value;
        const oldest = this._cache.get(oldestKey);
        if (oldest) oldest.close();
        this._cache.delete(oldestKey);
      }
      stmt = this._db.prepare(sql);
      this._cache.set(sql, stmt);
    }
    return stmt;
  }

  all(strings, ...values) {
    return this._prepareTagged(strings).all(...values);
  }

  get(strings, ...values) {
    return this._prepareTagged(strings).get(...values);
  }

  run(strings, ...values) {
    return this._prepareTagged(strings).run(...values);
  }

  iterate(strings, ...values) {
    return this._prepareTagged(strings).iterate(...values);
  }
}

class DatabaseSync {
  constructor(location, options = {}) {
    if (location instanceof URL) {
      location = fileURLToPath(location);
    } else if (Buffer.isBuffer(location)) {
      location = location.toString('utf8');
    }
    if (typeof location !== 'string') {
      throw new codes.ERR_INVALID_ARG_TYPE(
        'location',
        ['string', 'Buffer', 'URL'],
        location
      );
    }
    if (options === null || typeof options !== 'object') {
      throw new codes.ERR_INVALID_ARG_TYPE('options', 'object', options);
    }

    this._location = location;
    this._readOnly = Boolean(options.readOnly);
    this._readBigInts = Boolean(options.readBigInts);
    this._returnArrays = Boolean(options.returnArrays);
    this._allowBareNamedParameters =
      options.allowBareNamedParameters !== undefined
        ? Boolean(options.allowBareNamedParameters)
        : true;
    this._allowUnknownNamedParameters = Boolean(
      options.allowUnknownNamedParameters
    );
    this._id = 0;

    const shouldOpen = options.open !== undefined ? Boolean(options.open) : true;
    if (shouldOpen) {
      this.open();
    }
  }

  get isOpen() {
    return this._id > 0 && sqliteBinding.isOpen(this._id);
  }

  get isTransaction() {
    return this._id > 0 && sqliteBinding.isTransaction(this._id);
  }

  location() {
    if (!this.isOpen) {
      throw new codes.ERR_INVALID_STATE('database is not open');
    }
    return sqliteBinding.location(this._id);
  }

  open() {
    if (this.isOpen) {
      throw new codes.ERR_INVALID_STATE('database is already open');
    }
    if (this._id > 0) {
      const res = sqliteBinding.reopen(this._id);
      if (!res.ok) throw makeSqliteError(res.error);
      return;
    }
    const res = sqliteBinding.open(this._location, this._readOnly);
    if (!res.ok) throw makeSqliteError(res.error);
    this._id = res.id;
  }

  close() {
    if (!this.isOpen) {
      throw new codes.ERR_INVALID_STATE('database is not open');
    }
    const res = sqliteBinding.close(this._id);
    if (!res.ok) throw makeSqliteError(res.error);
  }

  exec(sql) {
    if (typeof sql !== 'string') {
      throw new codes.ERR_INVALID_ARG_TYPE('sql', 'string', sql);
    }
    if (!this.isOpen) {
      throw new codes.ERR_INVALID_STATE('database is not open');
    }
    const res = sqliteBinding.exec(this._id, sql);
    if (!res.ok) throw makeSqliteError(res.error);
  }

  prepare(sql) {
    if (typeof sql !== 'string') {
      throw new codes.ERR_INVALID_ARG_TYPE('sql', 'string', sql);
    }
    if (!this.isOpen) {
      throw new codes.ERR_INVALID_STATE('database is not open');
    }
    const res = sqliteBinding.prepare(this._id, sql);
    if (!res.ok) throw makeSqliteError(res.error);
    return new StatementSync(kInternalCtor, this, res.id, {
      readBigInts: this._readBigInts,
      returnArrays: this._returnArrays,
      allowBareNamedParameters: this._allowBareNamedParameters,
      allowUnknownNamedParameters: this._allowUnknownNamedParameters,
    });
  }

  createTagStore(maxSize = 1000) {
    if (!this.isOpen) {
      throw new codes.ERR_INVALID_STATE('database is not open');
    }
    if (typeof maxSize !== 'number' || !Number.isInteger(maxSize) || maxSize < 0) {
      throw new codes.ERR_INVALID_ARG_TYPE('maxSize', 'integer', maxSize);
    }
    return new SQLTagStore(this, maxSize);
  }

  enableLoadExtension(_allow) {
    if (!this.isOpen) {
      throw new codes.ERR_INVALID_STATE('database is not open');
    }
  }

  loadExtension(_path) {
    throw new Error('SQLite loadable extensions are not supported in Cork');
  }

  [kDispose]() {
    if (this.isOpen) {
      this.close();
    }
  }
}

async function backup(sourceDb, path, options = {}) {
  if (!(sourceDb instanceof DatabaseSync)) {
    throw new codes.ERR_INVALID_ARG_TYPE('sourceDb', 'DatabaseSync', sourceDb);
  }
  if (path instanceof URL) {
    path = fileURLToPath(path);
  } else if (Buffer.isBuffer(path)) {
    path = path.toString('utf8');
  }
  if (typeof path !== 'string') {
    throw new codes.ERR_INVALID_ARG_TYPE('path', ['string', 'Buffer', 'URL'], path);
  }
  const res = sqliteBinding.backup(sourceDb._id, path);
  if (!res.ok) throw makeSqliteError(res.error);
  if (options && typeof options.progress === 'function') {
    options.progress({ totalPages: res.pages, remainingPages: 0 });
  }
  return res.pages;
}

module.exports = {
  DatabaseSync,
  StatementSync,
  backup,
  constants,
};
