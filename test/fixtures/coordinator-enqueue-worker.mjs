import { parentPort, workerData } from 'node:worker_threads';

process.env.CODEINTEL_HOME = workerData.home;
process.env.CODEINTEL_COORDINATOR_NO_KICK = '1';

const gate = new Int32Array(workerData.gate);
Atomics.wait(gate, 0, 0);

try {
    const { enqueueJob } = await import('../../src/coordinator/store.mjs');
    parentPort.postMessage({ ok: true, job: enqueueJob(workerData.root, workerData.type, workerData.payload, { source: 'mcp' }) });
} catch (error) {
    parentPort.postMessage({ ok: false, error: error.stack || error.message });
}
