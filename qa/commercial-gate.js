'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const mustExist = file => {
    if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`필수 운영 파일 누락: ${file}`);
};
const assert = (condition, message) => { if (!condition) throw new Error(message); };

for (const file of [
    'LICENSE', 'THIRD_PARTY_NOTICES.md', 'privacy.html', 'terms.html', 'notices.html', 'legal.css',
    'vercel.json', '.vercelignore', 'robots.txt', 'sitemap.xml', '.well-known/security.txt',
    'fonts/OFL-1.1.txt', 'fonts/InterVariable.woff2', 'qa/release-qa.md', 'qa/manual-release-evidence-template.md',
    'OPERATIONS.md', '.github/workflows/production-smoke.yml',
    'ARCHITECTURE.md', 'ENGINEERING.md', 'DESIGN.md', 'js/docx-audit.js',
    'js/direct-input.js', 'tests/direct-input-test.mjs', 'qa/direct-input-visual.js',
    'icons/favicon-16.png', 'icons/favicon-32.png', 'icons/favicon-48.png', 'icons/favicon.ico',
    'icons/apple-touch-icon.png', 'icons/app-icon-maskable.svg', 'icons/app-icon-maskable-512.png',
    'icons/brand/csv.svg', 'icons/brand/json.svg',
    'qa/impact-graph.json', 'qa/impact-gate.js', 'qa/docx-fidelity-harness.js',
    'qa/hwp-export-pdf.ps1', 'qa/render-pdf-contact-sheets.py',
]) mustExist(file);

/**
 * 디렉터리 하나의 집계 해시.
 *
 * pdf.js CMap은 169개 파일이라 하나씩 적으면 목록이 파일 자체보다 커진다.
 * 이름과 내용 해시를 정렬해 이어 붙인 것을 다시 해시한다 — 파일이 하나라도
 * 바뀌거나 늘거나 줄면 값이 달라진다.
 */
function dirDigest(dir) {
    const abs = path.join(ROOT, dir);
    const lines = fs.readdirSync(abs).sort().map(name => {
        const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(abs, name))).digest('hex');
        return `${name}:${h}`;
    });
    return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

const integrity = JSON.parse(read('qa/vendor-integrity.json'));
for (const [file, expected] of Object.entries(integrity)) {
    // 끝이 '/'면 디렉터리 전체를 하나로 본다.
    if (file.endsWith('/')) {
        assert(fs.existsSync(path.join(ROOT, file)), `vendor 디렉터리 없음: ${file}`);
        assert(dirDigest(file) === expected, `vendor 무결성 불일치(디렉터리): ${file}`);
        continue;
    }
    mustExist(file);
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, file))).digest('hex');
    assert(actual === expected, `vendor 무결성 불일치: ${file}`);
}

const index = read('index.html');
const style = read('style.css');
assert(!/xlsx\/0\.18\.5|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|_vercel\/(insights|speed-insights)/.test(index),
    '외부/취약 런타임 의존이 index.html에 남아 있음');
assert(style.includes("font-family: 'Inter'") && style.includes("fonts/InterVariable.woff2")
    && style.includes('--font-latin') && style.includes('.hero-title-accent'),
    '영문 전용 Inter 웹폰트 적용 누락');
for (const file of ['js/vendor/jszip-3.10.1.min.js', 'js/vendor/marked-18.0.11.min.js']) {
    assert(index.includes(file), `고정 vendor 스크립트 미참조: ${file}`);
}
assert(!index.includes('js/vendor/xlsx-0.20.3.full.min.js'), 'XLSX 라이브러리가 메인 스레드에서 불필요하게 로드됨');
assert(index.includes('privacy.html') && index.includes('terms.html') && index.includes('notices.html'), '법적 문서 링크 누락');
assert(!/github\.com|bwyf\.or\.kr/.test(index.replace(/<!--[^]*?-->/g, ''))
    && !/github\.com|bwyf\.or\.kr/.test(read('privacy.html'))
    && !/github\.com|bwyf\.or\.kr/.test(read('terms.html')),
    '사용자 화면에 GitHub/BWYF 외부 링크가 남아 있음');

