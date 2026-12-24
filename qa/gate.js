/* ===================================================================
 * [qa/gate.js]  HWPX 변환 회귀 검증 게이트 (개발자용, 선택)
 * ===================================================================
 * 목적: 입력 파일을 실제 브라우저에서 .hwpx로 변환한 뒤, HWPX 패키지
 *       무결성 ①~⑨를 자동 검사한다. 하나라도 FAIL이면 exit code 1.
 *
 *   ① mimetype이 ZIP 첫 항목·무압축(STORED)·내용 application/hwp+zip
 *   ② META-INF 3종(container.xml/manifest.xml/container.rdf) + Preview + Contents 존재
 *   ③ section0.xml well-formed + hwpml 네임스페이스
 *   ④ section0의 모든 charPrIDRef/paraPrIDRef/borderFillIDRef ⊆ header 정의 id
 *   ⑤ header의 모든 itemCnt == 실제 자식 수 (fontfaces 내부 fontCnt 포함)
 *   ⑥ 모든 표(hp:tbl)의 격자가 span 반영 시 (행,열) 정확히 1회 덮임 (깨진 표 차단)
 *   ⑦ 그림의 hc:img 참조가 content.hpf item·BinData·package manifest까지 연결됨
 *   ⑧ 하이퍼링크 fieldBegin/fieldEnd의 id·fieldid가 짝을 이루고 위험 URL이 없음
 *   ⑨ ZIP 각 엔트리의 CRC32가 실제 압축 해제 내용과 일치(생성 과정 손상 방지)
 *
 * [사전 준비] (CDN 전용 저장소라 개발 의존성은 일시 설치)
 *   npm i playwright jszip
 *   npx playwright install chromium
 *
 * [실행]
 *   node qa/gate.js                         # 기본: qa/fixtures/md_hwpx_test.md
 *   node qa/gate.js qa/fixtures/sample.docx # 임의 입력 지정
 *
 * [주의] 정리: 검증 후 node_modules / package*.json 은 커밋하지 않는다.
 * ===================================================================*/
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const JSZip = require('jszip');
const { listenOnSafePort } = require('../tests/listen.js');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.QA_GATE_PORT || 0);
const input = process.argv[2] || path.join(ROOT, 'qa/fixtures/md_hwpx_test.md');

const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.md': 'text/markdown', '.wasm': 'application/wasm' };

function serve() {
    return new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
            let p = decodeURIComponent(req.url.split('?')[0]);
            if (p === '/') p = '/index.html';
            const fp = path.join(ROOT, p);
            fs.readFile(fp, (e, d) => {
                if (e) { res.writeHead(404); res.end('404'); return; }
                res.writeHead(200, { 'Content-Type': TYPES[path.extname(fp)] || 'application/octet-stream' });
                res.end(d);
            });
        });
        if (PORT) srv.listen(PORT, '127.0.0.1', () => resolve(srv));
        else listenOnSafePort(srv).then(() => resolve(srv), reject);
    });
}

const ids = (xml, re) => [...new Set([...xml.matchAll(re)].map(m => +m[1]))].sort((a, b) => a - b);
function childCount(xml, container, child) {
    const self = new RegExp(`<hh:${container}[^>]*itemCnt="(\\d+)"[^>]*/>`).exec(xml);
    if (self) return { declared: +self[1], actual: 0 };
    const m = new RegExp(`<hh:${container}[^>]*itemCnt="(\\d+)"[^>]*>([\\s\\S]*?)</hh:${container}>`).exec(xml);
    if (!m) return null;
    return { declared: +m[1], actual: (m[2].match(new RegExp(`<hh:${child}\\b`, 'g')) || []).length };
}

