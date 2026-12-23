'use strict';

const fs = require('fs');
const http = require('http');
const { listenOnSafePort } = require('./listen');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.md': 'text/markdown; charset=utf-8', '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = path.resolve(ROOT, relative);
      if (!target.startsWith(ROOT + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        response.writeHead(404).end('not found'); return;
      }
      response.setHeader('Content-Type', types[path.extname(target).toLowerCase()] || 'application/octet-stream');
      response.end(fs.readFileSync(target));
    });
    listenOnSafePort(server).then(port => resolve({ server, url: `http://127.0.0.1:${port}/` }));
  });
}

(async () => {
  const { server, url } = await startServer();
  const browser = await chromium.launch();
  try {
    for (const [width, height] of [[1280, 900], [1147, 807], [1024, 768], [768, 900], [390, 844]]) {
      const context = await browser.newContext({ viewport: { width, height } });
      await context.addInitScript(() => {
        localStorage.setItem('tohwpx_analytics_consent', 'denied');
        localStorage.setItem('tohwpx_autoDownload', 'false');
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.__appReady);
      if (await page.locator('body').getAttribute('data-workspace-route') !== 'start') throw new Error(`${width}: start route missing`);
      const actions = await page.locator('.start-secondary-actions').boundingBox();
      if (!actions || actions.x < -1 || actions.x + actions.width > width + 1) throw new Error(`${width}: start actions clipped`);
      const heroCopy = await page.locator('.hero-copy').boundingBox();
      const heroAction = await page.locator('.hero-action-area').boundingBox();
      const header = await page.locator('.site-header').boundingBox();
      if (!heroCopy || !heroAction) throw new Error(`${width}: benchmark hero regions missing`);
      if (width >= 1024 && !(heroCopy.x < heroAction.x && Math.abs(heroCopy.y - heroAction.y) < 180)) {
        throw new Error(`${width}: desktop benchmark hero is not a two-column workspace`);
      }
      if (width >= 1024 && (!header || heroAction.y - (header.y + header.height) > 64)) {
        throw new Error(`${width}x${height}: excessive whitespace between header and primary workspace`);
      }
      if (width >= 1024 && heroAction.y + heroAction.height > height - 24) {
        throw new Error(`${width}x${height}: primary workspace is pushed below the first viewport`);
      }
      if (width <= 768 && !(heroCopy.y < heroAction.y && heroAction.x >= -1 && heroAction.x + heroAction.width <= width + 1)) {
        throw new Error(`${width}: mobile benchmark hero is not stacked or is clipped`);
      }
      const logoReady = await page.locator('.site-logo-mark').evaluate(image => image.complete && image.naturalWidth > 0);
      if (!logoReady) throw new Error(`${width}: benchmark logo did not load`);
      const footer = await page.locator('.site-footer').boundingBox();
      if (!footer || (width >= 1024 && footer.height > 190)) throw new Error(`${width}: compact footer is too tall`);
      if (await page.locator('#main-nav #open-env-guide').count()) throw new Error(`${width}: support environment still occupies header navigation`);
      if (width === 1280 || width === 1147 || width === 390) {
        await page.screenshot({ path: path.join(os.tmpdir(), `to-hwpx-workspace-${width}x${height}.png`), fullPage: true });
      }
      const blockingErrors = errors.filter(message => !message.includes("document is sandboxed and lacks the 'allow-same-origin' flag"));
      if (blockingErrors.length) throw new Error(`${width}: ${blockingErrors.join(' | ')}`);
      await context.close();
    }

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(() => {
      localStorage.setItem('tohwpx_analytics_consent', 'denied');
      localStorage.setItem('tohwpx_autoDownload', 'false');
    });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__appReady);
    await page.locator('[data-workspace-route="guide"]').first().click();
    await page.waitForFunction(() => location.hash === '#/guide');
    // 주소가 먼저 바뀌고 패널은 그다음 프레임에 열린다. 한 번만 보면 느린 CI에서 실패한다.
    await page.locator('#panel-dev-story').waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => { throw new Error('guide did not open with development background'); });
    await page.locator('.site-logo').click();
    await page.waitForFunction(() => location.hash === '#/start');
    await page.setInputFiles('#file-input', path.join(__dirname, 'fixtures', 'sample.md'));
    await page.waitForFunction(() => location.hash === '#/prepare');
    await page.locator('.prepare-continue').click();
    await page.waitForFunction(() => location.hash === '#/settings');
    await page.locator('#convert-btn').click();
    await page.locator('.result-card').waitFor({ state: 'visible', timeout: 30000 });
    await page.waitForFunction(() => location.hash === '#/result');
    const stored = await page.evaluate(async () => {
      const request = indexedDB.open('tohwpx-workspace');
      const db = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      const tx = db.transaction('runs', 'readonly');
      const allRequest = tx.objectStore('runs').getAll();
      const runs = await new Promise((resolve, reject) => { allRequest.onsuccess = () => resolve(allRequest.result); allRequest.onerror = () => reject(allRequest.error); });
      db.close();
      return runs;
    });
    if (stored.length !== 1) throw new Error('recent run was not stored');
    const serialized = JSON.stringify(stored[0]).toLowerCase();
    for (const forbidden of ['"bytes"', '"text"', '"ir"', '"blob"', 'blob:', '"url"', '"source"']) {
      if (serialized.includes(forbidden)) throw new Error(`history contains forbidden field/value: ${forbidden}`);
    }
    await page.locator('.site-logo').click();
    await page.locator('#start-history').click();
    await page.locator('#history-list article').waitFor();
    if ((await page.locator('.history-new-button').textContent()).trim() !== '＋새 문서 변환') throw new Error('history primary new-document action missing');
    if ((await page.locator('#history-list article button').textContent()).trim() !== '설정 재사용') throw new Error('history reuse action is unclear');
    await page.screenshot({ path: path.join(os.tmpdir(), 'to-hwpx-history-1280x900.png'), fullPage: true });
    await page.locator('#history-list article button').click();
    await page.waitForFunction(() => location.hash === '#/start');
    if (await page.locator('#recent-start').count()) throw new Error('recent history is appended below the main hero');
    await context.close();
    console.log('PASS WORKSPACE routes · benchmark responsive brand · guide intro · metadata-only history');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  console.error(error.stack || error.message);
  process.exit(1);
});
