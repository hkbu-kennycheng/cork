'use strict';

// Cork — minimal recordable-histogram shim for node:perf_hooks.
// Records logarithmic bucket counts compatible with the parts of Node's
// RecordableHistogram API that code commonly touches (record, add, min,
// max, mean, percentiles). Not bit-for-bit Node-compatible.

const { validateObject } = require('internal/validators');

const kBuckets = 2 ** 10;
const kMin = 1;
const kMax = 2 ** 32;

class RecordableHistogram {
  #counts = new Float64Array(kBuckets);
  #min = Infinity;
  #max = -Infinity;
  #sum = 0;
  #total = 0;
  #exponentPower = 64; // 2**32 range: 1024 buckets -> factor 2^6 per bucket.

  constructor(options = {}) {
    validateObject(options, 'options');
    this._lowestRecordableValue = options.lowestRecordableValue ?? 1;
    this._highestRecordableValue = options.highestRecordableValue ?? kMax;
  }

  #bucketFor(value) {
    if (value <= 0) return 0;
    // Linear mapping in log2 space between min and max.
    const lo = Math.log2(Math.max(1, this._lowestRecordableValue));
    const hi = Math.log2(this._highestRecordableValue);
    const v = Math.log2(Math.min(Math.max(value, 1), this._highestRecordableValue));
    const idx = Math.floor(((v - lo) / (hi - lo)) * (kBuckets - 1));
    return Math.max(0, Math.min(kBuckets - 1, idx));
  }

  record(value) {
    const v = Number(value);
    if (!Number.isFinite(v) || v < 0) return;
    const bucket = this.#bucketFor(v);
    this.#counts[bucket] += 1;
    this.#sum += v;
    this.#total += 1;
    if (v < this.#min) this.#min = v;
    if (v > this.#max) this.#max = v;
  }

  add(other) {
    if (!(other instanceof RecordableHistogram)) {
      throw new TypeError('The "other" argument must be a histogram');
    }
    for (let i = 0; i < kBuckets; i++) this.#counts[i] += other.#counts[i];
    this.#min = Math.min(this.#min, other.#min);
    this.#max = Math.max(this.#max, other.#max);
    this.#total += other.#total;
    this.#sum += other.#sum;
  }

  get count() { return this.#total; }
  get min() { return this.#total === 0 ? 0 : this.#min; }
  get max() { return this.#total === 0 ? 0 : this.#max; }
  get mean() { return this.#total === 0 ? 0 : this.#sum / this.#total; }
  get sum() { return this.#sum; }
  get stddev() { return 0; }
  get minRecordableValue() { return this._lowestRecordableValue; }
  get maxRecordableValue() { return this._highestRecordableValue; }

  percentile(p) {
    if (this.#total === 0) return 0;
    if (p < 0 || p > 100) throw new RangeError('percentile must be in [0, 100]');
    const target = (p / 100) * this.#total;
    let acc = 0;
    for (let i = 0; i < kBuckets; i++) {
      acc += this.#counts[i];
      if (acc >= target) {
        const lo = this._lowestRecordableValue;
        const hi = this._highestRecordableValue;
        const loL = Math.log2(Math.max(1, lo));
        const hiL = Math.log2(hi);
        return Math.pow(2, loL + (i / (kBuckets - 1)) * (hiL - loL));
      }
    }
    return this.#max;
  }

  percentiles(...ps) {
    return ps.map((p) => this.percentile(p));
  }

  destroy() {}
  addN(value, n) {
    for (let i = 0; i < n; i++) this.record(value);
  }
  discharge() {
    const result = {
      count: this.#total, min: this.min, max: this.max,
      mean: this.mean, sum: this.sum,
    };
    this.#counts = new Float64Array(kBuckets);
    this.#min = Infinity; this.#max = -Infinity;
    this.#sum = 0; this.#total = 0;
    return result;
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `RecordableHistogram { count: ${this.#total}, mean: ${this.mean.toFixed(3)} }`;
  }
}

function createHistogram(options = {}) {
  return new RecordableHistogram(options);
}

module.exports = { createHistogram };
