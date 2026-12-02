'use strict';
// Worker thread churn: spawn and join 16 workers with ArrayBuffer transfers.
const assert = require('assert');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

if (!isMainThread) {
  const view = new Uint32Array(workerData.buf);
  let sum = 0;
  for (let i = 0; i < view.length; i++) sum += view[i];
  parentPort.postMessage({ id: workerData.id, sum });
  return;
}

const ROUNDS = 4;
const PER_ROUND = 4;

async function runRound(baseId) {
  const jobs = [];
  for (let i = 0; i < PER_ROUND; i++) {
    const id = baseId + i;
    const buf = new ArrayBuffer(1024);
    const view = new Uint32Array(buf);
    for (let j = 0; j < view.length; j++) view[j] = id + j;
    const expected = view.reduce((a, b) => a + b, 0);

    jobs.push(new Promise((resolve, reject) => {
      const w = new Worker(__filename, {
        workerData: { id, buf },
        transferList: [buf],
      });
      let got = null;
      w.on('message', (msg) => { got = msg; });
      w.on('error', reject);
      w.on('exit', (code) => {
        if (code !== 0) return reject(new Error(`worker ${id} exited with ${code}`));
        try {
          assert.deepStrictEqual(got, { id, sum: expected });
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    }));
  }
  await Promise.all(jobs);
}

(async () => {
  for (let r = 0; r < ROUNDS; r++) {
    await runRound(r * PER_ROUND);
  }
  console.log(`PASS test_stress_worker_churn (${ROUNDS * PER_ROUND} workers)`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
