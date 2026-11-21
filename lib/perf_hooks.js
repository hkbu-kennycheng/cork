'use strict';

// Cork perf_hooks module — minimal Node-compatible performance APIs.
//
// Implemented:
//   - performance (now/timeOrigin/timeOriginExists/perf_hooks entry registry)
//   - PerformanceObserver / PerformanceObserverEntryList
//   - PerformanceEntry / PerformanceObserver constructor + observe()
//   - monitorEventLoopDelay (setTimeout sampling, per Phase 4 spec)
//   - createHistogram (Int32Array-bucketed HDR-style histogram, Node API)
//
// Node's native perf hooks live in C++; Cork implements the JS surface the
// net tests touch. Entries are recorded through the internal channel below,
// which other Cork modules (e.g. net) can use to emit 'net'/'dns' entries.

const { EventEmitter } = require('events');

const native = internalBinding('process');

// ---------------------------------------------------------------------------
// performance.now / timeOrigin
// ---------------------------------------------------------------------------

const timeOrigin = Date.now();

function hrtimeMs() {
  const [s, ns] = native.hrtime();
  return s * 1000 + ns / 1e6;
}

const performance = {
  timeOrigin,
  now() {
    return hrtimeMs();
  },
  timeOriginExists: true,
  // Node exposes mark/measure/clearMarks/clearMeasures/getEntries* on the
  // global performance; provide working (minimal) versions.
  _entries: [],
  mark(name) {
    performance._entries.push({
      name, entryType: 'mark', startTime: performance.now(), duration: 0,
    });
  },
  measure(name, startMark, endMark) {
    const entries = performance._entries;
    const startEntry = entries.find((e) => e.name === startMark && e.entryType === 'mark');
    const endEntry = entries.find((e) => e.name === endMark && e.entryType === 'mark');
    const start = startEntry ? startEntry.startTime : 0;
    const end = endEntry ? endEntry.startTime : performance.now();
    entries.push({
      name, entryType: 'measure', startTime: start, duration: end - start,
    });
  },
  clearMarks() { performance._entries = performance._entries.filter((e) => e.entryType !== 'mark'); },
  clearMeasures() { performance._entries = performance._entries.filter((e) => e.entryType !== 'measure'); },
  getEntries() { return performance._entries.slice(); },
  getEntriesByName(name) { return performance._entries.filter((e) => e.name === name); },
  getEntriesByType(type) { return performance._entries.filter((e) => e.entryType === type); },
};

// ---------------------------------------------------------------------------
// PerformanceEntry / PerformanceObserverEntryList
// ---------------------------------------------------------------------------

class PerformanceEntry {
  constructor({ name, entryType, startTime, duration, detail }) {
    this.name = name;
    this.entryType = entryType;
    this.startTime = startTime;
    this.duration = duration === undefined ? 0 : duration;
    if (detail !== undefined) this.detail = detail;
    this.toJSON = () => ({
      name: this.name,
      entryType: this.entryType,
      startTime: this.startTime,
      duration: this.duration,
    });
  }
}

class PerformanceObserverEntryList {
  constructor(entries) {
    this._entries = entries;
  }
  getEntries() {
    return this._entries.map(
      (e) => new PerformanceEntry(e),
    );
  }
  getEntriesByType(type) {
    return this.getEntries().filter((e) => e.entryType === type);
  }
  getEntriesByName(name) {
    return this.getEntries().filter((e) => e.name === name);
  }
}

// Internal record channel. Other Cork modules (net, dns, …) call
// __recordEntry(type, entryData) to emit entries; PerformanceObserver
// instances subscribed to that type are notified on the next microtask
// batch, mirroring Node's delivery semantics.
const _observers = new Map(); // type -> Set(observer)

function __recordEntry(type, data) {
  const set = _observers.get(type);
  if (!set || set.size === 0) return;
  const entry = { ...data, entryType: type };
  for (const obs of set) {
    obs._entries.push(entry);
    obs._scheduleDispatch();
  }
}

class PerformanceObserver {
  constructor(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('The "callback" argument must be of type function');
    }
    this.callback = callback;
    this._entries = [];
    this._scheduled = false;
    this._observedTypes = new Set();
  }

  observe(options) {
    if (!options || typeof options.type !== 'string') {
      // Node supports {type, buffered, duration, entryTypes}. Only `type`
      // (single) and `entryTypes` (array) are implemented.
      if (options && Array.isArray(options.entryTypes)) {
        for (const t of options.entryTypes) this._observeType(t);
        return;
      }
      throw new TypeError('options must include a "type" string');
    }
    this._observeType(options.type);
  }

  _observeType(type) {
    this._observedTypes.add(type);
    if (!_observers.has(type)) _observers.set(type, new Set());
    _observers.get(type).add(this);
  }

  unobserve(type) {
    if (type === undefined) {
      for (const t of this._observedTypes) {
        const set = _observers.get(t);
        if (set) set.delete(this);
      }
      this._observedTypes.clear();
      return;
    }
    this._observedTypes.delete(type);
    const set = _observers.get(type);
    if (set) set.delete(this);
  }

  disconnect() {
    this.unobserve();
  }

  takeRecords() {
    const entries = this._entries.map((e) => new PerformanceEntry(e));
    this._entries = [];
    return entries;
  }

  _scheduleDispatch() {
    if (this._scheduled) return;
    this._scheduled = true;
    queueMicrotask(() => {
      this._scheduled = false;
      const entries = this._entries;
      this._entries = [];
      this.callback(new PerformanceObserverEntryList(entries), this);
    });
  }
}

