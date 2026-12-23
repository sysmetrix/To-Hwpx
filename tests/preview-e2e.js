'use strict';

/**
 * [미리보기·설정 게이트] 변환 전에 본 것이 믿을 만한가.
 *
 * 쪽수는 기기 폭과 무관해야 하고, 긴 표·목록·코드는 잘리지 않고 다음 쪽으로 넘어가야 한다.
 * 빠른 설정(일반·보고서·공문)과 단계 이동 뒤 포커스도 함께 본다.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { listenOnSafePort } = require('./listen');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
let failed = 0;
function check(ok, name, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failed++;
}

const rows = Array.from({ length: 120 }, (_, i) => `| 행${i + 1}번 | 내용 ${i + 1} |`).join('\n');
const items = Array.from({ length: 80 }, (_, i) => `- 목록${i + 1}번`).join('\n');
const code = Array.from({ length: 90 }, (_, i) => `code_line_${i + 1}`).join('\n');
const tall = Array.from({ length: 90 }, (_, i) => `칸줄${i + 1}`).join('<br>');
const MD = `# 긴 문서\n\n앞 문단\n\n| 구분 | 내용 |\n|---|---|\n${rows}\n\n${items}\n\n\`\`\`\n${code}\n\`\`\`\n\n| 긴 칸 |\n|---|\n| ${tall} |\n\n문서끝표식\n`;

async function openPreview(page, name = 'long.md', body = MD) {
  await page.setInputFiles('#file-input', { name, mimeType: 'text/markdown', buffer: Buffer.from(body) });
  await page.locator('#preview-before-btn').waitFor({ state: 'visible' });
  await page.locator('#preview-before-btn').click();
  await page.locator('#preview-ir .ir-page').first().waitFor({ state: 'visible' });
  return page.locator('#preview-ir').evaluate(host => {
    const pages = [...host.querySelectorAll('.ir-page')];
    return {
      count: pages.length,
      clipped: pages.filter(p => p.scrollHeight > p.clientHeight + 1).length,
      wide: pages[0].getBoundingClientRect().right > host.getBoundingClientRect().right + 1,
      ratio: pages[0].getBoundingClientRect().height / pages[0].getBoundingClientRect().width,
      text: host.textContent,
      headers: [...host.querySelectorAll('th')].filter(th => th.textContent === '구분').length,
      label: document.getElementById('preview-pagecount').textContent,
    };
  });
}

(async () => {
  const server = http.createServer((request, response) => {
    const relative = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/^\/+/, '') || 'index.html';
    const target = path.resolve(ROOT, relative);
    if (!target.startsWith(ROOT + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) { response.writeHead(404).end(); return; }
    response.setHeader('Content-Type', TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream');
    response.end(fs.readFileSync(target));
  });
  const port = await listenOnSafePort(server);
  const browser = await chromium.launch();
  const open = async (width, height) => {
    const context = await browser.newContext({ viewport: { width, height } });
    await context.addInitScript(() => {
      if (window.top !== window) return;
      localStorage.setItem('tohwpx_analytics_consent', 'denied');
      localStorage.setItem('tohwpx_autoDownload', 'false');
    });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__appReady);
    await page.evaluate(() => document.fonts.ready);
    return page;
  };
  try {
    const [desktop, mobile] = await Promise.all([open(1440, 900), open(390, 844)]);
    const [wide, narrow] = await Promise.all([openPreview(desktop), openPreview(mobile)]);
    if (process.env.PREVIEW_SHOT) await Promise.all([desktop.screenshot({ path: `${process.env.PREVIEW_SHOT}-1440.png` }), mobile.screenshot({ path: `${process.env.PREVIEW_SHOT}-390.png` })]);
    check(wide.count > 5 && wide.count === narrow.count, '컴퓨터와 휴대폰의 쪽수가 같음', `${wide.count} / ${narrow.count}`);
    check(!wide.clipped && !narrow.clipped, '잘린 쪽이 없음', `${wide.clipped} / ${narrow.clipped}`);
    check(!narrow.wide && Math.abs(narrow.ratio - 297 / 210) < 0.02, '휴대폰에서 종이 비율을 지키며 폭에 맞음', JSON.stringify([narrow.wide, narrow.ratio]));
    const missing = [];
    for (let i = 1; i <= 120; i++) if (!wide.text.includes(`행${i}번`)) missing.push(`행${i}`);
    for (let i = 1; i <= 80; i++) if (!wide.text.includes(`목록${i}번`)) missing.push(`목록${i}`);
    for (let i = 1; i <= 90; i++) if (!wide.text.includes(`code_line_${i}`) || !wide.text.includes(`칸줄${i}`)) missing.push(`줄${i}`);
    check(missing.length === 0 && wide.text.includes('문서끝표식'), '긴 표·목록·코드·칸이 모두 보임', missing.slice(0, 5).join(', '));
    check(wide.headers >= 3, '표가 넘어간 쪽마다 머리행 반복', String(wide.headers));
    check(/쪽$/.test(wide.label), '쪽수 표시', wide.label);

    await desktop.keyboard.press('Escape');
    await desktop.locator('[data-style-preset="official"]').click();
    let s = await desktop.evaluate(() => ({ gov: localStorage.getItem('tohwpx_govDocIndent'), size: document.getElementById('font-size').value,
      on: document.querySelector('[data-style-preset="official"]').getAttribute('aria-pressed') }));
    check(s.gov === 'true' && s.on === 'true', '공문 빠른 설정 적용', JSON.stringify(s));
    await desktop.locator('[data-style-preset="report"]').click();
    s = await desktop.evaluate(() => ({ size: document.getElementById('font-size').value, page: document.getElementById('page-number').value, gov: localStorage.getItem('tohwpx_govDocIndent') }));
    check(s.size === '14' && s.page === 'center' && s.gov === 'false', '보고서 빠른 설정 적용', JSON.stringify(s));
    await desktop.locator('#font-size').selectOption('11');
    check(await desktop.locator('[data-style-preset].is-active').count() === 0, '개별 설정을 바꾸면 빠른 설정 표시가 풀림');
    await desktop.locator('[data-style-preset="official"]').click();
    await desktop.locator('#reset-btn').click();
    check(await desktop.evaluate(() => localStorage.getItem('tohwpx_govDocIndent')) === null
      && await desktop.locator('[data-style-preset="general"]').getAttribute('aria-pressed') === 'true', '초기화가 공문서 들여쓰기까지 되돌림');

    const started = Date.now();
    await openPreview(desktop, 'huge.csv', `번호,내용\n${Array.from({ length: 3000 }, (_, i) => `${i},값 ${i}`).join('\n')}`);
    const seconds = (Date.now() - started) / 1000;
    check(seconds < 10, '3,000행 표 미리보기가 10초 안에 열림', `${seconds}초`);
    console.log(`      3,000행 표 미리보기 ${seconds.toFixed(1)}초`);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(failed ? `PREVIEW GATE: FAIL (${failed})` : 'PREVIEW GATE: PASS');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error('실행 실패:', error); process.exit(1); });
