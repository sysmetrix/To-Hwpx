#!/usr/bin/env node
/* ===================================================================
 * [core/cli.js] tohwpx — 명령줄 변환기
 * ===================================================================
 *   node js/core/cli.js input.md -o out.hwpx
 *   node js/core/cli.js docs/*.md --out-dir build --paper A4
 *
 * 웹앱과 **같은 렌더러**(js/hwpx.js)와 **같은 파서**(js/parsers.js)를 쓴다.
 * 동등성은 qa/core-parity-gate.js가 지킨다.
 *
 * 입력은 core/node-input.js가 웹앱과 같은 파서로 읽는다. 구형 HWP만 받지 않는다.
 * ===================================================================*/

'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const { irToHwpx, ensureNodeRuntime, verifyHwpx, parseXml } = await import('./index.js');
const { prepareIr, readInputFile, writeOutput, LIMITS } = await import('./prepare-ir.js');
const { readDocument, sourceRenderOptions, INPUT_EXTENSIONS } = await import('./node-input.js');
const { hwpxToIr, coalesceBlocks } = await import('./hwpx-to-ir.js');
const { buildComparisonTable } = await import('../diff-table.js');
const { TEXT_EXPORTERS } = await import('./ir-to-text.js');
const { checkDocument } = await import('../doc-check.js');
const { readTemplateStyle, applyTableHeaderBg, listFields, fillFields } = await import('../template.js');
const { fillFromRoster } = await import('./roster-fill.js');

const VERSION = require('../../package.json').version;

/** 받지 않는 입력 — 이유와 대안을 함께 말한다. */
const REFUSED = {
    '.hwp': '구형 HWP는 명령줄에서 읽지 않습니다. 웹앱을 사용하거나 한글에서 HWPX로 저장하세요.',
    '.hwpx': 'HWPX는 출력 형식입니다. 내용을 꺼내려면 --to md를 쓰세요.',
};

/** 용지·글꼴을 직접 정했으면 그 부분은 원본(DOCX·ODT·RTF)을 따르지 않는다. */
function sourceOptions(input, o) {
    const options = sourceRenderOptions(input);
    if (o.template || o.given.has('paperSize') || o.given.has('orientation')) delete options.preserveSourcePageSetup;
    if (o.template || o.given.has('fontSize') || o.given.has('lineSpacingPercent')) { delete options.preserveSourceTypography; delete options.paragraphSpacing; delete options.headingStyle; }
    if (o.title) delete options.renderDocumentTitle;
    return options;
}

