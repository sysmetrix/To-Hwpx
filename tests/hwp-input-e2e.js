'use strict';
// 한글이 저장한 HWP5 표본을 웹앱에 넣어 표·병합·그림·번호·서식이 HWPX까지 옮겨지는지 본다.
const fs = require('fs');
const http = require('http');
const path = require('path');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const { listenOnSafePort } = require('./listen');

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
    } finally {
        await browser.close();
        server.close();
    }
})().catch(error => { console.error('FAIL ', error.message); process.exit(1); });
