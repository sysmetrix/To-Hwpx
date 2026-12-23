#!/usr/bin/env node
/* 웹앱과 같은 변환 엔진을 부른다. 배포 묶음에서는 옆의 engine/, 저장소에서는 js/를 쓴다. 설치할 패키지는 없다. */
import fs from 'node:fs';

const candidates = ['../engine/js/core/cli.js', '../../js/core/cli.js'].map(rel => new URL(rel, import.meta.url));
const cli = candidates.find(url => fs.existsSync(url));
if (!cli) {
    console.error('변환 엔진을 찾지 못했습니다. 저장소에서 node scripts/build-plugin.mjs로 만든 묶음을 쓰세요.');
    process.exit(2);
}
await import(cli.href);