const HELP = `tohwpx ${VERSION} — 문서를 HWPX(한글)로 변환합니다

사용법
  tohwpx <입력...> [옵션]

옵션
  -o, --out <파일>        출력 파일 (입력이 하나일 때)
      --out-dir <디렉터리> 출력 디렉터리 (기본: 입력과 같은 위치)
      --font <이름>        글꼴 (기본: 휴먼명조)
      --size <pt>          기본 글자 크기 (기본: 12)
      --paper <A4|A3|B5|Letter>   용지 (기본: A4)
      --orientation <portrait|landscape>  방향 (기본: portrait)
      --line-spacing <%>   줄 간격 퍼센트 (기본: 160)
      --title <제목>       문서 제목 (기본: 첫 제목/문장)
      --doc-type <plain|titleblock>  표지 처리 (기본: plain)
      --hr                 가로 구분선을 선으로 출력
      --page-number <none|center|right>  아래쪽 쪽 번호 (기본: none)
      --summary <글>       문서 요지 (한글의 문서 정보에 기록, 본문에는 안 나옴)
      --keywords <글>      키워드 (쉼표로 구분, 문서 정보에 기록)
      --template <양식.hwpx>  양식의 글꼴·크기·줄 간격·용지·여백·표 머리행 색을 따릅니다
                          (직접 적은 옵션이 있으면 그 값이 우선)
      --check              합친 칸·제목 없는 표처럼 읽기 어려운 구조를 알려 줍니다
      --json-ir            입력 .json을 IR로 그대로 사용
  -f, --force              이미 있는 결과 파일을 덮어씁니다 (기본: 거절)
      --verify             .hwpx 파일의 구조를 검사합니다 (변환하지 않음)
  -q, --quiet              진행 출력을 줄입니다
  -h, --help               이 도움말
  -v, --version            버전

역방향 (.hwpx 입력)
      --to <md|html>       HWPX를 Markdown 또는 HTML로 추출합니다

누름틀 채우기 (.hwpx 양식 입력)
      --fields             양식의 누름틀 이름을 보여 줍니다
      --fill <값.json>     {"이름": "넣을 글"} 파일로 누름틀을 채워 새 파일을 만듭니다
                          (-o로 결과 파일을 꼭 지정)
      --roster <명단>      명단(.xlsx .xls .csv .tsv) 한 줄에 한 장씩 만듭니다. 열 이름이 누름틀 이름과 같아야 합니다
                          (-o는 한 문서로 잇고, --out-dir은 장마다 파일 하나. --fill을 함께 주면 명단에 없는 칸에 씁니다)
      --name-column <열>   장마다 만드는 파일의 이름에 쓸 열 (기본: 이름·성명 열)

신구조문대비표
      --diff <현행파일>     현행과 비교해 신구조문대비표를 만듭니다
                          (제N조가 있으면 조·항·호 단위, 없으면 문단 단위)
                          (마지막 입력이 개정안)
      --changed-only       바뀐 항목만 표에 담습니다

지원 입력
  ${INPUT_EXTENSIONS.join(' ')}  (역방향은 .hwpx)
  .docx·.odt·.rtf는 원본의 용지·여백·글자 크기를 따릅니다(--paper·--size·--template을 주면 그 값을 씁니다)

예시
  tohwpx README.md
  tohwpx notes.md -o 보고서.hwpx --font 함초롬바탕 --paper A4
  tohwpx data/*.csv --out-dir build --orientation landscape
  tohwpx 공문.hwpx --to md -o 공문.md
  tohwpx 개정안.txt --diff 현행.txt -o 신구조문대비표.hwpx
  tohwpx 보고.md --template 기관양식.hwpx
  tohwpx 신청서.hwpx --fill 값.json -o 신청서_작성.hwpx
  tohwpx 수료증.hwpx --roster 명단.xlsx --out-dir 수료증
`;

function parseArgs(argv) {
    const opts = {
        inputs: [], out: null, outDir: null,
        fontName: '휴먼명조', fontSize: 12, paperSize: 'A4',
        orientation: 'portrait', lineSpacingPercent: 160,
        title: null, docType: 'plain', showHorizontalRules: false, pageNumber: 'none',
        jsonIr: false, quiet: false, help: false, version: false,
        to: null, diff: null, changedOnly: false,
        summary: null, keywords: null, template: null, check: false, fields: false, fill: null, roster: null, nameColumn: null, verify: false, force: false,
        marginsMm: null, tableHeaderBg: null, given: new Set(),
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => {
            const v = argv[++i];
            if (v === undefined) throw new Error(`${a} 옵션에 값이 필요합니다.`);
            return v;
        };
        switch (a) {
            case '-o': case '--out': opts.out = next(); break;
            case '--out-dir': opts.outDir = next(); break;
            case '--font': opts.given.add('fontName'); opts.fontName = next(); break;
            case '--size': opts.given.add('fontSize'); opts.fontSize = Number(next()); break;
            case '--paper': opts.given.add('paperSize'); opts.paperSize = next(); break;
            case '--orientation': opts.given.add('orientation'); opts.orientation = next(); break;
            case '--line-spacing': opts.given.add('lineSpacingPercent'); opts.lineSpacingPercent = Number(next()); break;
            case '--title': opts.title = next(); break;
            case '--doc-type': opts.docType = next(); break;
            case '--page-number': opts.pageNumber = next(); break;
            case '--summary': opts.summary = next(); break;
            case '--keywords': opts.keywords = next(); break;
            case '--template': opts.template = next(); break;
            case '--check': opts.check = true; break;
            case '--verify': opts.verify = true; break;
            case '-f': case '--force': opts.force = true; break;
            case '--fields': opts.fields = true; break;
            case '--fill': opts.fill = next(); break;
            case '--roster': opts.roster = next(); break;
            case '--name-column': opts.nameColumn = next(); break;
            case '--hr': opts.showHorizontalRules = true; break;
            case '--json-ir': opts.jsonIr = true; break;
            case '--to': opts.to = String(next()).toLowerCase(); break;
            case '--diff': opts.diff = next(); break;
            case '--changed-only': opts.changedOnly = true; break;
            case '-q': case '--quiet': opts.quiet = true; break;
            case '-h': case '--help': opts.help = true; break;
            case '-v': case '--version': opts.version = true; break;
            default:
                if (a.startsWith('-')) throw new Error(`알 수 없는 옵션: ${a}`);
                opts.inputs.push(a);
        }
    }
    return opts;
}

