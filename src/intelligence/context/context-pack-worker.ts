import { parentPort, workerData } from 'node:worker_threads';
import { buildForgeContextPack } from './context-pack.js';

const { markdown, summary } = buildForgeContextPack(workerData);
parentPort!.postMessage({ markdown, summary });
