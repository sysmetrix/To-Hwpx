'use strict';
// 스캔 PDF 글자 인식: 고르기 전에는 거절, 고르면 변환, 자신 없는 낱말 표시, 외부 요청 없음을 본다.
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
const TITLES = ['문서 관리 규정', '열람 신청 안내'];
const LINES = ['제1조(목적) 이 규정은 문서 관리에 필요한 사항을 정한다.', '제2조(보존) 문서의 보존기간은 2026년부터 5년으로 한다.', '신청 금액은 1,250,000원이며 담당 부서의 확인을 받아야 한다.', '문의: 전략경영실 (02-1234-5678), sample@example.com'];

const shotDir = process.env.OCR_SHOTS || '';   // 화면을 눈으로 볼 때만
const assert = (ok, message) => { if (!ok) throw new Error(message); console.log(`PASS  ${message}`); };
const distance = (a, b) => {
    let row = [...Array(b.length + 1).keys()];
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] !== b[j - 1]));
        row = next;
    }
    return row[b.length];
};

(async () => {
    const server = http.createServer((request, response) => {
        const target = path.join(ROOT, decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/\/$/, '/index.html'));
        if (!target.startsWith(ROOT) || !fs.existsSync(target)) return void response.writeHead(404).end();
        response.setHeader('Content-Type', TYPES[path.extname(target)] || 'application/octet-stream');
        response.setHeader('Content-Security-Policy', CSP);   // 운영과 같은 제한에서 엔진이 떠야 한다
        response.end(fs.readFileSync(target));
    });
    const port = await listenOnSafePort(server);
    const browser = await chromium.launch();
    try {
        // 두 쪽짜리 스캔본: 살짝 기울고 흐린 종이를 JPEG으로 찍어 PDF에 넣는다.
        const paper = await browser.newPage({ viewport: { width: 794, height: 1123 }, deviceScaleFactor: 2 });
        const shots = [];
        for (const [font, title] of [['Batang, serif', TITLES[0]], ['Malgun Gothic, sans-serif', TITLES[1]]]) {
            await paper.setContent(`<style>body{margin:70px;font:15px/1.9 ${font};filter:blur(.4px);transform:rotate(.4deg);background:#f7f6f2}h1{font-size:28px;text-align:center}</style><h1>${title}</h1>${LINES.map(line => `<p>${line}</p>`).join('')}`);
            shots.push((await paper.screenshot({ type: 'jpeg', quality: 80 })).toString('base64'));
        }
        await paper.setContent(`<style>@page{size:A4;margin:0}body{margin:0}img{display:block;width:210mm;height:296.5mm}</style>${shots.map(shot => `<img src="data:image/jpeg;base64,${shot}">`).join('')}`);
        const scan = await paper.pdf({ preferCSSPageSize: true, printBackground: true });

        const run = async (name, buffer) => {
            const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
            await context.addInitScript(() => { try { localStorage.setItem('tohwpx_analytics_consent', 'denied'); } catch { /* 격리된 프레임 */ } });
            const page = await context.newPage();
            const outside = [];
            const engine = [];
            page.on('request', request => {
                const url = new URL(request.url());
                if (/^https?:$/.test(url.protocol) && url.port !== String(port)) outside.push(url.href);
                if (url.pathname.includes('/tesseract-')) engine.push(url.pathname);
            });
            await page.goto(`http://127.0.0.1:${port}/`);
            await page.waitForFunction(() => window.__appReady);
            await page.setInputFiles('#file-input', { name, mimeType: 'application/pdf', buffer });
            await page.locator('#convert-btn').click();
            await page.locator('#ocr-run').waitFor({ timeout: 30000 });
            if (shotDir) { await page.waitForTimeout(1200); await page.locator('.result-card').screenshot({ path: path.join(shotDir, `offer-${name}.png`) }); }
            assert(engine.length === 0, `${name}: 고르기 전에는 거절하고 엔진을 받지 않음`);
            const download = page.waitForEvent('download', { timeout: 90000 });
            const started = Date.now();
            await page.locator('#ocr-run').click();
            const failed = page.locator('.result-card--error:not(:has(#ocr-run))').waitFor({ timeout: 90000 }).then(async () => { throw new Error(await page.locator('.result-card').innerText()); });
            const file = await Promise.race([download, failed]);
            failed.catch(() => {});
            const zip = await JSZip.loadAsync(fs.readFileSync(await file.path()));
            const xml = await zip.file('Contents/section0.xml').async('string');
            const header = await zip.file('Contents/header.xml').async('string');
            const text = [...xml.matchAll(/<hp:p\b[\s\S]*?<\/hp:p>/g)].map(([p]) => [...p.matchAll(/<hp:t>([^<]*)<\/hp:t>/g)].map(m => m[1]).join('')).join('\n');
            const card = await page.locator('.result-card').innerText();
            const ir = await page.evaluate(() => window.__tohwpxDebug.lastRender.ir);
            console.log(`      ${name}: ${((Date.now() - started) / 1000).toFixed(1)}초, 낱말 ${ir.audit.ocr.words}개 중 표시 ${ir.audit.ocr.unsure}개`);
            if (shotDir) { await page.waitForTimeout(1200); await page.locator('.result-card').screenshot({ path: path.join(shotDir, `${name}.png`) }); await file.saveAs(path.join(shotDir, `${name}.hwpx`)); }
            await context.close();
            return { text, xml, header, card, ir, outside };
        };

        const [jpeg, fax] = await Promise.all([
            run('scan.pdf', scan),
            run('scan-fax.pdf', fs.readFileSync(path.join(__dirname, 'fixtures/scan-fax.pdf'))),
        ]);
        if (process.env.OCR_DEBUG) console.log(jpeg.text, JSON.stringify(jpeg.ir.blocks, null, 1), jpeg.ir.audit, fax.text);
        const flat = value => value.replace(/\s+/g, ' ').trim();
        const truth = flat([TITLES[0], ...LINES, TITLES[1], ...LINES].join(' '));
        const error = distance(flat(jpeg.text), truth) / truth.length;
        assert(error < 0.08, `띄어쓰기까지 센 오류율 ${(error * 100).toFixed(1)}% (상한 8%)`);
        assert(jpeg.ir.audit.ocr.pages === 2 && /제1조\(목적\)/.test(jpeg.text), '두 쪽 모두 인식');
        assert(jpeg.ir.title.replace(/\s/g, '') === '문서관리규정' && jpeg.ir.blocks.filter(b => b.type === 'heading').length <= 2, '큰 글씨만 제목이 됨');
        assert(!jpeg.ir.blocks.some(b => b.type === 'image'), '쪽 그림을 본문에 겹쳐 넣지 않음');
        assert(/원본과 꼭 대조/.test(jpeg.card) && /붉은 글자/.test(jpeg.card), '결과 카드가 대조하라고 알림');
        assert(jpeg.ir.audit.ocr.unsure === 0 || /textColor="#C00000"/i.test(jpeg.header), '자신 없는 낱말이 붉은 글자로 남음');
        assert(/제2조\(보존\)/.test(fax.text) && /신청할 수 있다/.test(fax.text), '팩스 압축(CCITT) 스캔도 인식');
        assert(!jpeg.outside.length && !fax.outside.length, `외부 요청 없음 ${[...jpeg.outside, ...fax.outside].join(' ')}`);
        console.log('OCR E2E: PASS');
    } finally {
        await browser.close();
        server.close();
    }
})().catch(error => { console.error(`OCR E2E: FAIL — ${error.message}`); process.exit(1); });
