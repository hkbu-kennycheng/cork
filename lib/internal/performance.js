'use strict';

// Cork — User Timing API (performance) + PerformanceObserver.
//
// performance.now() is a monotonically increasing millisecond value relative
// to timeOrigin, backed by process.hrtime.bigint() (uv_hrtime). Marks and
// measures are recorded as PerformanceEntry-like objects.
//
// This module exports the singleton and the constructor-less helpers;
// lib/perf_hooks.js re-exports the public API and globalThis.performance is
// installed from here by lib/internal/globals.js.

const { EventTarget, DOMException } = require('internal/event-target');

const hrtimeBigInt = process.hrtime.bigint;
let timeOrigin = Date.now();
let t0 = hrtimeBigInt();

function now() {
  const ns = Number(hrtimeBigInt() - t0);
  return ns / 1e6;
}

const entries = { mark: [], measure: [], 'resource-timing': [], dns: [], net: [], http: [] };

const kObservers = Symbol('observers');
const kSupportedEntryTypes = ['mark', 'measure', 'resource-timing', 'dns', 'net', 'http'];

class Performance extends EventTarget {
  constructor() {
    super();
    this[kObservers] = [];
  }

  get timeOrigin() { return timeOrigin; }
  get nodeTiming() {
    return {
      bootstrapEnd: 0,
      environment: timeOrigin,
      eventLoopStart: timeOrigin,
      moduleLoadStart: timeOrigin,
      nodeStart: timeOrigin,
      v8Start: timeOrigin,
      startTime: timeOrigin,
      uptime: () => Number(hrtimeBigInt() - t0) / 1e6,
    };
  }
  get eventCounts() { return { size: 0, get: () => 0, set: () => {}, delete: () => {}, has: () => false, clear: () => {} }; }
  get timeOriginObject() { return undefined; }
  get onresourcetimingbufferfull() { return null; }
  set onresourcetimingbufferfull(v) {}

  now() { return now(); }

  mark(markName, options = undefined) {
    const startTime = now();
    const detail = options && options.detail;
    const entry = {
      name: String(markName),
      entryType: 'mark',
      startTime,
      duration: 0,
      detail: detail === undefined ? null : detail,
      toJSON() {
        return { name: this.name, entryType: this.entryType,
                 startTime: this.startTime, duration: this.duration,
                 detail: this.detail };
      },
    };
    entries.mark.push(entry);
    notifyObservers('mark', entry);
    return entry;
  }

  measure(measureName, startMark = undefined, endMark = undefined) {
    let startTime = now();
    let duration = 0;
    if (typeof startMark === 'object' && startMark !== null) {
      // measure(name, { start, end, duration, detail })
      const opts = startMark;
      if (typeof opts.start === 'number') startTime = opts.start;
      if (typeof opts.duration === 'number') duration = opts.duration;
      else if (typeof opts.end === 'number') duration = opts.end - startTime;
    } else if (startMark !== undefined) {
      const startEntry = findMark(startMark);
      const start = startEntry ? startEntry.startTime : 0;
      if (endMark !== undefined) {
        const endEntry = findMark(endMark);
        duration = (endEntry ? endEntry.startTime : 0) - start;
      } else {
        duration = now() - start;
      }
      startTime = start;
    } else {
      duration = now();
    }
    const detail = (startMark && typeof startMark === 'object' && startMark.detail !== undefined)
      ? startMark.detail : null;
    const entry = {
      name: String(measureName),
      entryType: 'measure',
      startTime,
      duration,
      detail,
      toJSON() {
        return { name: this.name, entryType: this.entryType,
                 startTime: this.startTime, duration: this.duration,
                 detail: this.detail };
      },
    };
    entries.measure.push(entry);
    notifyObservers('measure', entry);
    return entry;
  }

  getEntries() {
    return entries.mark.concat(entries.measure, entries['resource-timing'], entries.dns)
      .sort((a, b) => a.startTime - b.startTime);
  }

  getEntriesByType(type) {
    return (entries[type] || []).slice();
  }

  getEntriesByName(name, type = undefined) {
    const list = type ? (entries[type] || [])
      : entries.mark.concat(entries.measure, entries['resource-timing'], entries.dns);
    return list.filter((e) => e.name === String(name));
  }

  clearMarks(name = undefined) { clearEntries('mark', name); }
  clearMeasures(name = undefined) { clearEntries('measure', name); }
  clearResourceTimings() { entries['resource-timing'].length = 0; }
  setResourceTimingBufferSize(n) {}
  addResourceTimingTimingBufferFullListener() {}
  markResourceTiming(timing, name, entryType, initiatorType, global, duration, context, renderStart, renderEnd) {}
  clearResourceTimings() { entries['resource-timing'].length = 0; }

  toJSON() {
    return {
      timeOrigin: this.timeOrigin,
      entries: this.getEntries().map((e) => e.toJSON()),
      eventCounts: {},
    };
  }
}

function clearEntries(type, name) {
  const list = entries[type];
  if (name === undefined) { list.length = 0; return; }
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].name === String(name)) list.splice(i, 1);
  }
}