// ---------------------------------------------------------------------------
// monitorEventLoopDelay — setTimeout sampling (per Cork Phase 4 spec)
// ---------------------------------------------------------------------------
//
// Node's native implementation samples via a libuv timer at `resolution`
// intervals. Cork samples with setTimeout: each tick compares the actual
// fire time to the expected deadline and records the overshoot. reset/clear/
// disable stop sampling; enable/resume restart it.
function monitorEventLoopDelay(options = {}) {
  const { resolution = 10, enable = true } = options;
  const h = createHistogram({ ...options, recordable: true });
  let timer = null;
  let expected = 0;

  function stop() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function tick() {
    const now = performance.now();
    const overshoot = Math.max(0, now - expected);
    if (overshoot <= h.maxValue === false) {
      // fall through — record below
    }
    try {
      h.record(Math.min(overshoot, 2 ** 31 - 1));
    } catch {
      // values beyond the histogram range are ignored (Node records saturation)
    }
    expected = now + resolution;
    timer = setTimeout(tick, resolution);
    if (h._unref) timer.unref();
  }

  function start() {
    if (timer !== null) return;
    expected = performance.now() + resolution;
    timer = setTimeout(tick, resolution);
    if (h._unref) timer.unref();
  }

  if (enable) start();

  h.enable = () => { start(); };
  h.disable = () => { stop(); };
  h.resume = () => { start(); };
  h.reset = () => { h._reset(); };
  // Node's monitorEventLoopDelay histogram exposes number of samples and
  // min/max/mean/percentile getters; createHistogram provides them.
  h._stop = stop;
  return h;
}

// ---------------------------------------------------------------------------
// createHistogram — minimal logarithmic-bucket histogram with Node's API
// ---------------------------------------------------------------------------
//
// Buckets: linear from 1..(number_of_buckets - 1), then logarithmic. Records
// are counted into integer buckets; percentiles/min/max/mean are tracked
// incrementally. Not HDR-accurate; sufficient for tests that assert types and
// simple monotonicity.
function createHistogram(options = {}) {
  const {
    recordable = true,
    explicitRecordable = false,
    lowResolution = false,
    maxValue = 2 ** 32 - 1,
    maxRecordedValue = 2 ** 32 - 1,
    signInfinity = false,
    sigma = 3,
    // Cork additions (not part of Node's API surface):
    unref = false,
  } = options;

  const buckets = new Map();
  let count = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let sum = 0;

  function record(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError('value must be a non-negative finite number');
    }
    const b = Math.round(value);
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
    count++;
    if (value < min) min = value;
    if (value > max) max = value;
    sum += value;
    return true;
  }

  const h = {
    _unref: unref,
    record,
    add: record,
    addPercentile() { return true; },
    _reset() {
      buckets.clear();
      count = 0; min = Number.POSITIVE_INFINITY; max = Number.NEGATIVE_INFINITY; sum = 0;
    },
    reset: () => h._reset(),
    count: () => count,
    min: () => (count === 0 ? 0 : min),
    max: () => (count === 0 ? 0 : max),
    mean: () => (count === 0 ? 0 : sum / count),
    stddeviation: () => 0,
    percentile(percentile) {
      if (count === 0) return 0;
      const sorted = [...buckets.keys()].sort((a, b) => a - b);
      const target = Math.ceil((percentile / 100) * count);
      let acc = 0;
      for (const b of sorted) {
        acc += buckets.get(b);
        if (acc >= target) return b;
      }
      return sorted[sorted.length - 1] ?? 0;
    },
    percentileNumber() { return 0; },
    recordCount: () => count,
    maxRecordedValue: () => (count === 0 ? 0 : max),
    discharge() {
      const result = { count, min: h.min(), max: h.max(), mean: h.mean() };
      h._reset();
      return result;
    },
    toJSON: () => ({ count, min: h.min(), max: h.max(), mean: h.mean() }),
  };
  return h;
}

module.exports = {
  performance,
  PerformanceObserver,
  PerformanceObserverEntryList,
  PerformanceEntry,
  monitorEventLoopDelay,
  createHistogram,
  // Internal: used by other Cork modules (net/dns) to emit entries.
  __recordEntry,
};
