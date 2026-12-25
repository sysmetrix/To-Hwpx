/* ===================================================================
 * [core/node-input.js] 파일 → IR (Node). 웹앱과 같은 파서를 쓴다.
 * ===================================================================
 * 브라우저가 주던 것(DOMParser·XMLSerializer·JSZip·marked·Web Worker)만 채운다.
 * 문법 해석은 모두 parsers.js가 한다.
 * ===================================================================*/

import path from 'node:path';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { NodeDOMParser, NodeXMLSerializer } from './node-dom.js';

const require = createRequire(import.meta.url);

// parsers.js는 이 이름들을 전역에서 찾는다(브라우저에서는 스크립트 태그가 준다).
globalThis.marked ??= require('../vendor/marked-18.0.11.min.js');
globalThis.JSZip ??= require('../vendor/jszip-3.10.1.min.js');
globalThis.DOMParser ??= NodeDOMParser;
globalThis.XMLSerializer ??= NodeXMLSerializer;

const { parseBytes, setSheetReader } = await import('../parsers.js');
const { readInputFile, LIMITS } = await import('./prepare-ir.js');
const TEXT = ['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.html', '.htm'];

/** 명령줄·AI 도구가 받는 확장자. HWP·HWPX는 읽기 방식이 달라 여기 넣지 않는다. */
export const INPUT_EXTENSIONS = Object.freeze(['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.html', '.htm', '.ipynb', '.docx', '.pptx', '.odt', '.rtf', '.epub', '.xlsx', '.xls', '.pdf']);

/** 웹앱의 xlsx-worker.js를 그대로 별도 스레드에서 돌린다. 시간·메모리 한도를 둔다. */
setSheetReader(buffer => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./node-sheet-worker.js', import.meta.url), { workerData: buffer, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
    let settled = false;
    const finish = (settle, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate();
        settle(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('XLSX 처리 시간 초과(60초): 파일을 CSV로 저장하거나 크기를 줄여 주세요.')), 60000);
    worker.once('message', message => finish(resolve, message));
    worker.once('error', error => finish(reject, new Error(`XLSX를 읽지 못했습니다: ${error.message}`)));
    worker.once('exit', () => finish(reject, new Error('XLSX 처리가 중간에 끝났습니다.')));
}));

/** 원본의 용지·글꼴 크기를 따르는 포맷의 렌더 옵션. 웹앱 effectiveBuildOptionsForFile()과 같은 값이다. */
export function sourceRenderOptions(file) {
    return ['.docx', '.odt', '.rtf'].includes(path.extname(file).toLowerCase())
        ? { preserveSourcePageSetup: true, preserveSourceTypography: true, paragraphSpacing: 'source', headingStyle: 'source', renderDocumentTitle: false }
        : {};
}

/** @param {string} file 확장자를 보는 데만 쓴다. @param {Uint8Array} bytes */
export async function parseInput(file, bytes, docType = 'plain') {
    const ext = path.extname(file).toLowerCase();
    if (!INPUT_EXTENSIONS.includes(ext)) throw new Error(`지원하지 않는 확장자: ${ext || '(없음)'}`);
    // Buffer는 큰 공용 메모리의 일부일 수 있어 내용만 복사해 넘긴다.
    return parseBytes(ext === '.tsv' ? 'csv' : ext.slice(1), new Uint8Array(bytes).buffer, docType);
}

/** 파일을 읽어 IR로 만든다. 크기 한도는 웹앱과 같다(글자 파일은 20MB). */
export async function readDocument(file, docType = 'plain') {
    const ext = path.extname(file).toLowerCase();
    const limit = TEXT.includes(ext) || ext.startsWith('.xls') ? LIMITS.textBytes : ext === '.pdf' ? LIMITS.fileBytes : 50 * 1024 * 1024;
    return parseInput(file, readInputFile(file, limit), docType);
}