function findMark(name) {
  for (let i = entries.mark.length - 1; i >= 0; i--) {
    if (entries.mark[i].name === String(name)) return entries.mark[i];
  }
  return null;
}

// ---------------------------------------------------------------------------
// PerformanceObserver
// ---------------------------------------------------------------------------

let observers = [];

class PerformanceObserverEntryList {
  #entries = [];
  constructor(list) { this.#entries = list; }
  getEntries() { return this.#entries.slice(); }
  getEntriesByType(type) { return this.#entries.filter((e) => e.entryType === type); }
  getEntriesByName(name, type = undefined) {
    return this.#entries.filter((e) =>
      e.name === String(name) && (type === undefined || e.entryType === type));
  }
}

class PerformanceObserver {
  #callback;
  #types = new Set();
  #buffer = [];
  #active = false;

  constructor(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('The "callback" argument must be of type function');
    }
    this.#callback = callback;
  }

  observe(options = {}) {
    if (!options || !options.type) {
      throw new TypeError('The "type" option is required');
    }
    const type = String(options.type);
    if (!kSupportedEntryTypes.includes(type)) {
      throw new DOMException(`Entry type '${type}' is not supported.`, 'NotSupportedError');
    }
    this.#types.add(type);
    if (!this.#active) {
      this.#active = true;
      observers.push(this);
    }
    if (options.buffered) {
      const past = entries[type];
      if (past && past.length > 0) {
        this.#buffer.push(...past);
        PerformanceObserver._scheduleFlush();
      }
    }
  }

  disconnect() {
    this.#active = false;
    this.#types.clear();
    this.#buffer.length = 0;
    const i = observers.indexOf(this);
    if (i !== -1) observers.splice(i, 1);
  }

  takeRecords() {
    const records = this.#buffer;
    this.#buffer = [];
    return new PerformanceObserverEntryList(records);
  }

  static get supportedEntryTypes() { return kSupportedEntryTypes.slice(); }

  // Internal: capture a newly recorded entry for every observer watching the
  // entry type, and schedule a microtask that delivers buffered records to
  // each observer's callback (spec: report timing / notify-observers).
  static _notify(entryType, entry) {
    let scheduled = false;
    for (const obs of observers.slice()) {
      if (obs.#types.has(entryType)) {
        obs.#buffer.push(entry);
        scheduled = true;
      }
    }
    if (!scheduled) return;
    PerformanceObserver._scheduleFlush();
  }

  static _scheduleFlush() {
    if (PerformanceObserver._notifyScheduled) return;
    PerformanceObserver._notifyScheduled = true;
    Promise.resolve().then(() => {
      PerformanceObserver._notifyScheduled = false;
      for (const obs of observers.slice()) {
        const list = obs.takeRecords();
        if (list.getEntries().length > 0) {
          try {
            obs.#callback(list, obs);
          } catch { /* observer callbacks must not throw into the app */ }
        }
      }
    });
  }
}

function notifyObservers(entryType, entry) {
  if (observers.length === 0) return;
  PerformanceObserver._notify(entryType, entry);
}

const performance = new Performance();

// Node's cares_wrap records a 'dns' performance entry per lookup /
// lookupService / resolve* call (name = the method, detail = the request
// parameters). Called from lib/dns.js and lib/dns/promises.js.
function recordDnsEntry(name, startTime, detail) {
  const entry = {
    name,
    entryType: 'dns',
    startTime,
    duration: now() - startTime,
    detail: detail || {},
    toJSON() {
      return { name: this.name, entryType: this.entryType,
               startTime: this.startTime, duration: this.duration,
               detail: this.detail };
    },
  };
  entries.dns.push(entry);
  notifyObservers('dns', entry);
  return entry;
}

module.exports = {
  performance,
  PerformanceObserver,
  recordDnsEntry,
  recordNetEntry(name, startTime, detail) {
    const entry = {
      name,
      entryType: 'net',
      startTime,
      duration: now() - startTime,
      detail: detail || {},
      toJSON() {
        return { name: this.name, entryType: this.entryType,
                 startTime: this.startTime, duration: this.duration,
                 detail: this.detail };
      },
    };
    entries.net.push(entry);
    notifyObservers('net', entry);
    return entry;
  },
  recordHttpEntry(name, startTime, detail) {
    const entry = {
      name,
      entryType: 'http',
      startTime,
      duration: now() - startTime,
      detail: detail || {},
      toJSON() {
        return { name: this.name, entryType: this.entryType,
                 startTime: this.startTime, duration: this.duration,
                 detail: this.detail };
      },
    };
    entries.http.push(entry);
    notifyObservers('http', entry);
    return entry;
  },
  now,
  PerformanceEntry: Object,
  // Used by lib/internal/globals.js for the worker bootstrap.
  timeOrigin: () => timeOrigin,
  _resetForTesting() {
    entries.mark.length = 0;
    entries.measure.length = 0;
    entries['resource-timing'].length = 0;
  },
};
