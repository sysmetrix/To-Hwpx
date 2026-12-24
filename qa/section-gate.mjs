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
import { irToMarkdown, irToHtml } from '../js/core/ir-to-text.js';
import { makeSectionDocx, makeHeaderDocx, picture, line, row, pageField } from '../tests/make-section-docx.mjs';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { makePng } = require('../tests/make-epub-fixtures.js');
const { packOdt, contentXml, headerStyles } = require('../tests/odt-samples.js');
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

// ── 첫 쪽·짝수 쪽 전용 머리글 ──
const ON = '<w:titlePg/>';
const number = (jc = 'center', before = '') => ({ page: [before, jc] });
const cases = {
    표지: [[{ titlePg: ON, pages: ['표지', '둘째', '셋째'], refs: { 'header.default': '보고서', 'footer.default': number() } }]],
    홀짝: [[{ pages: ['하나', '둘', '셋'], refs: { 'header.default': '홀수머리', 'header.even': '짝수머리', 'footer.default': number('right', '장 '), 'footer.even': number('left') } }], { evenAndOdd: true }],
    짝없음: [[{ pages: ['하나', '둘', '셋'], refs: { 'header.default': '홀수머리', 'footer.default': number() } }], { evenAndOdd: true }],
    // 둘째 구역은 물려받되 titlePg를 끄고, 셋째 구역은 가로 용지에서 첫 쪽 것을 물려받는다. 넷째 구역은 같은 쪽에 이어진다.
    구역: [[
        { titlePg: ON, pages: ['가첫', '가둘'], refs: { 'header.default': '보통머리', 'header.first': '첫머리', 'footer.default': number(), 'footer.first': number('right', '첫꼬리 ') } },
        { titlePg: '<w:titlePg w:val="0"/>', pages: ['나첫', '나둘'], refs: { 'header.default': '새머리' } },
        { titlePg: ON, land: true, pages: ['다첫', '다둘'] },
        { titlePg: ON, land: true, type: 'continuous', pages: ['라첫'] },
    ]],
    꺼짐: [[{ pages: ['하나', '둘'], refs: { 'header.first': '무시', 'header.even': '무시' } }]],
    왼쪽번호: [[{ titlePg: ON, pages: ['하나', '둘'], refs: { 'footer.default': number('left') } }]],
};
// 맞춤과 그림(headerBlocks)은 아래에서 따로 본다. 되읽기는 글만 읽는다.
const pageValues = ({ header, footer, pageNumber, firstPage, evenPage }) => JSON.stringify({ header, footer, pageNumber, firstPage, evenPage }, (key, value) => (/Blocks$/.test(key) ? undefined : value));
const pageSections = doc => [doc, ...doc.blocks.filter(b => b.type === 'section')].map(pageValues);
const made = {};
for (const [name, args] of Object.entries(cases)) {
    const parsed = await parseInput('a.docx', await makeHeaderDocx(...args));
    const result = await irToHwpx(parsed, { options: sourceRenderOptions('a.docx') });
    made[name] = { ir: parsed, ...result };
    check(`${name}: 구조 검증과 IR 검사`, result.validation.pass && checkIr(parsed).length === 0, [...result.validation.issues, ...checkIr(parsed)].join(' / '));
    for (const embedAssets of [false, true]) {
        const again = (await hwpxToIr(result.bytes, { parseXml, embedAssets })).ir;
        check(`${name}: 되읽은 머리말이 같음${embedAssets ? '(원본 보존)' : ''}`, JSON.stringify(pageSections(again)) === JSON.stringify(pageSections(parsed)), `${pageSections(again)} ≠ ${pageSections(parsed)}`);
        check(`${name}: 머리말이 본문에 새지 않음`, !/머리|꼬리|보고서/.test(irToMarkdown(again) + irToHtml(again)));
    }
}
const expectPages = (name, expected) => check(`${name}: 워드 규칙대로 읽음`, JSON.stringify(pageSections(made[name].ir)) === JSON.stringify(expected.map(pageValues)), pageSections(made[name].ir).join('\n'));
expectPages('표지', [{ header: '보고서', pageNumber: 'center', firstPage: { header: '', pageNumber: 'none' } }]);
expectPages('홀짝', [{ header: '홀수머리', footer: '장', pageNumber: 'right', evenPage: { header: '짝수머리', footer: '', pageNumber: 'left' } }]);
expectPages('짝없음', [{ header: '홀수머리', pageNumber: 'center', evenPage: { header: '', pageNumber: 'none' } }]);
const firstOnly = { header: '첫머리', footer: '첫꼬리', pageNumber: 'right' };
expectPages('구역', [{ header: '보통머리', pageNumber: 'center', firstPage: firstOnly }, { header: '새머리', pageNumber: 'center' }, { header: '새머리', pageNumber: 'center', firstPage: firstOnly }]);
expectPages('꺼짐', [{}]);
check('첫 쪽 글상자는 알리고 감추기만 한 표지는 알리지 않음', made.구역.notices.some(n => n.code === 'FIRST_PAGE_AREA_BOXED' && n.count === 2) && !made.표지.notices.length);
check('잘못된 firstPage를 거절', checkIr({ blocks: [], firstPage: '표지' }).length === 1 && checkIr({ blocks: [{ type: 'section', evenPage: { header: 1, pageNumber: 'top' } }] }).length === 2);
const picked = await irToHwpx(made.표지.ir, { options: { ...sourceRenderOptions('a.docx'), pageNumber: 'right' } });
const pickedXml = await (await JSZip.loadAsync(picked.bytes)).file('Contents/section0.xml').async('string');
check('사용자가 고른 쪽 번호 자리에도 표지는 비움', /pos="BOTTOM_RIGHT"/.test(pickedXml) && /hidePageNum="1"/.test(pickedXml));
// 다른 사람이 만든 한글 문서는 구역 설정의 '첫 쪽 감추기'를 쓰기도 한다.
const flagged = await JSZip.loadAsync(made.표지.bytes);
flagged.file('Contents/section0.xml', (await flagged.file('Contents/section0.xml').async('string'))
    .replace(/<hp:ctrl><hp:pageHiding [^>]*><\/hp:ctrl>/, '').replace('hideFirstHeader="0"', 'hideFirstHeader="1"').replace('hideFirstPageNum="0"', 'hideFirstPageNum="1"'));
