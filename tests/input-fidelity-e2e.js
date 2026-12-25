'use strict';

/**
 * [입력 충실도 게이트] 원본 내용이 조용히 바뀌거나 사라지지 않는지 본다.
 *
 * 실무 문서에서 실제로 깨졌던 입력만 모았다(물결표 범위, 날짜, 이어지는 번호, 칸 안 줄바꿈,
 * 가나다 번호, 미주, 콘텐츠 컨트롤, 한 문단의 여러 그림, 숨김 시트, 엑셀 날짜).
 * 뒤쪽은 작업물이 사라지지 않는지(Esc·빈 파일·바꾸기/추가·내용 수정)를 화면에서 확인한다.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const { listenOnSafePort } = require('./listen');
const { makeEmf, makeWmf, makePictureDocx } = require('./metafile-samples');
const epub = require('./make-epub-fixtures');
const { makeRichOdt, packOdt, contentXml, paragraph } = require('./odt-samples');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:v="urn:schemas-microsoft-com:vml"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const { makeBorderDocx, makeHiddenDocx, makeListStyleDocx, makeSpacingDocx } = require('./docx-samples.js');
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PNG_WIDE = Buffer.from(PNG);
PNG_WIDE.writeUInt32BE(8, 16);
PNG_WIDE.writeUInt32BE(4, 20);

let failed = 0;
function check(ok, name, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failed++;
}

function rels(items) {
  return `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
}

async function buildDocx({ boxesAndMath = false } = {}) {
  const p = (body, pPr = '') => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${body}</w:p>`;
  const t = text => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const num = (id, level = 0) => `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${id}"/></w:numPr>`;
  const pic = (id, n) => `<w:r><w:drawing><wp:inline><wp:extent cx="360000" cy="360000"/><wp:docPr id="${n}" name="p${n}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="${id}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  const tc = (text, merge = '') => `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/>${merge}</w:tcPr>${p(t(text))}</w:tc>`;
  const box = inner => `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:wsp><wps:txbx><w:txbxContent>${inner}</w:txbxContent></wps:txbx></wps:wsp></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox><w:txbxContent>${inner}</w:txbxContent></v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
  const mr = text => `<m:r><m:t>${text}</m:t></m:r>`;
  const math = inner => `<m:oMath>${inner}</m:oMath>`;
  const frac = (a, b) => `<m:f><m:num>${mr(a)}</m:num><m:den>${mr(b)}</m:den></m:f>`;
  const body = [
    p(t('추진 계획'), '<w:pStyle w:val="Title"/>'),
    p(t('가나다 첫째'), num(1)), p(t('가나다 둘째'), num(1)),
    p(t('중간 설명 문단')),
    p(t('가나다 셋째'), num(1)),
    `<w:sdt><w:sdtContent>${p(t('콘텐츠 컨트롤 본문'))}</w:sdtContent></w:sdt>`,
    p(`${t('미주가 있는 문장')}<w:r><w:endnoteReference w:id="2"/></w:r>`),
    p(pic('rId4', 1) + pic('rId5', 2)),
    ...(!boxesAndMath ? [] : [p(t('상자가 달린 문단') + box(p(t('첫 상자 글')) + p(t('상자 둘째 줄') + box(p(t('상자 속 상자'))))) + box(p(t('다음 상자')))),
    p(t('분수 ') + math(frac('a', 'b'))),
    p(t('못 바꾼 식 ') + math(`<m:sPre><m:sub>${mr('n')}</m:sub><m:sup>${mr('2')}</m:sup><m:e>${frac('p', 'q+1')}</m:e></m:sPre>`)),
    p(`<m:oMathPara>${math(`<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${mr('x≤π')}</m:e></m:rad>`)}</m:oMathPara>`)]),
    `<w:tbl><w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid>
      <w:tr>${tc('세로병합', '<w:vMerge w:val="restart"/>')}${tc('나')}</w:tr>
      <w:tr>${tc('', '<w:vMerge/>')}${tc('다')}</w:tr></w:tbl>`,
    '<w:sectPr><w:headerReference w:type="first" r:id="rId6"/><w:headerReference w:type="default" r:id="rId7"/><w:titlePg/></w:sectPr>',
  ].join('');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>`);
  zip.file('_rels/.rels', rels([['rId1', 'officeDocument', 'word/document.xml']]));
  zip.file('word/_rels/document.xml.rels', rels([['rId1', 'styles', 'styles.xml'], ['rId2', 'numbering', 'numbering.xml'],
    ['rId3', 'endnotes', 'endnotes.xml'], ['rId4', 'image', 'media/a.png'], ['rId5', 'image', 'media/b.png'],
    ['rId6', 'header', 'header1.xml'], ['rId7', 'header', 'header2.xml']]));
  zip.file('word/document.xml', `${HEAD}<w:document ${W}><w:body>${body}</w:body></w:document>`);
  zip.file('word/styles.xml', `${HEAD}<w:styles ${W}><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style></w:styles>`);
  zip.file('word/numbering.xml', `${HEAD}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="ganada"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`);
  zip.file('word/endnotes.xml', `${HEAD}<w:endnotes ${W}><w:endnote w:id="2">${p(t('미주 내용입니다'))}</w:endnote></w:endnotes>`);
  zip.file('word/header1.xml', `${HEAD}<w:hdr ${W}>${p(t('첫쪽전용머리글'))}</w:hdr>`);
  zip.file('word/header2.xml', `${HEAD}<w:hdr ${W}>${p(t('기본머리글'))}</w:hdr>`);
  zip.file('word/media/a.png', PNG);
  zip.file('word/media/b.png', PNG);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** 차트 둘(여러 단계 항목·분산형)과 조직도, 읽을 수 없는 새 형식 차트 하나, 표 하나 */