function validateOptions(o) {
    const errors = [];
    if (!['A4', 'A3', 'B5', 'Letter'].includes(o.paperSize)) {
        errors.push(`--paper 값이 잘못됐습니다: ${o.paperSize} (A4|A3|B5|Letter)`);
    }
    if (!['portrait', 'landscape'].includes(o.orientation)) {
        errors.push(`--orientation 값이 잘못됐습니다: ${o.orientation} (portrait|landscape)`);
    }
    if (!['none', 'center', 'right'].includes(o.pageNumber)) {
        errors.push(`--page-number 값이 잘못됐습니다: ${o.pageNumber} (none|center|right)`);
    }
    if (!['plain', 'titleblock'].includes(o.docType)) {
        errors.push(`--doc-type 값이 잘못됐습니다: ${o.docType} (plain|titleblock)`);
    }
    if (!Number.isFinite(o.fontSize) || o.fontSize < 6 || o.fontSize > 72) {
        errors.push(`--size는 6~72 사이여야 합니다: ${o.fontSize}`);
    }
    if (!Number.isFinite(o.lineSpacingPercent) || o.lineSpacingPercent < 50 || o.lineSpacingPercent > 500) {
        errors.push(`--line-spacing은 50~500 사이여야 합니다: ${o.lineSpacingPercent}`);
    }
    if (o.to && !TEXT_EXPORTERS[o.to]) {
        errors.push(`--to 값이 잘못됐습니다: ${o.to} (${Object.keys(TEXT_EXPORTERS).join('|')})`);
    }
    if (o.diff && o.inputs.length !== 1) {
        errors.push('--diff는 개정안 파일 하나만 함께 지정합니다: tohwpx 개정안.txt --diff 현행.txt');
    }
    if (o.diff && o.to) {
        errors.push('--diff와 --to는 함께 쓸 수 없습니다.');
    }
    if ((o.fields || o.fill || o.roster) && (o.inputs.length !== 1 || path.extname(o.inputs[0]).toLowerCase() !== '.hwpx')) {
        errors.push('--fields와 --fill, --roster는 .hwpx 양식 파일 하나에만 씁니다.');
    }
    if (o.roster && !o.out === !o.outDir) errors.push('--roster는 -o(한 문서)와 --out-dir(장마다 파일) 가운데 하나를 지정해야 합니다.');
    if (o.nameColumn != null && !(o.roster && o.outDir)) errors.push('--name-column은 --roster와 --out-dir을 함께 쓸 때만 씁니다.');
    if (o.fill && !o.roster && !o.out) errors.push('--fill은 -o로 결과 파일을 지정해야 합니다(양식을 덮어쓰지 않기 위해서입니다).');
    if (o.fill && o.out && path.resolve(o.out) === path.resolve(o.inputs[0] || '')) errors.push('결과 파일이 양식과 같습니다. 다른 이름을 지정하세요.');
    if (o.out && o.inputs.length > 1) {
        errors.push('--out은 입력이 하나일 때만 쓸 수 있습니다. 여러 개는 --out-dir을 쓰세요.');
    }
    return errors;
}

/** 입력 파일 하나를 IR로 만든다. */
async function fileToIr(file, o) {
    const ext = path.extname(file).toLowerCase();
    if (o.jsonIr && ext === '.json') {
        return JSON.parse(readInputFile(file, LIMITS.textBytes * 2).toString('utf8').replace(/^\uFEFF/, ''));
    }
    if (REFUSED[ext]) throw new Error(REFUSED[ext]);
    return readDocument(file, o.docType);
}

/**
 * HWPX를 Markdown/HTML로 추출한다.
 *
 * 레이아웃 복제가 아니라 **텍스트 형식으로의 추출**이다. 그림은 파일 이름만
 * 참조하며 바이트는 내보내지 않는다 — 그 사실을 호출자가 사용자에게 알린다.
 */