check('구역 설정의 첫 쪽 감추기도 읽음', pageSections((await hwpxToIr(await flagged.generateAsync({ type: 'nodebuffer' }), { parseXml, embedAssets: true })).ir)[0] === pageSections(made.표지.ir)[0]);

// ── 머리글의 맞춤과 그림 ──
const logo = { 'a.png': makePng(120, 40, [20, 108, 99]) };
const two = ['첫째 쪽', '둘째 쪽'];
const mm = n => n * 7200 / 25.4;
const areaCases = {
    로고: [[{ pages: two, refs: { 'header.default': { xml: line('', { jc: 'center', before: picture(1, 30, 10) }) + line('가운데 기관명', { jc: 'center' }), media: logo }, 'footer.default': { xml: line('대외비', { jc: 'right' }) } } }]],
    띄움: [[{ pages: two, refs: { 'header.default': { xml: line('왼쪽 글', { before: picture(1, 30, 10, { h: ['margin', 'right'], v: ['page', 10] }) }), media: logo }, 'footer.default': { xml: line('꼬리', { before: picture(1, 15, 5, { h: ['page', 'center'], v: ['bottomMargin', 5] }) }), media: logo } } }]],
    탭: [[{ pages: two, refs: { 'header.default': { xml: line('기관명\t문서 제목\t제1호', { tabs: true }) }, 'footer.default': { xml: line('담당 부서\t\t연락처', { tabs: true }) } } }]],
    표: [[{ pages: two, refs: { 'header.default': { xml: row([line('', { before: picture(1, 30, 10) }), line('업무 보고', { jc: 'center' }), line('2026년', { jc: 'right' })]) + line(''), media: logo }, 'footer.default': { xml: pageField('보고서 ', 'center', '3') } } }]],
    배경: [[{ titlePg: ON, pages: two, refs: { 'header.first': { xml: line('', { before: picture(1, 210, 297, { h: ['page', 0], v: ['page', 0], behind: true }) }), media: logo }, 'header.default': '보통 머리글' } }]],
};
const areaXml = {};
for (const [name, args] of Object.entries(areaCases)) {
    const parsed = await parseInput('a.docx', await makeHeaderDocx(...args));
    const result = await irToHwpx(parsed, { options: sourceRenderOptions('a.docx') });
    made[name] = { ir: parsed, ...result };
    areaXml[name] = await (await JSZip.loadAsync(result.bytes)).file('Contents/section0.xml').async('string');
    check(`${name}: 구조 검증과 IR 검사`, result.validation.pass && checkIr(parsed).length === 0, [...result.validation.issues, ...checkIr(parsed)].join(' / '));
    // 탭은 되읽을 때 그대로 남고, 해석기의 header 글에서는 빈칸 하나다.
    const again = (await hwpxToIr(result.bytes, { parseXml, embedAssets: true })).ir;
    check(`${name}: 되읽은 머리말의 글이 같음`, pageValues(again).replace(/(\\t)+/g, ' ') === pageValues(parsed), `${pageValues(again)} ≠ ${pageValues(parsed)}`);
}
const area = (name, key = 'headerBlocks', page = made[name].ir) => (page[key] || []).map(b => `${b.type}:${b.align || ''}:${b.text || ''}`).join('|');
check('로고와 가운데 글', area('로고') === 'image:center:|para:center:가운데 기관명' && area('로고', 'footerBlocks') === 'para:right:대외비', `${area('로고')} / ${area('로고', 'footerBlocks')}`);
const placed = made.띄움.ir.headerBlocks?.find(b => b.place)?.place;
check('띄운 로고의 자리(오른쪽 여백에 맞춤, 위 10mm)', placed && Math.abs(placed.xHwp - mm(210 - 20 - 30)) < 60 && Math.abs(placed.yHwp - mm(10)) < 20, JSON.stringify(placed));
check('탭으로 나눈 세 자리', /TAB|<hp:tab/i.test(areaXml.탭) && made.탭.ir.header === '기관명 문서 제목 제1호' && area('탭') === 'para:left:기관명\t문서 제목\t제1호', area('탭'));
const headXml = await (await JSZip.loadAsync(made.탭.bytes)).file('Contents/header.xml').async('string');
check('탭 자리를 한글과 같은 두 값으로 적음', /xmlns:hp=/.test(headXml.slice(0, 400)) && [...headXml.matchAll(/<hh:tabItem pos="(\d+)"[^>]*unit="HWPUNIT"\/><\/hp:case><hp:default><hh:tabItem pos="(\d+)"/g)].filter(m => m[2] === String(m[1] * 2)).length >= 2);
check('저장된 옛 쪽 번호를 글에 남기지 않음', made.표.ir.footer === '보고서' && made.표.ir.pageNumber === 'center' && !/보고서 3/.test(areaXml.표), JSON.stringify(made.표.ir.footer));
check('첫 쪽 배경은 글 뒤에', made.배경.ir.firstPage?.headerBlocks?.[0]?.place?.behind === true && /textWrap="BEHIND_TEXT"/.test(areaXml.배경));
check('머리글 그림이 빠지지 않음', ['로고', '띄움', '표', '배경'].every(name => /<hp:pic /.test(areaXml[name])));
check('잘못된 headerBlocks를 거절', checkIr({ blocks: [], headerBlocks: [{ type: 'table' }, { type: 'image' }], firstPage: { footerBlocks: '글' } }).length === 3);
const odtArea = await parseInput('a.odt', await packOdt({ content: contentXml('<text:p>본문</text:p>'), styles: headerStyles(), files: { 'Pictures/l.png': logo['a.png'] } }));
check('ODT: 오른쪽 로고, 왼쪽 쪽과 첫 쪽 머리글', area('odt', 'headerBlocks', odtArea).includes('image:right:') && odtArea.header === '기관명' && odtArea.evenPage?.header === '짝수 쪽' && area('', 'headerBlocks', odtArea.evenPage || {}).startsWith('para:right') && odtArea.firstPage?.header === ''
    && area('', 'footerBlocks', odtArea) === 'para:left:담당 부서\t\t연락처' && odtArea.pageNumber === 'center', JSON.stringify(odtArea, (k, v) => (k === 'data' ? 0 : v)).slice(0, 600));

