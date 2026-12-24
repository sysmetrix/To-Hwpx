/* [core/node-sheet-worker.js] 웹앱의 classic worker(xlsx-worker.js)를 Node 스레드에서 실행한다.
 * 읽기 규칙을 두 벌로 두지 않으려고 브라우저가 주던 이름만 흉내 낸다. */
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

const base = new URL('../', import.meta.url);
globalThis.self = {
    addEventListener: (_, listener) => { globalThis.onSheet = listener; },
    postMessage: message => parentPort.postMessage(message),
};
globalThis.importScripts = file => { globalThis.XLSX = createRequire(import.meta.url)(fileURLToPath(new URL(file, base))); };
vm.runInThisContext(fs.readFileSync(new URL('xlsx-worker.js', base), 'utf8'), { filename: 'xlsx-worker.js' });
globalThis.onSheet({ data: { buffer: workerData } });