async function hwpxToText(input, o) {
    ensureNodeRuntime();
    const { ir, stats, notices } = await hwpxToIr(readInputFile(input), { parseXml });
    ir.blocks = coalesceBlocks(ir.blocks);
    if (o.title) ir.title = o.title;

    // 제목 문단은 이미 blocks 안에 있다. 앞에 title을 또 붙이면 두 번 나온다.
    const text = TEXT_EXPORTERS[o.to].serialize(ir, { includeTitle: false });
    return { text, stats, notices };
}

/** 양식에서 읽은 모양을 옵션에 채운다. 명령줄에 직접 적은 값이 우선이다. */
async function applyTemplate(o, log) {
    const style = await readTemplateStyle(readInputFile(o.template));
    const map = { fontName: style.fontName, fontSize: style.fontSize, paperSize: style.paperSize,
        orientation: style.orientation, lineSpacingPercent: style.lineSpacing };
    for (const [key, value] of Object.entries(map)) if (value != null && !o.given.has(key)) o[key] = value;
    o.marginsMm = style.marginsMm;
    o.tableHeaderBg = style.tableHeaderBg;
    log(`양식: ${o.fontName} · ${o.fontSize}pt · 줄 ${o.lineSpacingPercent}% · ${o.paperSize}${style.marginsMm ? ' · 여백 가져옴' : ''}`);
    if (!style.paperSize) console.error('  ! 양식의 용지 크기는 지원하지 않아 옮기지 않았습니다.');
    if (!style.marginsMm) console.error('  ! 양식의 여백은 옮기지 않았습니다.');
}

/** 누름틀 목록 보기·채우기. */
async function runFields(o, log) {
    const bytes = readInputFile(o.inputs[0]);
    if (o.fields) {
        const fields = await listFields(bytes);
        if (!fields.length) { console.log('누름틀이 없습니다.'); return 0; }
        for (const f of fields) console.log(`${f.name}${f.count > 1 ? ` (${f.count}곳)` : ''}${f.guide ? ` — ${f.guide}` : ''}${f.fillable ? '' : ' [채울 수 없음: 표나 여러 문단이 들어 있음]'}`);
        return 0;
    }
    const values = o.fill ? JSON.parse(fs.readFileSync(o.fill, 'utf8').replace(/^\uFEFF/, '')) : {};
    if (!values || typeof values !== 'object' || Array.isArray(values)
        || Object.values(values).some(v => !['string', 'number'].includes(typeof v))) {
        throw new Error('--fill 파일은 {"누름틀 이름": "넣을 글"} 형식이어야 합니다.');
    }
    if (o.roster) {
        const { copies, files, notes, issues } = await fillFromRoster({ formPath: o.inputs[0], rosterPath: o.roster, values, outputPath: o.out,
            outputDir: o.outDir, nameColumn: o.nameColumn, overwrite: o.force, how: '--force' });
        log(o.out ? `✓ ${o.out} — ${copies}장을 한 문서로` : `✓ ${o.outDir} — ${copies}장 (${path.basename(files[0])}${copies > 1 ? ` … ${path.basename(files.at(-1))}` : ''})`);
        for (const note of [...notes, ...issues]) console.error(`  ! ${note}`);
        return issues.length ? 1 : 0;
    }
    const result = await fillFields(bytes, values);
    if (!result.filled.length && result.skipped.length) throw new Error(`표나 여러 문단이 들어 있어 채울 수 없는 누름틀입니다: ${result.skipped.join(', ')}`);
    if (!result.filled.length) throw new Error(`채운 누름틀이 없습니다. 양식의 이름: ${result.empty.join(', ') || '(없음)'}`);
    writeOutput(o.out, result.bytes, o.force);
    log(`✓ ${o.out} — ${result.filled.length}개 채움: ${result.filled.join(', ')}`);
    if (result.empty.length) console.error(`  ! 값을 주지 않은 누름틀: ${result.empty.join(', ')}`);
    if (result.missing.length) console.error(`  ! 양식에 없는 이름: ${result.missing.join(', ')}`);
    if (result.skipped.length) console.error(`  ! 표나 여러 문단이 들어 있어 건드리지 않은 누름틀: ${result.skipped.join(', ')}`);
    return result.missing.length || result.skipped.length ? 1 : 0;
}

function outputPathFor(input, o) {
    if (o.out) return path.resolve(o.out);
    const ext = o.to ? TEXT_EXPORTERS[o.to].ext : '.hwpx';
    const base = path.basename(input, path.extname(input)) + ext;
    const dir = o.outDir ? path.resolve(o.outDir) : path.dirname(path.resolve(input));
    return path.join(dir, base);
}