const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const changelog = JSON.parse(read('changelog.json'));
assert(lock.version === pkg.version && lock.packages[''].version === pkg.version
    && changelog.current === pkg.version && index.includes(`v${pkg.version}`)
    && read('sw.js').includes(`to-hwpx-v${pkg.version}`), '릴리스 버전 5종 불일치');

const worker = read('js/xlsx-worker.js');
assert(worker.includes('xlsx-0.20.3.full.min.js') && worker.includes('MAX_ROWS = 20000')
    && worker.includes('MAX_COLUMNS = 256') && worker.includes('MAX_CELLS = 2000000'),
    'XLSX 격리/처리 한도 누락');
const parsers = read('js/parsers.js');
assert(parsers.includes('XLSX 처리 시간 초과(15초)') && parsers.includes("maxMb: 20"),
    'XLSX 시간/용량 제한 누락');
assert(parsers.includes("./vendor/rhwp-core-0.8.4/rhwp.js") && !parsers.includes('cdn.jsdelivr.net'),
    'HWP5 엔진 자체 호스팅/버전 고정 누락');
assert(parsers.includes("from './docx-audit.js'") && parsers.includes('pageSetup') && parsers.includes('typography'),
    'DOCX 감사 또는 IR v2 원본 레이아웃 계약 누락');
assert(read('js/docx-audit.js').includes('auditAndNormalizeDocxXml')
    && read('qa/docx-fidelity-harness.js').includes('paragraph-retention'),
    'DOCX 감사/고충실도 하네스 누락');
assert(read('qa/gate.js').includes("ancestor.localName !== 'tbl'")
    && pkg.scripts['test:release'].includes('test:package'),
    '중첩 표 DOM 격자 검사 또는 로컬 릴리스 패키지 게이트 누락');

const analytics = read('js/posthog-init.js');
assert(analytics.includes("readConsent() !== 'granted'") && analytics.includes('disable_session_recording: true')
    && analytics.includes("persistence: 'memory'"), '분석 사전 동의 또는 최소수집 설정 누락');
assert(analytics.includes('before_send: minimizeEvent'), '분석 자동 속성 최소화 누락');
{
    // 실제 필터를 실행해, 자동 속성이 추가돼도 새 나가지 않는지 확인한다.
    const context = {
        window: {}, localStorage: { getItem: () => 'denied', setItem() {} },
        document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
        location: { origin: 'https://example.test', pathname: '/app/' },
    };
    require('vm').runInNewContext(analytics, context);
    const sent = context.window.ToHwpxAnalytics.minimizeEvent({
        event: '$pageview',
        properties: {
            token: 't', format: 'md', title: '비밀 문서', $current_url: 'https://example.test/app/?q=secret#/x',
            $raw_user_agent: 'UA', $timezone: 'Asia/Seoul', $referrer: 'https://in.example/', $browser: 'Chrome',
        },
        $set: { a: 1 }, $set_once: { $initial_current_url: 'https://example.test/?q=secret' },
    });
    const wire = JSON.stringify(sent);
    assert(!/secret|비밀|"UA"|Seoul|in\.example/.test(wire), `분석 전송에 불필요한 정보 포함: ${wire}`);
    assert(sent.properties.format === 'md' && sent.properties.$current_url === 'https://example.test/app/', '분석 필터가 필요한 속성까지 제거함');
}
const app = read('js/app.js');
assert(app.includes("loadFile(buf, 'document.hwpx')"), '외부 뷰어에 원본 파일명을 전달하면 안 됨');
assert(app.includes('const ANALYTICS_SCHEMA') && app.includes("window.ToHwpxAnalytics?.consent() !== 'granted'")
    && !app.includes('window.va?.'), '분석 이벤트 allowlist/동의 방어 또는 Vercel 분석 제거 누락');
const directInput = read('js/direct-input.js');
assert(directInput.includes("DRAFT_ENABLED_KEY") && directInput.includes('2 * 1024 * 1024')
    && directInput.includes('7 * 24 * 60 * 60 * 1000') && directInput.includes('10 * 1024 * 1024'),
    '직접 입력 초안 동의·보유기간·용량 또는 입력 상한 누락');
