'use strict';

const { validateString } = require('internal/validators');
const { structuredClone } = require('internal/structured-clone');
const { Buffer } = require('buffer');

let heapStatsCache = null;

function setFlagsFromString(flags) {
  validateString(flags, 'flags');
  if (flags.includes('--expose-gc') && typeof globalThis.gc !== 'function') {
    globalThis.gc = function gc() {};
  }
}

function cachedDataVersionTag() {
  return 0;
}

function getHeapStatistics() {
  return {
    total_heap_size: 32 * 1024 * 1024,
    total_heap_size_executable: 4 * 1024 * 1024,
    total_physical_size: 32 * 1024 * 1024,
    total_available_size: 512 * 1024 * 1024,
    used_heap_size: 16 * 1024 * 1024,
    heap_size_limit: 512 * 1024 * 1024,
    malloced_memory: 0,
    peak_malloced_memory: 0,
    does_zap_garbage: 0,
    number_of_native_contexts: 1,
    number_of_detached_contexts: 0,
    total_global_handles_size: 0,
    used_global_handles_size: 0,
    external_memory: 0,
  };
}

function getHeapSpaceStatistics() {
  return [
    {
      space_name: 'new_space',
      space_size: 4 * 1024 * 1024,
      space_used_size: 1024 * 1024,
      space_available_size: 3 * 1024 * 1024,
      physical_space_size: 4 * 1024 * 1024,
    },
  ];
}

function getHeapCodeStatistics() {
  return {
    code_and_metadata_size: 0,
    bytecode_and_metadata_size: 0,
    external_script_source_size: 0,
    cpu_profiler_metadata_size: 0,
  };
}

function getHeapSnapshot() { return null; }
function writeHeapSnapshot() { return ''; }
function takeCoverage() {}
function stopCoverage() {}
function setHeapSnapshotNearHeapLimit() {}
function queryObjects() { return 0; }
function isStringOneByteRepresentation(content) {
  validateString(content, 'content');
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) > 0xFF) return false;
  }
  return true;
}

class Serializer {
  constructor() { this._chunks = []; }
  writeHeader() { this._chunks.push(Buffer.from([0xFF, 0x0F])); }
  writeValue(value) {
    const json = JSON.stringify(structuredClone(value));
    const buf = Buffer.from(json || 'undefined', 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(buf.length, 0);
    this._chunks.push(lenBuf, buf);
  }
  releaseBuffer() {
    const out = Buffer.concat(this._chunks);
    this._chunks = [];
    return out;
  }
}

class Deserializer {
  constructor(buffer) { this._buf = Buffer.from(buffer); this._off = 0; }
  readHeader() {
    if (this._buf.length >= 2 && this._buf[0] === 0xFF) this._off += 2;
    return true;
  }
  readValue() {
    const len = this._buf.readUInt32LE(this._off);
    this._off += 4;
    const s = this._buf.slice(this._off, this._off + len).toString('utf8');
    this._off += len;
    return s === 'undefined' ? undefined : JSON.parse(s);
  }
}

function serialize(value) {
  const s = new Serializer();
  s.writeHeader();
  s.writeValue(value);
  return s.releaseBuffer();
}

function deserialize(buffer) {
  const d = new Deserializer(buffer);
  d.readHeader();
  return d.readValue();
}

module.exports = {
  cachedDataVersionTag,
  getHeapStatistics,
  getHeapSpaceStatistics,
  getHeapCodeStatistics,
  getHeapSnapshot,
  writeHeapSnapshot,
  setFlagsFromString,
  takeCoverage,
  stopCoverage,
  setHeapSnapshotNearHeapLimit,
  queryObjects,
  isStringOneByteRepresentation,
  Serializer,
  Deserializer,
  DefaultSerializer: Serializer,
  DefaultDeserializer: Deserializer,
  serialize,
  deserialize,
  promiseHooks: {
    createHook() { return () => {}; },
    onInit() { return () => {}; },
    onBefore() { return () => {}; },
    onAfter() { return () => {}; },
    onSettled() { return () => {}; },
  },
  startupSnapshot: {
    isBuildingSnapshot() { return false; },
    addSerializeCallback() {},
    addDeserializeCallback() {},
    setDeserializeMainFunction() {},
  },
};
