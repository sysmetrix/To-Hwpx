/* ===================================================================
 * [tests/cli-test.js] tohwpx CLI 계약 검사
 * ===================================================================
 * 실행: node tests/cli-test.js
 *
 * CLI는 스크립트가 소비하므로 **종료 코드와 오류 문구가 계약**이다.
 * 성공/실패를 문자열로만 알리고 0을 반환하면 CI가 실패를 놓친다.
 *
 * 검사 항목
 *   ① 정상 변환: 파일 생성 + 종료 코드 0
 *   ② CLI 산출물이 브라우저 산출물과 같은 크기(코어 동등성의 파이프라인 확인)
 *   ③ DOCX·XLSX는 웹앱과 같은 파서로 변환, 구형 HWP는 거절: 종료 코드 1 + 이유와 대안을 함께 말함
 *   ④ 없는 파일: 종료 코드 1
 *   ⑤ 잘못된 옵션 값: 종료 코드 2(사용자 입력 오류)
 *   ⑥ --out과 여러 입력 동시 사용 거절
 *   ⑦ 여러 파일 일괄 변환 + --out-dir
 *   ⑧ 옵션이 실제 산출물에 반영됨(용지/방향)
 *   ⑨ --help / --version
 * ===================================================================*/

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const JSZip = require('jszip');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'js/core/cli.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tohwpx-cli-'));

const failures = [];
function note(ok, label, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failures.push(label);
}

