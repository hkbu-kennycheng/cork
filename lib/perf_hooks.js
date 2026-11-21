'use strict';

// node:perf_hooks — performance, PerformanceObserver, entries.

const { performance, PerformanceObserver } = require('internal/performance');
const { createHistogram } = require('internal/perf_hooks-histogram');

module.exports = {
  performance,
  PerformanceObserver,
  PerformanceEntry: Object,
  PerformanceMark: Object,
  PerformanceMeasure: Object,
  PerformanceObserver: PerformanceObserver,
  PerformanceObserverEntryList: Object,
  PerformanceResourceTiming: Object,
  createHistogram,
  constants: {
    NODE_PERFORMANCE_ENTRY_TYPE_TIMELINE: 'timeline',
    NODE_PERFORMANCE_ENTRY_TYPE_UTILITY: 'utility',
    NODE_PERFORMANCE_ENTRY_TYPE_NODE: 'node',
    NODE_PERFORMANCE_ENTRY_TYPE_GC: 'gc',
    NODE_PERFORMANCE_ENTRY_TYPE_FUNCTION: 'function',
    NODE_PERFORMANCE_ENTRY_TYPE_HTTP: 'http',
    NODE_PERFORMANCE_ENTRY_TYPE_HTTP2: 'http2',
    NODE_PERFORMANCE_ENTRY_TYPE_DNS: 'dns',
    NODE_PERFORMANCE_ENTRY_TYPE_FS: 'fs',
    NODE_PERFORMANCE_ENTRY_TYPE_MEASURE: 'measure',
    NODE_PERFORMANCE_ENTRY_TYPE_MARK: 'mark',
    NODE_PERFORMANCE_ENTRY_TYPE_RESOURCE: 'resource',
    NODE_PERFORMANCE_ENTRY_TYPE_MOLECULE: 'molecule',
    NODE_PERFORMANCE_ENTRY_TYPE_ATOM: 'atom',
    NODE_PERFORMANCE_ENTRY_TYPE_LIFETIME: 'lifetime',
    NODE_PERFORMANCE_ENTRY_TYPE_FRAME: 'frame',
    NODE_PERFORMANCE_ENTRY_TYPE_SYNC: 'sync',
    NODE_PERFORMANCE_ENTRY_TYPE_ASYNC: 'async',
    NODE_PERFORMANCE_ENTRY_TYPE_EVENT: 'event',
    NODE_PERFORMANCE_ENTRY_TYPE_WORKER: 'worker',
    NODE_PERFORMANCE_ENTRY_TYPE_CACHE: 'cache',
    NODE_PERFORMANCE_ENTRY_TYPE_TEST: 'test',
  },
  // Node's timerify(): wrap a sync function so each invocation is measured.
  timerify(fn, options = {}) {
    const detail = options.detail;
    const name = fn.name || 'timerify';
    const wrapped = function timerified(...args) {
      const start = performance.now();
      try {
        return fn.apply(this, args);
      } finally {
        const end = performance.now();
        performance.measure(`${name} [cork.timerify]`, {
          start, end, detail: typeof detail === 'function' ? detail(...args) : detail,
        });
      }
    };
    return wrapped;
  },
};