assert(index.includes('paste-format-recommendation') && index.includes('paste-draft-enabled')
    && !index.includes('직접 입력 <span class="svc-beta-badge">'),
    '직접 입력 정식 UI 또는 베타 제거 누락');
assert(read('privacy.html').includes('직접 입력 초안 자동복구') && read('privacy.html').includes('최대 7일'),
    '개인정보처리방침의 선택형 로컬 초안 고지 누락');
assert(read('sw.js').includes("'./js/direct-input.js'"), '직접 입력 모듈 오프라인 앱 셸 누락');

const vercel = JSON.parse(read('vercel.json'));
assert(vercel.redirects?.some(rule => rule.source === '/THIRD_PARTY_NOTICES.md' && rule.destination === '/notices.html'),
    '기존 오픈소스 고지 URL의 HTML 리다이렉트 누락');
const allHeaders = vercel.headers.flatMap(rule => rule.headers || []);
for (const key of ['Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy', 'Permissions-Policy', 'X-Frame-Options']) {
    assert(allHeaders.some(header => header.key === key), `Vercel 보안 헤더 누락: ${key}`);
}
assert(allHeaders.find(header => header.key === 'Content-Security-Policy')?.value.includes("frame-ancestors https://gw.bwyf.or.kr;"),
    '응답 CSP frame-ancestors는 재단 그룹웨어 한 곳만 허용해야 함');
const metaCsp = index.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
const headerCsp = allHeaders.find(header => header.key === 'Content-Security-Policy')?.value;
assert(metaCsp && headerCsp?.replace("frame-ancestors https://gw.bwyf.or.kr; ", '') === metaCsp,
    'meta CSP와 Vercel 응답 CSP가 불일치');

const vercelIgnore = read('.vercelignore');
assert(vercelIgnore.includes('fonts/KoPubWorldDotum-Medium.ttf') && vercelIgnore.includes('hwpx-public-doc'),
    '미검증 글꼴/개발 산출물 Vercel 배포 제외 누락');
assert(vercelIgnore.includes('THIRD_PARTY_NOTICES.md'), 'Markdown 고지 파일의 운영 직접 노출 제외 누락');
const workflow = read('.github/workflows/pages.yml');
assert(workflow.includes('npm run test:release') && workflow.includes('npm run test:browsers')
    && workflow.includes('needs: [release-gates, browser-compatibility]')
    && /^\s+pull_request:/m.test(workflow)
    && workflow.includes("github.event_name != 'pull_request' && github.ref == 'refs/heads/main'")
    && workflow.includes('scripts/stage-static-site.mjs')
    && !workflow.includes('cp -R js fonts icons'), 'Pages 전체 릴리스/브라우저 게이트 또는 선별 배포 누락');
const stageScript = read('scripts/stage-static-site.mjs');
assert(stageScript.includes('fonts/KoPubWorldDotum-Medium.ttf'), 'Pages 배포에서 재배포 미확인 글꼴 제외 누락');
assert(stageScript.includes("'privacy.html'") && stageScript.includes("'notices.html'")
    && stageScript.includes("'js'") && stageScript.includes("'fonts'") && stageScript.includes("'icons'")
    && stageScript.includes("'samples'"),
    'Pages 선별 배포 스크립트의 필수 앱 셸 누락');
assert(!/uses:\s+[^\s]+@(v\d+|main|master)\b/.test(workflow), 'GitHub Action이 커밋 SHA로 고정되지 않음');
assert(read('.github/workflows/production-smoke.yml').includes('*/15 * * * *')
    && read('OPERATIONS.md').includes('10분 이내'), '15분 감시 또는 10분 롤백 기준 누락');
const productionSmoke = read('qa/production-smoke.js');
assert(productionSmoke.includes("if (file.endsWith('/'))")
    && productionSmoke.includes('Adobe-Korea1-UCS2.bcmap')
    && productionSmoke.includes('UniKS-UCS2-H.bcmap'),
    '운영 감시의 vendor 디렉터리 실파일 점검 누락');

console.log(`COMMERCIAL GATE: PASS (${Object.keys(integrity).length} vendor hashes, legal/privacy/security/deploy)`);