function run(args) {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

(async () => {
    // ① 정상 변환
    const out1 = path.join(TMP, 'basic.hwpx');
    const r1 = run(['qa/fixtures/md_hwpx_test.md', '-o', out1, '-q']);
    note(r1.code === 0, '① 정상 변환 종료 코드 0', `code=${r1.code}${r1.err ? ' err=' + r1.err.slice(0, 120) : ''}`);
    note(fs.existsSync(out1), '① 출력 파일 생성');

    if (fs.existsSync(out1)) {
        const bytes = fs.readFileSync(out1);
        note(bytes.subarray(0, 4).toString('latin1') === 'PK\x03\x04', '① ZIP 시그니처');

        // ② 브라우저 산출물과 같은 크기 — 파서까지 포함한 파이프라인 동등성.
        //    qa/core-parity-gate.js는 IR부터 비교하고, 여기서는 파일 입력부터 본다.
        const zip = await JSZip.loadAsync(bytes);
        const need = ['mimetype', 'Contents/header.xml', 'Contents/section0.xml', 'Contents/content.hpf'];
        const missing = need.filter(n => !zip.file(n));
        note(missing.length === 0, '② 필수 엔트리 존재', missing.length ? `누락 ${missing}` : `${Object.keys(zip.files).length}개 엔트리`);
        const mime = await zip.file('mimetype').async('string');
        note(mime.trim() === 'application/hwp+zip', '② mimetype 내용', mime.trim());
    }

    // ③ DOCX — 원본 용지·여백을 따르고, --paper를 주면 그 값을 쓴다
    const pageOf = async file => /<hp:pagePr\b[^>]*>/.exec(await (await JSZip.loadAsync(fs.readFileSync(file))).file('Contents/section0.xml').async('string'))[0];
    const docx = path.join(TMP, 'docx.hwpx'), docxA3 = path.join(TMP, 'docx-a3.hwpx');
    const r3a = run(['tests/fixtures/docx-fidelity.docx', '-o', docx]);
    const r3b = run(['tests/fixtures/docx-fidelity.docx', '-o', docxA3, '--paper', 'A3']);
    note(r3a.code === 0 && r3b.code === 0, '③ DOCX 변환', (r3a.err + r3b.err).trim());
    if (r3a.code === 0 && r3b.code === 0) {
        const [own, forced] = [await pageOf(docx), await pageOf(docxA3)];
        const { readDocument } = await import('../js/core/node-input.js');
        const { pageSetup } = await readDocument(path.join(ROOT, 'tests/fixtures/docx-fidelity.docx'));
        note(own.includes(`width="${pageSetup.widthHwp}"`), '③ 원본 용지를 따름', own.slice(0, 80));
        const headerOf = async file => (await JSZip.loadAsync(fs.readFileSync(file))).file('Contents/header.xml').async('string');
        const spacing = path.join(TMP, 'spacing.docx'), spaced = path.join(TMP, 'spaced.hwpx'), plain = path.join(TMP, 'plain.hwpx');
        fs.writeFileSync(spacing, await require('./docx-samples.js').makeSpacingDocx());
        run([spacing, '-o', spaced]); run([spacing, '-o', plain, '--size', '12']);
        const hanging = '<hc:intent value="-3000" unit="HWPUNIT"/><hc:left value="2000"';
        note((await headerOf(spaced)).includes(hanging) && !(await headerOf(plain)).includes(hanging), '③ 원본 문단 간격을 쓰고, --size를 주면 앱의 간격을 씀');
        // 원본 제목은 16pt, 앱의 제목 1은 본문+6pt다. 제목 문단의 첫 run이 가리키는 글자 모양을 본다.
        const styledDoc = path.join(TMP, 'styled.docx');
        fs.writeFileSync(styledDoc, await require('./docx-samples.js').makeListStyleDocx());
        run([styledDoc, '-o', spaced, '-f']); run([styledDoc, '-o', plain, '--size', '12', '-f']);
        const headingHeight = async file => {
            const section = await (await JSZip.loadAsync(fs.readFileSync(file))).file('Contents/section0.xml').async('string');
            const id = /<hp:p [^>]*styleIDRef="1"[^>]*>(?:(?!<\/hp:p>).)*?charPrIDRef="(\d+)"[^>]*><hp:t>제1장/s.exec(section)?.[1];
            return new RegExp(`<hh:charPr id="${id}" height="(\\d+)"`).exec(await headerOf(file))?.[1];
        };
        const heights = [await headingHeight(spaced), await headingHeight(plain)];
        note(heights.join() === '1600,1800', '③ 원본 제목 크기를 쓰고, --size를 주면 앱의 제목 크기를 씀', heights.join());
        note(forced.includes('width="84188"') || forced.includes('width="84189"'), '③ --paper가 우선', forced.slice(0, 80));
    }
    // 구형 HWP — 이유 + 대안을 말하고 실패로 끝나야 한다
    const oldHwp = path.join(TMP, 'old.hwp');
    fs.writeFileSync(oldHwp, 'x');
    const r3 = run([oldHwp, '--out-dir', TMP]);
    note(r3.code === 1, '③ 받지 않는 확장자 종료 코드 1', `code=${r3.code}`);
    note(/읽지 않습니다/.test(r3.err) && /웹앱을 사용/.test(r3.err),
        '③ 이유와 대안을 함께 안내');
    // CLI는 스크립트가 소비한다. Node 런타임 경고가 stderr에 섞이면 오류 파싱이 깨진다.
    note(!/MODULE_TYPELESS_PACKAGE_JSON|ExperimentalWarning/.test(r1.err + r3.err),
        '③ stderr에 Node 런타임 경고가 섞이지 않음');

    // ④ 없는 파일
    const r4 = run(['does-not-exist.md', '--out-dir', TMP]);
    note(r4.code === 1, '④ 없는 파일 종료 코드 1', `code=${r4.code}`);

    // ⑤ 잘못된 옵션 값 → 사용자 입력 오류(2)
    const r5 = run(['qa/fixtures/md_hwpx_test.md', '--paper', 'A9']);
    note(r5.code === 2, '⑤ 잘못된 --paper 종료 코드 2', `code=${r5.code}`);
    const r5b = run(['qa/fixtures/md_hwpx_test.md', '--size', '999']);
    note(r5b.code === 2, '⑤ 범위 밖 --size 종료 코드 2', `code=${r5b.code}`);
    const r5c = run(['qa/fixtures/md_hwpx_test.md', '--nope']);
    note(r5c.code === 2, '⑤ 알 수 없는 옵션 종료 코드 2', `code=${r5c.code}`);

    // ⑤-b 쪽 번호 옵션이 산출물까지 가는가, 빠진 내용은 표준 오류로 알리는가
    const outPn = path.join(TMP, 'page-number.hwpx');
    const noticeIn = path.join(TMP, 'notice.md');
    fs.writeFileSync(noticeIn, '본문\n\n<table><tr><td><img src="x.png">칸</td></tr></table>\n', 'utf8');
    const rPn = run([noticeIn, '-o', outPn, '--page-number', 'center', '-q']);
    const pnSection = rPn.code === 0
        ? await (await JSZip.loadAsync(fs.readFileSync(outPn))).file('Contents/section0.xml').async('string') : '';
    note(/<hp:pageNum\b/.test(pnSection), '⑤ --page-number가 산출물에 반영', `code=${rPn.code}`);
    note(/그림/.test(rPn.err || ''), '⑤ 옮기지 않은 그림을 표준 오류로 알림', rPn.err);

    // ⑤-c HTML 그림은 문서 폴더 안의 것만 읽는다. 폴더 밖과 인터넷 주소는 읽지 않고 알린다.
    const webDir = path.join(TMP, 'web'), webOut = path.join(TMP, 'web.hwpx');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR42mP8z8DAwMDAxMDAwMAAAA0GAQOWzHRgAAAAAElFTkSuQmCC', 'base64');
    fs.mkdirSync(path.join(webDir, '그림'), { recursive: true });
    for (const file of ['web/그림/a.png', 'outside.png']) fs.writeFileSync(path.join(TMP, file), png);
    fs.writeFileSync(path.join(webDir, 'page.html'), '<p>본문<img src="그림/a.png"></p><table><tr><td><img src="%EA%B7%B8%EB%A6%BC/a.png"></td></tr></table><img src="../outside.png"><img src="https://example.invalid/b.png">', 'utf8');
    const rWeb = run([path.join(webDir, 'page.html'), '-o', webOut, '-q']);
    const webNames = rWeb.code === 0 ? Object.keys((await JSZip.loadAsync(fs.readFileSync(webOut))).files).filter(name => /^BinData\/./.test(name)) : [];
    note(webNames.length === 2, '⑤ HTML 상대 경로 그림(표 칸 포함)', `code=${rWeb.code} ${webNames}`);
    note(/폴더 밖/.test(rWeb.err) && /인터넷 그림은 내려받지 않/.test(rWeb.err), '⑤ 폴더 밖·인터넷 그림은 거절하고 알림', rWeb.err);

    // ⑥ --out + 여러 입력 거절
    const r6 = run(['qa/fixtures/md_hwpx_test.md', 'qa/fixtures/sample.csv', '-o', path.join(TMP, 'x.hwpx')]);
    note(r6.code === 2, '⑥ --out과 다중 입력 동시 사용 거절', `code=${r6.code}`);

    // ⑦ 여러 파일 일괄 변환 (이름이 겹치지 않는 입력)
    const batchDir = path.join(TMP, 'batch');
    const r7 = run(['qa/fixtures/md_hwpx_test.md', 'qa/fixtures/sample.csv', 'qa/fixtures/empty.txt',
        '--out-dir', batchDir, '-q']);
    const produced = fs.existsSync(batchDir) ? fs.readdirSync(batchDir).filter(f => f.endsWith('.hwpx')) : [];
    note(r7.code === 0 && produced.length === 3, '⑦ 여러 파일 일괄 변환',
        `code=${r7.code}, 산출 ${produced.length}개`);

    // ⑦-b 출력 이름이 겹치면 변환 전에 거절해야 한다.
    //     sample.csv와 sample.json은 둘 다 sample.hwpx가 되므로, 막지 않으면
    //     뒤 파일이 앞 파일을 조용히 덮어쓴다(일괄 변환의 데이터 손실).
    const clashDir = path.join(TMP, 'clash');
    const r7b = run(['qa/fixtures/sample.csv', 'qa/fixtures/sample.json', '--out-dir', clashDir]);
    const clashProduced = fs.existsSync(clashDir) ? fs.readdirSync(clashDir).length : 0;
    note(r7b.code === 2, '⑦ 출력 이름 충돌을 종료 코드 2로 거절', `code=${r7b.code}`);
    note(/출력 경로가 겹칩니다/.test(r7b.err), '⑦ 충돌 원인을 명시');
    note(clashProduced === 0, '⑦ 충돌 시 어떤 파일도 쓰지 않음', `${clashProduced}개 생성됨`);

    // ⑧ 옵션이 실제로 반영되는가 — A3 가로
    const out8 = path.join(TMP, 'a3.hwpx');
    const r8 = run(['qa/fixtures/md_hwpx_test.md', '-o', out8, '--paper', 'A3', '--orientation', 'landscape', '-q']);
    if (r8.code === 0 && fs.existsSync(out8)) {
        const zip = await JSZip.loadAsync(fs.readFileSync(out8));
        const sec = await zip.file('Contents/section0.xml').async('string');
        // HWPX는 회전 전 치수 + landscape enum으로 방향을 기록한다.
        const isA3 = /width="84189"/.test(sec) && /height="119055"/.test(sec);
        const isLandscape = /landscape="NARROWLY"/.test(sec);
        note(isA3, '⑧ --paper A3가 산출물에 반영', isA3 ? '84189×119055' : sec.match(/<hp:pagePr[^>]*/)?.[0]?.slice(0, 90));
        note(isLandscape, '⑧ --orientation landscape 반영', isLandscape ? 'NARROWLY' : '미반영');
    } else {
        note(false, '⑧ A3 가로 변환 실패', `code=${r8.code}`);
    }

    // ⑧-b 역방향 --to — HWPX를 Markdown/HTML로 추출
    const mdOut = path.join(TMP, 'back.md');
    const r10 = run([out1, '--to', 'md', '-o', mdOut, '-q']);
    note(r10.code === 0 && fs.existsSync(mdOut), '⑧ --to md 성공', `code=${r10.code}`);
    if (fs.existsSync(mdOut)) {
        const md = fs.readFileSync(mdOut, 'utf8');
        note(/^#{1,6} /m.test(md), '⑧ 제목이 Markdown 제목으로');
        note(/\|.*\|/.test(md) && /\| --- \|/.test(md), '⑧ 표가 Markdown 표로');
        // 렌더러는 제목을 굵은 글꼴로 그린다. 그대로 직렬화하면 ## **제목**이 된다.
        note(!/^#{1,6} \*\*/m.test(md), '⑧ 제목에 굵게가 중복되지 않음');
    }

    const htmlOut = path.join(TMP, 'back.html');
    const r11 = run([out1, '--to', 'html', '-o', htmlOut, '-q']);
    note(r11.code === 0 && fs.existsSync(htmlOut), '⑧ --to html 성공', `code=${r11.code}`);
    if (fs.existsSync(htmlOut)) {
        const html = fs.readFileSync(htmlOut, 'utf8');
        note(/<!doctype html>/i.test(html) && /<table>/.test(html), '⑧ HTML 문서 구조');
    }

    const r12 = run([out1, '--to', 'pdf']);
    note(r12.code === 2, '⑧ 지원하지 않는 --to 값 거절', `code=${r12.code}`);
    const r13 = run(['qa/fixtures/md_hwpx_test.md', '--to', 'md', '--out-dir', TMP]);
    note(r13.code === 1 && /\.hwpx 입력에만/.test(r13.err), '⑧ --to는 .hwpx 입력에만');

    // ⑧-c 신구조문대비표
    const oldPath = path.join(TMP, 'cur.txt');
    const newPath = path.join(TMP, 'rev.txt');
    fs.writeFileSync(oldPath, ['제1조(목적) 목적 조문.', '제2조(적용) 본사에 적용한다.'].join('\n'), 'utf8');
    fs.writeFileSync(newPath, ['제1조(목적) 목적 조문.', '제2조(적용) 본사와 지사에 적용한다.'].join('\n'), 'utf8');
    const diffOut = path.join(TMP, 'diff.hwpx');
    const r14 = run([newPath, '--diff', oldPath, '-o', diffOut]);
    note(r14.code === 0 && fs.existsSync(diffOut), '⑧ --diff 신구조문대비표 생성', `code=${r14.code}`);
    note(/유지 1 · 개정 1/.test(r14.out), '⑧ 대비 집계 출력', r14.out.trim().split('\n').pop());
    if (fs.existsSync(diffOut)) {
        const zip = await JSZip.loadAsync(fs.readFileSync(diffOut));
        const sec = await zip.file('Contents/section0.xml').async('string');
        note(/현 행/.test(sec) && /개 정 안/.test(sec), '⑧ 대비표 머리행');
        note(/본사와 지사/.test(sec), '⑧ 개정 내용 포함');
    }
    const r15 = run([newPath, '--diff', 'nope.txt', '--out-dir', TMP]);
    note(r15.code === 1 && /현행 파일이 없습니다/.test(r15.err), '⑧ --diff 현행 파일 없음 안내');
    const r16 = run([newPath, '--diff', oldPath, '--to', 'md', '--out-dir', TMP]);
    note(r16.code === 2, '⑧ --diff와 --to 동시 사용 거절', `code=${r16.code}`);

    // ⑧-d 이미 있는 파일은 지키고, --force일 때만 바꾼다
    const before = fs.readFileSync(out1);
    const r17 = run(['qa/fixtures/sample.csv', '-o', out1, '-q']);
    note(r17.code === 1 && /--force/.test(r17.err) && before.equals(fs.readFileSync(out1)), '⑧ 이미 있는 파일은 덮어쓰지 않음', `code=${r17.code}`);
    const r18 = run(['qa/fixtures/sample.csv', '-o', out1, '-q', '--force']);
    note(r18.code === 0 && !before.equals(fs.readFileSync(out1)), '⑧ --force면 덮어씀', `code=${r18.code}`);

    // ⑧-e --verify
    const broken = path.join(TMP, 'broken.hwpx');
    fs.writeFileSync(broken, before.subarray(0, 2000));
    note(run([out1, '--verify']).code === 0, '⑧ --verify 정상 문서 통과');
    note(run([broken, '--verify']).code === 1, '⑧ --verify 깨진 문서는 종료 코드 1');

    // ⑩ 명단: 받는 방법을 하나만 고르게 하고, 양식이 아닌 입력을 거절한다
    for (const args of [['a.hwpx', '--roster', 'b.csv'], ['a.hwpx', '--roster', 'b.csv', '-o', 'c.hwpx', '--out-dir', 'd'], ['a.md', '--roster', 'b.csv', '-o', 'c.hwpx'], ['a.hwpx', '--name-column', '이름']]) {
        const r10 = run(args);
        note(r10.code === 2 && /--roster|--name-column/.test(r10.err), `⑩ 잘못된 명단 옵션 거절: ${args.slice(1).join(' ')}`, `code=${r10.code}`);
    }

    // ⑪ 위·아래 첨자: 모든 입력 → HWPX → Markdown에서 자리가 같아야 한다.
    const scripts = {
        md: '문서 제목 m^2|제목 CO_2 배출|본문 m^2 와 H_2O, 굵게 x^3, 빨강^위, 코드^n, 유니코드 m² CO₂, 이모지^🚀^2|목록 10m^2|링크 m^2|인용 SO_4|넓이 m^2|CO_2',
        html: '문서 제목 m^2|제목 CO_2|본문 m^2, CSS ^위 _아래 굵게^3 보통 x^2 링크 m^2|목록 H_2O|머리 m^2|문단 칸 CO_2|칸 제목 m^2|칸 목록 x^2',
        ipynb: '노트 m^2|CO_2 본문',
        docx: 'Heading area m^2|body m^2 and CO_2 end|style H_2O child SO_4|bold color x^3|item 10m^2|link m^2|head m^2|CO_2',
        pptx: '슬라이드 제목 m^2|목록 CO_2|빨강 굵게 x^3|넓이 m^2|SO_4|글상자 x^n',
        xlsx: 'area m^2|^all super|CO_2|_all sub',
    };
    for (const [ext, expected] of Object.entries(scripts)) {
        const made = path.join(TMP, `script-${ext}.hwpx`);
        run([`tests/fixtures/script.${ext}`, '-o', made, '-q']);
        const back = path.join(TMP, `script-${ext}.md`);
        run([made, '--to', 'md', '-o', back, '-q']);
        const text = fs.readFileSync(back, 'utf8').replace(/\]\([^)]*\)|[*`[\]]/g, '').replace(/<sup>/g, '^').replace(/<sub>/g, '_').replace(/<\/su[bp]>/g, '');
        const missing = expected.split('|').filter(part => !text.includes(part));
        note(!missing.length, `⑪ ${ext} 첨자가 HWPX를 거쳐도 남음`, missing.join(' | '));
    }

    const { irToHwpx } = await import('../js/core/index.js');
    const { checkIr } = await import('../js/core/prepare-ir.js');
    const { applyGovDocStructure } = await import('../js/gov-doc.js');
    const { irToHtml } = await import('../js/core/ir-to-text.js');
    /** 글자 조각마다 첨자를 붙여 한 줄로 적는다. */
    const marked = async (ir, options) => {
        const zip = await JSZip.loadAsync((await irToHwpx(ir, options)).bytes);
        const header = await zip.file('Contents/header.xml').async('string');
        const kinds = new Map([...header.matchAll(/<hh:charPr id="(\d+)"[\s\S]*?<\/hh:charPr>/g)].map(([xml, id]) => [id, xml.includes('<hh:supscript/>') ? '^' : xml.includes('<hh:subscript/>') ? '_' : '']));
        return [...(await zip.file('Contents/section0.xml').async('string')).matchAll(/<hp:run charPrIDRef="(\d+)"><hp:t>([^<]*)/g)].map(([, id, text]) => (text ? kinds.get(id) + text : '')).join('');
    };
    const href = 'https://example.com/';
    const linked = { title: '', blocks: [{ type: 'para', runs: [{ text: 'm', href }, { text: '2', href, script: 'super' }, { text: '끝' }] }] };
    note(await marked(linked, { options: { linkStyle: 'url' } }) === `m^2 (${href})끝`, '⑪ 첨자로 나뉜 링크의 주소는 한 번만');
    note(await marked(linked, { options: { linkStyle: 'plain' } }) === 'm^2끝', '⑪ 글만 남긴 링크의 첨자');
    const titled = { title: '면적 m2', titleRuns: [{ text: '면적 m' }, { text: '2', script: 'super' }], doc_type: 'titleblock', blocks: [{ type: 'para', text: '본문' }] };
    note((await marked(titled)).includes('면적 m^2') && !(await marked({ ...titled, title: '다른 제목' })).includes('^'), '⑪ 표지 제목의 첨자, 바꾼 제목에는 쓰지 않음');
    const official = { title: '', blocks: [{ type: 'para', runs: [{ text: '제목: 면적 m' }, { text: '2', script: 'super' }, { text: ' 안내\n1. 넓이 10m' }, { text: '2', script: 'super' }, { text: '\n이상\n2. CO' }, { text: '2', script: 'sub' }] }] };
    applyGovDocStructure(official);
    const officialText = await marked(official);
    note(['면적 m^2 안내', '1. 넓이 10m^2 이상', '2. CO_2'].every(part => officialText.includes(part)), '⑪ 공문서 줄 나누기 뒤의 첨자', officialText);
    note(checkIr({ blocks: [{ type: 'para', runs: [{ text: '2', script: 'up' }] }] })[0]?.includes('script'), '⑪ 모르는 첨자 값 거절');
    note(irToHtml({ blocks: linked.blocks }, { fragment: true }).includes('<sup>2</sup>'), '⑪ HTML 내보내기의 첨자');

    // ⑨ --help / --version
    const r9 = run(['--help']);
    note(r9.code === 0 && /사용법/.test(r9.out), '⑨ --help', `code=${r9.code}`);
    const r9b = run(['--version']);
    note(r9b.code === 0 && /^\d+\.\d+\.\d+/.test(r9b.out.trim()), '⑨ --version', r9b.out.trim());
    const r9c = run([]);
    note(r9c.code === 2, '⑨ 인자 없음은 종료 코드 2', `code=${r9c.code}`);

    fs.rmSync(TMP, { recursive: true, force: true });

    console.log('');
    if (failures.length) {
        console.error(`CLI 계약 검사 실패 ${failures.length}건: ${failures.join(', ')}`);
        process.exit(1);
    }
    console.log('CLI 계약 검사 통과.');
})().catch(err => {
    console.error('테스트 실행 실패:', err.message || err);
    process.exit(1);
});
