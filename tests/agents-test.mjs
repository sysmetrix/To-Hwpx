/* AI 에이전트 경로 검사: node tests/agents-test.mjs
 * 스킬·플러그인 묶음을 node_modules가 없는 임시 폴더에 만들고, 거기서 CLI와 MCP를 돌린다.
 * 저장소 안에서만 되는 상태(패키지 누락, 빠진 파일)를 여기서 잡는다. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';
import { parseXml } from '../js/core/xml-lite.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-agents-'));
const DOCS = path.join(TMP, '문서');
fs.mkdirSync(DOCS);
const at = name => path.join(DOCS, name);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const node = (args, cwd) => {
    const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
};
const section = async file => (await JSZip.loadAsync(fs.readFileSync(file))).file('Contents/section0.xml').async('string');
let failed = 0;
async function check(label, fn) {
    try { await fn(); console.log(`PASS  ${label}`); }
    catch (error) { failed++; console.error(`FAIL  ${label}\n      ${String(error.message).split('\n').slice(0, 12).join('\n      ')}`); }
}

/** MCP 서버와 stdio로 대화한다. raw는 받은 메시지 전부. */
function connect(server) {
    const proc = spawn(process.execPath, [server], { cwd: DOCS });
    const raw = [];
    const waiting = new Map();
    let buffer = '';
    let nextId = 1;
    proc.stdout.setEncoding('utf8').on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
            const msg = JSON.parse(line);
            raw.push(msg);
            waiting.get(msg.id)?.(msg);
        }
    });
    const write = msg => proc.stdin.write(typeof msg === 'string' ? msg : `${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
    const closed = new Promise(resolve => proc.on('close', resolve));
    return {
        raw, write, closed, proc,
        request(method, params) {
            const id = nextId++;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`응답 없음: ${method}`)), 30000);
                waiting.set(id, msg => { clearTimeout(timer); resolve(msg); });
                write({ id, method, params });
            });
        },
    };
}
const V = 'io.modelcontextprotocol/';
const meta = (version = '2026-07-28') => ({ [`${V}protocolVersion`]: version, [`${V}clientCapabilities`]: {} });

const build = node([path.join(ROOT, 'scripts/build-plugin.mjs'), TMP], ROOT);
if (build.code !== 0) { console.error(build.err); process.exit(1); }
const SKILL = path.join(TMP, 'tohwpx/skills/hwpx-public-doc');
const cli = (...args) => node([path.join(SKILL, 'scripts/tohwpx.mjs'), ...args], DOCS);

await check('XML 파서가 xmldom과 같은 트리를 만들고 잘못된 XML을 거절', async () => {
    const shape = n => (n.nodeType === 1
        ? [n.nodeName, n.localName, Object.fromEntries([...(n.attributes?.entries ? n.attributes.entries() : Array.from(n.attributes, a => [a.name, a.value]))].map(([k, v]) => [k, v?.value ?? v]).sort()), Array.from(n.childNodes, shape).filter(Boolean)]
        : n.nodeType === 3 || n.nodeType === 4 ? n.nodeValue || null : null);
    const root = doc => Array.from(doc.childNodes).find(n => n.nodeType === 1);
    const xmldom = xml => new DOMParser({ onError: (level, message) => { throw new Error(message); } }).parseFromString(xml, 'text/xml');
    const samples = ['<a x="1 &amp; 2" y=\'"\'>가<b:c xmlns:b="u"/>&lt;&#44032;<![CDATA[<z>&]]></a>'];
    assert.equal(cli(path.join(ROOT, 'qa/fixtures/md_hwpx_test.md'), '-o', at('xml.hwpx'), '-q').code, 0);
    const zip = await JSZip.loadAsync(fs.readFileSync(at('xml.hwpx')));
    for (const name of Object.keys(zip.files).filter(n => /\.(xml|hpf|rdf)$/.test(n))) samples.push(await zip.file(name).async('string'));
    assert(samples.length > 6);
    for (const xml of samples) assert.deepEqual(shape(root(parseXml(xml))), shape(root(xmldom(xml))));
    for (const bad of ['<a>', '<a></b>', '<a x="1" x="2"/>', '<a>&nope;</a>', '<a/><b/>', '<a x=1/>', '<a>\u0001</a>', '<!DOCTYPE a [<!ENTITY e "x">]><a>&e;</a>', '']) {
        assert.throws(() => parseXml(bad), undefined, `받아들인 잘못된 XML: ${JSON.stringify(bad)}`);
    }
});

await check('묶음에 필요한 것만 있고 node_modules 없이 실행됨', () => {
    const files = fs.readdirSync(path.join(TMP, 'tohwpx'), { recursive: true }).map(name => name.replaceAll('\\', '/'));
    assert(!files.some(name => /node_modules|rhwp|app\.js|\.py$|playbook/.test(name)), files.join('\n'));
    for (const license of ['PDFJS', 'PARSE5', 'SHEETJS']) assert(files.some(name => name.endsWith(`${license}-LICENSE.txt`)), license);
    assert(files.includes('LICENSE'));
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(TMP, 'tohwpx/.claude-plugin/plugin.json'), 'utf8')).version, version);
    assert.equal(cli('--version').out.trim(), version);
    const guide = fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8');
    for (const [, link] of guide.matchAll(/\]\(([^)]+)\)/g)) assert(fs.existsSync(path.join(SKILL, link)), `스킬이 없는 파일을 가리킴: ${link}`);
    const help = cli('--help').out;
    for (const [option] of guide.matchAll(/--[a-z][a-z-]+/g)) assert(help.includes(option), `스킬이 없는 옵션을 안내함: ${option}`);
    const pdf = cli(path.join(ROOT, 'tests/fixtures/sample.pdf'), '-o', at('pdf.hwpx'), '-q');
    assert.equal(pdf.code, 0, pdf.err);
    // 묶음 안의 파일만으로 모든 입력 형식이 바뀐다. 결과의 글자는 저장소에서 바꾼 것과 같아야 한다.
    for (const name of ['sample.docx', 'sample.xlsx', 'object.xlsx', 'text-style.xlsx', 'script.docx', 'script.xlsx', 'sample.pptx', 'office.pptx', 'office.odt', 'word.rtf', 'sample.html', 'sample.ipynb', 'epub2.epub', 'epub3.epub', 'sample-euckr.txt']) {
        const made = cli(path.join(ROOT, 'tests/fixtures', name), '-o', at(`${name}.hwpx`));
        assert.equal(made.code, 0, `${name}: ${made.err}`);
        assert(!made.err.includes('그림을 넣지 못'), `${name}: ${made.err}`);
    }
});

await check('스킬: 목록·그림·표가 남고, 넣지 못한 그림은 알림', async () => {
    fs.writeFileSync(at('점.png'), Buffer.from(PNG, 'base64'));
    fs.writeFileSync(path.join(TMP, '밖.png'), Buffer.from(PNG, 'base64'));
    fs.writeFileSync(at('보고.md'), '# 보고\n\n1. 하나\n   - 둘\n2. 셋\u0007\n\n![점](점.png)\n\n![밖](../밖.png)\n\n![원격](https://example.com/a.png)\n\n| 가 | 나 |\n|---|---|\n| 1 | **2** |\n');
    const made = cli('보고.md', '-o', '보고.hwpx');
    assert.equal(made.code, 0, made.err);
    assert.match(made.err, /그림을 넣지 못해.*2건/);
    assert.match(made.err, /문서 폴더 밖/);
    const xml = await section(at('보고.hwpx'));
    assert.equal((xml.match(/<hp:pic\b/g) || []).length, 1);
    assert(!xml.includes('\u0007'));
    const back = cli('보고.hwpx', '--to', 'md', '-o', '확인.md');
    assert.equal(back.code, 0, back.err);
    const md = fs.readFileSync(at('확인.md'), 'utf8');
    for (const part of [/^1\. 하나$/m, /^ +- 둘$/m, /^2\. 셋$/m, /\| 1 \| \*\*2\*\* \|/]) assert.match(md, part);
    assert.equal((md.match(/^# 보고$/gm) || []).length, 1, '제목이 한 번만');
    // 되읽은 글로 다시 만들어도 같은 글이 나온다.
    assert.equal(cli('확인.md', '-o', '다시.hwpx').code, 0);
    assert.equal(cli('다시.hwpx', '--to', 'html', '-o', '다시.html').code, 0);
    assert.match(fs.readFileSync(at('다시.html'), 'utf8'), /<ol><li>하나<ul><li>둘<\/li><\/ul><\/li><li>셋<\/li><\/ol>/);
});

await check('스킬: 덮어쓰기 거절, 제목 없는 글, IR 오류 위치', async () => {
    const before = fs.readFileSync(at('보고.hwpx'));
    const again = cli('보고.md', '-o', '보고.hwpx');
    assert.equal(again.code, 1);
    assert.match(again.err, /이미 있는 파일/);
    assert(before.equals(fs.readFileSync(at('보고.hwpx'))));
    fs.writeFileSync(at('짧은글.md'), '제목이 없는 글입니다.\n');
    assert.equal(cli('짧은글.md', '-o', '짧은글.hwpx').code, 0);
    assert(!(await section(at('짧은글.hwpx'))).includes('제목 없음'));
    fs.writeFileSync(at('ir.json'), JSON.stringify({ blocks: [{ type: 'para', text: '가' }, { type: 'tabel', rows: [] }] }));
    const bad = cli('ir.json', '--json-ir', '-o', 'ir.hwpx');
    assert.equal(bad.code, 1);
    assert.match(bad.err, /blocks\[1\]\.type/);
    assert(!fs.existsSync(at('ir.hwpx')));
});

await check('IR의 차트: 안전한 차트만 받고 바깥 참조를 걷는다', async () => {
    const C = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const make = xml => { fs.writeFileSync(at('차트.json'), JSON.stringify({ title: '', blocks: [{ type: 'chart', xml }] })); return cli('차트.json', '--json-ir', '-o', '차트.hwpx', '-f'); };
    const good = make(`<c:chartSpace ${C}><c:chart><c:plotArea/></c:chart><c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>`);
    assert.equal(good.code, 0, good.err);
    const part = await (await JSZip.loadAsync(fs.readFileSync(at('차트.hwpx')))).file('Chart/chart1.xml').async('string');
    assert(part.includes('plotArea') && !part.includes('externalData'), part);
    for (const bad of ['<svg/>', `<!DOCTYPE x><c:chartSpace ${C}/>`, `<c:chartSpace ${C}><c:legacyDrawingHF r:id="rId2"/></c:chartSpace>`]) assert.equal(make(bad).code, 1, bad);
});

await check('한글이 저장한 문서: 쓰지 않는 취소선·밑줄을 서식으로 읽지 않음', async () => {
    const zip = await JSZip.loadAsync(fs.readFileSync(at('보고.hwpx')));
    zip.file('version.xml', (await zip.file('version.xml').async('string')).replace(/buildNumber="\d+"/, 'buildNumber="9"'));
    zip.file('Contents/header.xml', (await zip.file('Contents/header.xml').async('string'))
        .replace(/<hh:(?:underline|strikeout)\b[^>]*\/>/g, '')
        .replace(/<\/hh:charPr>/g, '<hh:underline type="NONE" shape="SOLID" color="#000000"/><hh:strikeout shape="3D" color="#000000"/></hh:charPr>'));
    fs.writeFileSync(at('외부.hwpx'), await zip.generateAsync({ type: 'nodebuffer' }));
    const r = cli('외부.hwpx', '--to', 'md', '-o', '외부.md');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /한글에서 저장한 문서/);
    const md = fs.readFileSync(at('외부.md'), 'utf8');
    assert(md.includes('하나') && !md.includes('~~') && !md.includes('<u>'), md);
});

const SERVER = path.join(SKILL, 'engine/js/core/mcp-server.js');
await check('MCP 2026-07-28: 발견·목록·호출·버전 오류', async () => {
    const s = connect(SERVER);
    const found = (await s.request('server/discover', { _meta: meta() })).result;
    assert.equal(found.resultType, 'complete');
    assert(found.supportedVersions.includes('2026-07-28') && found.capabilities.tools && found.ttlMs > 0 && found.cacheScope === 'public');
    assert.equal(found._meta[`${V}serverInfo`].name, 'tohwpx');
    const list = (await s.request('tools/list', { _meta: meta() })).result;
    assert(list.resultType === 'complete' && list.ttlMs > 0);
    for (const tool of list.tools) assert(tool.annotations && tool.inputSchema.type === 'object' && (!tool.outputSchema || tool.outputSchema.type === 'object'), tool.name);
    const call = (await s.request('tools/call', { _meta: meta(), name: 'markdown_to_hwpx', arguments: { markdown: '# 가\n\n![나](n.png)', imageDir: DOCS, outputPath: at('신.hwpx') } })).result;
    assert.equal(call.resultType, 'complete');
    assert.equal(call.isError, false, call.content[0].text);
    assert(fs.existsSync(call.structuredContent.path) && call.structuredContent.notices[0].code === 'IMAGE_NOT_EMBEDDED');
    const old = await s.request('tools/list', { _meta: meta('1900-01-01') });
    assert.equal(old.error.code, -32022);
    assert(old.error.data.supported.includes('2026-07-28') && old.error.data.requested === '1900-01-01');
    assert.equal((await s.request('tools/list', { _meta: { [`${V}protocolVersion`]: '2026-07-28' } })).error.code, -32602);
    s.proc.stdin.end();
    assert.equal(await s.closed, 0);
});

await check('MCP 이전 규격: 버전 협상, 취소, 깨진 줄, 입력이 닫혀도 답을 마침', async () => {
    const s = connect(SERVER);
    assert.equal((await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })).result.protocolVersion, '2025-06-18');
    assert.equal((await s.request('initialize', { protocolVersion: '2099-01-01', capabilities: {} })).result.protocolVersion, '2025-11-25');
    const list = (await s.request('tools/list', {})).result;
    assert(!('resultType' in list) && list.tools.length === 12, String(list.tools.length));
    s.write('{깨진 줄\n');
    s.write({ id: 'gone', method: 'tools/call', params: { name: 'markdown_to_hwpx', arguments: { markdown: '취소' } } });
    s.write({ method: 'notifications/cancelled', params: { requestId: 'gone' } });
    s.write({ id: 'last', method: 'tools/call', params: { name: 'markdown_to_hwpx', arguments: { markdown: '마지막' } } });
    s.proc.stdin.end();
    assert.equal(await s.closed, 0);
    assert(s.raw.some(m => m.error?.code === -32700));
    assert(!s.raw.some(m => m.id === 'gone'), '취소한 요청에 답함');
    assert.equal(s.raw.find(m => m.id === 'last')?.result.isError, false);
});

await check('MCP: 인자 검사, 덮어쓰기 거절, 누름틀 채우기', async () => {
    const s = connect(SERVER);
    const call = async (name, args) => (await s.request('tools/call', { name, arguments: args })).result;
    const text = r => r.content[0].text;
    for (const [args, want] of [[{ markdown: 1 }, /markdown: string/], [{}, /markdown: 꼭 필요/], [{ markdown: '가', papersize: 'A4' }, /papersize: 모르는 인자/],
        [{ markdown: '가', paperSize: 'A9' }, /A4\|A3/], [{ markdown: '가', fontSize: 900 }, /6~72/]]) {
        const r = await call('markdown_to_hwpx', args);
        assert(r.isError && want.test(text(r)), text(r));
    }
    const before = fs.readFileSync(at('신.hwpx'));
    const refused = await call('markdown_to_hwpx', { markdown: '나', outputPath: at('신.hwpx') });
    assert(refused.isError && /overwrite: true/.test(text(refused)) && before.equals(fs.readFileSync(at('신.hwpx'))));
    assert.equal((await call('markdown_to_hwpx', { markdown: '나', outputPath: at('신.hwpx'), overwrite: true })).isError, false);

    const zip = await JSZip.loadAsync(fs.readFileSync(at('짧은글.hwpx')));
    const xml = await zip.file('Contents/section0.xml').async('string');
    zip.file('Contents/section0.xml', xml.replace(/<hp:t>제목이 없는 글입니다\.<\/hp:t>/,
        '<hp:ctrl><hp:fieldBegin id="7" type="CLICK_HERE" name="성명" editable="1" dirty="0" zorder="-1" fieldid="7"/></hp:ctrl><hp:t>이름</hp:t><hp:ctrl><hp:fieldEnd beginIDRef="7" fieldid="7"/></hp:ctrl>'));
    fs.writeFileSync(at('양식.hwpx'), await zip.generateAsync({ type: 'nodebuffer' }));
    const fields = await call('list_form_fields', { path: at('양식.hwpx') });
    assert.equal(fields.structuredContent?.fields[0]?.name, '성명', text(fields));
    const filled = await call('fill_form', { path: at('양식.hwpx'), values: { 성명: '홍길동 & 가', 없음: 'x' }, outputPath: at('작성.hwpx') });
    assert.deepEqual([filled.structuredContent?.filled, filled.structuredContent?.missing], [['성명'], ['없음']], text(filled));
    assert((await section(at('작성.hwpx'))).includes('홍길동 &amp; 가'));
    assert((await call('fill_form', { path: at('양식.hwpx'), values: { 성명: '가' }, outputPath: at('양식.hwpx'), overwrite: true })).isError);

    // 명단: 명령줄과 MCP가 같은 파일을 만든다. 제목 줄이 있고, 이름에 쓸 수 없는 글자와 빈칸이 섞인 명단이다.
    fs.writeFileSync(at('명단.csv'), '\uFEFF교육 수료자,\n성 명,소속\n가/나,총무\n홍길동,\n');
    const each = cli('양식.hwpx', '--roster', '명단.csv', '--out-dir', '수료증');
    assert.equal(each.code, 0, each.err);
    assert(/2장/.test(each.out) && /쓰지 않는 열: 소속/.test(each.err), each.out + each.err);
    assert.deepEqual(fs.readdirSync(at('수료증')).sort(), ['01_가나.hwpx', '02_홍길동.hwpx']);
    assert((await section(at('수료증/02_홍길동.hwpx'))).includes('<hp:t>홍길동</hp:t>'));
    fs.rmSync(at('수료증/01_가나.hwpx'));
    const again = cli('양식.hwpx', '--roster', '명단.csv', '--out-dir', '수료증');
    assert(again.code === 1 && /02_홍길동/.test(again.err) && !fs.existsSync(at('수료증/01_가나.hwpx')), '하나라도 있으면 아무것도 만들지 않아야 함');
    const byTeam = cli('양식.hwpx', '--roster', '명단.csv', '--out-dir', '소속별', '--name-column', '소속');
    assert.deepEqual([byTeam.code, fs.readdirSync(at('소속별')).sort()], [0, ['01_총무.hwpx', '02.hwpx']], byTeam.err);
    const joined = await call('fill_form_from_roster', { path: at('양식.hwpx'), rosterPath: at('명단.csv'), outputPath: at('한문서.hwpx'), values: { 없음: 'x' } });
    assert.deepEqual([joined.structuredContent?.copies, joined.structuredContent?.files.length, joined.structuredContent?.issues], [2, 1, []], text(joined));
    assert(joined.structuredContent.notes.includes('양식에 없는 이름: 없음'), text(joined));
    const book = await JSZip.loadAsync(fs.readFileSync(at('한문서.hwpx')));
    assert((await book.file('Contents/section0.xml').async('string')).includes('가/나') && (await book.file('Contents/section1.xml').async('string')).includes('홍길동'));
    // 엑셀 명단도 묶음 안의 파일만으로 읽는다.
    const itemForm = await JSZip.loadAsync(fs.readFileSync(at('양식.hwpx')));
    itemForm.file('Contents/section0.xml', (await itemForm.file('Contents/section0.xml').async('string')).replace('name="성명"', 'name="항목"'));
    fs.writeFileSync(at('항목양식.hwpx'), await itemForm.generateAsync({ type: 'nodebuffer' }));
    const sheet = await call('fill_form_from_roster', { path: at('항목양식.hwpx'), rosterPath: path.join(ROOT, 'tests/fixtures/sample.xlsx'), outputDir: at('항목') });
    assert(!sheet.isError && fs.readdirSync(at('항목')).includes('01_강사료.hwpx'), text(sheet));
    for (const bad of [{}, { outputPath: at('a.hwpx'), outputDir: at('b') }, { outputPath: at('양식.hwpx'), overwrite: true }]) {
        assert((await call('fill_form_from_roster', { path: at('양식.hwpx'), rosterPath: at('명단.csv'), ...bad })).isError, JSON.stringify(bad));
    }
    s.proc.stdin.end();
    await s.closed;
});

await check('npm 패키지를 설치하면 명령·MCP·라이브러리가 모두 동작', async () => {
    const npm = (args, cwd) => {
        const r = spawnSync(`npm ${args}`, { cwd, encoding: 'utf8', shell: true });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout;
    };
    const [pack] = JSON.parse(npm(`pack --json --pack-destination "${TMP}"`, path.join(TMP, 'npm')));
    assert(pack.size < 6e6 && !pack.files.some(file => /node_modules|rhwp|tesseract|app\.js/.test(file.path)), `${pack.size}바이트`);
    const home = path.join(TMP, '설치');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'package.json'), '{"type":"module"}');
    npm(`install --offline --no-audit --no-fund "${path.join(TMP, pack.filename)}"`, home);
    assert.deepEqual(fs.readdirSync(path.join(home, 'node_modules')).filter(name => !name.startsWith('.')), ['tohwpx']);
    fs.writeFileSync(path.join(home, '글.md'), '# 제목\n\n| 가 | 나 |\n|---|---|\n| 1 | 2 |\n');
    npm('exec --offline -- tohwpx 글.md', home);
    assert.match(await section(path.join(home, '글.hwpx')), /<hp:tbl/);
    fs.writeFileSync(path.join(home, 'use.js'), `import { irToHwpx } from 'tohwpx'; import { readDocument } from 'tohwpx/input'; import { hwpxToIr } from 'tohwpx/read';
const { bytes, validation } = await irToHwpx(await readDocument('글.md')); const { ir } = await hwpxToIr(bytes);
console.log(validation.pass, ir.blocks.some(block => block.type === 'table'));`);
    assert.equal(node(['use.js'], home).out.trim(), 'true true');
    const s = connect(path.join(home, 'node_modules/tohwpx/js/core/mcp-server.js'));
    const listed = await s.request('tools/list', { _meta: meta() });
    assert(listed.result?.tools.length >= 12, JSON.stringify(listed).slice(0, 300));
    s.proc.stdin.end();
    await s.closed;
});

fs.rmSync(TMP, { recursive: true, force: true });
if (failed) { console.error(`AGENTS: FAIL — ${failed}건`); process.exit(1); }
console.log('AGENTS: PASS');
