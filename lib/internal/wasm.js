'use strict';

const binding = internalBinding('wasm');
const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_WEBASSEMBLY_RESPONSE,
  },
} = require('internal/errors');

const kModuleId = Symbol.for('cork.wasm.moduleId');
const kInstanceId = Symbol.for('cork.wasm.instanceId');
const kMemoryId = Symbol.for('cork.wasm.memoryId');
const kTableId = Symbol.for('cork.wasm.tableId');
const kGlobalId = Symbol.for('cork.wasm.globalId');

// Spec-compliant Error subclasses (callable with or without `new`).
function makeWasmErrorClass(name) {
  function WasmError(message, options) {
    if (!(this instanceof WasmError)) {
      return new WasmError(message, options);
    }
    const err = new Error(message, options);
    Object.setPrototypeOf(err, new.target.prototype);
    return err;
  }
  Object.setPrototypeOf(WasmError.prototype, Error.prototype);
  Object.setPrototypeOf(WasmError, Error);
  Object.defineProperty(WasmError, 'name', { value: name, configurable: true });
  WasmError.prototype.name = name;
  return WasmError;
}

const CompileError = makeWasmErrorClass('CompileError');
const LinkError = makeWasmErrorClass('LinkError');
const RuntimeError = makeWasmErrorClass('RuntimeError');

function toBytes(source) {
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  throw new TypeError('Argument 0 must be a buffer source');
}

function makeRuntimeError(res) {
  const err = new RuntimeError(res.error || 'WebAssembly trap');
  if (res.funcIndex !== undefined && res.offset !== undefined) {
    const loc = res.sourceUrl || 'wasm://wasm/module';
    const hex = Number(res.offset).toString(16);
    const frame = `    at ${loc}:wasm-function[${res.funcIndex}]:0x${hex}`;
    const existing = typeof err.stack === 'string' ? err.stack : '';
    const lines = existing.split('\n');
    const tail = lines.length > 1 ? '\n' + lines.slice(1).join('\n') : '';
    err.stack = `RuntimeError: ${err.message}\n${frame}${tail}`;
  }
  return err;
}

class Module {
  constructor(bytes, _internalId) {
    if (typeof _internalId === 'number') {
      this[kModuleId] = _internalId;
      return;
    }
    const u8 = toBytes(bytes);
    const res = binding.compile(u8, '');
    if (!res.ok) {
      throw new CompileError(`WebAssembly.Module(): ${res.error}`);
    }
    this[kModuleId] = res.moduleId;
  }

  static exports(mod) {
    if (!(mod instanceof Module)) {
      throw new TypeError('Argument 0 must be a WebAssembly.Module');
    }
    return binding.moduleExports(mod[kModuleId]);
  }

  static imports(mod) {
    if (!(mod instanceof Module)) {
      throw new TypeError('Argument 0 must be a WebAssembly.Module');
    }
    return binding.moduleImports(mod[kModuleId]);
  }

