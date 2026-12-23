'use strict';

// 직전판 고정 배포 검사. 버전·커밋은 release.json 하나에서만 읽는다.
// 실제 배포 스크립트를 그대로 실행해, 검사용 복제 로직이 갈라지는 일을 막는다.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const { version, commit } = JSON.parse(read('release.json')).previous;
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

assert(/^\d+\.\d+\.\d+$/.test(version) && /^[0-9a-f]{40}$/.test(commit), 'release.json의 직전판 버전 또는 커밋 형식 오류');
assert(version !== JSON.parse(read('package.json')).version, '직전판과 현재판의 버전이 같음');
assert(read('index.html').includes(`/legacy/v${version}/`), '현재 화면의 직전 버전 링크 누락');
assert(read('.github/workflows/pages.yml').includes("require('./release.json').previous.commit"),
    'Pages 워크플로가 release.json의 직전판 커밋을 쓰지 않음');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-legacy-'));
try {
    const source = path.join(temp, 'source');
    const dest = path.join(temp, 'site');
    fs.mkdirSync(source);
    for (const file of ['index.html', 'sw.js']) fs.writeFileSync(path.join(source, file), git('show', `${commit}:${file}`));
    fs.mkdirSync(path.join(source, 'fonts'));
    fs.writeFileSync(path.join(source, 'fonts', 'KoPubWorldDotum-Medium.ttf'), 'x');
    fs.writeFileSync(path.join(source, 'fonts', 'keep.txt'), 'x');
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/stage-static-site.mjs'),
        '--source', source, '--dest', dest, '--legacy', version]);
    const sw = fs.readFileSync(path.join(dest, 'sw.js'), 'utf8');
    assert(fs.readFileSync(path.join(dest, 'index.html'), 'utf8').includes(`v${version}`), `고정 커밋의 화면 버전이 v${version}이 아님`);
    assert(sw.includes(`to-hwpx-legacy-v${version}-cache`) && sw.includes('key.startsWith(CACHE_PREFIX)'), '직전판 서비스워커 캐시 격리 실패');
    assert(!fs.existsSync(path.join(dest, 'fonts', 'KoPubWorldDotum-Medium.ttf'))
        && fs.existsSync(path.join(dest, 'fonts', 'keep.txt')), '재배포 미확인 글꼴 제외 실패');
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}

console.log(`PASS LEGACY v${version} exact commit · link · isolated cache · excluded fonts`);