if (process.argv.includes('--hancom')) {
    const hancomPages = async (hwpx) => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-pages-'));
        fs.writeFileSync(path.join(tmp, 'a.hwpx'), hwpx);
        spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./hwp-export-pdf.ps1', import.meta.url)),
            '-InputPath', path.join(tmp, 'a.hwpx'), '-OutputPath', path.join(tmp, 'a.pdf')], { encoding: 'utf8', timeout: 90000 });
        const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
        const file = await getDocument({ data: new Uint8Array(fs.readFileSync(path.join(tmp, 'a.pdf'))), verbosity: 0 }).promise;
        const out = [];
        for (let n = 1; n <= file.numPages; n++) out.push((await (await file.getPage(n)).getTextContent()).items.map(item => item.str).join('').replace(/\s/g, ''));
        if (process.env.KEEP_DIR) fs.copyFileSync(path.join(tmp, 'a.pdf'), path.join(process.env.KEEP_DIR, `${Object.keys(made).find(key => made[key].bytes === hwpx)}.pdf`));
        fs.rmSync(tmp, { recursive: true, force: true });
        return out;
    };
    const shows = async (name, expected) => {
        const pages = await hancomPages(made[name].bytes);
        const sorted = text => [...text].sort().join('');
        check(`한글: ${name}`, pages.length === expected.length && pages.every((page, i) => sorted(page) === sorted(expected[i])), JSON.stringify(pages));
    };
    await shows('표지', ['표지', '보고서-2-둘째', '보고서-3-셋째']);
    await shows('홀짝', ['홀수머리장-1-하나', '짝수머리-2-둘', '홀수머리장-3-셋']);
    await shows('짝없음', ['홀수머리-1-하나', '둘', '홀수머리-3-셋']);
    await shows('구역', ['첫머리첫꼬리-1-가첫', '보통머리-2-가둘', '새머리-3-나첫', '새머리-4-나둘', '첫머리첫꼬리-5-다첫', '새머리-6-다둘라첫']);
    await shows('왼쪽번호', ['하나', '-2-둘']);
    await shows('로고', ['가운데기관명대외비첫째쪽', '가운데기관명대외비둘째쪽']);
    await shows('탭', ['기관명문서제목제1호담당부서연락처첫째쪽', '기관명문서제목제1호담당부서연락처둘째쪽']);
    await shows('표', ['업무보고2026년보고서-1-첫째쪽', '업무보고2026년보고서-2-둘째쪽']);
    await shows('배경', ['첫째쪽', '보통머리글둘째쪽']);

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
