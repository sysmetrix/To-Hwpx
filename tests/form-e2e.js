'use strict';
// 양식 채우기 화면: 양식 넣기 → 칸 채우기 → 내려받은 HWPX가 명령줄 결과와 같은지 본다.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const XLSX = require('../js/vendor/xlsx-0.20.3.full.min.js');
const { listenOnSafePort } = require('./listen');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'js/core/cli.js');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const assert = (ok, message) => { if (!ok) throw new Error(message); console.log(`PASS  ${message}`); };
const section = async file => (await JSZip.loadAsync(fs.readFileSync(file))).file('Contents/section0.xml').async('string');

/** 제목 줄이 위에 있고, 부서 칸을 세로로 묶고, 안 쓰는 열과 다른 시트가 있는 명단 */
function buildRoster(temp) {
    const sheet = XLSX.utils.aoa_to_sheet([
        ['2026년 참가자 명단'], [],
        ['번호', '이 름', '부서&팀', '비고'],
        [1, '홍길동 <대리>', '기획', '가'], [2, '김/철수', '', '나'], [3, '', '총무', ''], ['', '', '', '끝'],
    ]);
    sheet['!merges'] = [XLSX.utils.decode_range('A1:D1'), XLSX.utils.decode_range('C4:C5')];
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['안내'], ['이 시트는 명단이 아님']]), '안내');
    XLSX.utils.book_append_sheet(book, sheet, '참가자');
    const file = path.join(temp, '명단.xlsx');
    fs.writeFileSync(file, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
    return file;
}

/** 앱이 만든 HWPX의 글자 자리에 누름틀을 끼워 양식을 만든다. */
async function buildForm(temp) {
    const source = path.join(temp, 'source.md');
    fs.writeFileSync(source, '# 신청서\n\nA자리\n\nB자리\n\nC자리\n\nD자리\n');
    const file = path.join(temp, '신청 양식.hwpx');
    execFileSync(process.execPath, [CLI, source, '-o', file], { stdio: 'pipe' });
    const field = (id, name, guide, inner) => `<hp:ctrl><hp:fieldBegin id="${id}" type="CLICK_HERE" name="${name}" editable="1" dirty="0" zorder="-1" fieldid="627272811"><hp:parameters cnt="1" name=""><hp:stringParam name="Direction">${guide}</hp:stringParam></hp:parameters></hp:fieldBegin></hp:ctrl>${inner}<hp:ctrl><hp:fieldEnd beginIDRef="${id}" fieldid="627272811"/></hp:ctrl>`;
    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    let xml = await zip.file('Contents/section0.xml').async('string');
    for (const [mark, inner] of [
        ['A자리', field(11, '이름', '이름을 적으세요', '<hp:t>이름을 적으세요</hp:t>')],
        ['B자리', field(12, '이름', '이름을 적으세요', '')],
        ['C자리', field(13, '첨부표', '', '<hp:tbl id="1"></hp:tbl>')],
        ['D자리', field(14, '부서 &amp; 팀', '', '<hp:t>예전 값</hp:t>')],
    ]) {
        if (!xml.includes(`<hp:t>${mark}</hp:t>`)) throw new Error(`${mark}를 찾지 못함`);
        xml = xml.replace(`<hp:t>${mark}</hp:t>`, inner);
    }
    zip.file('Contents/section0.xml', xml);
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    return { file, plain: source };
}