function printNotices(notices) {
    for (const notice of notices || []) console.error(`  ! ${notice.message}${notice.count > 1 ? ` (${notice.count}건)` : ''}`);
}

/** 만들어진 HWPX의 구조를 검사한다. 하나라도 문제가 있으면 1. */
async function runVerify(files) {
    let bad = 0;
    for (const file of files) {
        try {
            const { pass, issues, metrics: m = {} } = await verifyHwpx(readInputFile(file));
            console.log(`${pass ? '통과' : '문제'}  ${file} — 문단 ${m.paragraphs ?? 0} · 표 ${m.tables ?? 0}`);
            for (const issue of issues) console.log(`    - ${issue}`);
            if (!pass) bad++;
        } catch (error) { console.error(`✗ ${file}: ${error.message}`); bad++; }
    }
    console.log('구조 검사는 한글에서 보이는 모양까지 보증하지 않습니다.');
    return bad ? 1 : 0;
}

async function main() {
    let o;
    try {
        o = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`오류: ${err.message}\n`);
        console.error('자세한 사용법은 --help를 보세요.');
        process.exit(2);
    }

    if (o.help || (!o.inputs.length && !o.version)) { console.log(HELP); process.exit(o.help ? 0 : 2); }
    if (o.version) { console.log(VERSION); process.exit(0); }

    const optErrors = validateOptions(o);
    if (optErrors.length) {
        for (const e of optErrors) console.error(`오류: ${e}`);
        process.exit(2);
    }

    const log = o.quiet ? () => {} : (...a) => console.log(...a);
    let failed = 0;

    ensureNodeRuntime();
    if (o.verify) process.exit(await runVerify(o.inputs));
    if (o.fields || o.fill || o.roster) process.exit(await runFields(o, log));
    if (o.template) await applyTemplate(o, log);

    // 출력 경로 충돌을 미리 잡는다. notes.csv와 notes.json은 둘 다 notes.hwpx가
    // 되므로 그대로 두면 뒤 파일이 앞 파일을 조용히 덮어쓴다 — 일괄 변환에서
    // 사용자가 알아채기 어려운 데이터 손실이다. 변환을 시작하기 전에 거절한다.
    const claimed = new Map();
    const collisions = [];
    for (const input of o.inputs) {
        const target = outputPathFor(input, o);
        if (claimed.has(target)) collisions.push({ target, first: claimed.get(target), second: input });
        else claimed.set(target, input);
    }
    if (collisions.length) {
        for (const c of collisions) {
            console.error(`오류: 출력 경로가 겹칩니다 — ${path.relative(process.cwd(), c.target) || c.target}`);
            console.error(`      ${c.first} 와 ${c.second} 가 같은 파일로 저장됩니다.`);
        }
        console.error('확장자가 달라도 이름이 같으면 결과가 겹칩니다. 한 번에 하나씩 --out으로 지정하거나 입력 이름을 바꾸세요.');
        process.exit(2);
    }

    for (const input of o.inputs) {
        const rel = path.relative(process.cwd(), input) || input;
        try {
            if (!fs.existsSync(input)) throw new Error('파일이 없습니다.');
            const planned = outputPathFor(input, o);
            if (!o.force && fs.existsSync(planned)) throw new Error(`이미 있는 파일이라 변환하지 않았습니다: ${planned} (덮어쓰려면 --force)`);

            // ── 신구조문대비표: 현행 vs 개정안 ──
            if (o.diff) {
                if (!fs.existsSync(o.diff)) throw new Error(`현행 파일이 없습니다: ${o.diff}`);
                const oldIr = await fileToIr(o.diff, o);
                const newIr = await fileToIr(input, o);
                const { ir: tableIr, report } = buildComparisonTable(oldIr, newIr, {
                    title: o.title || '신구조문대비표',
                    includeUnchanged: !o.changedOnly,
                });
                const { bytes, validation } = await irToHwpx(tableIr, {
                    fontName: o.fontName, fontSize: o.fontSize, paperSize: o.paperSize,
                    orientation: o.orientation, lineSpacingPercent: o.lineSpacingPercent,
                    options: { showHorizontalRules: o.showHorizontalRules },
                });
                const outPath = outputPathFor(input, o);
                writeOutput(outPath, bytes, o.force);
                const outRel = path.relative(process.cwd(), outPath) || outPath;
                log(`✓ ${path.relative(process.cwd(), o.diff)} ↔ ${rel} → ${outRel}`);
                log(`  ${report.unit} 단위 · 유지 ${report.same} · 개정 ${report.changed} · 신설 ${report.added} · 삭제 ${report.removed}${report.renumbered ? ` · 번호만 바뀜 ${report.renumbered}` : ''}`);
                printNotices([...(oldIr.notices || []), ...(newIr.notices || [])]);
                if (report.degraded) {
                    console.error('  ! 문서가 커서 정밀 대조를 생략하고 순서대로 짝지었습니다. 결과를 확인하세요.');
                    failed++;
                }
                if (!validation.pass) {
                    console.error(`  ! 구조 검증 경고 ${validation.issues.length}건`);
                    failed++;
                }
                continue;
            }

            // ── 역방향: HWPX → Markdown/HTML ──
            if (o.to) {
                if (path.extname(input).toLowerCase() !== '.hwpx') {
                    throw new Error(`--to는 .hwpx 입력에만 씁니다: ${path.extname(input) || '(확장자 없음)'}`);
                }
                const outPath = outputPathFor(input, o);
                const { text, stats, notices } = await hwpxToText(input, o);
                writeOutput(outPath, text, o.force);
                const outRel = path.relative(process.cwd(), outPath) || outPath;
                log(`✓ ${rel} → ${outRel}`);
                log(`  ${Buffer.byteLength(text).toLocaleString()}B · 문단 ${stats.paragraphs} · 표 ${stats.tables} · 링크 ${stats.links} · 그림 ${stats.images}`);
                if (stats.images > 0) {
                    log(`  ! 그림 ${stats.images}개는 파일명만 참조합니다(바이트는 내보내지 않음).`);
                }
                printNotices(notices);
                continue;
            }

            const ir = await prepareIr(await fileToIr(input, o), {
                baseDir: path.dirname(path.resolve(input)), title: o.title || '',
                fallbackTitle: path.basename(input, path.extname(input)),
            });
            if (o.summary) ir.summary = o.summary;
            if (o.keywords) ir.keywords = o.keywords;
            applyTableHeaderBg(ir, o.tableHeaderBg);

            const { bytes, validation, notices } = await irToHwpx(ir, {
                fontName: o.fontName,
                fontSize: o.fontSize,
                marginsMm: o.marginsMm,
                paperSize: o.paperSize,
                orientation: o.orientation,
                lineSpacingPercent: o.lineSpacingPercent,
                options: { showHorizontalRules: o.showHorizontalRules, pageNumber: o.pageNumber, ...sourceOptions(input, o) },
            });

            const outPath = outputPathFor(input, o);
            writeOutput(outPath, bytes, o.force);

            const m = validation.metrics || {};
            const outRel = path.relative(process.cwd(), outPath) || outPath;
            log(`✓ ${rel} → ${outRel}`);
            log(`  ${bytes.length.toLocaleString()}B · 문단 ${m.paragraphs ?? '?'} · 표 ${m.tables ?? 0}`);

            // 빠지거나 바뀐 내용은 -q에서도 보이도록 표준 오류로 알린다(실패는 아니다).
            printNotices(notices);

            if (o.check) {
                const advice = checkDocument(ir);
                log(advice.length ? '  읽기 쉬운 문서 점검' : '  읽기 쉬운 문서 점검: 고칠 점을 찾지 못했습니다.');
                for (const item of advice) log(`    - ${item.message}`);
            }

            // 구조 경고는 삼키지 않는다. 파일은 남기되 종료 코드로 알린다.
            if (!validation.pass) {
                console.error(`  ! 구조 검증 경고 ${validation.issues.length}건:`);
                for (const i of validation.issues.slice(0, 5)) console.error(`    - ${i}`);
                failed++;
            }
        } catch (err) {
            console.error(`✗ ${rel}: ${err.message}`);
            failed++;
        }
    }

    if (o.inputs.length > 1) log(`\n${o.inputs.length - failed}/${o.inputs.length} 성공`);
    if (failed) process.exit(1);
}

main().catch(err => {
    console.error('실행 실패:', err.message || err);
    process.exit(1);
});
