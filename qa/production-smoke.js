'use strict';

const fs = require('fs');
const crypto = require('crypto');

const primary = process.argv[2] || 'https://to-hwpx.vercel.app/';
const mirror = process.argv[3] || 'https://sysmetrix.github.io/To-Hwpx/';
const expectedVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const legacyVersion = JSON.parse(fs.readFileSync('release.json', 'utf8')).previous.version;
const vendorIntegrity = JSON.parse(fs.readFileSync('qa/vendor-integrity.json', 'utf8'));
const vendorDirectoryProbes = Object.freeze({
    'js/vendor/pdfjs-6.3.289/cmaps/': Object.freeze([
        'Adobe-Korea1-UCS2.bcmap',
        'UniKS-UCS2-H.bcmap',
        'UniKS-UCS2-V.bcmap'
    ])
});

async function get(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try { return await fetch(url, { signal: controller.signal, redirect: 'follow' }); }
    finally { clearTimeout(timer); }
}

async function checkSite(base, { headers = false, legacyNoticeRedirect = false } = {}) {
    const response = await get(base);
    if (!response.ok) throw new Error(`${base} HTTP ${response.status}`);
    const html = await response.text();
    if (!html.includes(`v${expectedVersion}`)) throw new Error(`${base} 운영 버전이 v${expectedVersion}이 아님`);
    if (!html.includes(`/legacy/v${legacyVersion}/`)) throw new Error(`${base} 직전 버전 링크 누락`);
    if (headers) {
        for (const key of ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'permissions-policy']) {
            if (!response.headers.get(key)) throw new Error(`${base} 보안 헤더 누락: ${key}`);
        }
    }
    for (const path of [
        'privacy.html', 'terms.html', 'notices.html', 'sw.js', 'fonts/InterVariable.woff2',
        'js/core/runtime.js', 'js/docx-audit.js', 'js/gov-doc.js', 'js/xlsx-worker.js',
        'js/workspace.js', 'js/workspace-history.js', 'samples/sample.md', 'icons/logo-mark.svg',
        'icons/favicon.ico', 'icons/favicon-32.png', 'icons/apple-touch-icon.png',
        'icons/app-icon-maskable-512.png', 'icons/brand/csv.svg', 'icons/brand/json.svg',
    ]) {
        const asset = await get(new URL(path, base));
        if (!asset.ok) throw new Error(`${base}${path} HTTP ${asset.status}`);
    }
    if (legacyNoticeRedirect) {
        const legacy = await get(new URL('THIRD_PARTY_NOTICES.md', base));
        if (!legacy.ok || !legacy.url.endsWith('/notices.html')) {
            throw new Error(`${base} 기존 고지 URL이 notices.html로 이동하지 않음`);
        }
    }
}

async function checkLegacy(base) {
    const legacyBase = new URL(`legacy/v${legacyVersion}/`, base);
    const response = await get(legacyBase);
    if (!response.ok) throw new Error(`${legacyBase} HTTP ${response.status}`);
    const html = await response.text();
    if (!html.includes(`v${legacyVersion}`) || html.includes(`v${expectedVersion}`)) {
        throw new Error(`${legacyBase} 고정 버전이 v${legacyVersion}이 아님`);
    }
    const sw = await get(new URL('sw.js', legacyBase));
    const source = await sw.text();
    if (!sw.ok || !source.includes(`to-hwpx-legacy-v${legacyVersion}`)) {
        throw new Error(`${legacyBase} 서비스워커 캐시가 격리되지 않음`);
    }
}

async function checkVendor(base) {
    for (const [file, expected] of Object.entries(vendorIntegrity)) {
        if (file.endsWith('/')) {
            const probes = vendorDirectoryProbes[file];
            if (!probes?.length) throw new Error(`${file} 운영 점검 파일이 정의되지 않음`);
            for (const probe of probes) {
                const response = await get(new URL(`${file}${probe}`, base));
                if (!response.ok) throw new Error(`${file}${probe} HTTP ${response.status}`);
                if (!(await response.arrayBuffer()).byteLength) {
                    throw new Error(`${file}${probe} 운영 파일이 비어 있음`);
                }
            }
            continue;
        }
        const response = await get(new URL(file, base));
        if (!response.ok) throw new Error(`${file} HTTP ${response.status}`);
        const actual = crypto.createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
        if (actual !== expected) throw new Error(`${file} 운영 해시 불일치`);
    }
}

(async () => {
    await checkSite(primary, { headers: true, legacyNoticeRedirect: true });
    await checkVendor(primary);
    await checkSite(mirror);
    await checkVendor(mirror);
    await checkLegacy(mirror);
    console.log(`PRODUCTION SMOKE: PASS v${expectedVersion} primary+mirror`);
})().catch(error => {
    console.error(`PRODUCTION SMOKE: FAIL — ${error.message}`);
    process.exitCode = 1;
});