async function buildObjectDocx() {
  const draw = (uri, inner) => `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="360000" cy="360000"/><wp:docPr id="1" name="o"/><a:graphic><a:graphicData uri="${uri}">${inner}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const DRAW = 'http://schemas.openxmlformats.org/drawingml/2006';
  const points = (kind, values, format = '') => `<c:${kind}Cache>${format ? `<c:formatCode>${format}</c:formatCode>` : ''}<c:ptCount val="${values.length}"/>${values.map((v, i) => (v === null ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)).join('')}</c:${kind}Cache>`;
  const name = text => `<c:tx><c:strRef>${points('str', [text])}</c:strRef></c:tx>`;
  const chart = inner => `${HEAD}<c:chartSpace xmlns:c="${DRAW}/chart" xmlns:a="${DRAW}/main"><c:chart>${inner}</c:chart></c:chartSpace>`;
  const levels = '<c:cat><c:multiLvlStrRef><c:multiLvlStrCache><c:ptCount val="3"/><c:lvl><c:pt idx="0"><c:v>상</c:v></c:pt><c:pt idx="1"><c:v>하</c:v></c:pt><c:pt idx="2"><c:v>상</c:v></c:pt></c:lvl><c:lvl><c:pt idx="0"><c:v>2025</c:v></c:pt><c:pt idx="2"><c:v>2026</c:v></c:pt></c:lvl></c:multiLvlStrCache></c:multiLvlStrRef></c:cat>';
  const pt = (id, text, type = '') => `<dgm:pt modelId="${id}"${type ? ` type="${type}"` : ''}><dgm:t><a:p><a:r><a:t>${text}</a:t></a:r></a:p></dgm:t></dgm:pt>`;
  const link = (from, to, order, type = '') => `<dgm:cxn srcId="${from}" destId="${to}" srcOrd="${order}"${type ? ` type="${type}"` : ''}/>`;
  const zip = await JSZip.loadAsync(await buildDocx());
  zip.file('word/_rels/document.xml.rels', rels([['rId1', 'chart', 'charts/c1.xml'], ['rId2', 'chart', '/word/charts/c2.xml'], ['rId3', 'diagramData', 'diagrams/d.xml'], ['rId4', 'chartEx', 'charts/x.xml']]));
  zip.file('word/charts/c1.xml', chart(`<c:title><c:tx><c:rich><a:p><a:r><a:t>연도별 </a:t></a:r><a:r><a:t>실적</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:barChart>
    <c:ser>${name('달성률')}${levels}<c:val><c:numRef>${points('num', ['0.4275', null, '1'], '0.0%')}</c:numRef></c:val></c:ser>
    <c:ser>${name('금액')}${levels}<c:val><c:numRef>${points('num', ['1234567', '4.4000000000000004', '-3'])}</c:numRef></c:val></c:ser></c:barChart></c:plotArea>`));
  zip.file('word/charts/c2.xml', chart(`<c:plotArea><c:scatterChart><c:ser>${name('측정')}<c:xVal><c:numRef>${points('num', ['46000'], 'yyyy\\-mm\\-dd')}</c:numRef></c:xVal><c:yVal><c:numRef>${points('num', ['1234.5'], '#,##0.00')}</c:numRef></c:yVal></c:ser></c:scatterChart></c:plotArea>`));
  zip.file('word/diagrams/d.xml', `${HEAD}<dgm:dataModel xmlns:dgm="${DRAW}/diagram" xmlns:a="${DRAW}/main"><dgm:ptLst>${pt(0, '', 'doc')}${pt(3, '둘째 부서')}${pt(1, '대표')}${pt(2, '첫 부서')}${pt(9, '선 글자', 'parTrans')}</dgm:ptLst><dgm:cxnLst>${link(0, 1, 0)}${link(1, 3, 1)}${link(1, 2, 0)}${link(1, 9, 0, 'presOf')}</dgm:cxnLst></dgm:dataModel>`);
  const W_R = `xmlns:r="${REL}"`;
  zip.file('word/document.xml', `${HEAD}<w:document ${W}><w:body>${draw(`${DRAW}/chart`, `<c:chart xmlns:c="${DRAW}/chart" r:id="rId1"/>`)}${draw(`${DRAW}/chart`, `<c:chart xmlns:c="${DRAW}/chart" r:id="rId2"/>`)}${draw(`${DRAW}/diagram`, `<dgm:relIds xmlns:dgm="${DRAW}/diagram" r:dm="rId3"/>`)}${draw('http://schemas.microsoft.com/office/drawing/2014/chartex', '<cx:chart xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex" r:id="rId4"/>')}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildXlsx() {
  const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const cell = (ref, text) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${[1, 2, 3].map(n => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`);
  zip.file('_rels/.rels', rels([['rId1', 'officeDocument', 'xl/workbook.xml']]));
  zip.file('xl/_rels/workbook.xml.rels', rels([1, 2, 3].map(n => [`rId${n}`, 'worksheet', `worksheets/sheet${n}.xml`]).concat([['rId4', 'styles', 'styles.xml']])));
  zip.file('xl/workbook.xml', `${HEAD}<workbook xmlns="${s}" xmlns:r="${REL}"><sheets><sheet name="숨김자료" sheetId="1" state="hidden" r:id="rId1"/><sheet name="실적" sheetId="2" r:id="rId2"/><sheet name="참고" sheetId="3" r:id="rId3"/></sheets></workbook>`);
  zip.file('xl/styles.xml', `${HEAD}<styleSheet xmlns="${s}"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>`);
  zip.file('xl/worksheets/sheet1.xml', `${HEAD}<worksheet xmlns="${s}"><sheetData><row r="1">${cell('A1', '숨김값')}</row></sheetData></worksheet>`);
  zip.file('xl/worksheets/sheet2.xml', `${HEAD}<worksheet xmlns="${s}"><sheetData><row r="1">${cell('A1', '일자')}${cell('B1', '합계')}</row><row r="2"><c r="A2" s="1"><v>46380</v></c><c r="B2"><f>SUM(C1:C9)</f></c></row></sheetData></worksheet>`);
  zip.file('xl/worksheets/sheet3.xml', `${HEAD}<worksheet xmlns="${s}"><sheetData><row r="1">${cell('A1', '참고값')}</row></sheetData></worksheet>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function main() {
  const server = http.createServer((request, response) => {
    const relative = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/^\/+/, '') || 'index.html';
    const target = path.resolve(ROOT, relative);
    if (!target.startsWith(ROOT + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      response.writeHead(404).end(); return;
    }
    response.setHeader('Content-Type', TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream');
    response.end(fs.readFileSync(target));
  });
  const port = await listenOnSafePort(server);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(() => {
      if (window.top !== window) return;   // 샌드박스 미리보기 틀에는 저장소가 없다
      localStorage.setItem('tohwpx_analytics_consent', 'denied');
      localStorage.setItem('tohwpx_autoDownload', 'false');
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__appReady);

    const parse = async (name, data) => page.evaluate(async ({ name, base64 }) => {
      const { fileToIR } = await import('/js/parsers.js');
      const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
      const ir = await fileToIR(new File([bytes], name));
      return JSON.parse(JSON.stringify(ir, (key, value) => (key === 'data' ? '[bytes]' : value)));
    }, { name, base64: Buffer.from(data).toString('base64') });
    const has = (ir, text) => JSON.stringify(ir.blocks).includes(text);
    const codes = ir => (ir.notices || []).map(item => item.code);

    // ── Markdown ──
    let ir = await parse('a.md', '1~3월 및 5~7월\n\n2026. 12. 24. 시행\n\n3. 셋째\n4. 넷째\n\n|가|나|\n|-|-|\n|x<br>y|[링크](https://example.com)|\n');
    check(has(ir, '1~3월 및 5~7월') && !has(ir, '"strike":true'), 'MD 물결표 범위가 취소선이 되지 않음', JSON.stringify(ir.blocks[0]));
    check(has(ir, '2026. 12. 24. 시행'), 'MD 날짜로 시작하는 줄이 목록이 되지 않음', JSON.stringify(ir.blocks));
    check(ir.blocks.some(b => b.type === 'list' && Number(b.start ?? b.items?.[0]?.number ?? 0) === 3) || /"3\.?"|:3[,}]/.test(JSON.stringify(ir.blocks)), 'MD 3번부터 시작하는 번호 유지', JSON.stringify(ir.blocks));
    check(/x\\ny/.test(JSON.stringify(ir.blocks)), 'MD 칸 안 <br> 줄바꿈 유지', JSON.stringify(ir.blocks.at(-1)));
    check(has(ir, '"href":"https://example.com'), 'MD 표 안 링크 유지');
    ir = await parse('b.md', '```\n[^1] 코드\n2026. 1. 2.\n```\n\n본문[^1]\n\n[^1]: 각주 글\n');
    check(has(ir, '[^1] 코드') && has(ir, '각주 글'), 'MD 코드 안 각주 모양은 그대로, 본문 각주는 각주로', JSON.stringify(ir.blocks));

    ir = await parse('c.md', `앞 <img src="data:image/png;base64,${PNG.toString('base64')}" alt="로고" width="80"> 뒤\n\n<div align="center">\n<img src='data:image/png;base64,${PNG.toString('base64')}'>\n<p>설명</p>\n</div>\n`);
    check(ir.blocks.filter(b => b.type === 'image').length === 2 && has(ir, '설명') && !has(ir, '<img'), 'MD 태그로 넣은 그림도 그림으로', JSON.stringify(ir.blocks).slice(0, 600));

    // ── HTML · TXT ──
    ir = await parse('a.html', '<p>첫 줄<br>둘째 줄</p><table><tr><td>칸<br>아래</td></tr></table><img src="x.png">');
    check(ir.blocks[0].runs.map(run => run.text).join('') === '첫 줄\n둘째 줄' && /칸\\n아래/.test(JSON.stringify(ir.blocks)), 'HTML <br> 유지', JSON.stringify(ir.blocks));
    check(ir.assetWarnings?.length === 1 && has(ir, '불러오지 못했습니다'), 'HTML 불러오지 못한 그림을 알림', JSON.stringify(ir));

    // 크기만 바꾼 PNG 머리로 표시 크기와 순서를 본다
    const png = (width, height) => { const bytes = Buffer.from(PNG); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20); return `data:image/png;base64,${bytes.toString('base64')}`; };
    const outline = blocks => blocks.map(b => (b.type === 'image' ? `[${b.alt}${b.widthHwp / 75}x${b.heightHwp / 75}]`
      : b.type === 'list' ? `목록(${b.items.map(item => `${item.marker ?? ''}${item.text}`).join()})`
        : b.type === 'table' ? `표(${[b.header, ...b.rows].flat().map(cell => (cell.blocks ? outline(cell.blocks) : cell.text)).join()})`
          : b.type === 'quote' ? `인용(${outline(b.blocks)})` : b.type === 'blank' ? '_' : b.text ?? b.runs.map(run => run.text).join(''))).join('|');
    ir = await parse('image.html', `<p>앞 <img src="${png(200, 100)}" alt="가"> 뒤</p><h2><img src="${png(20, 20)}" alt="표식">제목</h2>
      <p><img src="${png(200, 100)}" width="100" height="400"><img src="${png(200, 100)}" width="80" style="max-width:9px;width:60px;height:auto"><img src="${png(200, 100)}" width="50%"></p>
      <figure><img src="${png(40, 40)}"><figcaption>그림 1. <b>설명</b></figcaption></figure>
      <ol><li>하나</li><li>둘<img src="${png(30, 30)}">뒷글<ul><li>안쪽</li></ul></li><li>셋</li></ol>
      <blockquote><a href="https://example.com"><img src="${png(50, 50)}"></a></blockquote>
      <table><tr><th>이름</th><th>사진</th></tr><tr><td>갑</td><td><img src="${png(60, 60)}" alt="얼굴">글</td></tr><tr><td><p>을</p></td><td><img src="없음.png" alt="빠짐"></td></tr></table>`);
    check(outline(ir.blocks).replace(/ — .*?png/g, '…') === '앞|[가200x100]|뒤|[표식20x20]|제목|[100x50]|[60x30]|[200x100]|[40x40]|그림 1. 설명|목록(1하나,2둘)|[30x30]|뒷글|목록(안쪽,3셋)|인용([50x50])|표(이름,사진,갑,[얼굴60x60]|글,을,[이미지: 빠짐]…)',
      'HTML 그림의 순서·표시 크기·설명·목록·인용·표 칸', outline(ir.blocks));
    check(ir.blocks.find(b => b.runs?.some(run => run.text === '설명')).align === 'center' && codes(ir).join() === 'HTML_IMAGE_LINK_SKIPPED' && /불러오지 못했/.test(ir.blocks.at(-1).rows[1][1].text), 'HTML 그림 설명은 가운데, 그림 링크 누락은 알림', JSON.stringify(ir.notices));

    ir = await parse('pick.htm', `<img src="https://track.example/p.gif" width="1" height="1"><img src="${png(1, 1)}"><img>
      <picture><source srcset="a.avif" type="image/avif"><source srcset="${png(10, 10)} 1x, ${png(20, 20)} 2x"><img alt="고름"></picture>
      <img alt="너비" srcset="${png(300, 10)} 300w, ${png(600, 10)} 600w"><img alt="늦게" src="${png(1, 1)}" data-src="${png(70, 70)}">
      <img alt="벡터" src="data:image/svg+xml;base64,PHN2Zy8+"><svg><text>도표 글</text></svg><nav><img src="menu.png"></nav><pre>코드<img src="x.png"></pre>`);
    check(outline(ir.blocks).startsWith('[고름10x10]|[너비533.3333333333334x8.89333333333')
      && /\[늦게70x70\]\|\[이미지: 벡터\] — [^|]*\|도표 글\|코드$/.test(outline(ir.blocks)), 'HTML srcset·늦게 불러오는 그림을 고르고 1픽셀 그림은 버림', outline(ir.blocks));
    check(codes(ir).join() === 'HTML_IMAGE_SKIPPED,HTML_SVG_SKIPPED' && ir.notices.every(n => n.count === 1) && ir.assetWarnings.length === 1 && !ir.externalImageCount, 'HTML SVG와 자리 없는 그림을 알림', JSON.stringify([ir.notices, ir.assetWarnings]));

    await page.route('https://img.example/**', route => (route.request().url().endsWith('ok.png')
      ? route.fulfill({ contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: PNG_WIDE })
      : route.fulfill({ contentType: 'image/png', headers: { 'access-control-allow-origin': 'https://other.example' }, body: PNG_WIDE })));
    ir = await parse('remote.html', '<img src="//img.example/ok.png" alt="열림"><img src="https://img.example/closed.png" alt="막힘">');
    await page.unroute('https://img.example/**');
    check(outline(ir.blocks).startsWith('[열림8x4]|[이미지: 막힘]') && /CORS/.test(ir.assetWarnings[0].reason) && ir.externalImageCount === 2, 'HTML 원격 그림은 접근이 허용된 것만', JSON.stringify(ir));
    ir = await parse('table.md', `표\n\n<table><tr><td><img src="${png(60, 60)}">칸</td></tr></table>\n`);
    check(outline(ir.blocks).includes('표([60x60]|칸)') && !ir.notices, 'MD 안의 HTML 표에 든 그림', JSON.stringify(ir));
    ir = await parse('a.txt', '3. 셋째\n4. 넷째\n\n2026. 12. 24.');
    check(/"3\.?"|:3[,}]|3\. 셋째/.test(JSON.stringify(ir.blocks)) && has(ir, '2026. 12. 24.'), 'TXT 번호와 날짜 원문 유지', JSON.stringify(ir.blocks));

    // ── DOCX ──
    const docx = await buildDocx();
    ir = await parse('a.docx', await buildDocx({ boxesAndMath: true }));
    const flat = JSON.stringify(ir.blocks);
    check(/"나\."/.test(flat) && /"다\."/.test(flat), 'DOCX 가나다 번호와 끊겼다 이어지는 번호', flat.slice(0, 900));
    check(has(ir, '콘텐츠 컨트롤 본문'), 'DOCX 콘텐츠 컨트롤 안 본문');
    check(has(ir, '미주 내용입니다'), 'DOCX 미주');
    const lines = ir.blocks.map(b => b.text || (b.runs || []).map(run => run.text).join(''));
    const at = lines.indexOf('상자가 달린 문단');
    check(lines.slice(at, at + 5).join('|') === '상자가 달린 문단|첫 상자 글|상자 둘째 줄|상자 속 상자|다음 상자' && flat.split('첫 상자 글').length === 2,
      'DOCX 글상자의 글을 순서대로 한 번만', lines.join('|'));
    const scripts = ir.blocks.flatMap(b => b.runs || []).filter(run => run.equation).map(run => run.equation);
    check(scripts.join('|') === '{{a} over {b}}|sqrt {x leq pi}' && ir.blocks.some(b => b.align === 'center' && b.runs?.some(run => run.equation)), 'DOCX 수식을 한글 수식으로', scripts.join('|'));
    check(has(ir, '_n^2(p/(q+1))'), 'DOCX 바꾸지 못한 수식은 뜻이 남는 한 줄 글자로', lines.join('|'));
    check(['TEXT_BOX_FLATTENED', 'EQUATION_KEPT_AS_TEXT'].every(code => codes(ir).includes(code)), 'DOCX 글상자·수식 알림', JSON.stringify(ir.notices));
    check(ir.blocks.filter(b => b.type === 'image').length === 2, 'DOCX 한 문단의 그림 2개', flat.slice(0, 900));
    check(ir.header === '기본머리글' && ir.firstPage?.header === '첫쪽전용머리글' && !JSON.stringify(ir.blocks).includes('머리글'), 'DOCX 기본 머리글과 첫 쪽 머리글 구분');

    // 숨긴 글: 본문·제목·목록·칸·각주·주석·머리글 어디에서도 새지 않아야 한다.
    ir = await parse('hidden.docx', await makeHiddenDocx());
    check(!/비밀/.test(JSON.stringify(ir)), 'DOCX 숨긴 글이 새지 않음', JSON.stringify(ir));
    const visibleText = ir.blocks.map(b => b.text || (b.items || b.runs || []).map(run => run.text).join(b.items ? '/' : '')).filter(Boolean).map(text => text.trim());
    check(visibleText.join('|') === '제목|앞 보이는 표시 목차 글 뒤|스타일을 푼 글|첫째/둘째|각주가 있는 글|필드 결과' && ir.header === '머리글' && has(ir, '각주 내용') && has(ir, '검토자: 메모'), 'DOCX 숨기지 않은 글은 그대로', JSON.stringify([visibleText, ir.header]));
    const hiddenTable = ir.blocks.find(b => b.type === 'table');
    check(hiddenTable.rows.length === 1 && hiddenTable.header[1].blocks.length === 1 && !hiddenTable.header[0].color && hiddenTable.rows[0].map(c => c.text).join() === ',끝 칸'
      && ir.audit.metrics.rows === 2 && ir.audit.metrics.cells === 4 && ir.audit.metrics.lineBreaks === 0, 'DOCX 숨긴 행과 문단은 자리도 남기지 않음', JSON.stringify([hiddenTable, ir.audit.metrics]));
    check(codes(ir).join() === 'HIDDEN_TEXT_SKIPPED' && ir.notices[0].count > 5, 'DOCX 숨긴 글을 뺐다고 알림', JSON.stringify(ir.notices));

    // 표 테두리와 표 스타일. 네 변을 위·왼쪽·아래·오른쪽 순서로 적는다.
    const edge = ({ type, width, color }) => (type === 'NONE' ? '-' : `${type === 'SOLID' ? '' : type}${width}${color === '#000000' ? '' : color.slice(0, 4)}`);
    const edges = cell => ['top', 'left', 'bottom', 'right'].map(side => edge(cell.borders[side])).join(' ');
    ir = await parse('borders.docx', await makeBorderDocx());
    const [styledTable, seamTable, bareTable] = ir.blocks.filter(b => b.type === 'table');
    check(edges(styledTable.header[0]) === '0.2#45B 0.2#45B 0.5#156 -' && edges(styledTable.header[1]) === '0.2#45B - 0.5#156 -' && edges(styledTable.rows[1][2]) === '0.2#45B 0.2#45B 0.2#45B 0.2#45B',
      'DOCX 표 스타일의 테두리', JSON.stringify([styledTable.header, styledTable.rows[1]].map(row => row.map(edges))));
    check(styledTable.header.every(c => c.bg === '156082' && c.color === '#FFFFFF' && c.blocks[0].runs[0].bold) && [styledTable.rows[0][0].bg, styledTable.rows[0][1].bg, styledTable.rows[0][2].bg, styledTable.rows[1][1].bg].join() === ',C1E4F5,1F3864,',
      'DOCX 표 스타일의 머리행·첫 열·줄무늬 색', JSON.stringify(styledTable));
    check(styledTable.rows.map(row => row[0].blocks[0].runs[0].bold).join() === 'true,false' && styledTable.rows[0][1].color === '#FF0000' && styledTable.rows[0][2].color === '#FFFFFF' && styledTable.rows[0][0].blocks[0].type === 'para',
      'DOCX 첫 열의 굵기와 어두운 칸의 자동 글자색', JSON.stringify(styledTable.rows));
    check(edges(seamTable.header[0]) === '0.2 0.2 1.0#000 0.2' && edges(seamTable.rows[0][0]).startsWith('1.0'), 'DOCX 맞닿은 칸은 굵은 선', edges(seamTable.header[0]));
    check(edges(seamTable.rows[0][1]) === '- 0.2 0.2 0.2' && edges(seamTable.rows[0][2]) === '0.2 0.2 DOUBLE_SLIM0.5#00B 0.2' && seamTable.rows[0][2].rowSpan === 2, 'DOCX 이웃 칸의 선과 세로로 합친 칸의 아래 선', JSON.stringify(seamTable.rows.map(row => row.map(edges))));
    check(bareTable.header.map(edges).join('|') === '- - - DOT0.4|DASH0.4 DOT0.4 - -|- - - -', 'DOCX 테두리 없는 표', bareTable.header.map(edges).join('|'));

    // 문단 모양: 왼쪽(첫 줄 자리)·첫 줄·위·아래 간격, 줄 간격
    const shapes = value => value.blocks.flatMap(b => b.items || [b]).filter(b => b.paraShape).map(b => b.paraShape);
    const brief = s => `${s.leftHwp}/${s.intentHwp}/${s.prevHwp}/${s.nextHwp} ${s.spacingType[0]}${s.spacing}`;
    ir = await parse('spacing.docx', await makeSpacingDocx());
    const [head, plain, first, hanging, both, empty, exact, double, least, item1, item2, item3, item4, toc, after] = shapes(ir);
    check(brief(head) === '0/0/1400/400 P187' && brief(plain) === '0/0/0/800 P187' && plain.breakWord && !first.breakWord, 'DOCX 스타일에서 물려받은 간격과 줄 간격', JSON.stringify([head, plain]));
    check(brief(first) === '0/2000/0/800 P187' && brief(hanging) === '2000/-3000/0/800 P187' && hanging.rightHwp === 3000, 'DOCX 들여쓰기와 내어쓰기', JSON.stringify([first, hanging]));
    check(brief(both) === '0/0/1600/0 P187' && both.align === 'JUSTIFY', 'DOCX 문단 사이는 큰 쪽 간격만', JSON.stringify(both));
    check(brief(exact).endsWith('F2500') && brief(double).endsWith('P346') && brief(least).endsWith('A3000'), 'DOCX 고정·배수·최소 줄 간격', JSON.stringify([exact, double, least]));
    check([item1, item2, item3, item4].map(brief).join() === '2000/0/0/0 P187,2000/0/0/0 P187,4000/0/0/0 P187,2000/0/0/800 P187' && [item1, item3].map(s => s.hang).join() === '1.,가.', 'DOCX 번호 수준의 자리와 같은 스타일 사이의 간격', JSON.stringify([item1, item2, item3, item4]));
    check(JSON.stringify(toc.tabs) === '{"items":[{"posHwp":45000,"type":"RIGHT","leader":"DOT"}]}', 'DOCX 탭과 채움 선', JSON.stringify(toc.tabs));
    const spaced = ir.blocks.find(b => b.type === 'table');
    check(ir.blocks.filter(b => b.type === 'blank').length === 1 && empty.nextHwp === 800 && after.nextHwp === 800 && ir.blocks.at(-1).type === 'para', 'DOCX 빈 문단은 남기고 맨 끝의 빈 문단은 뺌', JSON.stringify(ir.blocks.map(b => b.type)));
    check(brief(spaced.header[0].blocks[0].paraShape) === '0/0/0/0 P173' && spaced.rows[0][0].blocks[1].paraShape.prevHwp === 600 && JSON.stringify(spaced.styleCellMarginsHwp) === '{"top":0,"left":540,"bottom":0,"right":540}' && spaced.header[0].lastLineLeadHwp.top + spaced.header[0].lastLineLeadHwp.bottom === 730,
      'DOCX 표 스타일의 문단 간격과 칸 여백', JSON.stringify(spaced));

    ir = await parse('styles.docx', await makeListStyleDocx());
    const listed = ir.blocks.flatMap(b => (b.type === 'list' ? b.items.map(item => `${item.level}${item.ordered ? item.marker : item.bullet || '·'} ${item.text}`) : `${b.type}${b.level || ''} ${b.text ?? b.runs.map(r => r.text).join('')}`)).join('|');
    check(listed === 'heading1 제1장 배경|heading2 1.1 세부|0· 점 하나|1· 점 둘|0· 들여 쓴 점|0□ 네모|01 번호 하나|02 번호 둘|para 번호 뺌|para 옛 번호|0가) 링크 목록|para 글자 없는 수준|para 부제|heading1 제2장 내용|heading2 2.1 흰 제목|heading3 3. 직접 번호 제목|para 끝', 'DOCX 스타일에 걸린 글머리·번호·제목 번호', listed);
    const places = shapes(ir);
    check(brief(places[2]).startsWith('1000/') && brief(places[4]).startsWith('5000/') && brief(places[8]).startsWith('0/0/') && brief(places[1]).startsWith('2000/-2000/'), 'DOCX 스타일 번호의 자리와 스타일의 들여쓰기', JSON.stringify(places.map(brief)));
    const heads = ir.blocks.filter(b => b.type === 'heading').map(b => b.sourceRuns.map(r => `${r.text}/${r.sizePt}/${r.bold ? 'B' : ''}/${r.color || ''}`).join('+'));
    check(heads[0] === '제1장 /16//+배경/16//' && heads[1] === '1.1 /14/B/+세부/14/B/' && heads[3].endsWith('흰 제목/14/B/'), 'DOCX 제목의 원본 글자 크기와 굵기', JSON.stringify(heads));

    ir = await parse('o.docx', await buildObjectDocx());
    const charts = ir.blocks.filter(b => b.type === 'table');
    check(has(ir, '[차트] 연도별 실적') && JSON.stringify(charts[0]?.header) === '["항목","달성률","금액"]'
      && JSON.stringify(charts[0].rows) === '[["2025 / 상","42.8%","1234567"],["2025 / 하","","4.4"],["2026 / 상","100.0%","-3"]]', 'DOCX 차트를 표시 형식대로 값 표로', JSON.stringify(charts[0]));
    check(JSON.stringify([charts[1]?.header, charts[1]?.rows]) === '[["X 값","측정"],[["2025-12-09","1,234.50"]]]', 'DOCX 분산형 차트의 날짜와 쉼표', JSON.stringify(charts[1]));
    check(ir.blocks.filter(b => b.type === 'chart').map(b => `${b.widthHwp}x${b.heightHwp}`).join() === '2835x2835,2835x2835' && ir.blocks[0].type === 'chart', 'DOCX 차트를 원본 크기의 한글 차트로', JSON.stringify(ir.blocks.map(b => b.type)));
    const chartList = ir.blocks.find(b => b.type === 'list');
    check(JSON.stringify(chartList?.items.map(item => [item.text, item.level])) === '[["대표",0],["첫 부서",1],["둘째 부서",1]]', 'DOCX 스마트아트를 상하 관계대로', JSON.stringify(chartList));
    const objectNotice = code => ir.notices?.find(n => n.code === code)?.count;
    check(objectNotice('DOCX_OBJECT_FLATTENED') === 3 && objectNotice('DOCX_OBJECT_SKIPPED') === 1 && ir.audit.metrics.tables === 2 && ir.audit.metrics.rows === 6, 'DOCX 바꾼 것과 빠진 것을 따로 알림', JSON.stringify([ir.notices, ir.audit.metrics]));

    // ── PPTX: 파워포인트가 저장한 파일 ──
    ir = await parse('office.pptx', fs.readFileSync(path.join(ROOT, 'tests/fixtures/office.pptx')));
    const slideChart = ir.blocks.find(b => b.type === 'table');
    check(has(ir, '[차트] 지역별 매출') && JSON.stringify([slideChart?.header, slideChart?.rows[1]]) === '[["항목","계열 1","계열 2","계열 3"],["항목 2","2.5","4.4","2"]]', 'PPTX 차트를 값 표로', JSON.stringify(slideChart));
    const slideLists = ir.blocks.filter(b => b.type === 'list').map(b => b.items.map(item => `${item.level}${item.text}`).join());
    check(slideLists[0] === '0단계 1,0단계 2,0단계 3,0단계 4,0단계 5', 'PPTX 스마트아트를 목록으로', slideLists.join('|'));
    check(slideLists[1] === '0첫 과제,1세부 과제,0둘째 과제' && slideLists.length === 2 && ir.blocks.some(b => b.type === 'para' && b.text === '꼬리 설명') && ir.blocks.some(b => b.type === 'para' && b.text === '부제목'),
      'PPTX 레이아웃에서 물려받은 글머리표', slideLists.join('|'));
    const slideImages = ir.blocks.filter(b => b.type === 'image');
    check(slideImages.length === 3 && slideImages[1].mimeType === 'image/emf' && slideImages[0].widthHwp === 14400 && slideImages[0].heightHwp === 7200, 'PPTX 그림 크기, 끼워 넣은 엑셀 개체와 새 차트의 미리 보기 그림', JSON.stringify(slideImages.map(b => [b.widthHwp, b.heightHwp])));
    check(ir.notices?.find(n => n.code === 'PPTX_OBJECT_FLATTENED')?.count === 2 && !codes(ir).includes('PPTX_OBJECT_SKIPPED'), 'PPTX 바꾼 것을 알리고 옮긴 개체는 빠졌다고 하지 않음', JSON.stringify(ir.notices));
    const cutDeck = await JSZip.loadAsync(fs.readFileSync(path.join(ROOT, 'tests/fixtures/office.pptx')));
    cutDeck.file('ppt/media/image2.emf', (await cutDeck.file('ppt/media/image2.emf').async('nodebuffer')).subarray(0, 1000));
    ir = await parse('cut.pptx', await cutDeck.generateAsync({ type: 'nodebuffer' }));
    check(ir.blocks.filter(b => b.type === 'image').length === 2 && ir.notices?.find(n => n.code === 'PPTX_OBJECT_SKIPPED')?.count === 1, 'PPTX 미리 보기 그림이 깨진 개체는 빠졌다고 알림', JSON.stringify(ir.notices));

    // 글자 서식·링크·표 색
    const styledDeck = fs.readFileSync(path.join(ROOT, 'tests/fixtures/text-style.pptx'));
    ir = await parse('text-style.pptx', styledDeck);
    const runText = runs => runs.map(({ text, ...rest }) => `${text}${Object.keys(rest).length ? JSON.stringify(rest) : ''}`).join('');
    const slideItems = ir.blocks.find(b => b.type === 'list').items.map(item => runText(item.runs));
    check(slideItems[0] === '굵게{"bold":true} 기울임{"italic":true} 밑줄{"underline":true} 취소선{"strike":true}', 'PPTX 굵게·기울임·밑줄·취소선', slideItems[0]);
    check(slideItems[1] === '빨강{"color":"#C00000"} 테마색{"color":"#104862"} 노랑 흰색 본문색', 'PPTX 글자색은 흰 종이에서 읽히는 것만', slideItems[1]);
    check(slideItems[2] === '누리집{"href":"https://example.com/a?b=1&c=2","title":"도움말"} 메일{"href":"mailto:help@example.com"} 슬라이드', 'PPTX 웹·메일 링크만 링크로', slideItems[2]);
    check(slideItems[3] === '첫 줄\n둘째 줄' && ir.blocks[1].text === '글자 서식' && !ir.blocks[1].runs, 'PPTX 줄바꿈과 제목', JSON.stringify([slideItems[3], ir.blocks[1]]));
    const slideParas = ir.blocks.filter(b => b.type === 'para');
    check(runText(slideParas[0].runs) === '어두운 배경의 흰 글자와 굵은 노랑{"bold":true}' && JSON.stringify(slideParas.slice(1)) === '[{"type":"para","text":"서식 없는 글"},{"type":"para","text":"쪽 !2"}]',
      'PPTX 어두운 배경의 흰 글자, 서식 없는 문단, 쪽 번호 필드', JSON.stringify(slideParas));
    const [colorTable, plainTable] = ir.blocks.filter(b => b.type === 'table');
    check(colorTable.header.every(cell => cell.bg === '156082' && cell.color === '#FFFFFF' && cell.rowSpan === 1) && colorTable.rows[0][0].bg === '1F3864' && colorTable.rows[0][0].color === '#FFFFFF'
      && colorTable.rows[1][0].bg === 'C1E5F5' && !colorTable.rows[1][0].color && !colorTable.rows[0][1].bg, 'PPTX 칸 바탕색, 표 스타일의 머리행 색, 어두운 칸의 흰 글자', JSON.stringify(colorTable));
    check(colorTable.rows[1][1].blocks.map(b => runText(b.runs || [b])).join('|') === '첫 문단{"type":"para"}|둘째 문단{"color":"#FF0000"}' && colorTable.rows[2][1].blocks[0].align === 'center'
      && colorTable.rows[3][0].runs[0].href === 'https://example.com/table', 'PPTX 칸 안 문단·맞춤·링크', JSON.stringify(colorTable.rows));
    check(colorTable.rows[2][0].colSpan === 2 && colorTable.rows[2][0].rowSpan === 2 && colorTable.rows.slice(0, 2).flat().every(cell => cell.rowSpan === 1), 'PPTX 가로·세로로 함께 합친 칸', JSON.stringify(colorTable.rows));
    check(JSON.stringify(plainTable.header) === '[{"text":"항목","colSpan":1,"rowSpan":1},{"text":"값","colSpan":1,"rowSpan":1}]', 'PPTX 색이 없는 표는 글만', JSON.stringify(plainTable));
    // 같은 파일을 고쳐 본다: 어두운 서식, 날짜 필드, 모르는 색 변형, 글자색을 쓰는 링크, 위험한 주소
    const deckZip = await JSZip.loadAsync(styledDeck);
    const editPart = async (name, pairs) => {
      let xml = await deckZip.file(name).async('string');
      for (const [from, to] of pairs) { if (!xml.includes(from)) throw new Error(`${name}: ${from}`); xml = xml.replace(from, to); }
      deckZip.file(name, xml);
    };
    await editPart('ppt/slideMasters/slideMaster1.xml', [['bg1="lt1" tx1="dk1"', 'bg1="dk1" tx1="lt1"']]);
    await editPart('ppt/slides/slide1.xml', [
      ['<a:srgbClr val="C00000"/>', '<a:schemeClr val="tx1"/>'], ['<a:lumMod val="75000"/>', '<a:shade val="75000"/>'],
      ['<a:srgbClr val="FFFF00"/>', '<a:schemeClr val="accent2"><a:lumMod val="50000"/></a:schemeClr>'],
      ['<a:rPr lang="ko-KR" altLang="en-US"><a:hlinkClick r:id="rId2" tooltip="도움말"/>', '<a:rPr lang="ko-KR" altLang="en-US"><a:solidFill><a:srgbClr val="C00000"/></a:solidFill><a:hlinkClick r:id="rId2"/>'],
      ['<a:hlinkClick r:id="rId4" action="ppaction://hlinksldjump"/>', '<a:solidFill><a:srgbClr val="C00000"/></a:solidFill><a:hlinkClick r:id="rId3"><a:extLst><a:ext uri="{A12FA001-AC4F-418D-AE19-62706E023703}"><ahyp:hlinkClr xmlns:ahyp="http://schemas.microsoft.com/office/drawing/2018/hyperlinkcolor" val="tx"/></a:ext></a:extLst></a:hlinkClick>'],
      ['<a:t>오늘 </a:t></a:r><a:r>', '<a:t>오늘 </a:t></a:r><a:fld id="{6A73FAE7-15B4-45B2-9877-B41440549873}" type="datetime1"><a:rPr lang="ko-KR" b="1"/><a:pPr/><a:t>2026-12-25</a:t></a:fld><a:r>'],
    ]);
    await editPart('ppt/slides/_rels/slide1.xml.rels', [['mailto:help@example.com', 'javascript:alert(1)']]);
    ir = await parse('dark.pptx', await deckZip.generateAsync({ type: 'nodebuffer' }));
    const darkItems = ir.blocks.find(b => b.type === 'list').items.map(item => runText(item.runs));
    check(darkItems[1] === '빨강 테마색 노랑{"color":"#80350E"} 흰색 본문색', 'PPTX 어두운 서식의 색 이름과 모르는 색 변형', darkItems[1]);
    check(darkItems[2] === '누리집{"href":"https://example.com/a?b=1&c=2"} 메일 슬라이드{"color":"#C00000"}', 'PPTX 링크의 글자색과 위험한 주소', darkItems[2]);
    check(darkItems[4].startsWith('오늘 2026-12-25{"bold":true}!'), 'PPTX 날짜 필드', darkItems[4]);

    // ── XLSX ──
    const xlsx = await buildXlsx();
    ir = await parse('a.xlsx', xlsx);
    check(!has(ir, '숨김값') && has(ir, '일자') && has(ir, '참고값') && ir.title === '실적' && ir.blocks.some(b => b.type === 'heading' && b.text === '참고'),
      'XLSX 숨김 시트를 건너뛰고 보이는 시트를 모두 사용', JSON.stringify(ir.blocks));
    check(has(ir, '2026-12-24'), 'XLSX 날짜를 연-월-일로', JSON.stringify(ir.blocks));
    check(codes(ir).includes('XLSX_SHEETS_MERGED') && codes(ir).includes('XLSX_FORMULA_WITHOUT_VALUE'), 'XLSX 여러 시트를 옮긴 것과 빈 수식을 알림', JSON.stringify(ir.notices));
    ir = await parse('sample.xlsx', fs.readFileSync(path.join(ROOT, 'tests/fixtures/sample.xlsx')));
    const merged = ir.blocks.filter(b => b.type === 'table')[1];
    check(merged?.header.length === 1 && merged.header[0].colSpan === 3 && merged.rows[1][0].text === '사업비' && merged.rows[1][0].rowSpan === 2
      && JSON.stringify(merged.rows[2]) === '["재료비","30000"]', 'XLSX 병합 칸 보존(빈 행을 뺀 만큼 병합도 줄임)', JSON.stringify(merged));
    check(!merged.columnWidthsHwp, 'XLSX 너비를 정하지 않은 시트는 글 길이로 나눔');
    // 엑셀이 저장한 파일: 테마 색, 병합, 직접 정한 열 너비
    ir = await parse('style.xlsx', fs.readFileSync(path.join(ROOT, 'tests/fixtures/style.xlsx')));
    const styled = ir.blocks.find(b => b.type === 'table');
    check(styled.header.every(cell => cell.bg === '1F3864' && cell.runs[0].color === '#FFFFFF' && cell.runs[0].bold) && styled.rows[2][0].bg === '83CBEB' && !styled.rows[2][0].color && styled.rows[2][0].colSpan === 2
      && styled.rows[1][1] === '30,000', 'XLSX 칸 색과 원본의 흰 글자', JSON.stringify(styled));
    const [w1, w2, w3, w4] = styled.columnWidthsHwp;
    check(styled.columnWidthsHwp.length === 4 && w2 > w3 && w3 > w1 && w1 > w4 && Math.abs(w2 / w3 - 30.7 / 12.7) < 0.01, 'XLSX 열 너비 비율', JSON.stringify(styled.columnWidthsHwp));

    // 엑셀이 저장한 파일: 글자 서식, 맞춤, 부분 서식, 링크
    const lookBook = fs.readFileSync(path.join(ROOT, 'tests/fixtures/text-style.xlsx'));
    ir = await parse('text-style.xlsx', lookBook);
    const looks = ir.blocks[0];
    const lookRow = label => looks.rows.find(row => (row[0].text ?? row[0]) === label);
    check(looks.header.map(cell => cell.align).join() === 'center,center,center,left' && looks.header[0].runs[0].color === '#FFFFFF', 'XLSX 머리행의 맞춤과 글자 색', JSON.stringify(looks.header));
    check(lookRow('굵게')[1].runs[0].bold && lookRow('기울임과 밑줄')[1].runs[0].italic && lookRow('기울임과 밑줄')[3].runs[0].underline && lookRow('취소선')[1].runs[0].strike
      && lookRow('굵게')[2] === '1000' && lookRow('굵게')[3] === '숫자는 오른쪽', 'XLSX 굵게·기울임·밑줄·취소선, 서식 없는 칸은 글만', JSON.stringify(looks.rows.slice(0, 3)));
    check(lookRow('글자 색').slice(1).map(cell => cell.color).join() === '#FF0000,#C00000,#104862', 'XLSX 직접 고른 색과 테마 색', JSON.stringify(lookRow('글자 색')));
    check(lookRow('맞춤').slice(1).map(cell => cell.align).join() === 'center,left,right', 'XLSX 가로 맞춤', JSON.stringify(lookRow('맞춤')));
    check(!lookRow('어두운 바탕')[1].color && lookRow('어두운 바탕')[3].color === '#FFFF00' && lookRow('일부만')[3] === '흰 글자', 'XLSX 바탕 없는 흰 글자는 검게', JSON.stringify([lookRow('어두운 바탕'), lookRow('일부만')[3]]));
    check(JSON.stringify(lookRow('일부만')[1].runs) === '[{"text":"보통 "},{"text":"빨강","color":"#FF0000"},{"text":" "},{"text":"굵게","bold":true,"underline":true},{"text":" 끝"}]', 'XLSX 한 칸의 부분 서식', JSON.stringify(lookRow('일부만')[1]));
    check(lookRow('링크')[1].runs[0].href === 'https://example.com/a?b=1&c=2' && lookRow('링크')[3].runs[0].href === 'mailto:a@example.com' && !lookRow('문서 안 링크')[1].runs[0].href, 'XLSX 웹·메일 링크만', JSON.stringify(lookRow('링크')));
    // 서식 표가 없는 파일도 표는 옮긴다.
    const plainBook = await JSZip.loadAsync(lookBook);
    plainBook.remove('xl/styles.xml');
    for (const [part, tag] of [['[Content_Types].xml', /<Override[^>]*styles[^>]*>/], ['xl/_rels/workbook.xml.rels', /<Relationship [^>]*styles[^>]*>/]]) {
        plainBook.file(part, (await plainBook.file(part).async('string')).replace(tag, ''));
    }
    ir = await parse('plain.xlsx', await plainBook.generateAsync({ type: 'nodebuffer' }));
    check(ir.blocks[0]?.rows.length === 11 && (ir.blocks[0].rows[0][1].text ?? ir.blocks[0].rows[0][1]) === '굵은 글', 'XLSX 서식 표가 없어도 표를 옮김', JSON.stringify(ir.blocks[0]?.rows[0]));

    // 구형 XLS는 글자 색을 알 수 없다. 어두운 칸의 글자는 흰색으로 추정한다.
    const XLSX = require('../js/vendor/xlsx-0.20.3.full.min.js');
    const oldBook = XLSX.read(lookBook, { cellStyles: true });
    ir = await parse('old.xls', XLSX.write(oldBook, { type: 'buffer', bookType: 'biff8' }));
    check(ir.blocks[0]?.rows.length === 11 && ir.blocks[0].rows.flat().every(cell => !cell.runs && !cell.align), 'XLS는 글자 서식 없이 표만', JSON.stringify(ir.blocks[0]?.rows.slice(0, 2)));

    // 엑셀이 저장한 파일: 표와 차트·그림이 있는 시트, 그림만 있는 시트, 차트 시트, 숨긴 시트
    const objectBook = fs.readFileSync(path.join(ROOT, 'tests/fixtures/object.xlsx'));
    const shape = blocks => blocks.map(b => (b.type === 'heading' ? b.text : b.type)).join();
    ir = await parse('object.xlsx', objectBook);
    check(ir.title === '실적' && shape(ir.blocks) === 'table,chart,image,그림만,image,차트시트,chart', 'XLSX 차트와 그림을 시트의 표 아래에', shape(ir.blocks));
    const [bookChart, bookImage] = ir.blocks.slice(1);
    check(Math.abs(bookChart.widthHwp / 36000 - 1) < 0.02 && Math.abs(bookChart.heightHwp / 22000 - 1) < 0.02 && bookImage.widthHwp === 14400 && bookImage.heightHwp === 7200, 'XLSX 차트와 그림의 크기', JSON.stringify([bookChart.widthHwp, bookChart.heightHwp, bookImage.widthHwp, bookImage.heightHwp]));
    check(ir.notices.find(n => n.code === 'XLSX_OBJECT_PLACED')?.count === 4 && !codes(ir).includes('XLSX_SHEETS_SKIPPED') && !codes(ir).includes('XLSX_OBJECT_SKIPPED'), 'XLSX 옮긴 개체 수를 알림', JSON.stringify(ir.notices));
    // 같은 파일을 고쳐 본다: 절대 경로, 값이 저장되지 않은 차트, 숨긴 시트를 가리키는 차트
    const altered = await JSZip.loadAsync(objectBook);
    const rewrite = async (part, change) => altered.file(part, change(await altered.file(part).async('string')));
    await rewrite('xl/drawings/_rels/drawing1.xml.rels', xml => xml.replace(/Target="\.\.\//g, 'Target="/xl/'));
    await rewrite('xl/charts/chart1.xml', xml => xml.replace(/<c:f>실적!/g, '<c:f>숨김!'));
    await rewrite('xl/charts/chart2.xml', xml => xml.replace(/<c:(num|str)Cache>[\s\S]*?<\/c:\1Cache>/g, ''));
    ir = await parse('altered.xlsx', await altered.generateAsync({ type: 'nodebuffer' }));
    check(shape(ir.blocks) === 'table,chart,para,table,image,그림만,image' && ir.blocks[3].rows[1].join() === '2분기,120,131', 'XLSX 숨긴 시트의 값은 값 표로 남김', shape(ir.blocks));
    check(ir.notices.find(n => n.code === 'XLSX_OBJECT_SKIPPED')?.count === 1 && codes(ir).includes('XLSX_SHEETS_SKIPPED'), 'XLSX 옮기지 못한 차트를 알림', JSON.stringify(ir.notices));

    // ── EMF·WMF 그림 ──
    const gz = require('zlib').gzipSync;
    const pics = blocks => blocks.filter(b => b.type === 'image').map(b => `${b.binName.split('.').pop()} ${b.mimeType} ${b.widthHwp}x${b.heightHwp}`).join();
    const vectorDocx = await makePictureDocx([
      { name: 'a.emf', data: makeEmf(), cx: 914400, cy: 457200 }, { name: 'b.wmf', data: makeWmf() }, { name: 'c.wmf', data: makeWmf(false) },
      { name: 'd.emz', data: gz(makeEmf()) }, { name: 'e.wmz', data: gz(makeWmf()) }, { name: 'f.emf', data: makeEmf(), vml: 'width:36pt;height:.25in', alt: '개체' }]);
    ir = await parse('vector.docx', vectorDocx);
    check(pics(ir.blocks) === 'emf image/emf 7200x3600,wmf image/wmf 15000x7500,wmf image/wmf 15000x7500,emf image/emf 15001x7500,wmf image/wmf 15000x7500,emf image/emf 3600x1800'
      && ir.blocks.filter(b => b.type === 'image').at(-1).alt === '개체' && !codes(ir).includes('IMAGE_NOT_EMBEDDED'), 'DOCX EMF·WMF·압축본·개체 미리 보기를 그림으로', pics(ir.blocks) + JSON.stringify(ir.notices));
    ir = await parse('broken.docx', await makePictureDocx([
      { name: 'a.emf', data: makeEmf().subarray(0, 200), alt: '잘린 그림' }, { name: 'b.wmf', data: makeWmf().subarray(0, 100) },
      { name: 'c.emz', data: gz(Buffer.alloc(20 * 1024 * 1024)) }, { name: 'd.emz', data: gz(makeEmf()).subarray(0, 60) }, { name: 'e.emf', data: Buffer.from('EMF 아님') }]));
    check(!pics(ir.blocks) && has(ir, '[벡터 이미지: 잘린 그림]') && ir.notices.find(n => n.code === 'IMAGE_NOT_EMBEDDED')?.count === 5, 'DOCX 잘리거나 너무 큰 EMF·WMF는 넣지 않고 알림', JSON.stringify(ir));
    for (const [name, part] of [['office.pptx', /^ppt\/media\/.+\.png$/], ['object.xlsx', /^xl\/media\/.+\.png$/]]) {
      const zip = await JSZip.loadAsync(fs.readFileSync(path.join(ROOT, 'tests/fixtures', name)));
      const media = Object.keys(zip.files).filter(file => part.test(file));
      const before = (await parse(name, await zip.generateAsync({ type: 'nodebuffer' }))).blocks.filter(b => b.type === 'image').length;
      for (const file of media) { zip.remove(file); zip.file(file.replace(/png$/, 'emf'), makeEmf()); }
      for (const file of Object.keys(zip.files).filter(item => item.endsWith('.rels'))) zip.file(file, (await zip.file(file).async('string')).replace(/(media\/[^"]+\.)png"/g, '$1emf"'));
      ir = await parse(name, await zip.generateAsync({ type: 'nodebuffer' }));
      const found = ir.blocks.filter(b => b.type === 'image');
      check(media.length && before && found.length === before && found.every(b => b.mimeType === 'image/emf' && b.binName.endsWith('.emf') && b.widthHwp > 0), `${name} 그림을 EMF로 바꿔도 그대로 옮김`, `${before} → ${pics(ir.blocks)}`);
    }
    ir = await parse('v.md', `![도형](data:image/x-emf;base64,${makeEmf().toString('base64')})\n\n![압축](data:image/x-wmz;base64,${gz(makeWmf()).toString('base64')})`);
    check(pics(ir.blocks) === 'emf image/emf 15001x7500,wmf image/wmf 15000x7500', 'MD의 EMF·WMF data URL', JSON.stringify(ir.blocks));
    const viewer = await context.newPage();
    await viewer.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await viewer.waitForFunction(() => window.__appReady);
    await viewer.setInputFiles('#file-input', { name: 'vector.docx', mimeType: 'application/octet-stream', buffer: vectorDocx });
    await viewer.locator('#preview-before-btn').click();
    await viewer.locator('#preview-ir .ir-image').first().waitFor({ state: 'visible' });
    const labels = await viewer.locator('#preview-ir .ir-image').allTextContents();
    check(labels[0]?.includes('[이미지: image1.emf]') && labels.some(text => text.includes('[이미지: 개체]')), '미리보기에 EMF의 자리와 이름', JSON.stringify(labels));
    // 새 화면에서 첨자를 본다.
    await viewer.reload({ waitUntil: 'domcontentloaded' });
    await viewer.waitForFunction(() => window.__appReady);
    await viewer.setInputFiles('#file-input', path.join(ROOT, 'tests/fixtures/script.md'));
    await viewer.locator('#preview-before-btn').click();
    await viewer.waitForFunction(() => document.querySelector('#preview-ir .ir-title sup'), null, { timeout: 15000 }).catch(() => {});
    const shown = await viewer.locator('#preview-ir :is(.ir-title, h2, p, .ir-li, td, th) :is(sup, sub)').evaluateAll(els => els.map(el => (el.tagName === 'SUP' ? '^' : '_') + el.textContent).join(''));
    check(shown === '^2_2^2_2^3^위^n^🚀2^2^2_4^2_2', '화면 미리보기의 위·아래 첨자', shown);
    await viewer.close();

    // ── ODT: LibreOffice의 구조를 본떠 만든 파일 ──
    const mark = run => (run.footnote ? `{${run.footnote}}` : run.text + ['bold', 'italic', 'underline', 'strike', 'color', 'highlight', 'script', 'href'].filter(key => run[key]).map(key => `<${run[key] === true ? key : run[key]}>`).join(''));
    const line = block => (block.runs ? block.runs.map(mark).join('|') : block.text);
    const items = ir => ir.blocks.filter(b => b.type === 'list').map(b => b.items.map(item => `${item.level}:${item.marker ?? item.bullet ?? '-'} ${item.text}`).join(' / '));
    ir = await parse('rich.odt', await makeRichOdt());
    const odtLines = ir.blocks.filter(b => b.type === 'para').map(line);
    check(ir.title === '오픈 문서 표본' && ir.blocks.filter(b => b.type === 'heading').map(b => `${b.level} ${b.text}`).join(' / ') === '1 1. 추진 배경 / 2 1.1 세부 배경 / 2 1.2 다른 배경 / 1 2. 추진 내용', 'ODT 문서 제목, 제목 단계와 개요 번호', JSON.stringify(ir.blocks.filter(b => b.type === 'heading')));
    check(odtLines.includes('여러 칸은 하나로   세 칸 |굵은 한글<bold>| |bold |기울임 밑줄<italic><underline>| |빨간 취소선<strike><#C00000>| |바탕색<#FFFF00>| m|2<super>| H|2<sub>|O |큰 글자'), 'ODT 공백·글자 서식(한글과 영문의 굵기 구분)·첨자', odtLines[2]);
    check(odtLines.includes('누리집<underline><#000080><https://example.com/?a=1&b=2>| 위험한 주소\t|탭 뒤\n다음 줄') || odtLines.some(text => /^누리집<underline><#000080><https:\/\/example\.com\/\?a=1&b=2>\|/.test(text) && /위험한 주소/.test(text) && !/javascript/.test(text)), 'ODT 웹 링크만 링크로, 탭과 줄바꿈', odtLines[3]);
    check(JSON.stringify(items(ir)) === JSON.stringify(['0:1 하나 / 0:2 둘 / 1:a) 둘의 가 / 1:b) 둘의 나 / 2:(가) 셋째 수준', '0:3 이어서 셋', '0:10 열로 건너뜀 / 0:1 새로 하나 / 0:※ 참고 / 1:- 기호 글꼴']), 'ODT 중첩·이어지는 번호·시작 번호·글머리표', JSON.stringify(items(ir)));
    check(!/비밀|숨긴 구획/.test(JSON.stringify(ir)), 'ODT 지운 글·주석·숨긴 글이 새지 않음', JSON.stringify(ir.blocks));
    const odtTable = ir.blocks.find(b => b.type === 'table');
    check(odtTable.header[0].colSpan === 2 && odtTable.rows[0][0].rowSpan === 2 && odtTable.rows[1].length === 2 && odtTable.header[0].bg === '1F4E79' && odtTable.rows[0][0].bg === 'E2EFDA'
      && odtTable.align === 'center' && odtTable.rowMeta[0].repeatHeader && !odtTable.rowMeta[1].repeatHeader && Math.abs(odtTable.columnWidthsHwp[2] / odtTable.columnWidthsHwp[0] - 2) < 0.01, 'ODT 표 병합·바탕색·머리행·열 너비', JSON.stringify(odtTable));
    check(odtTable.rows[0][2].blocks.map(b => b.type).join() === 'para,para,list' && odtTable.rows[1][1].blocks[0].type === 'image' && odtTable.header[0].blocks[0].runs[0].color === '#FFFFFF', 'ODT 칸 안 문단·목록·그림, 어두운 칸의 흰 글자', JSON.stringify(odtTable.rows));
    const odtImages = ir.blocks.filter(b => b.type === 'image');
    check(odtImages.map(b => [b.mimeType, b.widthHwp, b.heightHwp, b.align, b.alt].join()).join(' / ') === 'image/png,14400,3600,center,그림의 설명 / image/emf,8504,4252,left,', 'ODT 그림 크기 단위·설명, SVG 대신 PNG, EMF', JSON.stringify(odtImages));
    check(odtLines.some(text => text.includes('각주|{각주의 첫 줄\n각주의 둘째 줄}|와 미주|{미주의 글}')) && ir.blocks.some(b => b.runs?.some(run => run.equation === 'S = {{a + b} over {2}} h ^{2}')) && odtLines.includes('도형 안의 글') && odtLines.includes('[이미지: 인터넷 그림]'), 'ODT 각주·미주·수식·도형의 글·원격 그림', odtLines.join('\n'));
    const odtSections = ir.blocks.filter(b => b.type === 'section');
    check(ir.header === '표지 머리글' && !ir.pageNumber && odtSections[0].header === '둘째 쪽부터의 머리글' && !odtSections[0].footer && odtSections[0].pageNumber === 'right' && odtSections[1].continuous && odtSections[1].columns.count === 2
      && !odtSections[2].columns && odtSections[3].pageSetup.orientation === 'landscape' && odtSections[3].pageSetup.widthHwp === 59530 && !odtSections[3].header && ir.pageSetup.marginsHwp.left === 7087, 'ODT 용지·머리글·쪽 번호·다단·표지 다음 쪽', JSON.stringify(odtSections));
    check(JSON.stringify(codes(ir)) === '["IMAGE_NOT_EMBEDDED","TEXT_BOX_FLATTENED","ODT_OBJECT_SKIPPED","ODT_SHAPE_SKIPPED","ODT_COMMENT_SKIPPED","ODT_HIDDEN_SKIPPED"]', 'ODT 옮기지 못한 것을 알림', JSON.stringify(ir.notices));

    // ── ODT: 워드가 저장한 파일 ──
    ir = await parse('office.odt', fs.readFileSync(path.join(ROOT, 'tests/fixtures/office.odt')));
    check(ir.title === '오픈 문서 변환 시험' && ir.header === '머리글 시험' && ir.pageNumber === 'center' && ir.blocks.find(b => b.type === 'section')?.header === '둘째 구역 머리글', '워드 ODT 제목·구역별 머리글·글상자 속 쪽 번호', JSON.stringify(ir.blocks[0]));
    check(items(ir).join(' // ') === '0:1 첫째 항목 / 0:2 둘째 항목 / 1:2.1 둘째의 아래 / 1:2.2 둘째의 아래 2 / 0:3 셋째 항목 // 0:4 넷째로 이어지는 항목 / 0:- 글머리 하나 / 0:- 글머리 둘', '워드 ODT 여러 수준 번호가 끊겼다 이어짐', items(ir).join(' // '));
    check(JSON.stringify(ir.blocks).includes('{{a} over {b}} + sqrt {x ^{2} + 1}') && ir.blocks.find(b => b.breakBefore === 'page')?.runs[0].text === '쪽 나눔 뒤의 글' && !ir.blocks[0].breakBefore && !/새면안되는|비밀/.test(JSON.stringify(ir)), '워드 ODT 수식·쪽 나눔·주석과 지운 글 제외', JSON.stringify(ir.blocks));

    // ── RTF: 워드·한글이 저장한 파일 ──
    const rtf = text => Buffer.from(text, 'latin1');
    const words = value => value.blocks.map(b => (b.runs ? line(b) : b.text || b.type));
    ir = await parse('word.rtf', fs.readFileSync(path.join(ROOT, 'tests/fixtures/word.rtf')));
    check(ir.blocks[0].type === 'heading' && ir.blocks[0].text === '사업 개요' && JSON.stringify(ir).includes('漢字와 “따옴표” – 대시, 😀 이모지.') && !/비밀/.test(JSON.stringify(ir)), '워드 RTF 제목·한자·이모지, 숨긴 글이 새지 않음', JSON.stringify(ir.blocks.slice(0, 3)));
    check(items(ir).join(' // ') === '0:1 번호 하나 / 0:2 번호 둘 / 0:3 아래 수준 / 0:- 글머리 하나 / 0:- 글머리 둘', '워드 RTF 목록', items(ir).join(' // '));
    const rtfTable = ir.blocks.find(b => b.type === 'table');
    check(rtfTable.columnWidthsHwp.length === 3 && rtfTable.header[0].bg === '00B0F0' && rtfTable.rowMeta[0].repeatHeader && rtfTable.rows[0][0].rowSpan === 2 && rtfTable.rows[0][2].blocks.some(b => b.type === 'table' && b.rows[0][1].text === '안4') && rtfTable.rows[2][1].colSpan === 2,
      '워드 RTF 표 병합·표 속의 표·머리행', JSON.stringify(rtfTable));
    check([rtfTable.header, ...rtfTable.rows].flat().every(cell => cell.borders && Object.values(cell.borders).every(side => side.type === 'SOLID')), '워드 RTF 칸 테두리', JSON.stringify(rtfTable.header));
    const rtfSections = ir.blocks.filter(b => b.type === 'section');
    check(ir.header === '기관 이름' && ir.firstPage?.header === '첫 쪽 머리글' && ir.pageNumber === 'center' && rtfSections[0].continuous && rtfSections[0].columns.count === 2 && rtfSections[1].pageSetup.orientation === 'landscape' && rtfSections[1].header === '가로 머리글',
      '워드 RTF 구역·다단·머리글', JSON.stringify(rtfSections));
    check(ir.typography.baseFontSizePt === 11 && ir.audit.sourceFormat === 'rtf' && codes(ir).join() === 'FIRST_PAGE_AREA_BOXED,HIDDEN_TEXT_SKIPPED' && /각주 내용입니다/.test(JSON.stringify(ir)) && /\[주석\] 검토자: 확인 바람/.test(JSON.stringify(ir)), '워드 RTF 각주·주석·알림', JSON.stringify(ir.notices));
    ir = await parse('office.rtf', fs.readFileSync(path.join(ROOT, 'tests/fixtures/office.rtf')));
    check(ir.title === '오픈 문서 변환 시험' && ir.pageNumber === 'center' && items(ir)[0] === '0:1 첫째 항목 / 0:2 둘째 항목 / 1:2.1 둘째의 아래 / 1:2.2 둘째의 아래 2 / 0:3 셋째 항목'
      && ir.blocks.filter(b => b.type === 'image').map(b => `${b.mimeType} ${b.widthHwp}`).join() === 'image/png 15000,image/emf 9900' && JSON.stringify(ir).includes('{{a} over {b}} + sqrt') && !/지운글비밀/.test(JSON.stringify(ir)),
    '워드 RTF 문서 제목·여러 단계 번호·그림·수식·상자 속 쪽 번호', JSON.stringify({ title: ir.title, page: ir.pageNumber, items: items(ir) }));
    ir = await parse('hancom.rtf', fs.readFileSync(path.join(ROOT, 'tests/fixtures/hancom.rtf')));
    check(ir.blocks.some(b => b.type === 'heading' && b.text === '사업 개요') && ir.header === '기관 이름' && ir.blocks.some(b => b.text === '첫 쪽 머리글' || b.runs?.some(run => run.text.includes('첫 쪽 머리글'))) && ['R1C1', 'R2C2', '안4', 'R4C3'].every(text => JSON.stringify(ir.blocks.find(b => b.type === 'table')).includes(text)),
      '한글 RTF 제목·머리글·글상자·표', JSON.stringify(words(ir)));

    // ── RTF: 직접 쓴 파일 ──
    ir = await parse('pad.rtf', rtf("{\\rtf1\\ansi\\ansicpg949\\deff0{\\fonttbl{\\f0\\fnil\\fcharset129 \\'b8\\'bc\\'c0\\'ba;}{\\f1\\fnil\\fcharset2 Symbol;}}{\\colortbl ;\\red255\\green0\\blue0;}\\pard\\f0\\fs22 \\'c3\\'b9\\cf1  \\'c1\\'d9\\cf0\\par\r\n"
      + "\\pard{\\pntext\\f1\\'B7\\tab}{\\*\\pn\\pnlvlblt\\pnf1\\pnindent0{\\pntxtb\\'B7}}\\'b0\\'a1\\par\r\n{\\pntext\\f1\\'B7\\tab}\\'b3\\'aa\\par\r\n\\pard{\\pntext\\f0 1.\\tab}\\'b4\\'d9\\par}"));
    check(items(ir).join() === '0:- 가 / 0:- 나' && words(ir)[0].includes('첫|') && words(ir)[0].includes('줄<#FF0000>') && words(ir).at(-1).includes('1. ') && !ir.pageSetup, '워드패드 RTF 글머리표·글자색·기본 용지', JSON.stringify(ir.blocks));
    ir = await parse('odd.rtf', rtf("{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0\\fcharset0 A;}{\\f1\\fcharset128 B;}{\\f2\\fcharset2 Symbol;}\\f3\\fcharset204 E;}caf\\'e9 {\\f1\\'83\\'5c}{\\f3\\'cf}{\\f2 a\\'b3} \\uc2\\u44032 ab\\uc1\\u-10179?\\u-8704? {\\upr{old}{\\*\\ud{new}}}{\\*\\none x{y}}\\{\\~\\}"
      + "{\\field{\\*\\fldinst HYPERLINK \"https://e.com/?a=1&b=2\"}{\\fldrslt L}}{\\field{\\*\\fldinst HYPERLINK \"javascript:x\"}{\\fldrslt M}}{\\v hid}{\\deleted gone}\\par"
      + "\\trowd\\cellx2000\\cellx4000 A\\cell B\\cell\\row\\trowd\\cellx1000\\cellx4000 C\\cell D\\line D2\\cell\\row\\pard\\qc end}"));
    const oddLine = line(ir.blocks[0]);
    check(oddLine.startsWith('café ソПα≥ 가😀 new{\u00a0}') && /\|L<https:\/\/e\.com\/\?a=1&b=2>\|M$/.test(oddLine) && !/hid|gone|old/.test(oddLine), 'RTF 코드 페이지·유니코드·링크', oddLine);
    check(ir.blocks[1].columnWidthsHwp.join() === '5000,5000,10000' && ir.blocks[1].header[0].colSpan === 2 && ir.blocks[1].rows[0][1].text === 'D\nD2' && ir.blocks[2].align === 'center', 'RTF 행마다 다른 칸 경계', JSON.stringify(ir.blocks[1]));
    ir = await parse('num.rtf', rtf('{\\rtf1{\\*\\listtable{\\list{\\listlevel\\levelnfc1{\\leveltext\\\'02\\\'00.;}}\\listid7}}{\\*\\listoverridetable{\\listoverride\\listid7\\ls1}}\\pard{\\listtext I.\\tab}\\ls1 one\\par\\pard{\\listtext II.\\tab}\\ls1\\outlinelevel0 head\\par}'));
    check(ir.blocks[0].type === 'list' && ir.blocks[1].type === 'heading' && ir.blocks[1].text === 'II. head', 'RTF 번호가 붙은 제목은 제목으로', JSON.stringify(ir.blocks));
    for (const [name, [reason, data]] of Object.entries({
      '이름만 바꾼 DOCX': [/RTF 문서가 아닙니다/, Buffer.from('PK\u0003\u0004')],
      '너무 깊은 묶음': [/묶음이 너무 깊습니다/, rtf(`{\\rtf1${'{'.repeat(2000)}`)],
    })) {
      let message = '변환됨';
      try { await parse('a.rtf', data); } catch (error) { message = error.message; }
      check(reason.test(message), `RTF 거절: ${name}`, message);
    }

    // ── ODT: 받지 않는 파일 ──
    ir = await parse('space.rtf', rtf('{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0\\fcharset0 Arial;}}{\\stylesheet{\\s0\\sl276\\slmult1 Normal;}}\\pard\\fs20\\li800\\fi-400\\sa200\\sl276\\slmult1 hang\\par\\pard\\sb300\\sl-400 fixed\\par\\pard\\par\\pard single\\par}'));
    check(shapes(ir).map(brief).join() === '2000/-2000/0/1000 P132,0/0/500/0 F2000,0/0/0/0 P115,0/0/0/0 P115', 'RTF 들여쓰기·간격·줄 간격·빈 문단', shapes(ir).map(brief).join());
    ir = await parse('space.odt', await packOdt({ content: contentXml('<text:p text:style-name="P1">가</text:p><text:p text:style-name="P2">나</text:p><text:p text:style-name="P2"/><text:p text:style-name="P1">다</text:p>',
      '<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:margin-left="20pt" fo:text-indent="-10pt" fo:margin-bottom="10pt" fo:line-height="150%"/><style:text-properties fo:font-size="10pt" style:font-size-asian="10pt"/></style:style>'
      + '<style:style style:name="P2" style:family="paragraph" style:parent-style-name="P1"><style:paragraph-properties fo:margin-left="0pt" fo:text-indent="0pt" fo:margin-top="15pt" fo:margin-bottom="0pt" style:line-height-at-least="30pt"/></style:style>') }));
    check(shapes(ir).map(brief).join() === '1000/-1000/0/1000 P195,0/0/500/0 A3000,0/0/1500/0 A3000,1000/-1000/0/1000 P195', 'ODT 들여쓰기·간격·줄 간격·빈 문단', shapes(ir).map(brief).join());

    const refuse = async data => { try { await parse('a.odt', data); return '변환됨'; } catch (error) { return error.message; } };
    const emptyOdt = contentXml(paragraph('글'));
    const refusals = {
      '암호': [/암호가 걸린 ODT/, await packOdt({ content: 'x', files: { 'META-INF/manifest.xml': '<manifest:manifest><manifest:file-entry manifest:full-path="content.xml"><manifest:encryption-data manifest:checksum="x"/></manifest:file-entry></manifest:manifest>' } })],
      '이름만 바꾼 ODS': [/스프레드시트\(ODS\)/, await packOdt({ content: emptyOdt, mimetype: 'application/vnd.oasis.opendocument.spreadsheet' })],
      'mimetype이 없는 ODP': [/프레젠테이션\(ODP\)/, await packOdt({ content: emptyOdt.replace(/office:text>/g, 'office:presentation>'), files: { mimetype: null } })],
      '이름만 바꾼 DOCX': [/DOCX 파일입니다/, fs.readFileSync(path.join(ROOT, 'tests/fixtures/sample.docx'))],
      'content.xml 없음': [/content\.xml 없음/, await packOdt({ content: null })],
      '깨진 XML': [/content\.xml을 해석할 수 없습니다/, await packOdt({ content: '<a><b></a>' })],
      'ZIP이 아님': [/ZIP 열기 실패/, Buffer.from('hello')],
      '압축 폭탄': [/50MB/, await packOdt({ content: emptyOdt, files: { 'Pictures/x.bmp': Buffer.alloc(51 * 1024 * 1024) } })],
      '되풀이 폭탄(열)': [/열이 너무 많습니다/, await packOdt({ content: contentXml('<table:table><table:table-row><table:table-cell table:number-columns-repeated="99999999"/></table:table-row></table:table>') })],
      '되풀이 폭탄(행)': [/행이 너무 많습니다/, await packOdt({ content: contentXml('<table:table><table:table-row table:number-rows-repeated="99999999"><table:table-cell/></table:table-row></table:table>') })],
      '되풀이 폭탄(공백)': [/공백이 너무 많습니다/, await packOdt({ content: contentXml(paragraph('<text:s text:c="999999999"/>')) })],
    };
    for (const [name, [reason, data]] of Object.entries(refusals)) {
      const message = await refuse(data);
      check(reason.test(message), `ODT 거절: ${name}`, message);
    }
    // 가려진 칸을 적지 않은 표, 자기를 부모로 둔 스타일, 없는 스타일 파일
    ir = await parse('odd.odt', await packOdt({ content: contentXml(paragraph('순환', 'A') + '<table:table><table:table-row><table:table-cell table:number-rows-spanned="99" table:number-columns-spanned="2"><text:p>큰 칸</text:p></table:table-cell><table:table-cell><text:p>옆</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>아래</text:p></table:table-cell></table:table-row></table:table>',
      '<style:style style:name="A" style:family="paragraph" style:parent-style-name="A"/>') }));
    check(has(ir, '순환') && ir.blocks[1].header[0].rowSpan === 2 && ir.blocks[1].rows[0][0].text === '아래' && codes(ir).join() === 'ODT_STYLES_MISSING', 'ODT 이상한 표와 순환 스타일', JSON.stringify(ir));

    // ── IPYNB ──
    ir = await parse('a.ipynb', JSON.stringify({ nbformat: 4, metadata: {}, cells: [
      { cell_type: 'markdown', source: ['# 첫 제목'] }, { cell_type: 'markdown', source: ['# 둘째 제목'] },
      { cell_type: 'code', source: ['1/0'], outputs: [{ output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division', traceback: ['\u001b[0;31mZeroDivisionError\u001b[0m: division'] }] }] }));
    check(ir.title === '첫 제목' && has(ir, '둘째 제목'), 'IPYNB 둘째 대제목이 사라지지 않음', JSON.stringify(ir));
    check(has(ir, 'ZeroDivisionError') && !has(ir, '\\u001b'), 'IPYNB 오류 출력(색 코드 제거)', JSON.stringify(ir.blocks));

    // ── 수식(MathML) ──
    const mathPage = fs.readFileSync(path.join(ROOT, 'tests/fixtures/mathml.html'));
    ir = await parse('mathml.html', mathPage);
    const mathRuns = () => ir.blocks.flatMap(b => [...(b.runs || []), ...(b.items || []).flatMap(i => i.runs || []), ...(b.rows || []).flat().flatMap(c => c.runs || [])]).filter(run => run.equation).map(run => run.equation);
    const wanted = ['x = {{- b +- sqrt {b ^{2} - 4 a c}} over {2 a}}', 'sum _{i = 1} ^{n} x _{i} = int _{0} ^{inf} e ^{- t} d t', 'f ( x ) = cases {1 & x geq 0 # 0 & "그 밖"}', 'A = left ( matrix {a & b # c & d} right )',
      'lim _{n rarrow inf} {{left ( 1 + {{1} over {n}} right )} ^{n}} = e , bar {x} , vec {v} , root {3} of {8} , {left ( {{n} atop {k}} right )} , sin theta , left | {{a} over {b}} right |',
      'eqalign {a & = b + c # & = 3.14}', '{{1} over {2}}', 'pi r ^{2}', 'y = x ^{2}', 'z != 0'];
    check(JSON.stringify(mathRuns()) === JSON.stringify(wanted), 'MathML을 한글 수식으로(문단·목록·표 칸·KaTeX·위키백과)', JSON.stringify(mathRuns()));
    check(!/y=x2|displaystyle/.test(JSON.stringify(ir.blocks)) && !codes(ir).includes('HTML_IMAGE_SKIPPED') && !ir.assetWarnings?.length, 'MathML 화면용 사본은 빠짐', JSON.stringify(ir.notices));
    check(ir.blocks.find(b => b.type === 'heading').text === '제목 E^2 식' && has(ir, '_1C_6') && ir.notices.find(n => n.code === 'EQUATION_KEPT_AS_TEXT')?.count === 1, 'MathML 제목과 바꾸지 못한 수식은 글자로, 한 번만 알림', JSON.stringify(ir.notices));
    check(ir.blocks.findIndex(b => b.text === undefined && b.runs?.[0].text.startsWith('앞 글')) >= 0 && ir.blocks.some(b => b.align === 'center' && b.runs?.length === 1 && /^sum/.test(b.runs[0].equation || '')), 'MathML 따로 놓인 수식은 앞뒤 글과 나눠 가운데', JSON.stringify(ir.blocks.slice(0, 5)));

    // ── EPUB ──
    const book = (spine, chapters, extra = {}, items = []) => epub.zipEpub({
      'OEBPS/content.opf': epub.opf({ items: [...spine.map(id => [id, `${id}.xhtml`]), ...items], spine }),
      ...Object.fromEntries(Object.entries(chapters).map(([id, body]) => [`OEBPS/${id}.xhtml`, epub.page('', body)])), ...extra,
    });
    const fails = async data => parse('a.epub', data).then(() => '', error => error.message);
    ir = await parse('epub3.epub', fs.readFileSync(path.join(ROOT, 'tests/fixtures/epub3.epub')));
    const bookImages = ir.blocks.filter(b => b.type === 'image');
    check(ir.title === '바닷가 마을 이야기' && bookImages.length === 4 && new Set(bookImages.map(b => b.binName)).size === 3 && !ir.assetWarnings, 'EPUB 제목·표지·한글 파일 이름 그림, 같은 그림은 한 벌', JSON.stringify(ir.assetWarnings));
    check(JSON.stringify(ir.blocks).match(/"footnote"/g)?.length === 3 && !has(ir, '주석') && !has(ir, '돌아가기') && !has(ir, '차례"'), 'EPUB 각주·미주는 각주로, 빈 주석 쪽과 목차 쪽은 빠짐');
    check(has(ir, '燈臺') && has(ir, '(등대)') && has(ir, '곁글') && has(ir, '표 1. 계절별 방문객'), 'EPUB 루비·곁글·표 제목이 남음');
    check(ir.blocks.filter(b => b.breakBefore === 'page').length === 4 && ir.blocks.at(-1).runs[0].text.startsWith('차례 밖'), 'EPUB 장마다 새 쪽, 차례 밖 글은 끝에');

    ir = await parse('a.epub', await book(['a'], { a: '<p>식 <m:math xmlns:m="http://www.w3.org/1998/Math/MathML"><m:mfrac><m:mi>a</m:mi><m:mn>2</m:mn></m:mfrac></m:math> 끝</p>' }));
    check(ir.blocks[0].runs?.[1]?.equation === '{{a} over {2}}' && !ir.notices?.length, 'EPUB 수식을 한글 수식으로', JSON.stringify(ir));

    const pixel = { 'OEBPS/a.png': epub.makePng(4, 4, [1, 2, 3]) };
    ir = await parse('a.epub', await book(['a', 'gone', 'b'], {
      a: '<p>앞<a id="x"/>뒤</p><p/><div/><script/><i/>자체 닫힘 뒤<br></br><![CDATA[<글자>]]>&nbsp;끝<p title="a>b">꺾쇠</p>',
      b: '<p><img src="../../secret.png" alt="밖"/></p><p><img src="none.png" alt="없음"/></p><p><img src="v.svg" alt="벡터"/></p><p><img src="A.PNG" alt="대소문자"/></p><video src="a.mp4">재생 못 함</video><p>마지막</p>',
    }, { ...pixel, 'OEBPS/v.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>' }));
    check(['앞', '뒤', '자체 닫힘 뒤', '<글자>', '꺾쇠', '마지막'].every(text => has(ir, text)), 'EPUB 스스로 닫힌 태그 뒤의 내용이 남음', JSON.stringify(ir.blocks));
    const reasons = (ir.assetWarnings || []).map(item => item.reason).join('|');
    check(ir.assetWarnings?.length === 3 && /책 밖/.test(reasons) && /책 안에 그림 파일이 없/.test(reasons) && /SVG/.test(reasons) && ir.blocks.filter(b => b.type === 'image').length === 1, 'EPUB 넣지 못한 그림을 이유와 함께 알림', reasons);
    check(ir.notices.some(n => n.code === 'EPUB_CHAPTER_SKIPPED' && /gone\.xhtml/.test(n.message)) && ir.notices.some(n => n.code === 'EPUB_MEDIA_SKIPPED') && !has(ir, '재생 못 함'), 'EPUB 빠진 장과 동영상을 알림', JSON.stringify(ir.notices));

    // 옮길 수 없는 각주는 본문의 글로 남는다: 그림이 든 각주, 아무도 가리키지 않는 각주, 번호 목록의 일부, 각주 번호뿐인 문단.
    ir = await parse('a.epub', await book(['a'], { a: `<h1>제목<a epub:type="noteref" href="#h">1</a></h1><p>가<a epub:type="noteref" href="#p">2</a> 나<a epub:type="noteref" href="#l1">3</a></p><p><a epub:type="noteref" href="#only">4</a></p>
      <table><tr><td><p>칸<a epub:type="noteref" href="#c">5</a></p></td></tr></table>
      <aside epub:type="footnote" id="h"><p><span>1</span> 제목 각주</p></aside><aside epub:type="footnote" id="p"><p>그림 각주</p><img src="a.png"/></aside><aside epub:type="footnote" id="lonely"><p>외톨이 각주</p></aside><aside epub:type="footnote" id="only"><p>글 없는 각주</p></aside><aside epub:type="footnote" id="c"><p>칸 각주</p></aside>
      <ol><li id="l1">목록 하나</li><li id="l2">목록 둘</li></ol>` }, pixel));
    const noteTexts = [...JSON.stringify(ir.blocks).matchAll(/"footnote":"([^"]*)"/g)].map(m => m[1]).sort().join();
    check(noteTexts === '제목 각주,칸 각주' && ['그림 각주', '외톨이 각주', '글 없는 각주', '목록 하나', '목록 둘'].every(text => has(ir, text)), 'EPUB 옮기지 못한 각주는 본문에 남음', noteTexts);

    const encryption = (uri, algorithm) => ({ 'META-INF/encryption.xml': `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData></encryption>` });
    check(/암호화된 전자책\(DRM\)/.test(await fails(await book(['a'], { a: '<p>글</p>' }, encryption('OEBPS/a.xhtml', 'http://www.w3.org/2001/04/xmlenc#aes256-cbc')))), 'EPUB 본문이 잠긴 책은 이유와 함께 거절');
    ir = await parse('a.epub', await book(['a'], { a: '<p>글꼴만 잠금</p>' }, encryption('OEBPS/f.otf', 'http://www.idpf.org/2008/embedding')));
    check(has(ir, '글꼴만 잠금'), 'EPUB 글꼴만 난독화한 책은 변환');
    check(/압축 해제 크기 초과/.test(await fails(await book(['a'], { a: `<p>${' '.repeat(65 * 1024 * 1024)}</p>` }))), 'EPUB 압축 폭탄 거절');
    check(/책 정보\(OPF\)가 없/.test(await fails(await epub.zipEpub({ 'META-INF/container.xml': null }))), 'EPUB 아닌 압축 파일 거절');
    const many = Array.from({ length: 1500 }, (_, i) => `c${i}`);
    const manyBook = await book(many, Object.fromEntries(many.map(id => [id, `<p>${id} 본문</p>`])));
    const started = Date.now();
    ir = await parse('a.epub', manyBook);
    check(ir.blocks.length === 1500 && Date.now() - started < 20000, 'EPUB 장이 1,500개인 책', `${ir.blocks.length}개 ${Date.now() - started}ms`);

    ir = await parse('a.html', '<p><ruby>漢<rp>(</rp><rt>한</rt><rp>)</rp></ruby>字</p><ul><li>가<div><ul><li>나</li></ul></div></li></ul>');
    check(ir.blocks[0].runs.map(run => run.text).join('') === '漢(한)字' && has(ir, '나'), 'HTML 루비와 한 겹 싸인 아래 목록', JSON.stringify(ir.blocks));

    // ── 화면: 작업물이 사라지지 않는가 ──
    const mdFile = (name, body) => ({ name, mimeType: 'text/markdown', buffer: Buffer.from(body) });
    const names = () => page.locator('#drop-zone .file-name').textContent();
    await page.setInputFiles('#file-input', mdFile('first.md', '# 첫 파일\n\n본문'));
    await page.locator('body').click({ position: { x: 3, y: 400 } });
    await page.keyboard.press('Escape');
    check(await names() === 'first.md', '화면 Esc가 선택한 파일을 지우지 않음');
    await page.setInputFiles('#file-input', mdFile('empty.md', ''));
    check(await names() === 'first.md' && /빈 파일/.test(await page.locator('#app-toast').textContent()), '화면 빈 파일을 이유와 함께 거절');

    const pick = async (selector, file) => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator(selector).evaluate(node => node.click())]);
      await chooser.setFiles(file);
    };
    await pick('#drop-zone [data-file-pick="replace"]', mdFile('second.md', '# 둘째'));
    check(await names() === 'second.md', '화면 "다른 파일로 바꾸기"가 파일을 바꿈', await names());
    await pick('#drop-zone [data-file-pick="add"]', mdFile('third.md', '# 셋째'));
    check(/2개 파일/.test(await names()), '화면 "파일 추가"가 파일을 더함', await names());

    await page.locator('#queue-clear-btn').evaluate(node => node.click());
    await page.setInputFiles('#file-input', { name: 'report.xlsx', mimeType: 'application/octet-stream', buffer: xlsx });
    await page.waitForFunction(() => !document.getElementById('convert-btn').disabled);
    await page.locator('#convert-btn').evaluate(node => node.click());
    await page.locator('#download-link').waitFor({ state: 'attached', timeout: 30000 });
    const notice = await page.locator('.result-notices').textContent().catch(() => '');
    check(/참고/.test(notice) && /수식/.test(notice), '화면 결과 카드에 빠진 내용 표시', notice);
    check(!/주요 구조 검증 PASS/.test(await page.locator('#result-area').textContent()), '화면 빠진 내용이 있으면 PASS로만 말하지 않음');
    const blocked = () => page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
    check(await blocked(), '화면 받지 않은 결과가 있으면 닫기 전 확인');
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download-link').evaluate(node => node.click())]);
    await download.path();
    check(!(await blocked()), '화면 받은 뒤에는 확인하지 않음');

    page.once('dialog', dialog => dialog.accept());
    await page.locator('#mode-paste').evaluate(node => node.click());
    await page.locator('#paste-input').fill('# 직접 입력\n\n고칠 내용');
    await page.waitForFunction(() => !document.getElementById('convert-btn').disabled);
    await page.locator('#convert-btn').evaluate(node => node.click());
    await page.locator('#edit-paste-btn').waitFor({ state: 'visible', timeout: 30000 });
    await page.locator('#edit-paste-btn').click();
    await page.locator('#paste-input').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    check(await page.locator('#paste-input').isVisible() && /고칠 내용/.test(await page.locator('#paste-input').inputValue()), '화면 "내용 수정"으로 입력 글에 돌아감');

    // 양식 가져오기·문서 정보·읽기 쉬운 문서 점검
    const { irToHwpx } = await import('../js/core/index.js');
    const form = Buffer.from((await irToHwpx({ title: '', blocks: [{ type: 'para', text: '기관 양식 본문입니다. '.repeat(5) }] },
      { fontName: '기관체', fontSize: 13, lineSpacingPercent: 170, marginsMm: { top: 15, bottom: 15, left: 22, right: 22, header: 10, footer: 10 } })).bytes);
    await page.locator('#mode-upload').evaluate(node => node.click());
    await page.setInputFiles('#file-input', mdFile('form.md', '# 양식 시험\n\n본문\n\n| 가 |\n|---|\n| 1 |'));
    await page.setInputFiles('#template-file', { name: '기관.hwpx', mimeType: 'application/octet-stream', buffer: form });
    await page.waitForFunction(() => /기관\.hwpx/.test(document.getElementById('template-import-note').textContent));
    const applied = await page.evaluate(() => ['doc-font', 'font-size', 'line-spacing', 'margin-left'].map(id => document.getElementById(id).value));
    check(applied.join() === '기관체,13,170,22', '화면 양식 모양을 설정에 옮김', applied.join());
    await page.setInputFiles('#template-file', { name: 'x.hwpx', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
    await page.waitForFunction(() => /읽지 못했습니다/.test(document.getElementById('template-import-note').textContent));
    await page.locator('#doc-summary').evaluate(node => { node.value = '요지 한 줄'; node.dispatchEvent(new Event('input')); });
    await page.waitForFunction(() => !document.getElementById('convert-btn').disabled);
    await page.locator('#convert-btn').evaluate(node => node.click());
    await page.locator('.result-advice').waitFor({ state: 'attached', timeout: 30000 });
    check(/제목이 없는 표가 1개/.test(await page.locator('.result-advice').textContent()), '화면 읽기 쉬운 문서 점검');
    const rendered = await page.evaluate(() => window.__tohwpxDebug.lastRender);
    check(rendered.ir.summary === '요지 한 줄' && rendered.options.fontName === '기관체' && rendered.options.marginsMm.left === 22, '화면 요지·양식 글꼴·여백이 결과에 쓰임', JSON.stringify(rendered.options));

    // DOCX 구조가 온전하면 손실 알림이 없어야 한다(세로 병합을 손실로 오판하지 않기).
    const structure = await page.evaluate(async () => {
      const { docxStructureNotices } = await import('/js/docx-audit.js');
      const audit = { sourceFormat: 'docx', metrics: { tables: 1, rows: 2, cells: 4, mergedCells: 1 } };
      return { same: docxStructureNotices(audit, { tables: 1, rows: 2, cells: 3 }).length, lost: docxStructureNotices(audit, { tables: 0, rows: 0, cells: 0 }).length };
    });
    check(structure.same === 0 && structure.lost === 1, 'DOCX 표 개수 비교(병합은 정상, 감소는 알림)', JSON.stringify(structure));
    await pick('#drop-zone [data-file-pick="replace"]', { name: 'plan.docx', mimeType: 'application/octet-stream', buffer: docx });
    await page.waitForFunction(() => !document.getElementById('convert-btn').disabled);
    await page.locator('#convert-btn').evaluate(node => node.click());
    await page.locator('.result-source-audit').waitFor({ state: 'attached', timeout: 30000 });
    // 이 표본에서 바뀌는 것은 첫 쪽 전용 머리글(글상자로 옮김)뿐이다.
    const plan = await page.locator('.result-notices li').allTextContents();
    check(plan.length === 1 && /첫 쪽에만 있는 머리글/.test(plan[0]), '화면 온전한 DOCX에는 손실 알림 없이 첫 쪽 머리글 안내만', plan.join(' / '));
    check(pageErrors.length === 0, '화면 스크립트 오류 없음', pageErrors.join(' | '));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(failed ? `INPUT FIDELITY: FAIL (${failed})` : 'INPUT FIDELITY: PASS');
  process.exit(failed ? 1 : 0);
}

main().catch(error => { console.error('실행 실패:', error); process.exit(1); });
