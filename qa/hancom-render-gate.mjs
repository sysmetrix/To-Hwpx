/* ===================================================================
 * [qa/hancom-render-gate.mjs] 한글에서 실제로 보이는가
 * ===================================================================
 * 실행: npm run test:hancom   (한글이 설치된 Windows에서만)
 *
 * 모든 기능을 쓴 문서를 한글로 열어 PDF로 저장하고, 그 PDF에서 글자와 위치를
 * 읽어 확인한다. CI에는 한글이 없으므로 test:release에는 넣지 않는다.
 * 렌더러를 바꾼 릴리스에서는 배포 전에 로컬에서 돌린다.
 *
 * 한글이 없으면 통과가 아니라 "확인하지 못함"(종료 코드 2)으로 끝난다.
 * ===================================================================*/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { irToHwpx } from '../js/core/index.js';
import { applyGovDocStructure } from '../js/gov-doc.js';
import { fullFeatureIr, FULL_FEATURE_OPTIONS, LONG_CELL_LINES } from './full-feature-ir.mjs';

if (process.platform !== 'win32') {
    console.log('HANCOM RENDER: 확인하지 못함 — Windows가 아닙니다.');
    process.exit(2);
}

const dir = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-hancom-'));
fs.mkdirSync(dir, { recursive: true });
const hwpx = path.join(dir, 'full-feature.hwpx');
const pdf = path.join(dir, 'full-feature.pdf');
const ir = fullFeatureIr();
applyGovDocStructure(ir);
fs.writeFileSync(hwpx, (await irToHwpx(ir, FULL_FEATURE_OPTIONS)).bytes);

const script = fileURLToPath(new URL('./hwp-export-pdf.ps1', import.meta.url));
const run = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-InputPath', hwpx, '-OutputPath', pdf],
    { encoding: 'utf8', timeout: 90000 });
if (run.status !== 0 || !fs.existsSync(pdf)) {
    console.log(`HANCOM RENDER: 확인하지 못함 — ${(run.stderr || run.error || '').toString().trim().slice(0, 400)}`);
    process.exit(2);
}

const doc = await getDocument({ data: new Uint8Array(fs.readFileSync(pdf)), verbosity: 0 }).promise;
const pages = [];
for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const lines = new Map();
    for (const item of (await page.getTextContent()).items) {
        if (!item.str.trim()) continue;
        const y = Math.round(item.transform[5]);
        const line = lines.get(y) || { y, x: item.transform[4], text: '' };
        line.x = Math.min(line.x, item.transform[4]);
        line.text += item.str;
        lines.set(y, line);
    }
    pages.push([...lines.values()].sort((a, b) => b.y - a.y).map(l => ({ ...l, text: l.text.replace(/\s+/g, '') })));
}
const all = pages.flat();
const find = text => all.find(line => line.text.includes(text));

let failed = 0;
function check(label, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? ` — ${detail}` : ''}`);
    if (!ok) failed++;
}

const missing = Array.from({ length: LONG_CELL_LINES }, (_, i) => `긴칸${i + 1}줄`).filter(t => !all.some(l => l.text === t));
check(`긴 칸 ${LONG_CELL_LINES}줄이 모두 보임`, missing.length === 0, `${missing.length}줄 없음: ${missing.slice(0, 5).join(', ')}`);
check('각주 내용이 쪽 아래에 보임', /^1\)첫각주/.test(find('첫각주')?.text || '') && !!find('둘째각주'), find('첫각주')?.text);
check('머리말이 모든 쪽에 보임', pages.every(p => p.some(l => l.text.includes('머리말글'))));
check('꼬리말이 모든 쪽에 보임', pages.every(p => p.some(l => l.text.includes('꼬리말글'))));
check('쪽 번호가 모든 쪽에 보임', pages.every((p, i) => p.some(l => l.text.includes(`-${i + 1}-`))));
const [x0, x1, x2] = ['목록하나', '목록둘', '목록셋'].map(t => find(t)?.x);
check('목록이 단계마다 들여써짐', x0 < x1 && x1 < x2, JSON.stringify([x0, x1, x2]));
const wrapped = find('둘째줄확인시작');
const next = all.find(l => l.text.includes('이어지는줄표식'));
check('목록 둘째 줄이 내용 첫 글자에 맞음', !!wrapped && !!next && Math.abs(next.x - (wrapped.x + 18)) < 1, JSON.stringify([wrapped?.x, next?.x]));
const steps = ['1.첫째항목', '가.둘째항목', '1)셋째항목'].map(t => all.find(l => l.text === t)?.x);
check('공문서 항목이 단계마다 한글 1자씩 들어감', Math.abs(steps[1] - steps[0] - 12) < 0.6 && Math.abs(steps[2] - steps[1] - 12) < 0.6, JSON.stringify(steps));
// 한글은 수식 글자를 전용 글꼴(사용자 영역 코드)로 그린다. 분자·분모(QA·QB)가 두 줄로 나와야 한다.
const fraction = all.filter(line => /\uE010[\uE000\uE001]/.test(line.text));
check('수식이 분수로 그려짐', new Set(fraction.map(line => line.y)).size === 2 && !find('over'), JSON.stringify(fraction));
check('★·☎ 기호가 보임', !!find('★☎'), find('기호')?.text);
check('문서 끝까지 출력됨', !!find('문서끝'));

console.log(`\nHANCOM RENDER GATE: ${failed ? `FAIL — ${failed}건` : 'PASS'} (${doc.numPages}쪽, ${pdf})`);
process.exit(failed ? 1 : 0);