(async () => {
    if (!fs.existsSync(input)) { console.error('입력 파일 없음:', input); process.exit(2); }
    const srv = await serve();
    const port = srv.address().port;
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ acceptDownloads: true });
    await ctx.addInitScript(() => {
        localStorage.setItem('tohwpx_onboarding_seen', '1');
    });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => {
        if (/localStorage/i.test(e.message)) return; // addInitScript가 sandboxed iframe에서 실행되는 테스트 아티팩트
        errs.push(e.message);
    });

    await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'networkidle' });
    const dlP = page.waitForEvent('download', { timeout: 20000 });
    await page.setInputFiles('#file-input', input);
    await page.waitForTimeout(500);
    await page.locator('#convert-btn').click();
    const dl = await dlP;
    const safeInputName = path.basename(input).replace(/[^\w.-]+/g, '_');
    const outPath = path.join(os.tmpdir(), `qa_gate_out_${process.pid}_${safeInputName}.hwpx`);
    await dl.saveAs(outPath);

    const buf = fs.readFileSync(outPath);
    const zip = await JSZip.loadAsync(buf, { checkCRC32: true });
    const header = await zip.file('Contents/header.xml').async('string');
    const section = await zip.file('Contents/section0.xml').async('string');
    const contentHpf = await zip.file('Contents/content.hpf').async('string');
    const packageManifest = await zip.file('META-INF/manifest.xml').async('string');

    // ① mimetype
    const firstName = buf.slice(30, 30 + buf.readUInt16LE(26)).toString('latin1');
    const c1 = buf.slice(0, 4).toString('latin1') === 'PK\x03\x04'
        && firstName === 'mimetype' && buf.readUInt16LE(8) === 0
        && (await zip.file('mimetype').async('string')) === 'application/hwp+zip';
    // ② entries
    const need = ['META-INF/container.xml', 'META-INF/manifest.xml', 'META-INF/container.rdf',
        'Preview/PrvText.txt', 'Contents/content.hpf', 'Contents/header.xml', 'Contents/section0.xml'];
    const missing = need.filter(f => !zip.file(f));
    const c2 = missing.length === 0;
    // ③ well-formed
    const wf = await page.evaluate(xmls => xmls.every(xml => {
        const d = new DOMParser().parseFromString(xml, 'application/xml');
        return !d.querySelector('parsererror');
    }), [section, header, contentHpf, packageManifest]);
    const c3 = wf && section.includes('hancom.co.kr/hwpml/2011/section')
        && section.includes('hancom.co.kr/hwpml/2011/paragraph');
    // ④ reference integrity
    const defC = ids(header, /<hh:charPr\b[^>]*\bid="(\d+)"/g);
    const defP = ids(header, /<hh:paraPr\b[^>]*\bid="(\d+)"/g);
    const defB = ids(header, /<hh:borderFill\b[^>]*\bid="(\d+)"/g);
    const sub = (u, d) => u.filter(x => !d.includes(x));
    const badC = sub(ids(section, /charPrIDRef="(\d+)"/g), defC);
    const badP = sub(ids(section, /paraPrIDRef="(\d+)"/g), defP);
    const badB = sub(ids(section, /borderFillIDRef="(\d+)"/g), defB);
    const c4 = !badC.length && !badP.length && !badB.length;
    // ⑤ itemCnt
    const containers = [['fontfaces', 'fontface'], ['charProperties', 'charPr'],
        ['paraProperties', 'paraPr'], ['borderFills', 'borderFill'], ['binDataList', 'binData']];
    const itemRows = containers.map(([c, ch]) => [c, childCount(header, c, ch)]).filter(([, r]) => r);
    const faceFont = [...header.matchAll(/<hh:fontface\b[^>]*fontCnt="(\d+)"[^>]*>([\s\S]*?)<\/hh:fontface>/g)]
        .map(m => ({ d: +m[1], a: (m[2].match(/<hh:font\b/g) || []).length }));
    const c5 = itemRows.every(([, r]) => r.declared === r.actual) && faceFont.every(f => f.d === f.a);

    // ⑥ 표 격자 무결성: 모든 표의 (행,열) 격자가 span 반영 시 정확히 1회 덮임
    //    중첩 표 누수·들쭉날쭉한 행이 만드는 "한컴이 안 열리는 깨진 표"를 차단
    let c6 = true, badTbl = '';
    // 정규식으로 <hp:tbl>...</hp:tbl>을 자르면 중첩 표의 닫는 태그에서 외부 표가
    // 조기에 끝나 내부 셀을 외부 셀로 중복 계수한다. DOM에서 각 tc의 가장 가까운
    // tbl 조상을 확인해 표별 직계 셀만 검사한다.
    const tableGrids = await page.evaluate(xml => {
        const document = new DOMParser().parseFromString(xml, 'application/xml');
        const paragraphNs = 'http://www.hancom.co.kr/hwpml/2011/paragraph';
        const tables = Array.from(document.getElementsByTagNameNS(paragraphNs, 'tbl'));
        return tables.map(table => {
            const cells = Array.from(table.getElementsByTagNameNS(paragraphNs, 'tc'))
                .filter(cell => {
                    let ancestor = cell.parentElement;
                    while (ancestor && ancestor.localName !== 'tbl') ancestor = ancestor.parentElement;
                    return ancestor === table;
                })
                .map(cell => {
                    const directChild = localName => Array.from(cell.children)
                        .find(child => child.localName === localName);
                    const address = directChild('cellAddr');
                    const span = directChild('cellSpan');
                    return {
                        col: Number(address?.getAttribute('colAddr')),
                        row: Number(address?.getAttribute('rowAddr')),
                        colSpan: Number(span?.getAttribute('colSpan')),
                        rowSpan: Number(span?.getAttribute('rowSpan')),
                    };
                });
            return {
                rowCnt: Number(table.getAttribute('rowCnt')),
                colCnt: Number(table.getAttribute('colCnt')),
                cells,
            };
        });
    }, section);
    for (let ti = 0; ti < tableGrids.length; ti++) {
        const table = tableGrids[ti];
        const rc = table.rowCnt;
        const cc = table.colCnt;
        if (!rc || !cc) { c6 = false; badTbl = `tbl#${ti} rowCnt/colCnt 없음`; break; }
        const occ = Array.from({ length: rc }, () => new Array(cc).fill(0));
        for (const cell of table.cells) {
            const c = cell.col, r = cell.row, cs = cell.colSpan, rs = cell.rowSpan;
            if (![c, r, cs, rs].every(Number.isFinite) || cs < 1 || rs < 1) {
                c6 = false; badTbl = `tbl#${ti} cellAddr/cellSpan 없음`; break;
            }
            for (let rr = r; rr < r + rs; rr++) for (let x = c; x < c + cs; x++) {
                if (rr >= rc || x >= cc) { c6 = false; badTbl = `tbl#${ti} 범위 초과 (${rr},${x})`; }
                else occ[rr][x]++;
            }
        }
        if (c6) for (let r = 0; r < rc && c6; r++) for (let c = 0; c < cc && c6; c++) {
            if (occ[r][c] !== 1) { c6 = false; badTbl = `tbl#${ti} (${r},${c}) 덮임=${occ[r][c]}`; }
        }
        if (!c6) break;
    }

    // ⑦ 그림 참조 무결성: section hc:img → content.hpf opf:item → BinData → package manifest
    const imageRefs = [...section.matchAll(/<hc:img\b[^>]*\bbinaryItemIDRef="([^"]+)"/g)].map(m => m[1]);
    const imageItems = new Map();
    for (const match of contentHpf.matchAll(/<opf:item\b[^>]*>/g)) {
        const tag = match[0];
        const id = (/\bid="([^"]+)"/.exec(tag) || [])[1];
        const href = (/\bhref="([^"]+)"/.exec(tag) || [])[1];
        if (id && href) imageItems.set(id, href);
    }
    const badImages = [];
    for (const ref of imageRefs) {
        const href = imageItems.get(ref);
        if (!href) badImages.push(`${ref}:content.hpf item 없음`);
        else if (!zip.file(href)) badImages.push(`${ref}:${href} 파일 없음`);
        else if (!packageManifest.includes(`full-path="${href}"`)) badImages.push(`${ref}:${href} manifest 없음`);
    }
    // 차트는 id가 아니라 경로로 가리킨다: hp:chart → content.hpf item → Chart/ 파일
    const chartRefs = [...section.matchAll(/<hp:chart\b[^>]*\bchartIDRef="([^"]+)"/g)].map(m => m[1]);
    for (const ref of chartRefs) {
        if (![...imageItems.values()].includes(ref) || !zip.file(ref) || !packageManifest.includes(`full-path="${ref}"`)) badImages.push(`차트 ${ref}: 파일이나 등록 없음`);
    }
    const c7 = badImages.length === 0;

    // ⑧ 하이퍼링크 필드 무결성: begin/end 쌍과 안전한 Path 프로토콜 확인
    const hyperlinkBegins = [...section.matchAll(/<hp:fieldBegin\b[^>]*\btype="HYPERLINK"[^>]*>/g)].map(match => {
        const tag = match[0];
        return {
            id: (/\bid="([^"]+)"/.exec(tag) || [])[1],
            fieldid: (/\bfieldid="([^"]+)"/.exec(tag) || [])[1],
        };
    });
    const hyperlinkEnds = [...section.matchAll(/<hp:fieldEnd\b[^>]*>/g)].map(match => {
        const tag = match[0];
        return {
            id: (/\bbeginIDRef="([^"]+)"/.exec(tag) || [])[1],
            fieldid: (/\bfieldid="([^"]+)"/.exec(tag) || [])[1],
        };
    });
    const badHyperlinks = hyperlinkBegins
        .filter(begin => !begin.id || !begin.fieldid
            || !hyperlinkEnds.some(end => end.id === begin.id && end.fieldid === begin.fieldid))
        .map(begin => `${begin.id || '?'}:${begin.fieldid || '?'}`);
    const hyperlinkPaths = [...section.matchAll(/<hp:stringParam name="Path">([\s\S]*?)<\/hp:stringParam>/g)]
        .map(match => match[1].replace(/&amp;/g, '&'));
    const unsafePaths = hyperlinkPaths.filter(value => !/^(https?:|mailto:)/i.test(value));
    const c8 = hyperlinkBegins.length === hyperlinkEnds.length
        && badHyperlinks.length === 0 && unsafePaths.length === 0;

    // ⑨ ZIP CRC32 무결성: 압축 해제 시 저장된 CRC32와 실제 내용이 어긋나면 loadAsync({checkCRC32:true})가
    // 세팅한 플래그를 각 파일 .async() 호출 시점에 검사해 예외를 던진다(python-hwpx repair.py의
    // archive.testzip() 방식과 동일한 목적 — 생성 과정 손상을 well-formed 검사보다 먼저 잡는다).
    let crcError = null;
    try {
        for (const name of Object.keys(zip.files)) {
            if (zip.files[name].dir) continue;
            await zip.file(name).async('uint8array');
        }
    } catch (e) { crcError = e.message; }
    const c9 = crcError === null;

    const gate = [c1, c2, c3, c4, c5, c6, c7, c8, c9];
    console.log(`입력: ${path.relative(ROOT, input)}  (${buf.length} bytes)`);
    console.log(`① mimetype STORED 첫항목 : ${c1 ? 'PASS' : 'FAIL'}`);
    console.log(`② META-INF+Preview+Contents: ${c2 ? 'PASS' : 'FAIL'}${missing.length ? ' missing=' + missing : ''}`);
    console.log(`③ package XML well-formed+ns: ${c3 ? 'PASS' : 'FAIL'}`);
    console.log(`④ IDRef ⊆ header 정의      : ${c4 ? 'PASS' : 'FAIL'}${c4 ? '' : ` dangling C=${badC} P=${badP} B=${badB}`}`);
    console.log(`⑤ itemCnt == 실제 자식 수  : ${c5 ? 'PASS' : 'FAIL'}  ` +
        itemRows.map(([c, r]) => `${c} ${r.declared}=${r.actual}`).join(' | '));
    console.log(`⑥ 표 격자 무결성(${tableGrids.length}개)    : ${c6 ? 'PASS' : 'FAIL'}${c6 ? '' : ' ' + badTbl}`);
    console.log(`⑦ 그림 참조 무결성(${imageRefs.length}개)  : ${c7 ? 'PASS' : 'FAIL'}${c7 ? '' : ' ' + badImages.join(' | ')}`);
    console.log(`⑧ 링크 필드 무결성(${hyperlinkBegins.length}개)  : ${c8 ? 'PASS' : 'FAIL'}${c8 ? '' : ` pair=${badHyperlinks.join(',')} unsafe=${unsafePaths.join(',')}`}`);
    console.log(`⑨ ZIP CRC32 무결성        : ${c9 ? 'PASS' : 'FAIL'}${c9 ? '' : ' ' + crcError}`);
    if (errs.length) console.log('page errors:', errs);

    await browser.close();
    srv.close();
    const ok = gate.every(Boolean) && !errs.length;
    console.log('\nGATE:', ok ? '✅ ALL PASS' : '❌ FAIL');
    process.exit(ok ? 0 : 1);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