  static customSections(mod, sectionName) {
    if (!(mod instanceof Module)) {
      throw new TypeError('Argument 0 must be a WebAssembly.Module');
    }
    const arr = binding.moduleCustomSections(mod[kModuleId], String(sectionName));
    return arr.map((u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
  }
}
Object.defineProperty(Module.prototype, Symbol.toStringTag, {
  value: 'WebAssembly.Module',
  configurable: true,
});

class Memory {
  constructor(descriptor, _internalId) {
    if (typeof _internalId === 'number') {
      this[kMemoryId] = _internalId;
      return;
    }
    if (!descriptor || typeof descriptor !== 'object') {
      throw new TypeError('Memory descriptor must be an object');
    }
    const initial = Number(descriptor.initial);
    if (!Number.isInteger(initial) || initial < 0 || initial > 65536) {
      throw new RangeError('WebAssembly.Memory(): initial pages out of range');
    }
    const hasMax = descriptor.maximum !== undefined;
    const maximum = hasMax ? Number(descriptor.maximum) : 65536;
    if (hasMax && (!Number.isInteger(maximum) || maximum < initial || maximum > 65536)) {
      throw new RangeError('WebAssembly.Memory(): maximum pages out of range');
    }
    const shared = Boolean(descriptor.shared);
    if (shared && !hasMax) {
      throw new TypeError('WebAssembly.Memory(): shared memory requires maximum');
    }
    this[kMemoryId] = binding.createMemory(initial, maximum, hasMax, shared);
  }

  get buffer() {
    const view = binding.memoryView(this[kMemoryId]);
    return view ? view.buffer : new ArrayBuffer(0);
  }

  grow(delta) {
    const d = Number(delta);
    if (!Number.isInteger(d) || d < 0) {
      throw new RangeError('WebAssembly.Memory.grow(): invalid delta');
    }
    const old = binding.memoryGrow(this[kMemoryId], d);
    if (old < 0) {
      throw new RangeError('WebAssembly.Memory.grow(): Unable to grow instance memory');
    }
    return old;
  }
}
Object.defineProperty(Memory.prototype, Symbol.toStringTag, {
  value: 'WebAssembly.Memory',
  configurable: true,
});

class Table {
  constructor(descriptor, value, _internalId) {
    if (typeof _internalId === 'number') {
      this[kTableId] = _internalId;
      return;
    }
    if (!descriptor || typeof descriptor !== 'object') {
      throw new TypeError('Table descriptor must be an object');
    }
    const element = String(descriptor.element);
    if (element !== 'anyfunc' && element !== 'funcref' && element !== 'externref') {
      throw new TypeError(`WebAssembly.Table(): invalid element type '${element}'`);
    }
    const initial = Number(descriptor.initial);
    if (!Number.isInteger(initial) || initial < 0) {
      throw new RangeError('WebAssembly.Table(): initial size out of range');
    }
    const hasMax = descriptor.maximum !== undefined;
    const maximum = hasMax ? Number(descriptor.maximum) : 0;
    if (hasMax && (!Number.isInteger(maximum) || maximum < initial)) {
      throw new RangeError('WebAssembly.Table(): maximum size out of range');
    }
    this[kTableId] = binding.createTable(element, initial, maximum, hasMax);
    this._element = element;
    this._jsRefs = new Map();
    if (value !== undefined && value !== null) {
      for (let i = 0; i < initial; i++) this.set(i, value);
    }
  }

  get length() {
    return binding.tableLength(this[kTableId]);
  }

  get(index) {
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.length) {
      throw new RangeError('WebAssembly.Table.get(): invalid index');
    }
    if (this._jsRefs && this._jsRefs.has(idx)) return this._jsRefs.get(idx);
    const v = binding.tableGet(this[kTableId], idx);
    return v === undefined || v < 0 ? null : v;
  }

  set(index, value) {
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.length) {
      throw new RangeError('WebAssembly.Table.set(): invalid index');
    }
    if (value === null || value === undefined) {
      if (this._jsRefs) this._jsRefs.delete(idx);
      binding.tableSet(this[kTableId], idx, -1);
      return;
    }
    if (typeof value === 'function' && typeof value._wasmFuncIdx === 'number') {
      if (this._jsRefs) this._jsRefs.set(idx, value);
      binding.tableSet(this[kTableId], idx, value._wasmFuncIdx);
      return;
    }
    if (this._jsRefs) this._jsRefs.set(idx, value);
    binding.tableSet(this[kTableId], idx, typeof value === 'number' ? value : -1);
  }

  grow(delta, value) {
    const d = Number(delta);
    if (!Number.isInteger(d) || d < 0) {
      throw new RangeError('WebAssembly.Table.grow(): invalid delta');
    }
    const old = binding.tableGrow(this[kTableId], d, -1);
    if (old < 0) {
      throw new RangeError('WebAssembly.Table.grow(): failed to grow table');
    }
    if (value !== undefined && value !== null) {
      for (let i = old; i < old + d; i++) this.set(i, value);
    }
    return old;
  }
}
Object.defineProperty(Table.prototype, Symbol.toStringTag, {
  value: 'WebAssembly.Table',
  configurable: true,
});

