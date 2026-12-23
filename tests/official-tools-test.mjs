/* ===================================================================
 * [tests/official-tools-test.mjs] 공문서 도구 검사
 * ===================================================================
 * 실행: npm run test:official
 *
 * 수식 변환, 한글 개요, 문서 정보, 읽기 쉬운 문서 점검, 기관 양식 읽기,
 * 누름틀 채우기를 화면 없이 검사한다. 한글에서 실제로 보이는지는 test:hancom이 본다.
 * ===================================================================*/
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';
import { latexToHwpScript, looksLikeInlineMath } from '../js/equation.js';
import { checkDocument } from '../js/doc-check.js';
import { readTemplateStyle, listFields, fillFields, applyTableHeaderBg } from '../js/template.js';
import { irToHwpx, verifyHwpx } from '../js/core/index.js';
import { hwpxToIr, coalesceBlocks } from '../js/core/hwpx-to-ir.js';
import { irToMarkdown } from '../js/core/ir-to-text.js';

globalThis.marked = createRequire(import.meta.url)('../js/vendor/marked-18.0.11.min.js');
const { parseMd } = await import('../js/parsers.js');

let failed = 0;
function check(ok, name, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`);
    if (!ok) failed++;
}
const same = (actual, expected, name) => check(JSON.stringify(actual) === JSON.stringify(expected), name, `${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`);
const part = async (bytes, name) => (await JSZip.loadAsync(bytes)).file(name).async('string');
const codes = ir => checkDocument(ir).map(item => item.code);

// ── 수식 ──
same(latexToHwpScript('\\frac{a}{b}').script, '{{a} over {b}}', '수식 분수');
same(latexToHwpScript('\\sqrt[3]{x}').script, 'root {3} of {x}', '수식 세제곱근');
same(latexToHwpScript('\\forall x \\notin A').script, '∀ x ∉ A', '수식 한글에서 안 보이는 낱말은 기호로');
check(!!latexToHwpScript('\\unknown{x}').unsupported, '수식 모르는 명령은 변환하지 않음');
check(!!latexToHwpScript('\\frac{a').unsupported, '수식 닫히지 않은 괄호는 변환하지 않음');
same(['5이고 총 ', 'x', 'E=mc^2', 'x '].map(body => looksLikeInlineMath(body)), [false, true, true, false], '수식 금액과 구분');

const md = parseMd([
    '---', 'title: 수식 문서', 'summary: 요지 <한 줄>', 'keywords: [예산, 결산]', '---', '',
    '## 큰 제목', '', '값 $E=mc^2$ 이고 가격은 $5, 총 $10이다. `$a^2$`는 코드다.', '',
    '$$', '\\sum_{i=1}^{n} x_i', '$$', '', '- 목록 $x^2$ 항목', '',
    '| 식 |', '|---|', '| $\\frac{1}{2}$ |', '', '$$\\unknown{x}$$', '',
].join('\n'));
const allRuns = md.blocks.flatMap(b => [...(b.runs || []), ...(b.items || []).flatMap(i => i.runs), ...(b.rows || []).flat().flatMap(c => c.runs || [])]);
same(allRuns.filter(r => r.equation).map(r => r.text), ['E=mc^2', '\\sum_{i=1}^{n} x_i', 'x^2', '\\frac{1}{2}'], 'Markdown 본문·단독·목록·표 칸 수식');
check(!/[\uFFF9\uFFFA]/.test(JSON.stringify(md.blocks)), 'Markdown 내부 표시가 남지 않음');
check(/가격은 \$5, 총 \$10이다/.test(JSON.stringify(md.blocks)), 'Markdown 금액은 그대로');
check(allRuns.some(r => r.code && r.text === '$a^2$'), 'Markdown 코드 속 수식은 그대로');
check(JSON.stringify(md.blocks).includes('$$\\\\unknown{x}$$') && md.notices.some(n => n.code === 'EQUATION_KEPT_AS_TEXT'), 'Markdown 못 바꾼 수식은 원문과 알림');
const openMath = parseMd('앞\n\n$$\nx^2\n\n뒤');
check(/앞/.test(JSON.stringify(openMath)) && /뒤/.test(JSON.stringify(openMath)) && /\$\$/.test(JSON.stringify(openMath)), 'Markdown 닫히지 않은 수식은 내용을 지우지 않음');

const { bytes, validation } = await irToHwpx(md, {});
check(validation.pass, '생성 구조 검증', validation.issues?.join(' / '));
const section = await part(bytes, 'Contents/section0.xml');
const header = await part(bytes, 'Contents/header.xml');
const hpf = await part(bytes, 'Contents/content.hpf');
same((section.match(/<hp:equation /g) || []).length, 4, '생성 수식 개체 4개');
check(/<hh:heading type="OUTLINE" idRef="0" level="1"/.test(header) && /outlineShapeIDRef="1"/.test(section), '생성 제목이 한글 개요');
check(hpf.includes('<opf:meta name="description" content="text">요지 &lt;한 줄&gt;</opf:meta>') && hpf.includes('<opf:meta name="keyword" content="text">예산, 결산</opf:meta>'), '생성 요지·키워드는 문서 정보에');
check(!section.includes('요지 &lt;한 줄'), '생성 요지는 본문에 넣지 않음');

const parseXml = xml => new DOMParser().parseFromString(xml, 'text/xml');
const back = (await hwpxToIr(bytes, { parseXml })).ir;
back.blocks = coalesceBlocks(back.blocks);
const backMd = irToMarkdown(back, { includeTitle: false });
check(['$E=mc^2$', '$\\sum_{i=1}^{n} x_i$', '$x^2$', '| $\\frac{1}{2}$ |'].every(text => backMd.includes(text)), '되읽기 LaTeX 원문 복원', backMd);

// ── 읽기 쉬운 문서 점검 ──
same(codes({ blocks: [
    { type: 'heading', level: 2, text: '가' }, { type: 'para', text: '표 앞 글' },
    { type: 'table', header: ['a', { text: 'b', colSpan: 2 }], rows: [[{ blocks: [{ type: 'table', header: ['x'], rows: [] }] }]] },
    { type: 'heading', level: 4, text: '나' }, { type: 'image', alt: '' }, { type: 'table', rows: [['1'], ['2']] },
] }), ['MERGED_CELLS', 'NESTED_TABLE', 'TABLE_WITHOUT_CAPTION', 'TABLE_WITHOUT_HEADER', 'IMAGE_WITHOUT_ALT', 'HEADING_LEVEL_SKIPPED'], '점검 여섯 가지를 찾음');
same(codes({ blocks: [
    { type: 'para', text: '<표 1> 예산 현황' }, { type: 'blank' }, { type: 'table', header: ['a'], rows: [['1']] },
    { type: 'heading', level: 2, text: '제목' }, { type: 'table', header: ['a'], rows: [['1']] }, { type: 'image', alt: '조직도' },
] }), [], '점검 고칠 것이 없으면 조용함');

// ── 기관 양식 읽기 ──
const styled = applyTableHeaderBg({ title: 't', blocks: [{ type: 'para', text: '양식 본문 글자입니다. '.repeat(4) }, { type: 'table', header: ['항목', '값'], rows: [['1', '2']] }] }, 'DDEEFF');
const margins = { top: 15, bottom: 12, left: 25, right: 24, header: 8, footer: 9 };
const template = (await irToHwpx(styled, { fontName: '함초롬바탕', fontSize: 13, lineSpacingPercent: 175, paperSize: 'B5', orientation: 'landscape', marginsMm: margins })).bytes;
same(await readTemplateStyle(template), { fontName: '함초롬바탕', fontSize: 13, lineSpacing: 175, paperSize: 'B5', orientation: 'landscape', marginsMm: margins, tableHeaderBg: 'DDEEFF' }, '양식 모양 읽기');
check(/HWPX/.test(await readTemplateStyle(Buffer.from('not a zip')).catch(e => e.message)), '양식 아닌 파일은 이유와 함께 거절');

// ── 누름틀 ──
const field = (id, name, guide, inner) => `<hp:ctrl><hp:fieldBegin id="${id}" type="CLICK_HERE" name="${name}" editable="1" dirty="0" zorder="-1" fieldid="627272811"><hp:parameters cnt="1" name=""><hp:stringParam name="Direction">${guide}</hp:stringParam></hp:parameters></hp:fieldBegin></hp:ctrl>${inner}<hp:ctrl><hp:fieldEnd beginIDRef="${id}" fieldid="627272811"/></hp:ctrl>`;
const formIr = { title: '', blocks: ['A자리', 'B자리', 'C자리', 'D자리'].map(text => ({ type: 'para', text })) };
const formZip = await JSZip.loadAsync((await irToHwpx(formIr, {})).bytes);
let formXml = await formZip.file('Contents/section0.xml').async('string');
const put = (mark, xml) => { const before = formXml; formXml = formXml.replace(`<hp:t>${mark}</hp:t>`, xml); if (before === formXml) throw new Error(`${mark} 자리를 찾지 못함`); };
put('A자리', field(11, '이름', '이름을 적으세요', '</hp:run><hp:run charPrIDRef="8"><hp:t>이름을 적으세요</hp:t></hp:run><hp:run charPrIDRef="0">'));
put('B자리', field(12, '이름', '이름을 적으세요', ''));
put('C자리', field(13, '표칸', '', '<hp:tbl id="1"></hp:tbl>'));
put('D자리', field(14, '부서 &amp; 팀', '', '<hp:t>예전 값</hp:t>'));
formXml = formXml.replace(/<\/hp:p>(?=<\/hs:sec>|\s*<\/hs:sec>)/, '<hp:linesegarray><hp:lineseg textpos="0"/><hp:lineseg textpos="9"/></hp:linesegarray></hp:p>');
formZip.file('Contents/section0.xml', formXml);
const form = await formZip.generateAsync({ type: 'uint8array' });
same((await listFields(form)).map(f => [f.name, f.count, f.value, f.fillable]), [['이름', 2, '', true], ['표칸', 1, '', false], ['부서 & 팀', 1, '예전 값', true]], '누름틀 목록');
const result = await fillFields(form, { 이름: '홍길동 <대리>\n둘째 줄', 표칸: 'x', 없는이름: 'y' });
same([result.filled, result.skipped, result.missing, result.empty], [['이름'], ['표칸'], ['없는이름'], ['부서 & 팀']], '누름틀 채움·건너뜀·없는 이름을 나눠 알림');
const filledXml = await part(result.bytes, 'Contents/section0.xml');
same((filledXml.match(/<hp:run charPrIDRef="0"><hp:t>홍길동 &lt;대리&gt;<hp:lineBreak\/>둘째 줄<\/hp:t><\/hp:run>/g) || []).length, 2, '누름틀 같은 이름 모두 채움(안내문 글자 모양은 버림)');
check(!filledXml.includes('이름을 적으세요</hp:t>') && filledXml.includes('예전 값') && filledXml.includes('<hp:tbl id="1">') && !filledXml.includes('textpos="9"'), '누름틀 나머지는 그대로');
same((await listFields(result.bytes)).find(f => f.name === '이름').value, '홍길동 <대리>\n둘째 줄', '누름틀 채운 값을 다시 읽음');
const xmlIssues = (await verifyHwpx(result.bytes)).issues;
check(xmlIssues.length === 0, '누름틀 채운 파일의 구조 정상', xmlIssues.join(' / '));
const first = Buffer.from(result.bytes).subarray(30, 38).toString();
check(first === 'mimetype' && result.bytes[8] === 0 && result.bytes[9] === 0, '누름틀 mimetype은 맨 앞에 압축 없이');

console.log(failed ? `OFFICIAL TOOLS: FAIL (${failed})` : 'OFFICIAL TOOLS: PASS');
process.exit(failed ? 1 : 0);
