/* ===================================================================
 * [qa/section-gate.mjs] 구역·다단·쪽 나눔이 그대로 옮겨지는가
 * ===================================================================
 * 실행: node qa/section-gate.mjs [--hancom]
 *
 * DOCX → IR → HWPX → IR 순서로 구역별 용지·단·머리말·쪽 번호를 대조한다.
 * --hancom을 붙이면 한글로 PDF를 만들어 쪽마다 실제로 보이는 것을 확인한다.
 * ===================================================================*/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { irToHwpx, parseXml } from '../js/core/index.js';
import { hwpxToIr } from '../js/core/hwpx-to-ir.js';
import { parseInput, sourceRenderOptions } from '../js/core/node-input.js';
import { checkIr } from '../js/core/prepare-ir.js';
import { makeSectionDocx } from '../tests/make-section-docx.mjs';

const JSZip = createRequire(import.meta.url)('jszip');
let failed = 0;
const check = (label, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? ` — ${detail}` : ''}`); if (!ok) failed++; };
const text = block => (block.runs || []).map(run => run.text).join('') || block.text || '';

const docx = await makeSectionDocx();
const ir = await parseInput('a.docx', docx);
const sections = ir.blocks.filter(block => block.type === 'section');
check('IR 모양 검사 통과', checkIr(ir).length === 0, checkIr(ir).join(' / '));
check('구역 넷을 더 읽음', sections.length === 4, String(sections.length));
check('이어지는 구역과 새 쪽 구역을 구분', JSON.stringify(sections.map(s => !!s.continuous)) === '[true,true,false,false]');
check('머리말·꼬리말 상속과 교체', ir.header === '첫머리말' && sections[1].header === '첫머리말' && sections[2].header === '둘째머리말' && !sections[2].footer && !sections[3].header);
check('쪽 나눔은 줄바꿈이 아니라 나눔', ir.blocks.find(b => text(b) === '쪽 나눔 다음 글')?.breakBefore === 'page'
    && ir.blocks.find(b => text(b) === '오른쪽 넓은 단')?.breakBefore === 'column' && ir.audit.metrics.lineBreaks === 0);

const { bytes, validation } = await irToHwpx(ir, { options: sourceRenderOptions('a.docx') });
check('구조 검증 통과', validation.pass && validation.metrics.sections === 3, JSON.stringify(validation));
const zip = await JSZip.loadAsync(bytes);
const read = name => zip.file(name).async('string');
const xml = await Promise.all([0, 1, 2].map(n => read(`Contents/section${n}.xml`)));
const listed = await Promise.all(['Contents/content.hpf', 'META-INF/manifest.xml', 'META-INF/container.rdf'].map(read));
check('구역 파일이 목차 세 곳에 모두 등록됨', listed.every(list => [0, 1, 2].every(n => list.includes(`section${n}.xml`))) && listed[0].match(/<opf:itemref /g).length === 3);
check('구역 수(secCnt)가 맞음', (await read('Contents/header.xml')).includes('secCnt="3"'));
check('가로 구역과 시작 쪽 번호', /<hp:startNum [^>]*page="7"/.test(xml[1]) && /landscape="NARROWLY"/.test(xml[1]) && !/NARROWLY/.test(xml[0] + xml[2]));
check('없앤 머리말과 쪽 번호를 빈 것으로 덮음', /<hp:header /.test(xml[2]) && /pageNum pos="NONE"/.test(xml[2]));
const ratios = [...xml[2].matchAll(/<hp:colSz width="(\d+)" gap="(\d+)"/g)].flatMap(m => [Number(m[1]), Number(m[2])]);
check('너비가 다른 단의 비율 합', Math.abs(ratios.reduce((a, b) => a + b, 0) - 32768) <= 2, ratios.join(','));
const allIds = xml.join('').match(/<hp:p id="(\d+)"/g);
check('문단 번호가 구역 사이에서 겹치지 않음', new Set(allIds).size === allIds.length);

const back = (await hwpxToIr(bytes, { parseXml })).ir;
const shape = list => list.filter(b => b.type === 'section').map(({ continuous = false, pageSetup, columns = null, header = '', footer = '', pageNumber = '', pageStart = 0 }) => ({
    continuous, land: continuous ? null : pageSetup.orientation, cols: columns?.count || 1, line: !!columns?.line, header, footer, pageNumber, pageStart }));
check('되읽은 구역이 같음', JSON.stringify(shape(back.blocks)) === JSON.stringify(shape(ir.blocks)), `${JSON.stringify(shape(back.blocks))} ≠ ${JSON.stringify(shape(ir.blocks))}`);
const breaks = list => JSON.stringify(list.filter(b => b.breakBefore).map(b => [text(b), b.breakBefore]));
check('되읽은 쪽·단 나눔이 같음', breaks(back.blocks) === breaks(ir.blocks), breaks(back.blocks));

const plain = await irToHwpx({ title: '', doc_type: 'plain', blocks: [{ type: 'para', text: '한 구역' }] });
const one = Object.keys((await JSZip.loadAsync(plain.bytes)).files).filter(name => /section\d/.test(name));
check('구역이 하나면 파일도 하나', one.length === 1);
const odd = await irToHwpx({ title: '', doc_type: 'plain', columns: { count: 99, gapHwp: 1e9 }, blocks: [{ type: 'section', columns: { count: 2, sizes: [{ width: -1 }] } }, { type: 'section' }] });
check('이상한 단 값과 빈 구역도 깨진 파일을 만들지 않음', odd.validation.pass && odd.validation.metrics.sections === 3, odd.validation.issues.join(' / '));

if (process.argv.includes('--hancom')) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-section-'));
    fs.writeFileSync(path.join(dir, 'a.hwpx'), bytes);
    const run = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./hwp-export-pdf.ps1', import.meta.url)),
        '-InputPath', path.join(dir, 'a.hwpx'), '-OutputPath', path.join(dir, 'a.pdf')], { encoding: 'utf8', timeout: 90000 });
    if (!fs.existsSync(path.join(dir, 'a.pdf'))) { console.log(`확인하지 못함 — ${(run.stderr || '').slice(0, 300)}`); process.exit(2); }
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await getDocument({ data: new Uint8Array(fs.readFileSync(path.join(dir, 'a.pdf'))), verbosity: 0 }).promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const items = (await page.getTextContent()).items.filter(item => item.str.trim());
        pages.push({ width: page.view[2], height: page.view[3], all: items.map(item => item.str).join('').replace(/\s/g, ''),
            x: word => items.find(item => item.str.replace(/\s/g, '').startsWith(word))?.transform[4] });
    }
    check('한글: 네 쪽', pages.length === 4, String(pages.length));
    check('한글: 셋째 쪽만 가로', pages.map(p => p.width > p.height).join() === 'false,false,true,false');
    check('한글: 구역별 머리말', pages[1].all.includes('첫머리말') && pages[2].all.includes('둘째머리말') && !pages[2].all.includes('첫머리말') && !pages[3].all.includes('머리말'));
    check('한글: 쪽 번호가 7부터, 다음 구역에는 없음', pages[2].all.includes('-7-') && !/-\d-/.test(pages[3].all));
    check('한글: 쪽 나눔', pages[1].all.includes('쪽나눔다음글') && !pages[0].all.includes('쪽나눔다음글'));
    const [left, right] = [pages[3].x('왼쪽'), pages[3].x('오른쪽')];
    check('한글: 좁은 단과 넓은 단의 위치', Math.abs(right - left - 165) < 6, `${left} → ${right}`);
    fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `SECTION GATE: FAIL (${failed})` : 'SECTION GATE: PASS');
process.exitCode = failed ? 1 : 0;