class Global {
  constructor(descriptor, value, _internalId) {
    if (typeof _internalId === 'number') {
      this[kGlobalId] = _internalId;
      this._mutable = Boolean(descriptor && descriptor.mutable);
      this._type = descriptor && descriptor.value ? String(descriptor.value) : 'i32';
      return;
    }
    if (!descriptor || typeof descriptor !== 'object') {
      throw new TypeError('Global descriptor must be an object');
    }
    const type = String(descriptor.value);
    if (type !== 'i32' && type !== 'i64' && type !== 'f32' && type !== 'f64' &&
        type !== 'funcref' && type !== 'externref') {
      throw new TypeError(`WebAssembly.Global(): invalid value type '${type}'`);
    }
    const mutable = Boolean(descriptor.mutable);
    let initVal = value;
    if (initVal === undefined) {
      if (type === 'i64') initVal = 0n;
      else if (type === 'funcref' || type === 'externref') initVal = null;
      else initVal = 0;
    }
    this._type = type;
    this._mutable = mutable;
    this[kGlobalId] = binding.createGlobal(type, mutable, initVal);
  }

  get value() {
    return binding.globalGet(this[kGlobalId]);
  }

  set value(v) {
    if (!this._mutable) {
      throw new TypeError('WebAssembly.Global.value: immutable global cannot be set');
    }
    binding.globalSet(this[kGlobalId], v);
  }

  valueOf() {
    return this.value;
  }
}
Object.defineProperty(Global.prototype, Symbol.toStringTag, {
  value: 'WebAssembly.Global',
  configurable: true,
});

