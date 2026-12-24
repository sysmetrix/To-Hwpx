/* 스킬·MCP 묶음을 만든다: node scripts/build-plugin.mjs [출력 폴더, 기본 dist]
 *   <출력>/tohwpx/               Claude Code 플러그인(스킬 + MCP 서버)
 *   <출력>/hwpx-public-doc.zip   스킬만 올릴 때 쓰는 파일
 *   <출력>/npm/                  npm 패키지 tohwpx(명령줄 + MCP 서버 + 라이브러리)
 *   <출력>/.claude-plugin/       플러그인을 설치해 보거나 올릴 때 쓰는 목록 파일
 * 엔진 파일은 CLI와 MCP 서버의 import를 따라가 모은다. 손으로 적은 목록은 빠뜨리기 쉽다.
 * 게시는 하지 않는다. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'dist'));
const PLUGIN = path.join(OUT, 'tohwpx');
const SKILL = path.join(PLUGIN, 'skills/hwpx-public-doc');
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const JSZip = createRequire(import.meta.url)('../js/vendor/jszip-3.10.1.min.js');

/** 상대 경로 import·require를 끝까지 따라간다. vendor 안은 더 보지 않는다. */
function collect(entries) {
    const found = new Set();
    const visit = file => {
        if (found.has(file)) return;
        if (!fs.existsSync(path.join(ROOT, file))) throw new Error(`없는 파일을 가리킵니다: ${file}`);
        found.add(file);
        if (file.startsWith('js/vendor/') || !file.endsWith('.js')) return;
        const source = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\s*(?:\*|\/\/).*$/gm, '');
        for (const [, rel] of source.matchAll(/(?:\bfrom|\bimport\(|\bimport|\brequire\()\s*['"](\.[^'"]+)['"]/g)) {
            visit(path.posix.normalize(path.posix.join(path.posix.dirname(file), rel)));
        }
    };
    entries.forEach(visit);
    return [...found];
}

const files = new Map();   // 묶음 안 경로 → 내용
const add = (to, from) => files.set(to, fs.readFileSync(path.join(ROOT, from)));
const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const skillFile = name => `skills/hwpx-public-doc/${name}`;

for (const name of ['SKILL.md', 'scripts/tohwpx.mjs', 'references/ir_schema.md']) add(skillFile(name), `hwpx-public-doc/${name}`);
// 시트 작업자와 SheetJS는 스레드 주소로 불러와 import에 나타나지 않는다.
const sheetFiles = ['js/core/node-sheet-worker.js', 'js/xlsx-worker.js', `js/${/importScripts\('([^']+)'\)/.exec(fs.readFileSync(path.join(ROOT, 'js/xlsx-worker.js'), 'utf8'))[1]}`];
for (const name of collect(['js/core/cli.js', 'js/core/mcp-server.js', ...sheetFiles])) if (name !== 'package.json') add(skillFile(`engine/${name}`), name);
// pdf-parser.js가 URL로 불러와 import에는 나타나지 않는다.
const pdfDir = /'\.\/(vendor\/pdfjs-[^/']+)\/'/.exec(fs.readFileSync(path.join(ROOT, 'js/pdf-parser.js'), 'utf8'))[1];
for (const entry of fs.readdirSync(path.join(ROOT, 'js', pdfDir), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = path.relative(ROOT, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/');
    add(skillFile(`engine/${name}`), name);
}
for (const name of ['js/package.json', 'js/vendor/package.json', 'js/vendor/JSZIP-LICENSE.txt', 'js/vendor/MARKED-LICENSE.txt', 'js/vendor/PDFJS-LICENSE.txt', 'js/vendor/PARSE5-LICENSE.txt', 'js/vendor/SHEETJS-LICENSE.txt', 'LICENSE']) {
    add(skillFile(`engine/${name}`), name);
}
files.set(skillFile('engine/package.json'), json({ name: 'to-hwpx-engine', version, private: true }));

files.set('.claude-plugin/plugin.json', json({
    name: 'tohwpx', version, license: 'MIT', author: { name: 'To HWPX' },
    description: '한글(HWPX) 문서를 만들고 읽고 양식의 누름틀을 채웁니다. 한글 프로그램과 추가 설치 없이 이 컴퓨터 안에서 처리합니다.',
    keywords: ['hwpx', 'hangul', 'document', 'mcp'],
}));
files.set('.mcp.json', json({ mcpServers: { tohwpx: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/skills/hwpx-public-doc/engine/js/core/mcp-server.js'] } } }));
add('LICENSE', 'LICENSE');
add('.claude-plugin/icon.png', 'icons/app-icon-512.png');
files.set('README.md', Buffer.from(`# To HWPX 플러그인 ${version}

한글(HWPX) 문서를 만들고 읽고 양식의 누름틀을 채우는 스킬과 MCP 서버입니다. Node 20 이상이 필요하고, 설치할 패키지는 없습니다.

- 설치하지 않고 써 보기: \`claude --plugin-dir <이 폴더>\`
- 문서는 이 컴퓨터 안에서만 처리하며 인터넷에 접속하지 않습니다.
- 이미 있는 파일은 덮어쓰라고 지정했을 때만 바꿉니다.
- 구조 검사는 한글에서 보이는 모양까지 확인하지 못합니다. 전달하기 전에 한글에서 열어 보세요.
`));

// 이 스크립트가 만드는 폴더만 비운다. 다른 것이 들어 있으면 멈춘다.
if (fs.existsSync(PLUGIN)) {
    if (!fs.existsSync(path.join(PLUGIN, '.claude-plugin/plugin.json'))) throw new Error(`묶음이 아닌 폴더가 있어 멈췄습니다: ${PLUGIN}`);
    fs.rmSync(PLUGIN, { recursive: true });
}
const NPM = path.join(OUT, 'npm');
if (fs.existsSync(NPM)) {
    const manifest = path.join(NPM, 'package.json');
    if (!fs.existsSync(manifest) || JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== 'tohwpx') throw new Error(`묶음이 아닌 폴더가 있어 멈췄습니다: ${NPM}`);
    fs.rmSync(NPM, { recursive: true });
}
const save = (target, data) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
};

// npm 패키지는 스킬과 같은 엔진 파일을 쓴다. 의존 패키지와 설치 스크립트가 없다.
const engine = `${skillFile('engine')}/`;
for (const [name, data] of files) if (name.startsWith(engine)) save(path.join(NPM, name.slice(engine.length)), data);
save(path.join(NPM, 'package.json'), json({
    name: 'tohwpx', version, license: 'MIT', type: 'module',
    description: '한글(HWPX) 문서를 만들고 읽는 명령줄 도구와 MCP 서버. 한글 프로그램 없이 이 컴퓨터 안에서 처리합니다.',
    keywords: ['hwpx', 'hwp', 'hangul', 'markdown', 'docx', 'mcp'],
    repository: { type: 'git', url: 'git+https://github.com/sysmetrix/To-Hwpx.git' },
    engines: { node: '>=20' },
    bin: { tohwpx: 'js/core/cli.js', 'tohwpx-mcp': 'js/core/mcp-server.js' },
    exports: { '.': './js/core/index.js', './read': './js/core/hwpx-to-ir.js', './input': './js/core/node-input.js', './package.json': './package.json' },
}));
save(path.join(NPM, 'THIRD_PARTY_NOTICES.md'), fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md')));
save(path.join(NPM, 'README.md'), `# tohwpx

Markdown·DOCX·ODT·RTF·XLSX·PPTX·EPUB·PDF·HTML·CSV 등을 한글(HWPX) 문서로 바꾸고, HWPX를 다시 읽습니다. 한글 프로그램이 필요 없고, 문서는 이 컴퓨터 안에서만 처리합니다. Node 20 이상.

\`\`\`bash
npx tohwpx 보고서.md                       # 보고서.hwpx
npx tohwpx 공문.hwpx --to md               # 공문.md
npx tohwpx 개정안.txt --diff 현행.txt -o 대비표.hwpx
npx tohwpx --help
\`\`\`

## AI 도구에 연결(MCP)

\`\`\`json
{ "mcpServers": { "tohwpx": { "command": "npx", "args": ["-y", "-p", "tohwpx", "tohwpx-mcp"] } } }
\`\`\`

## 코드에서 쓰기

\`\`\`js
import { readFileSync, writeFileSync } from 'node:fs';
import { irToHwpx } from 'tohwpx';
import { readDocument } from 'tohwpx/input';
import { hwpxToIr } from 'tohwpx/read';

const { bytes, notices } = await irToHwpx(await readDocument('보고서.md'));
writeFileSync('보고서.hwpx', bytes);
const { ir } = await hwpxToIr(readFileSync('보고서.hwpx'));
\`\`\`

## 알아 둘 점

- 이미 있는 파일은 \`--force\`를 붙일 때만 바꿉니다.
- \`notices\`는 원본에서 빠지거나 바뀐 내용입니다. 꼭 확인하세요.
- 구조 검사는 한글에서 보이는 모양까지 확인하지 못합니다. 전달하기 전에 한글에서 열어 보세요.
- 스캔한 PDF의 글자 인식과 구형 \`.hwp\` 읽기는 웹 화면에서만 됩니다.
`);
save(path.join(OUT, '.claude-plugin/marketplace.json'), json({
    name: 'tohwpx', owner: { name: 'To HWPX' }, description: '한글(HWPX) 문서 도구',
    plugins: [{ name: 'tohwpx', source: './tohwpx', description: '한글(HWPX) 문서를 만들고 읽고 양식의 누름틀을 채웁니다.' }],
}));

const zip = new JSZip();
for (const [name, data] of files) {
    save(path.join(PLUGIN, name), data);
    if (name.startsWith('skills/')) zip.file(name.slice('skills/'.length), data);
}
fs.writeFileSync(path.join(OUT, 'hwpx-public-doc.zip'), await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
console.log(`묶음 ${version}: ${files.size}개 파일, ${Math.round([...files.values()].reduce((sum, data) => sum + data.length, 0) / 1024)}KB → ${path.relative(process.cwd(), SKILL) || SKILL}`);