(async () => {
    const server = http.createServer((request, response) => {
        const target = path.join(ROOT, decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/\/$/, '/index.html'));
        if (!target.startsWith(ROOT) || !fs.existsSync(target)) return void response.writeHead(404).end();
        response.setHeader('Content-Type', TYPES[path.extname(target)] || 'application/octet-stream');
        response.end(fs.readFileSync(target));
    });
    const port = await listenOnSafePort(server);
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-form-'));
    const browser = await chromium.launch();
    try {
        const { file } = await buildForm(temp);
        const open = async viewport => {
            const context = await browser.newContext({ viewport, acceptDownloads: true });
            await context.addInitScript(() => { try { localStorage.setItem('tohwpx_analytics_consent', 'denied'); } catch { /* 격리된 프레임 */ } });
            const page = await context.newPage();
            page.errors = [];
            page.outside = [];
            page.on('pageerror', error => page.errors.push(error.message));
            page.on('request', request => { if (request.method() !== 'GET') page.outside.push(request.url()); });
            await page.goto(`http://127.0.0.1:${port}/`);
            await page.waitForFunction(() => window.__appReady);
            if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', `-start${viewport.width}.png`) });
            await page.locator('#start-form').click();
            await page.locator('#form-pick').waitFor();
            return page;
        };
        const status = page => page.locator('#form-status').innerText();
        const page = await open({ width: 1280, height: 900 });
        await page.setInputFiles('#form-file', { name: 'a.hwp', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
        await page.locator('#form-status.is-error').waitFor();
        assert((await status(page)).includes('HWPX로 저장'), 'HWP를 넣으면 할 일을 알림');

        await page.setInputFiles('#form-file', file);
        await page.locator('#form-run').waitFor();
        const labels = await page.locator('.form-field label').allInnerTexts();
        assert(labels.length === 2 && labels[0].startsWith('이름') && labels[0].includes('2곳') && labels[1] === '부서 & 팀', `누름틀마다 칸 하나, 같은 이름은 묶음 ${JSON.stringify(labels)}`);
        assert((await page.locator('#form-locked').innerText()).includes('첨부표'), '채울 수 없는 누름틀을 알림');
        assert(await page.getByLabel('부서 & 팀').inputValue() === '예전 값', '양식에 있던 글을 보여 줌');
        assert(await page.locator('#form-run').isDisabled(), '바꾼 것이 없으면 만들 수 없음');

        const save = async name => {
            await page.locator('#form-run').click();
            const wait = page.waitForEvent('download');
            await page.locator('#form-download').click();
            const download = await wait;
            const target = path.join(temp, name);
            await download.saveAs(target);
            return { target, name: download.suggestedFilename() };
        };
        await page.getByLabel(/^이름/).fill('홍길동 <대리>\n둘째 줄');
        const web = await save('web.hwpx');
        assert(web.name === '신청 양식_작성.hwpx', '내려받는 이름');
        assert(await page.locator('#form-result .compare-warning').count() === 0, '문제가 없으면 경고도 없음');
        fs.writeFileSync(path.join(temp, 'values.json'), JSON.stringify({ 이름: '홍길동 <대리>\n둘째 줄' }));
        execFileSync(process.execPath, [CLI, file, '--fill', path.join(temp, 'values.json'), '-o', path.join(temp, 'cli.hwpx')], { stdio: 'pipe' });
        const xml = await section(web.target);
        assert(xml === await section(path.join(temp, 'cli.hwpx')) && xml.includes('홍길동 &lt;대리&gt;') && xml.includes('예전 값'), '웹과 명령줄의 결과가 같음');
        if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });

        await page.getByLabel('부서 & 팀').fill('');
        assert(await page.locator('#form-result').isHidden(), '글을 고치면 옛 결과를 치움');
        await page.locator('#form-run').click();
        await page.locator('#form-result .compare-warning').waitFor();
        assert((await page.locator('#form-result .compare-warning').innerText()).includes('부서 & 팀'), '비워 둔 칸을 알림');

        // ── 명단으로 여러 장 ──
        const grab = async selector => {
            const wait = page.waitForEvent('download');
            await page.locator(selector).click();
            const download = await wait;
            const target = path.join(temp, `받음-${download.suggestedFilename()}`);
            await download.saveAs(target);
            return { target, name: download.suggestedFilename() };
        };
        const sample = await grab('#form-roster-sample');
        assert(sample.name === '신청 양식_명단.csv' && fs.readFileSync(sample.target, 'utf8') === '\uFEFF이름,부서 & 팀\r\n', `빈 명단에 칸 이름이 들어감 ${sample.name} ${JSON.stringify(fs.readFileSync(sample.target, 'utf8'))}`);

        const rosterStatus = page.locator('#form-roster-status');
        const csv = (name, text) => page.setInputFiles('#form-roster-file', { name, mimeType: 'text/csv', buffer: Buffer.from(text) });
        await csv('a.csv', '성함,소속\n가,나\n');
        await page.locator('#form-roster-status.is-error').waitFor();
        assert((await rosterStatus.innerText()).includes('이름, 부서 & 팀'), '열 이름이 다르면 적어야 할 이름을 알림');
        await csv('b.csv', '이름\n');
        await page.waitForFunction(() => document.getElementById('form-roster-status').textContent.includes('채울 줄이 없습니다'));
        await csv('c.csv', `이름\n${'가\n'.repeat(501)}`);
        await page.waitForFunction(() => document.getElementById('form-roster-status').textContent.includes('500장까지'));
        assert(await page.locator('#form-run').innerText() === '채운 양식 만들기' && await page.getByLabel(/^이름/).isEnabled(), '쓸 수 없는 명단은 화면을 바꾸지 않음');

        await page.getByLabel('부서 & 팀').fill('손으로 적은 글');
        await page.setInputFiles('#form-roster-file', buildRoster(temp));
        await page.getByRole('button', { name: '3장 만들기' }).waitFor();
        const notes = await page.locator('#form-roster-notes').innerText();
        assert((await rosterStatus.innerText()).includes("'참가자' 시트에서 3줄") && notes.includes('쓰지 않는 열: 번호, 비고') && notes.includes('빈칸 1개'), '제목 줄과 다른 시트를 지나 명단을 찾음');
        assert(await page.getByLabel(/^이름/).inputValue() === '홍길동 <대리>' && await page.getByLabel(/^이름/).isDisabled(), '첫 줄을 미리 보여 줌');
        if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-roster.png'), fullPage: true });
        await page.locator('#form-run').click();
        await page.locator('#form-download').waitFor();
        const many = await grab('#form-download');
        const box = await JSZip.loadAsync(fs.readFileSync(many.target));
        const names = Object.keys(box.files);
        assert(many.name === '신청 양식_3장.zip' && names.join() === '01_홍길동 대리.hwpx,02_김철수.hwpx,03.hwpx', `한 줄에 한 장, 이름을 붙인 파일 ${names.join()}`);
        const copies = [];
        for (const name of names) {
            const target = path.join(temp, name);
            fs.writeFileSync(target, await box.file(name).async('nodebuffer'));
            copies.push(await section(target));
        }
        assert(copies[0].includes('홍길동 &lt;대리&gt;') && copies[1].includes('김/철수') && copies[1].includes('<hp:t>기획</hp:t>') && copies[2].includes('<hp:t>총무</hp:t>') && !copies[2].includes('김/철수'), '장마다 자기 줄의 글, 묶은 부서 칸은 아래 줄에도');
        fs.writeFileSync(path.join(temp, 'row.json'), JSON.stringify({ 이름: '김/철수', '부서 & 팀': '기획' }));
        execFileSync(process.execPath, [CLI, file, '--fill', path.join(temp, 'row.json'), '-o', path.join(temp, 'row.hwpx')], { stdio: 'pipe' });
        assert(copies[1] === await section(path.join(temp, 'row.hwpx')), '명단으로 만든 장도 명령줄 결과와 같음');

        await page.locator('#form-roster-name').selectOption({ label: '번호' });
        assert(await page.locator('#form-result').isHidden(), '파일 이름 열을 바꾸면 옛 결과를 치움');
        // ── 한 문서로 잇기 ──
        await page.locator('#form-roster-bundle').selectOption('single');
        assert(await page.locator('#form-roster-naming').isHidden(), '한 문서로 받을 때는 파일 이름 열을 묻지 않음');
        await page.locator('#form-run').click();
        await page.locator('#form-download').waitFor();
        assert(await page.locator('#form-result .compare-warning').count() === 0, '이어 붙인 문서에 새 구조 문제 없음');
        const one = await grab('#form-download');
        const whole = await JSZip.loadAsync(fs.readFileSync(one.target));
        const parts = await Promise.all([0, 1, 2].map(index => whole.file(`Contents/section${index}.xml`).async('string')));
        const words = xml => [...xml.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(match => match[1]).join('|');
        assert(one.name === '신청 양식_3장.hwpx' && !whole.file('Contents/section3.xml') && parts.every((xml, index) => words(xml) === words(copies[index])), '구역마다 한 장, 글은 ZIP으로 받은 것과 같음');
        const hpf = await whole.file('Contents/content.hpf').async('string');
        const rdf = await whole.file('META-INF/container.rdf').async('string');
        const head = await whole.file('Contents/header.xml').async('string');
        assert([0, 1, 2].every(index => hpf.includes(`href="Contents/section${index}.xml"`) && hpf.includes(`idref="section${index}"`) && rdf.includes(`rdf:about="Contents/section${index}.xml"`)) && head.includes('secCnt="3"'), '늘어난 구역이 목록에 모두 적힘');
        const begins = parts.flatMap(xml => [...xml.matchAll(/<hp:fieldBegin id="(\d+)"/g)].map(match => match[1]));
        const ends = parts.flatMap(xml => [...xml.matchAll(/beginIDRef="(\d+)"/g)].map(match => match[1]));
        assert(begins.length === 12 && new Set(begins).size === 12 && begins.join() === ends.join(), '누름틀 번호가 장마다 다르고 시작과 끝이 맞음');
        assert(parts.every(xml => /<hp:startNum [^>]*page="1"/.test(xml)), '장마다 쪽 번호를 1부터 셈');
        await page.locator('#form-roster-bundle').selectOption('files');
        await page.locator('#form-roster-clear').click();
        assert(await page.getByLabel('부서 & 팀').inputValue() === '손으로 적은 글' && await page.locator('#form-run').innerText() === '채운 양식 만들기', '명단을 빼면 적어 둔 글이 돌아옴');

        await csv('d.csv', '이름,이름\n1.23E+12,나\n');
        await page.getByRole('button', { name: '1장 만들기' }).waitFor();
        const warned = await page.locator('#form-roster-notes').innerText();
        assert(warned.includes('1.23E+12') && warned.includes('첫 열만') && warned.includes('명단에 없는 칸: 부서 & 팀'), '줄어든 숫자와 겹친 열을 알림');
        await page.locator('#form-run').click();
        await page.locator('#form-download').waitFor();
        const shared = await JSZip.loadAsync(fs.readFileSync((await grab('#form-download')).target));
        fs.writeFileSync(path.join(temp, 'shared.hwpx'), await shared.file(Object.keys(shared.files)[0]).async('nodebuffer'));
        assert((await section(path.join(temp, 'shared.hwpx'))).includes('손으로 적은 글'), '명단에 없는 칸은 적은 글이 들어감');

        const plain = path.join(temp, 'plain.hwpx');
        execFileSync(process.execPath, [CLI, path.join(temp, 'source.md'), '-o', plain], { stdio: 'pipe' });
        await page.setInputFiles('#form-file', plain);
        await page.waitForFunction(() => document.getElementById('form-status').textContent.includes('누름틀이 없습니다'));
        assert(await page.locator('#form-run').isHidden() && await page.locator('.form-field').first().isHidden(), '누름틀이 없는 문서는 이유를 알림');

        await page.setInputFiles('#form-file', file);
        await page.locator('#form-run').waitFor();
        await page.locator('#reset-btn').click();
        assert(await page.locator('.form-field').count() === 0 && await page.locator('#form-roster-status').textContent() === '' && await page.locator('#form-name').textContent() === '', '초기화하면 양식과 적은 글도 지움');
        assert(!page.errors.length && !page.outside.length, `화면 오류와 바깥 전송 없음 ${page.errors.concat(page.outside).join(' / ')}`);

        const phone = await open({ width: 390, height: 844 });
        await phone.setInputFiles('#form-file', file);
        await phone.locator('#form-run').waitFor();
        await phone.getByLabel(/^이름/).fill('홍길동');
        await phone.setInputFiles('#form-roster-file', buildRoster(temp));
        await phone.getByRole('button', { name: '3장 만들기' }).waitFor();
        await phone.locator('#form-run').click();
        await phone.locator('#form-download').waitFor();
        assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '휴대폰 폭에서 가로로 넘치지 않음');
        const axe = await new (require('@axe-core/playwright').default)({ page: phone }).include('#workspace-form').analyze();
        assert(!axe.violations.length, `접근성 위반 없음 ${axe.violations.map(v => v.id).join(', ')}`);
        if (process.env.SHOT) await phone.screenshot({ path: process.env.SHOT.replace('.png', '-m.png'), fullPage: true });
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch(error => { console.error('FAIL ', error.message); process.exitCode = 1; });