class Instance {
  constructor(mod, importObject) {
    if (!(mod instanceof Module)) {
      throw new TypeError('Argument 0 must be a WebAssembly.Module');
    }
    const importDescs = binding.moduleImports(mod[kModuleId]);
    if (importDescs.length > 0 && (importObject === null || (typeof importObject !== 'object' && typeof importObject !== 'function'))) {
      throw new TypeError('WebAssembly.Instance(): Imports argument must be present and must be an object');
    }
    const resolved = [];
    for (const desc of importDescs) {
      const ns = importObject ? importObject[desc.module] : undefined;
      if (ns === null || (typeof ns !== 'object' && typeof ns !== 'function')) {
        throw new TypeError(`WebAssembly.Instance(): Import #${resolved.length} module="${desc.module}" is not an object`);
      }
      const val = ns[desc.name];
      if (desc.kind === 'function') {
        if (typeof val !== 'function') {
          throw new LinkError(`WebAssembly.Instance(): Import #${resolved.length} module="${desc.module}" function="${desc.name}" must be a function`);
        }
        resolved.push({ kind: 'function', fn: val });
      } else if (desc.kind === 'memory') {
        if (!(val instanceof Memory)) {
          throw new LinkError(`WebAssembly.Instance(): Import #${resolved.length} module="${desc.module}" memory="${desc.name}" must be a WebAssembly.Memory`);
        }
        resolved.push({ kind: 'memory', id: val[kMemoryId] });
      } else if (desc.kind === 'table') {
        if (!(val instanceof Table)) {
          throw new LinkError(`WebAssembly.Instance(): Import #${resolved.length} module="${desc.module}" table="${desc.name}" must be a WebAssembly.Table`);
        }
        resolved.push({ kind: 'table', id: val[kTableId] });
      } else if (desc.kind === 'global') {
        if (val instanceof Global) {
          resolved.push({ kind: 'global', id: val[kGlobalId] });
        } else if (typeof val === 'number' || typeof val === 'bigint') {
          resolved.push({ kind: 'global', value: val });
        } else {
          throw new LinkError(`WebAssembly.Instance(): Import #${resolved.length} module="${desc.module}" global="${desc.name}" must be a number, bigint, or WebAssembly.Global`);
        }
      }
    }

    const res = binding.instantiate(mod[kModuleId], resolved);
    if (!res.ok) {
      if (res.errorKind === 'link') throw new LinkError(res.error);
      throw makeRuntimeError(res);
    }

    const instanceId = res.instanceId;
    this[kInstanceId] = instanceId;

    const exportsObj = Object.create(null);
    for (const exp of res.exports) {
      if (exp.kind === 'function') {
        const funcIdx = exp.index;
        const fn = function(...args) {
          const callRes = binding.callExport(instanceId, funcIdx, args);
          if (!callRes.ok) {
            if (callRes.errorKind === 'type') throw new TypeError(callRes.error);
            throw makeRuntimeError(callRes);
          }
          return callRes.value;
        };
        Object.defineProperty(fn, 'name', { value: String(funcIdx), configurable: true });
        Object.defineProperty(fn, 'length', { value: exp.arity || 0, configurable: true });
        fn._wasmFuncIdx = funcIdx;
        exportsObj[exp.name] = fn;
      } else if (exp.kind === 'memory') {
        exportsObj[exp.name] = new Memory(null, exp.id);
      } else if (exp.kind === 'table') {
        exportsObj[exp.name] = new Table(null, undefined, exp.id);
      } else if (exp.kind === 'global') {
        exportsObj[exp.name] = new Global({ value: exp.valueType, mutable: exp.mutable }, undefined, exp.id);
      }
    }
    Object.freeze(exportsObj);
    Object.defineProperty(this, 'exports', {
      value: exportsObj,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
}
Object.defineProperty(Instance.prototype, Symbol.toStringTag, {
  value: 'WebAssembly.Instance',
  configurable: true,
});

function validate(bytes) {
  const u8 = toBytes(bytes);
  return binding.validate(u8);
}

async function compile(bytes) {
  return new Module(bytes);
}

async function instantiate(bytesOrModule, importObject) {
  if (bytesOrModule instanceof Module) {
    return new Instance(bytesOrModule, importObject);
  }
  const mod = new Module(bytesOrModule);
  const instance = new Instance(mod, importObject);
  return { module: mod, instance };
}

function isResponseLike(val) {
  if (!val || typeof val !== 'object') return false;
  if (typeof globalThis.Response === 'function' && val instanceof globalThis.Response) return true;
  return val[Symbol.toStringTag] === 'Response' && typeof val.arrayBuffer === 'function' && val.headers;
}

async function compileStreamingImpl(source, apiName) {
  const response = await source;
  if (!isResponseLike(response)) {
    throw new ERR_INVALID_ARG_TYPE('source', ['Response', 'Promise'], response);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ERR_WEBASSEMBLY_RESPONSE(`WebAssembly response has status code ${response.status}`);
  }
  const contentType = response.headers.get('content-type');
  const mime = contentType === null ? '' : String(contentType).trim().toLowerCase();
  if (mime !== 'application/wasm') {
    throw new ERR_WEBASSEMBLY_RESPONSE(
      `WebAssembly response has unsupported MIME type '${contentType === null ? '' : contentType}'`
    );
  }
  let ab;
  try {
    ab = await response.arrayBuffer();
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw new TypeError('terminated', { cause: err });
  }
  const u8 = new Uint8Array(ab);
  const url = typeof response.url === 'string' ? response.url : '';
  const res = binding.compile(u8, url);
  if (!res.ok) {
    throw new CompileError(`WebAssembly.${apiName}(): ${res.error}`);
  }
  return new Module(null, res.moduleId);
}

function compileStreaming(source) {
  return compileStreamingImpl(source, 'compileStreaming');
}

async function instantiateStreaming(source, importObject) {
  const mod = await compileStreamingImpl(source, 'instantiateStreaming');
  const instance = new Instance(mod, importObject);
  return { module: mod, instance };
}

const WebAssembly = {
  Module,
  Instance,
  Memory,
  Table,
  Global,
  CompileError,
  LinkError,
  RuntimeError,
  validate,
  compile,
  compileStreaming,
  instantiate,
  instantiateStreaming,
};
Object.defineProperty(WebAssembly, Symbol.toStringTag, {
  value: 'WebAssembly',
  configurable: true,
});

module.exports = WebAssembly;
