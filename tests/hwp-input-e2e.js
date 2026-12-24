'use strict';
// 한글이 저장한 HWP5 표본을 웹앱에 넣어 표·병합·그림·번호·서식이 HWPX까지 옮겨지는지 본다.
const fs = require('fs');
const http = require('http');
const path = require('path');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const { listenOnSafePort } = require('./listen');
const { makeEmf, makeWmf, makePictureDocx } = require('./metafile-samples');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
const CSP = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')).headers
    .flatMap(entry => entry.headers).find(header => header.key === 'Content-Security-Policy').value;
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', `hwp-${name}.hwp`));
const assert = (ok, message, detail = '') => { if (!ok) throw new Error(`${message} ${detail}`); console.log(`PASS  ${message}`); };
const count = (text, pattern) => (text.match(pattern) || []).length;

(async () => {
    const server = http.createServer((request, response) => {
        const target = path.join(ROOT, decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/\/$/, '/index.html'));
        if (!target.startsWith(ROOT) || !fs.existsSync(target)) return void response.writeHead(404).end();
        response.setHeader('Content-Type', TYPES[path.extname(target)] || 'application/octet-stream');
        response.setHeader('Content-Security-Policy', CSP);
        response.end(fs.readFileSync(target));
    });
    const port = await listenOnSafePort(server);
    const browser = await chromium.launch();
    const convert = async (name, buffer, policy = 'balanced') => {
        const context = await browser.newContext({ acceptDownloads: true });
        await context.addInitScript(stylePolicy => { try { localStorage.setItem('tohwpx_stylePolicy', stylePolicy); localStorage.setItem('tohwpx_analytics_consent', 'denied'); localStorage.setItem('tohwpx_autoDownload', 'false'); } catch { /* 격리된 프레임 */ } }, policy);
        const page = await context.newPage();
        const outside = [];
        page.on('request', request => { const url = new URL(request.url()); if (/^https?:$/.test(url.protocol) && url.port !== String(port)) outside.push(url.href); });
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.setInputFiles('#file-input', { name, mimeType: 'application/octet-stream', buffer });
        await page.click('#convert-btn');
        const link = page.locator('a[href^="blob:"][download]').first();
        await link.waitFor({ state: 'attached', timeout: 60000 });
        const [download] = await Promise.all([page.waitForEvent('download'), link.evaluate(el => el.click())]);
        const bytes = fs.readFileSync(await download.path());
        const ir = await page.evaluate(() => JSON.parse(JSON.stringify(window.__tohwpxDebug.lastRender.ir, (key, value) => (key === 'data' ? value?.length : value))));
        await context.close();
        const zip = await JSZip.loadAsync(bytes);
        const read = file => zip.file(file).async('string');
        return { ir, bytes, outside, files: Object.keys(zip.files), section: await read('Contents/section0.xml'), header: await read('Contents/header.xml') };
    };
    try {
        const [basic, table, numbering] = await Promise.all([
            convert('기본.hwp', fixture('basic')), convert('표.hwp', fixture('table')), convert('번호.hwp', fixture('numbering'))]);
        assert([basic, table, numbering].every(result => !result.outside.length), '외부로 나간 요청 없음');

        const plain = block => block.items ? block.items.map(item => `${item.marker || item.bullet} ${item.text}`) : [block.text];
        const lines = numbering.ir.blocks.flatMap(plain);
        const expected = ['일반 문단입니다.', '1. 번호 하나', '2. 번호 둘', '가. 둘의 아래 하나', '나. 둘의 아래 둘', '1) 셋째 단계', '3. 번호 셋', '번호 끝난 문단',
            '● 글머리 하나', '● 글머리 둘', '1. 개요 하나', '가. 개요 아래', '2. 개요 둘', '마지막 문단'];
        assert(JSON.stringify(lines) === JSON.stringify(expected), '자동 번호·글머리표·개요 번호가 한글 화면과 같음', JSON.stringify(lines));
        assert(numbering.ir.typography.baseFontSizePt === 10 && /<hc:left value="1000"/.test(numbering.header), '글자 크기와 들여쓰기를 옮김');

        // 글꼴 번호는 글자 종류마다 정의된 글꼴을 가리켜야 한다. 하나라도 빠지면 한글이 조용히 다른 글꼴을 쓴다.
        for (const { header, ir } of [basic, table, numbering]) {
            const groups = [...header.matchAll(/<hh:fontface lang="(\w+)" fontCnt="(\d+)">([\s\S]*?)<\/hh:fontface>/g)]
                .map(([, lang, size, body]) => ({ lang: lang.toLowerCase(), size: Number(size), names: new Map([...body.matchAll(/<hh:font id="(\d+)" face="([^"]*)"/g)].map(m => [m[1], m[2]])) }));
            assert(groups.length === 7 && groups.every(group => group.size === group.names.size), '글꼴 목록 개수가 맞음');
            const used = [...header.matchAll(/<hh:fontRef ([^>]*)\/>/g)].flatMap(([, refs]) => groups.map(group => group.names.get(new RegExp(`${group.lang}="(\\d+)"`).exec(refs)?.[1])));
            assert(used.every(Boolean) && [...new Set([...JSON.stringify(ir.blocks).matchAll(/"typeface":(\d+)/g)].map(m => m[1]))].every(id => ir.typefaces[id].fonts.every(name => used.includes(name))), '원본 글꼴이 모두 정의되고 쓰임', JSON.stringify(ir.typefaces));
        }
        assert(!numbering.header.includes('face="휴먼명조"'), '원본에 없는 앱 기본 글꼴을 넣지 않음', JSON.stringify(numbering.ir.typefaces.map(face => face.fonts[0])));
        const unified = await convert('통일.hwp', fixture('numbering'), 'app');
        assert(unified.header.includes('face="휴먼명조"') && !numbering.ir.typefaces.some(face => unified.header.includes(`face="${face.fonts[0]}"`)), '설정 우선이면 고른 글꼴 하나로 통일');

        const tables = table.ir.blocks.filter(block => block.type === 'table');
        const main = tables[1];
        assert(tables.length === 2 && main.rows.length === 3 && main.rows[0][1].colSpan === 2 && main.rows[1][0].rowSpan === 2, '가로·세로 병합 보존');
        assert(JSON.stringify(main.columnWidthsHwp) === '[8000,22000,18000]' && main.rows[0][0].bg === 'DEEAF6', '열 너비와 칸 바탕색 보존');
        assert(count(table.section, /<hp:tbl /g) === 3 && count(table.section, /<hp:pic /g) === 2, '표 안의 표와 표 안의 그림까지 출력');
        assert(table.files.filter(name => /^BinData\/.+\.png$/.test(name)).length === 2, '그림 파일 두 개가 들어 있음');
        assert(/표 \d 신청 내용/.test(table.ir.blocks.map(block => block.text).join('|')), '표 제목(캡션) 보존');
        assert(tables[0].rows[0][0].blocks[0].runs[0].color === '#FFFFFF' && tables[0].rows[0][0].bg === '1F3864', '어두운 칸의 흰 글자는 바탕색과 함께 옮김');
        assert(table.ir.typography.lineSpacingPercent === 170 && table.ir.header === '시험 머리말' && table.ir.pageNumber === 'center', '줄 간격·머리말·쪽 번호');

        const link = basic.ir.blocks.find(block => block.text === '링크: 재단');
        assert(link.runs.filter(run => run.href).map(run => run.text).join('') === '재단', '링크는 걸린 글자에만');
        assert(basic.ir.blocks.some(block => block.runs?.some(run => run.footnote === '각주 내용')) && basic.ir.footer === '꼬리말 글', '각주와 꼬리말');
        assert(basic.ir.blocks.some(block => block.type === 'section' && block.columns?.count === 2) && basic.files.includes('Contents/section1.xml'), '구역과 2단');
        assert(count(basic.section, /구형 한글 문서 시험/g) === 1, '제목 줄이 두 번 찍히지 않음');
        assert(!basic.ir.notices && !table.ir.notices, '빠진 것이 없으면 안내도 없음', JSON.stringify([basic.ir.notices, table.ir.notices]));

        const again = await convert('다시.hwpx', table.bytes);
        assert(count(again.section, /<hp:tbl /g) === 3 && count(again.section, /<hp:pic /g) === 2, 'HWPX를 넣어도 표·그림 보존');

        // 첫 쪽·짝수 쪽 머리말: 워드 → HWPX → HWP → HWPX로 돌아도 남고 본문에 새지 않아야 한다.
        const { makeHeaderDocx } = await import('./make-section-docx.mjs');
        const headed = await convert('머리글.docx', await makeHeaderDocx([{ titlePg: '<w:titlePg/>', pages: ['표지', '둘째', '셋째'],
            refs: { 'header.default': '홀수머리', 'header.even': '짝수머리', 'header.first': '첫머리', 'footer.default': { page: ['', 'right'] }, 'footer.even': { page: ['', 'left'] } } }], { evenAndOdd: true }));
        const engine = await import('../js/vendor/rhwp-core-0.8.4/rhwp.js');
        engine.initSync({ module: fs.readFileSync(path.join(ROOT, 'js/vendor/rhwp-core-0.8.4/rhwp_bg.wasm')) });
        const headedHwp = Buffer.from(new engine.HwpDocument(new Uint8Array(headed.bytes)).exportHwp());
        const expectedPages = JSON.stringify(['홀수머리', 'right', { header: '첫머리', pageNumber: 'none' }, { header: '짝수머리', pageNumber: 'left' }]);
        for (const [label, result] of [['워드', headed], ['HWPX', await convert('머리글.hwpx', headed.bytes)], ['HWP', await convert('머리글.hwp', headedHwp)]]) {
            const { header, pageNumber, firstPage, evenPage, blocks } = result.ir;
            const pages = JSON.stringify([header, pageNumber, firstPage && { header: firstPage.header, pageNumber: firstPage.pageNumber }, evenPage]);
            assert(pages === expectedPages && !blocks.some(block => /머리/.test(block.text)), `${label} 입력의 첫 쪽·짝수 쪽 머리말`, pages);
        }

        // EMF·WMF: 워드 → HWPX → HWP → HWPX로 돌아도 같은 바이트가 남아야 한다.
        const samples = [makeEmf(), makeWmf(), makeWmf(false)];
        const vector = await convert('벡터.docx', await makePictureDocx(['a.emf', 'b.wmf', 'c.wmf'].map((name, i) => ({ name, data: samples[i], cx: 914400, cy: 457200 }))));
        const rhwp = await import('../js/vendor/rhwp-core-0.8.4/rhwp.js');
        rhwp.initSync({ module: fs.readFileSync(path.join(ROOT, 'js/vendor/rhwp-core-0.8.4/rhwp_bg.wasm')) });
        // 자르기 영역은 놓인 크기(7200×3600)가 아니라 원래 크기다. 놓인 크기를 적으면 HWP에서 그림이 잘린다.
        const clips = [...vector.section.matchAll(/<hp:imgClip left="0" right="(\d+)" top="0" bottom="(\d+)"\/>.*?<hp:imgDim dimwidth="(\d+)" dimheight="(\d+)"\/>/g)].map(m => m.slice(1).join());
        assert(clips.join(' ') === '14925,7425,14925,7425 15000,7500,15000,7500 15000,7500,15000,7500' && vector.section.includes('<hp:sz width="7200"'), 'EMF·WMF의 자르기 영역은 원래 크기', clips.join(' '));
        const hwp5 = Buffer.from(new rhwp.HwpDocument(new Uint8Array(vector.bytes)).exportHwp());
        for (const [label, result] of [['워드', vector], ['HWPX', await convert('벡터.hwpx', vector.bytes)], ['HWP', await convert('벡터.hwp', hwp5)]]) {
            const zipped = await JSZip.loadAsync(result.bytes);
            const names = result.files.filter(name => /^BinData\/./.test(name)).sort();
            const hpf = await zipped.file('Contents/content.hpf').async('string');
            assert(names.map(name => path.extname(name)).join() === '.emf,.wmf,.wmf' && count(result.section, /<hp:pic /g) === 3
                && count(hpf, /media-type="image\/emf"/g) === 1 && count(hpf, /media-type="image\/wmf"/g) === 2, `${label} 입력의 EMF·WMF를 그림으로`, names.join());
            const bytes = await Promise.all(names.map(name => zipped.file(name).async('nodebuffer')));
            assert(bytes.every((data, i) => data.equals(samples[i])) && !result.ir.notices?.some(notice => notice.code === 'IMAGE_NOT_EMBEDDED'), `${label} 입력의 EMF·WMF 바이트가 원본과 같음`);
        }

        const scripted = await convert('첨자.md', fs.readFileSync(path.join(ROOT, 'tests/fixtures/script.md')));
        const scriptHwp = Buffer.from(new rhwp.HwpDocument(new Uint8Array(scripted.bytes)).exportHwp());
        const scriptsOf = value => { let out = ''; JSON.stringify(value, (key, item) => { if (item?.script) out += `${item.script === 'super' ? '^' : '_'}${item.text}`; return item; }); return out; };
        for (const [label, result] of [['HWPX', await convert('첨자.hwpx', scripted.bytes)], ['HWP', await convert('첨자.hwp', scriptHwp)]]) {
            const found = scriptsOf(result.ir.blocks.map(({ type, runs, items, header, rows, blocks }) => (type === 'table' ? [header, rows].flat(3).filter(Boolean).map(({ runs: cell }) => cell) : { runs, items, blocks })));
            assert(found === '^2_2^2_2^3^위^n^🚀^2^2^2_4^2_2', `${label}를 거쳐도 위·아래 첨자 보존`, found);
        }

        // 한글 차트: 오피스 차트로 만든 문서를 다시 넣어도 차트가 남고, 값 표를 두 번 만들지 않는다.
        const slides = await convert('차트.pptx', fs.readFileSync(path.join(ROOT, 'tests/fixtures/office.pptx')));
        const charted = await convert('차트.hwpx', slides.bytes);
        assert([slides, charted].every(result => count(result.section, /<hp:chart /g) === 1 && count(result.section, /<hp:tbl /g) === 1 && result.files.includes('Chart/chart1.xml')), '차트를 한글 차트로 만들고 다시 넣어도 보존');
        assert(!charted.ir.notices?.some(notice => notice.code === 'OBJECT_SKIPPED'), '옮긴 차트를 빠졌다고 알리지 않음', JSON.stringify(charted.ir.notices));

        // 목차: 탭 자리와 점선은 문단의 탭 설정에 있고, 글자처럼 놓은 표는 여백과 앞 빈칸만큼 밀려 있다.
        const zip = await JSZip.loadAsync(numbering.bytes);
        const cell = col => `<hp:tc name="" header="0" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="1"><hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0"><hp:p id="0" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0"><hp:t>칸${col}</hp:t></hp:run></hp:p></hp:subList><hp:cellAddr colAddr="${col}" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="8000" height="1000"/><hp:cellMargin left="0" right="0" top="0" bottom="0"/></hp:tc>`;
        const inlineTable = (inline, offset) => `<hp:tbl id="9" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="0" rowCnt="1" colCnt="2" cellSpacing="0" borderFillIDRef="1"><hp:sz width="16000" widthRelTo="ABSOLUTE" height="1000" heightRelTo="ABSOLUTE" protect="0"/><hp:pos treatAsChar="${inline}" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="PARA" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="${offset}"/><hp:outMargin left="200" right="0" top="100" bottom="141"/><hp:tr>${cell(0)}${cell(1)}</hp:tr></hp:tbl>`;
        const para = (id, inner) => `<hp:p id="0" paraPrIDRef="${id}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">${inner}</hp:run></hp:p>`;
        const tabItem = (pos, unit) => `<hh:tabItem pos="${pos}" type="RIGHT" leader="DASH"${unit}/>`;
        zip.file('Contents/header.xml', numbering.header
            .replace(/<hh:tabProperties[\s\S]*?<\/hh:tabProperties>/, `<hh:tabProperties itemCnt="2"><hh:tabPr id="0" autoTabLeft="0" autoTabRight="0"/><hh:tabPr id="1" autoTabLeft="0" autoTabRight="0"><hp:switch xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"><hp:case>${tabItem(40000, ' unit="HWPUNIT"')}</hp:case><hp:default>${tabItem(80000, '')}</hp:default></hp:switch></hh:tabPr></hh:tabProperties>`)
            .replace(/(<hh:paraPr id="12" tabPrIDRef=")0/, '$11'));
        zip.file('Contents/section0.xml', numbering.section.replace('</hs:sec>', para(12, '<hp:t>목차 항목<hp:tab width="100" leader="3" type="2"/>7</hp:t>')
            + para(0, `<hp:t>  </hp:t>${inlineTable(1, 0)}`) + para(0, inlineTable(0, 3000)) + para(0, `<hp:t>앞글 </hp:t>${inlineTable(1, 0)}`) + '</hs:sec>'));
        zip.file('version.xml', (await zip.file('version.xml').async('string')).replace(/application="[^"]*"/, 'application="다른 프로그램"'));
        const toc = await convert('목차.hwpx', await zip.generateAsync({ type: 'nodebuffer' }));
        const tabId = /<hh:tabPr id="(\d+)"[^>]*><hp:switch><hp:case [^>]*><hh:tabItem pos="40000" type="RIGHT" leader="DASH" unit="HWPUNIT"\/><\/hp:case><hp:default><hh:tabItem pos="80000" /.exec(toc.header)?.[1];
        const tabPara = /<hp:p [^>]*paraPrIDRef="(\d+)"[^>]*>(?:(?!<\/hp:p>)[\s\S])*목차 항목/.exec(toc.section)?.[1];
        assert(tabId && toc.header.includes(`<hh:paraPr id="${tabPara}" tabPrIDRef="${tabId}"`), '목차의 탭 자리와 점선 보존', JSON.stringify([tabId, tabPara]));
        assert(Number(/<hh:tabProperties itemCnt="(\d+)"/.exec(toc.header)[1]) === count(toc.header, /<hh:tabPr /g), '탭 설정 개수가 맞음');
        const offsets = [...toc.section.matchAll(/horzAlign="LEFT" vertOffset="0" horzOffset="(\d+)"/g)].map(match => Number(match[1]));
        assert(offsets.join() === '1200,3200,0', '표가 원본처럼 밀려 있고, 앞에 글이 있으면 추측하지 않음', offsets.join());
        assert(count(toc.section, /<hp:outMargin left="0" right="0" top="100" bottom="141"\/>/g) === 3, '표의 위아래 바깥 여백이 원본과 같음');
    } finally {
        await browser.close();
        server.close();
    }
})().catch(error => { console.error('FAIL ', error.message); process.exit(1); });
