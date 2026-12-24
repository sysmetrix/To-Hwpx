'use strict';
// 신구조문대비표 화면: 붙여넣기·파일 입력 → 미리보기 → 내려받은 HWPX가 명령줄 결과와 같은지 본다.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const { listenOnSafePort } = require('./listen');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const OLD = '제1조(목적) 이 규정은 문서 관리에 필요한 사항을 정한다.\n제2조(보존) 보존기간은 3년으로 한다.\n제3조(폐기) 기간이 지난 문서는 폐기한다.';
const NEW = '제1조(목적) 이 규정은 문서 관리에 필요한 사항을 정한다.\n제2조(보존) 보존기간은 5년으로 한다.\n제3조(열람) 누구나 열람을 신청할 수 있다.\n제4조(폐기) 기간이 지난 문서는 폐기한다.';

const assert = (ok, message) => { if (!ok) throw new Error(message); console.log(`PASS  ${message}`); };
const cells = async file => {
    const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file('Contents/section0.xml').async('string');
    return [...xml.matchAll(/<hp:tc\b[\s\S]*?<\/hp:tc>/g)].map(([tc]) => [...tc.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join(''));
};

(async () => {
    const server = http.createServer((request, response) => {
        const target = path.join(ROOT, decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/\/$/, '/index.html'));
        if (!target.startsWith(ROOT) || !fs.existsSync(target)) return void response.writeHead(404).end();
        response.setHeader('Content-Type', TYPES[path.extname(target)] || 'application/octet-stream');
        response.end(fs.readFileSync(target));
    });
    const port = await listenOnSafePort(server);
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-compare-'));
    const browser = await chromium.launch();
    try {
        const open = async viewport => {
            const context = await browser.newContext({ viewport, acceptDownloads: true });
            await context.addInitScript(() => { try { localStorage.setItem('tohwpx_analytics_consent', 'denied'); } catch { /* 격리된 프레임 */ } });
            const page = await context.newPage();
            page.errors = [];
            page.on('pageerror', error => page.errors.push(error.message));
            await page.goto(`http://127.0.0.1:${port}/`);
            await page.waitForFunction(() => window.__appReady);
            await page.locator('#start-compare').click();
            await page.locator('#compare-run').waitFor();
            return page;
        };
        const page = await open({ width: 1280, height: 900 });
        assert(await page.locator('#compare-run').isDisabled(), '두 문서를 넣기 전에는 만들 수 없음');
        await page.locator('#compare-old-text').fill(OLD);
        await page.locator('#compare-new-text').fill(NEW);
        await page.locator('#compare-run').click();
        await page.locator('#compare-download').waitFor();
        assert(/조·항·호 단위로 비교: 고침 \d+ · 신설 1 · 삭제 0/.test(await page.locator('#compare-summary').innerText()), '조문 단위 비교 결과 요약');
        const shown = await page.locator('.compare-preview td').allInnerTexts();
        assert(shown[4] === '<신설>' && shown[5].startsWith('제3조(열람)') && shown[6].startsWith('제3조(폐기)') && shown[7].startsWith('제4조(폐기)'), '끼어든 조문은 신설, 밀린 조문은 같은 조문끼리');
        assert((await page.locator('.compare-preview .is-underline').allInnerTexts()).includes('5년으로'), '고친 낱말에 밑줄');
        const save = async name => {
            const wait = page.waitForEvent('download');
            await page.locator('#compare-download').click();
            const download = await wait;
            const file = path.join(temp, name);
            await download.saveAs(file);
            return { file, name: download.suggestedFilename() };
        };
        const web = await save('web.hwpx');
        assert(web.name === '신구조문대비표.hwpx', '내려받는 이름');
        fs.writeFileSync(path.join(temp, 'old.txt'), OLD);
        fs.writeFileSync(path.join(temp, 'new.txt'), NEW);
        require('child_process').execFileSync(process.execPath, [path.join(ROOT, 'js/core/cli.js'), path.join(temp, 'new.txt'), '--diff', path.join(temp, 'old.txt'), '-o', path.join(temp, 'cli.hwpx')], { stdio: 'pipe' });
        assert(JSON.stringify(await cells(web.file)) === JSON.stringify(await cells(path.join(temp, 'cli.hwpx'))), '웹과 명령줄의 표 내용이 같음');

        await page.locator('#compare-new-text').fill(`${NEW}\n부칙`);
        assert(await page.locator('#compare-result').isHidden(), '입력을 고치면 옛 결과를 치움');
        await page.setInputFiles('#compare-old-file', web.file);
        await page.locator('#compare-old-clear').waitFor();
        assert(await page.locator('#compare-old-text').isDisabled() && (await page.locator('#compare-old-name').innerText()) === 'web.hwpx', '파일을 넣으면 이름을 보여 주고 본문 칸을 잠금');
        await page.locator('#compare-run').click();
        await page.locator('.compare-warning').waitFor();
        assert((await page.locator('.compare-warning').innerText()).includes('[표 N행]'), '표는 칸까지 비교하지 못한다고 알림');
        await page.setInputFiles('#compare-old-file', { name: 'a.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
        await page.locator('.compare-status.is-error').waitFor();
        assert((await page.locator('#compare-status').innerText()).includes('지원하지 않는 형식'), '못 읽는 파일은 이유를 알림');

        await page.locator('#compare-old-clear').click();
        await page.locator('#compare-old-text').fill(OLD);
        await page.locator('#compare-new-text').fill(NEW);
        await page.locator('#compare-changed-only').check();
        await page.locator('#compare-title').fill('문서관리규정 대비표');
        await page.locator('#compare-run').click();
        await page.locator('#compare-download').waitFor();
        assert(await page.locator('.compare-preview tbody tr').count() === 3, '바뀐 곳만 넣기');
        assert((await save('only.hwpx')).name === '문서관리규정 대비표.hwpx', '표 제목이 파일 이름이 됨');
        if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
        await page.locator('#reset-btn').click();
        assert(await page.locator('#compare-old-text').inputValue() === '' && await page.locator('#compare-result').isHidden(), '초기화하면 비교 내용도 지움');
        assert(!page.errors.length, `화면 오류 없음 ${page.errors.join(' / ')}`);

        const phone = await open({ width: 390, height: 844 });
        await phone.locator('#compare-old-text').fill(OLD);
        await phone.locator('#compare-new-text').fill(NEW);
        await phone.locator('#compare-run').click();
        await phone.locator('#compare-download').waitFor();
        assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '휴대폰 폭에서 가로로 넘치지 않음');
        const axe = await new (require('@axe-core/playwright').default)({ page: phone }).include('#workspace-compare').analyze();
        assert(!axe.violations.length, `접근성 위반 없음 ${axe.violations.map(v => v.id).join(', ')}`);
        if (process.env.SHOT) await phone.screenshot({ path: process.env.SHOT.replace('.png', '-m.png'), fullPage: true });
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch(error => { console.error('FAIL ', error.message); process.exitCode = 1; });
