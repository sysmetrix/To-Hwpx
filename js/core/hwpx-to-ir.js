/* ===================================================================
 * [core/hwpx-to-ir.js] HWPX → 공통 IR (왕복 검증용 역파서)
 * ===================================================================
 * 목적은 **기능이 아니라 증명**이다.
 *
 * 지금까지 변환 품질은 "자기 픽스처를 자기 채점기로 잰 점수"였다. 그건
 * 회귀 감지에는 쓸모가 있지만, 제3자가 재현할 수 있는 주장은 아니다.
 * 이 모듈은 우리가 만든 HWPX를 **다시 읽어** IR로 되돌린다. 그러면
 *
 *     IR → HWPX → IR′
 *
 * 의 왕복에서 무엇이 살아남고 무엇이 사라지는지 기계적으로 잴 수 있다.
 * 살아남지 못한 것은 그 자체로 "이 형식으로는 표현되지 않았다"는 뜻이다.
 *
 * ⚠ 우리가 만든 HWPX는 렌더러의 paraPr/charPr id 규약을 되짚어 읽는다.
 *   규약을 바꾸면 여기도 함께 바꿔야 하고, 그 사실은 왕복 게이트로 드러난다.
 *   한글이 저장한 문서는 id 뜻이 문서마다 다르므로 header.xml의 정의(개요·글머리·
 *   정렬)로 판단하고, 읽지 못한 것은 notices로 알린다. 범용 리더는 아니다.
 *
 * ⚠ 생성 경로와 계통이 다르지 않다. 둘 다 한컴 공개 OWPML 기준이며
 *   rhwp(리버스 엔지니어링 산물)를 쓰지 않는다.
 * ===================================================================*/

'use strict';

import { requireZip, toZipInput, readZipText } from './runtime.js';

// ─────────────────────────────────────────────────────────────────────────
// [렌더러 규약] js/hwpx.js가 쓰는 id 의미. 두 파일은 함께 바뀐다.
// ─────────────────────────────────────────────────────────────────────────

/** paraPr id → 블록 의미 */
const PARA_ROLE = {
    0: { kind: 'para' },
    1: { kind: 'heading', level: 1 },
    2: { kind: 'heading', level: 2 },
    3: { kind: 'heading', level: 3 },
    4: { kind: 'heading', level: 4 },
    15: { kind: 'heading', level: 5 },
    16: { kind: 'heading', level: 6 },
    5: { kind: 'list', level: 0 },
    17: { kind: 'list', level: 1 },
    18: { kind: 'list', level: 2 },
    7: { kind: 'cell', align: 'center' },
    10: { kind: 'cell', align: 'left' },
    11: { kind: 'cell', align: 'right' },
    9: { kind: 'blank' },
    12: { kind: 'para', align: 'center' },
    13: { kind: 'para', align: 'right' },
    14: { kind: 'code' },
    19: { kind: 'quote' },
};

/**
 * 목록 마커 — 렌더러가 붙이는 문자열. 역파싱 때 떼어낸다.
 * 글머리는 js/hwpx.js의 bullets = ['· ', '◦ ', '▪ '], 태스크는 ▣/□,
 * 순서 목록은 "N. "이다. 렌더러의 마커를 바꾸면 여기도 함께 바꿔야 하고,
 * 놓치면 왕복 게이트가 텍스트 불일치로 잡는다.
 */
const LIST_MARKER = /^(?:[·•◦▪]\s|[▣□]\s|\d+[.)]\s)/;

const NS = {
    hp: 'http://www.hancom.co.kr/hwpml/2011/paragraph',
    hs: 'http://www.hancom.co.kr/hwpml/2011/section',
    hh: 'http://www.hancom.co.kr/hwpml/2011/head',
    hc: 'http://www.hancom.co.kr/hwpml/2011/core',
};

/** 우리 렌더러가 쓴 파일인지. 한글이 다시 저장하면 version.xml의 판 번호가 바뀐다. */
const isOwnVersion = xml => /major="5" minor="0" micro="5" buildNumber="0" os="1" application="Hancom Office Hangul"/.test(xml);

/** 한글이 저장한 문서의 문단 모양 → 의미. 정의에 적힌 것만 쓰고 추측하지 않는다. */
function readParaRoles(headerDoc) {
    const roles = {};
    for (const pr of headerDoc ? descendants(headerDoc, 'paraPr') : []) {
        const heading = childElements(pr, 'heading')[0];
        const type = heading?.getAttribute('type');
        const level = Number(heading?.getAttribute('level')) || 0;
        const align = { CENTER: 'center', RIGHT: 'right' }[childElements(pr, 'align')[0]?.getAttribute('horizontal')];
        roles[pr.getAttribute('id')] = type === 'OUTLINE' ? { kind: 'heading', level: Math.min(level + 1, 6) }
            : type === 'BULLET' || type === 'NUMBER' ? { kind: 'list', level: Math.min(level, 2), ordered: type === 'NUMBER' }
                : { kind: 'para', ...(align ? { align } : {}) };
    }
    return roles;
}

/** XML 파서 — 호스트마다 다르므로 주입받거나 전역에서 찾는다. */
function getParser(explicit) {
    if (explicit) return explicit;
    if (typeof globalThis !== 'undefined' && globalThis.DOMParser) {
        const DP = globalThis.DOMParser;
        return (xml) => new DP().parseFromString(xml, 'application/xml');
    }
    return null;
}

function localName(node) {
    return (node && (node.localName || node.nodeName || '')).replace(/^.*:/, '');
}

function childElements(node, name = null) {
    const out = [];
    for (const c of Array.from(node?.childNodes || [])) {
        if (c.nodeType !== 1) continue;
        if (name && localName(c) !== name) continue;
        out.push(c);
    }
    return out;
}

function descendants(node, name) {
    const out = [];
    (function walk(n) {
        for (const c of Array.from(n?.childNodes || [])) {
            if (c.nodeType !== 1) continue;
            if (localName(c) === name) out.push(c);
            walk(c);
        }
    })(node);
    return out;
}

/** 직계 자손 중 특정 이름 — 중첩 표가 외부 표로 새는 것을 막는다. */
function nearestAncestor(node, name) {
    let p = node?.parentNode;
    while (p && p.nodeType === 1) {
        if (localName(p) === name) return p;
        p = p.parentNode;
    }
    return null;
}

// ─────────────────────────────────────────────────────────────────────────
// [run 복원]
// ─────────────────────────────────────────────────────────────────────────

/**
 * charPr 정의를 읽어 id → 서식으로 만든다.
 * 서식은 header.xml에만 있으므로 section만 보고는 굵게/색을 알 수 없다.
 */
function readCharProperties(headerDoc, own = false) {
    const map = new Map();
    if (!headerDoc) return map;
    for (const cp of descendants(headerDoc, 'charPr')) {
        const id = cp.getAttribute('id');
        if (id == null) continue;
        const color = (cp.getAttribute('textColor') || '').toUpperCase();
        // 우리 파일의 문장 안 코드. v4.22.5까지는 코드 상자와 같은 6번(흰 글자)이었다.
        if (own && (id === '6' || (id === '13' && cp.getAttribute('shadeColor') === '#EEF1F4'))) {
            map.set(id, { code: true });
            continue;
        }
        map.set(String(id), {
            bold: childElements(cp, 'bold').length > 0,
            italic: childElements(cp, 'italic').length > 0,
            // 한글은 쓰지 않는 밑줄·취소선도 NONE으로 적어 둔다. 취소선은 3D로 적는 판도 있다.
            underline: childElements(cp, 'underline').some(el => el.getAttribute('type') !== 'NONE'),
            strike: childElements(cp, 'strikeout').some(el => !['NONE', '3D'].includes(el.getAttribute('shape'))),
            color: color && color !== '#000000' ? color : null,
            heightHwp: Number(cp.getAttribute('height')) || null,
            // 굵게를 별도 Bold 폰트 face로 표현하는 경로도 있다(getBoldFontName).
            fontFace: childElements(cp, 'fontRef')[0]?.getAttribute('hangul') ?? null,
        });
    }
    return map;
}

/** 각주·머리말·꼬리말 안의 문단들을 평문으로 읽는다. */
function readNoteText(noteEl) {
    return childElements(childElements(noteEl, 'subList')[0], 'p')
        .map(p => childElements(p, 'run').flatMap(run => childElements(run, 't')).map(readTextNode).join(''))
        .join('\n').trim();
}

/** 수식. 우리가 만든 문서는 설명에 LaTeX 원문이 있고, 다른 문서는 한글 수식 스크립트만 있다. */
function readEquation(eqEl) {
    const equation = (childElements(eqEl, 'script')[0]?.textContent || '').trim();
    if (!equation) return null;
    const latex = /^수식: ([\s\S]+)$/.exec((childElements(eqEl, 'shapeComment')[0]?.textContent || '').trim());
    return { text: latex ? latex[1] : equation, equation };
}

/** 문단 안의 run들을 {text, bold, ...} 배열로 되돌린다. 하이퍼링크 구간도 복원한다. */
function readRuns(paraEl, charMap, boldFaceIds) {
    const runs = [];
    let activeHref = null;

    for (const child of childElements(paraEl)) {
        const name = localName(child);

        if (name === 'ctrl') {
            // 하이퍼링크 필드는 fieldBegin ... fieldEnd로 감싸인다.
            for (const f of childElements(child)) {
                const fn = localName(f);
                if (fn === 'fieldBegin' && (f.getAttribute('type') || '').toUpperCase() === 'HYPERLINK') {
                    activeHref = readHyperlinkTarget(f);
                } else if (fn === 'fieldEnd') {
                    activeHref = null;
                }
            }
            continue;
        }

        if (name !== 'run') continue;

        // run 안에도 ctrl(fieldBegin/End)이 들어갈 수 있다.
        for (const f of descendants(child, 'fieldBegin')) {
            if ((f.getAttribute('type') || '').toUpperCase() === 'HYPERLINK') {
                activeHref = readHyperlinkTarget(f);
            }
        }

        const charId = String(child.getAttribute('charPrIDRef') ?? '0');
        const fmt = charMap.get(charId) || {};
        let text = '';
        const flushText = () => {
            if (!text) return;
            const run = { text };
            if (fmt.bold || (fmt.fontFace && boldFaceIds.has(String(fmt.fontFace)))) run.bold = true;
            if (fmt.italic) run.italic = true;
            if (fmt.underline) run.underline = true;
            if (fmt.strike) run.strike = true;
            if (fmt.color) run.color = fmt.color;
            if (fmt.code) run.code = true;
            if (activeHref) run.href = activeHref;
            runs.push(run);
            text = '';
        };
        // 한 run 안에 글자와 각주가 섞일 수 있으므로 순서대로 읽는다.
        for (const part of childElements(child)) {
            if (localName(part) === 't') text += readTextNode(part);
            else if (localName(part) === 'equation') {
                flushText();
                const run = readEquation(part);
                if (run) runs.push(run);
            }
            else if (localName(part) === 'ctrl') {
                for (const note of childElements(part, 'footNote')) {
                    flushText();
                    runs.push({ text: '', footnote: readNoteText(note) });
                }
            }
        }
        flushText();

        if (descendants(child, 'fieldEnd').length) activeHref = null;
    }

    return runs;
}

/**
 * hp:parameters에서 URL을 꺼낸다.
 *
 * Path에는 원본 URL이 그대로, Command에는 `\` 이스케이프와 `;1;0;1;` 꼬리가
 * 붙은 형태가 들어간다(js/hwpx.js hyperlinkCommand). **Path를 먼저 본다** —
 * XML 순서상 Command가 앞에 있어 단순 순회로 집으면 `https\://...`를 얻는다.
 */
function readHyperlinkTarget(fieldBeginEl) {
    const params = descendants(fieldBeginEl, 'stringParam');

    for (const p of params) {
        if ((p.getAttribute('name') || '').toLowerCase() !== 'path') continue;
        const v = (p.textContent || '').trim();
        if (v) return v;
    }

    // Path가 없을 때만 Command에서 되살린다(이스케이프와 꼬리를 벗긴다).
    for (const p of params) {
        if ((p.getAttribute('name') || '').toLowerCase() !== 'command') continue;
        const v = (p.textContent || '').trim();
        if (v) return v.split(';')[0].replace(/\\([\\:?])/g, '$1').trim() || null;
    }

    // 일부 경로는 파라미터를 단순 텍스트로 둔다.
    const m = /(https?:\/\/[^\s;]+|mailto:[^\s;]+)/i.exec((fieldBeginEl.textContent || '').trim());
    return m ? m[1] : null;
}

/**
 * `hp:t`의 내용을 순서대로 읽는다.
 *
 * 수동 줄바꿈과 탭은 `hp:t`의 **자식**으로 들어간다 — `hp:run`의 형제가 아니다.
 *
 *   <hp:t>첫 줄<hp:lineBreak/><hp:lineBreak/>둘째 줄</hp:t>
 *
 * 따라서 `textContent`만 읽으면 "첫 줄둘째 줄"이 되어 줄바꿈이 소리 없이
 * 사라지고, `hp:run`에서 lineBreak를 찾으면 하나도 발견하지 못한다
 * (실제로 그렇게 틀렸고 왕복 게이트가 잡아냈다).
 * 자식 노드를 순서대로 훑어 위치까지 보존한다.
 */
function readTextNode(tEl) {
    let out = '';
    for (const n of Array.from(tEl?.childNodes || [])) {
        if (n.nodeType === 3 || n.nodeType === 4) {          // text / CDATA
            out += n.nodeValue ?? '';
        } else if (n.nodeType === 1) {
            const ln = localName(n);
            if (ln === 'lineBreak') out += '\n';
            else if (ln === 'tab') out += '\t';
            else out += n.textContent ?? '';
        }
    }
    return out;
}

/** 한글은 같은 서식의 글도 여러 run으로 쪼개 저장한다. 이어 붙여야 강조 표시가 끊기지 않는다. */
function joinSameRuns(runs) {
    const format = ({ text: _text, ...rest }) => JSON.stringify(rest);
    const out = [];
    for (const run of runs) {
        const last = out[out.length - 1];
        if (last && !run.footnote && !run.equation && !last.footnote && !last.equation && format(last) === format(run)) last.text += run.text;
        else out.push({ ...run });
    }
    return out;
}

function runsToText(runs) {
    return runs.map(r => r.text).join('');
}

/**
 * 목록 마커를 runs에서 떼어낸다.
 * 렌더러가 마커를 앞선 별도 run으로 넣으므로 보통 첫 run 전체가 마커다.
 * 마커와 본문이 한 run에 섞인 경우에도 앞부분만 잘라낸다.
 */
function stripMarkerFromRuns(runs) {
    if (!runs.length) return runs;
    const first = runs[0];
    const stripped = first.text.replace(LIST_MARKER, '');
    if (stripped === first.text) return runs;          // 마커 없음
    if (!stripped) return runs.slice(1);               // 마커 전용 run
    return [{ ...first, text: stripped }, ...runs.slice(1)];
}

/**
 * 마커가 무엇을 뜻하는지 읽는다.
 *
 * 마커는 단순 장식이 아니라 정보다 — "1. "은 순서 목록, "▣/□"는 태스크와
 * 그 상태를 뜻한다. 떼어내기만 하고 버리면 HWPX를 Markdown으로 되돌릴 때
 * 순서 목록이 글머리 목록이 되고 체크박스가 사라진다.
 */
function readMarkerMeta(text) {
    const m = LIST_MARKER.exec(text || '');
    if (!m) return {};
    const marker = m[0];
    if (/^\d+[.)]/.test(marker)) {
        return { ordered: true, marker: parseInt(marker, 10) };
    }
    if (marker.startsWith('▣')) return { task: true, checked: true };
    if (marker.startsWith('□')) return { task: true, checked: false };
    return {};
}

// ─────────────────────────────────────────────────────────────────────────
// [블록 복원]
// ─────────────────────────────────────────────────────────────────────────

/** 칸을 runs로 돌려줄 만한 서식 */
const RUN_MARKS = ['bold', 'italic', 'underline', 'strike', 'code', 'color', 'href', 'footnote', 'equation'];

/**
 * 표를 되돌린다.
 *
 * 머리행 표시는 **행이 아니라 셀**(`hp:tc@header`)에 있다. 행에서 찾으면
 * 항상 머리행이 없다고 판정한다(실제로 처음에 그렇게 틀렸다).
 *
 * 코드 블록은 렌더러가 표로 표현한다(AGENTS.md 참조). 따라서 구조만으로는
 * 표와 구분되지 않는다. 셀 문단의 paraPr가 코드 전용 id(14)인지로 가른다.
 */
function readTable(tblEl, charMap, boldFaceIds, own = true, stats = {}) {
    const rows = [];
    let codeParaCount = 0;
    let totalParaCount = 0;

    for (const tr of descendants(tblEl, 'tr')) {
        // 중첩 표의 행이 외부 표로 새지 않게 가장 가까운 tbl 조상을 확인한다.
        if (nearestAncestor(tr, 'tbl') !== tblEl) continue;
        const cells = [];
        let rowIsHeader = false;

        for (const tc of descendants(tr, 'tc')) {
            if (nearestAncestor(tc, 'tr') !== tr) continue;
            if (tc.getAttribute('header') === '1') rowIsHeader = true;

            const span = childElements(tc, 'cellSpan')[0];
            const colSpan = Number(span?.getAttribute('colSpan')) || 1;
            const rowSpan = Number(span?.getAttribute('rowSpan')) || 1;

            const paras = [];
            const cellRuns = [];
            for (const sub of childElements(tc, 'subList')) {
                for (const p of childElements(sub, 'p')) {
                    totalParaCount++;
                    if (own && Number(p.getAttribute('paraPrIDRef')) === 14) codeParaCount++;
                    const runs = readRuns(p, charMap, boldFaceIds);
                    if (cellRuns.length) cellRuns.push({ text: '\n' });
                    cellRuns.push(...runs);
                    paras.push(runsToText(runs));
                    // 표 안의 표와 그림은 IR 칸에 담을 자리가 없다. 글은 풀어 쓰고 개수를 알린다.
                    for (const inner of descendants(p, 'tbl').filter(t => nearestAncestor(t, 'tbl') === tblEl)) {
                        const nested = readTable(inner, charMap, boldFaceIds, own, stats);
                        stats.nestedTables = (stats.nestedTables || 0) + 1;
                        if (nested.type === 'code') { paras.push(nested.text); continue; }
                        for (const row of [nested.header || [], ...nested.rows]) if (row.length) paras.push(row.map(c => c.text).join('\t'));
                    }
                    stats.cellImages = (stats.cellImages || 0) + descendants(p, 'pic').filter(pic => nearestAncestor(pic, 'tbl') === tblEl).length;
                }
            }
            const cell = { text: paras.join('\n').trim() };
            // 머리행의 굵게는 렌더러가 붙인 것이다. 표 안의 표를 풀어 쓴 칸은 text가 더 온전하다.
            const plain = tc.getAttribute('header') === '1' ? cellRuns.map(run => ({ ...run, bold: false })) : cellRuns;
            if (runsToText(plain).trim() === cell.text && plain.some(run => RUN_MARKS.some(mark => run[mark]))) cell.runs = plain;
            if (colSpan > 1) cell.colSpan = colSpan;
            if (rowSpan > 1) cell.rowSpan = rowSpan;
            cells.push(cell);
        }
        if (cells.length) rows.push({ cells, header: rowIsHeader });
    }

    // 셀 문단이 전부 코드 문단이면 코드 블록이다(단일 셀 표로 렌더된다).
    if (totalParaCount > 0 && codeParaCount === totalParaCount) {
        const text = rows.map(r => r.cells.map(c => c.text).join('\t')).join('\n');
        return { type: 'code', text };
    }

    const headerRow = rows.length && rows[0].header ? rows.shift() : null;
    return {
        type: 'table',
        ...(headerRow ? { header: headerRow.cells } : {}),
        rows: rows.map(r => r.cells),
    };
}

function readImage(picEl) {
    const img = descendants(picEl, 'img')[0];
    if (!img) return null;
    const sz = descendants(picEl, 'sz')[0] || descendants(picEl, 'curSz')[0];
    return {
        type: 'image',
        binName: img.getAttribute('binaryItemIDRef') || null,
        widthHwp: Number(sz?.getAttribute('width')) || null,
        heightHwp: Number(sz?.getAttribute('height')) || null,
        // 한글이 자동으로 넣는 설명(파일 이름·크기)은 그림 설명이 아니다.
        alt: (childElements(picEl, 'shapeComment')[0]?.textContent || '').trim().replace(/^그림입니다\.[\s\S]*$/, ''),
    };
}

// ─────────────────────────────────────────────────────────────────────────
// [진입점]
// ─────────────────────────────────────────────────────────────────────────

/**
 * HWPX 바이트를 공통 IR로 되돌린다.
 *
 * @param {Blob|ArrayBuffer|Uint8Array} input
 * @param {{parseXml?:(xml:string)=>any}} [options]
 * @returns {Promise<{ir:object, stats:object, notices:{code:string,count:number,message:string}[]}>}
 */
export async function hwpxToIr(input, options = {}) {
    const parseXml = getParser(options.parseXml);
    if (!parseXml) {
        throw new Error('XML 파서를 찾지 못했습니다. options.parseXml을 주입하세요.');
    }

    const zip = await requireZip().loadAsync(await toZipInput(input));
    const sectionNames = Object.keys(zip.files).filter(name => /^Contents\/section\d+\.xml$/.test(name))
        .sort((x, y) => parseInt(x.replace(/\D/g, ''), 10) - parseInt(y.replace(/\D/g, ''), 10));
    if (!sectionNames.length) throw new Error('Contents/section0.xml이 없습니다.');

    const sectionDocs = [];
    for (const name of sectionNames) sectionDocs.push(parseXml(await readZipText(zip, name)));
    const headerXml = await readZipText(zip, 'Contents/header.xml');
    const headerDoc = headerXml ? parseXml(headerXml) : null;
    const own = isOwnVersion(await readZipText(zip, 'version.xml'));
    const roles = own ? PARA_ROLE : readParaRoles(headerDoc);

    const charMap = readCharProperties(headerDoc, own);

    // 굵게를 별도 Bold 폰트 face로 표현하는 경로 — face id 1이 그 자리다.
    const boldFaceIds = new Set(own ? ['1'] : []);

    // 제목은 문서 정보(content.hpf)에 있다. 미리보기 텍스트에는 본문도 들어가므로 첫 줄만 쓴다.
    const packageXml = await readZipText(zip, 'Contents/content.hpf');
    const packageDoc = packageXml ? parseXml(packageXml) : null;
    const previewText = await readZipText(zip, 'Preview/PrvText.txt');
    const title = (packageDoc && descendants(packageDoc, 'title')[0]?.textContent.trim())
        || previewText.trim().split(/\r?\n/)[0];

    const paragraphs = sectionDocs.flatMap(doc => childElements(descendants(doc, 'sec')[0] || doc.documentElement, 'p'));
    const layout = readSectionLayout(sectionDocs, paragraphs);
    const blocks = [];
    const stats = { paragraphs: 0, tables: 0, images: 0, links: 0, lineBreaks: 0 };

    const pendingBreaks = [];
    let textBoxes = 0, objects = 0;
    for (const p of paragraphs) {
        stats.paragraphs++;
        if (layout.has(p)) blocks.push(layout.get(p));
        const blockStart = blocks.length;
        const breakBefore = p.getAttribute('pageBreak') === '1' ? 'page' : p.getAttribute('columnBreak') === '1' ? 'column' : null;
        // 이 문단에서 나온 첫 블록이 정해진 뒤에 붙인다.
        if (breakBefore) pendingBreaks.push([blockStart, breakBefore]);
        const paraId = Number(p.getAttribute('paraPrIDRef') ?? 0);
        const role = roles[paraId] || { kind: 'para' };

        // 표는 문단 안의 ctrl로 들어간다.
        // 한글 문서는 한 문단에 글과 표·그림이 함께 있을 수 있어 글을 먼저 읽는다.
        const outside = el => nearestAncestor(el, 'tbl') === null;
        const tbls = descendants(p, 'tbl').filter(outside);
        const pics = descendants(p, 'pic').filter(outside);
        const boxes = descendants(p, 'drawText').filter(outside);
        const runs = own ? readRuns(p, charMap, boldFaceIds) : joinSameRuns(readRuns(p, charMap, boldFaceIds));
        const text = runsToText(runs);
        const pushObjects = () => {
            for (const t of tbls) {
                blocks.push(readTable(t, charMap, boldFaceIds, own, stats));
                stats.tables++;
            }
            for (const pic of pics) {
                const img = readImage(pic);
                if (img) { blocks.push(img); stats.images++; }
            }
            for (const box of boxes) {
                textBoxes++;
                for (const inner of descendants(box, 'p').filter(outside)) {
                    const innerRuns = readRuns(inner, charMap, boldFaceIds);
                    if (runsToText(innerRuns).trim()) blocks.push({ type: 'para', text: runsToText(innerRuns), runs: innerRuns });
                }
            }
            objects += ['ole', 'chart', 'video', 'textart'].reduce((sum, name) => sum + descendants(p, name).length, 0);
        };
        const hasObjects = tbls.length || pics.length || boxes.length;
        if (hasObjects && !text.trim()) { pushObjects(); continue; }
        stats.links += runs.filter(r => r.href).length;
        stats.lineBreaks += (text.match(/\n/g) || []).length;

        if (!text.trim() && !runs.some(r => r.footnote)) {
            blocks.push({ type: 'blank' });
            continue;
        }

        switch (role.kind) {
            case 'heading':
                blocks.push({ type: 'heading', level: role.level, text, runs });
                break;
            case 'list': {
                // 마커는 렌더러가 **별도 run**으로 앞에 붙인다. text에서만 떼면
                // runs에는 그대로 남아, runs를 우선하는 소비자가 마커를 다시 본다.
                // 둘이 어긋나지 않도록 같은 규칙으로 함께 떼어낸다.
                blocks.push({
                    type: 'list-item',
                    level: role.level,
                    text: own ? text.replace(LIST_MARKER, '') : text,
                    runs: own ? stripMarkerFromRuns(runs) : runs,
                    ...(own ? readMarkerMeta(text) : { ordered: role.ordered }),
                });
                break;
            }
            case 'code':
                blocks.push({ type: 'code-line', text });
                break;
            case 'quote':
                blocks.push({ type: 'quote', text, runs });
                break;
            case 'blank':
                blocks.push({ type: 'blank' });
                break;
            default:
                blocks.push({ type: 'para', text, runs, ...(role.align ? { align: role.align } : {}) });
        }
        if (hasObjects) pushObjects();
    }

    for (const [index, kind] of pendingBreaks) if (blocks[index]) blocks[index].breakBefore = kind;

    // 렌더러는 문서 제목을 가운데 굵은 문단으로 찍는다. 되읽을 때는 제목으로 돌려놓는다.
    const first = blocks.find(block => block.type !== 'blank');
    if (own && first?.type === 'para' && first.align === 'center' && first.text.trim() === title && first.runs.every(run => run.bold)) {
        delete first.align;
        Object.assign(first, { type: 'heading', level: 1 });
    }

    // 머리말·꼬리말은 구역 문단 안의 컨트롤이다. 첫 번째 것만 문서 전체 값으로 쓴다.
    const furniture = {};
    for (const area of ['header', 'footer']) {
        const el = descendants(sectionDocs[0], area)[0] || (layout.size ? null : sectionDocs.flatMap(doc => descendants(doc, area))[0]);
        const text = el ? readNoteText(el) : '';
        if (text) furniture[area] = text;
    }

    return {
        ir: { title, doc_type: 'plain', ...furniture, ...layout.first, blocks },
        stats,
        notices: [
            [stats.nestedTables, 'NESTED_TABLE_FLATTENED', '표 안의 표는 글자로 풀어 읽었습니다.'],
            [stats.cellImages, 'CELL_IMAGE_SKIPPED', '표 안의 그림은 읽지 않았습니다.'],
            [textBoxes, 'TEXT_BOX_MOVED', '글상자의 글은 본문 문단으로 옮겨 읽었습니다. 순서가 원본과 다를 수 있습니다.'],
            [objects, 'OBJECT_SKIPPED', '차트·동영상 같은 개체는 읽지 않았습니다.'],
            [own ? 0 : 1, 'EXTERNAL_DOCUMENT', '한글에서 저장한 문서입니다. 자동 번호의 글자와 복잡한 개체는 빠질 수 있으니 원본과 대조하세요.'],
        ].filter(([count]) => count > 0).map(([count, code, message]) => ({ code, count, message })),
    };
}

/** 단 정의 → IR columns. 한 단이면 null. */
function readColumns(root, bodyWidth) {
    const el = descendants(root, 'colPr')[0];
    const count = Number(el?.getAttribute('colCount')) || 1;
    if (count < 2) return null;
    const sizes = childElements(el, 'colSz').map(size => ({
        width: Math.round(Number(size.getAttribute('width')) * bodyWidth / 32768),
        gap: Math.round(Number(size.getAttribute('gap')) * bodyWidth / 32768),
    }));
    return {
        count, gapHwp: Number(el.getAttribute('sameGap')) || 0,
        ...(sizes.length === count ? { sizes } : {}),
        ...(childElements(el, 'colLine').length ? { line: true } : {}),
        ...(el.getAttribute('type') === 'BALANCED_NEWSPAPER' ? { balanced: true } : {}),
    };
}

/**
 * 둘째 구역부터의 용지·단·머리말과 구역 안의 단 변경을 `section` 블록으로 만든다.
 * 구역이 하나이고 한 단이면 비어 있어, 보통 문서의 IR은 달라지지 않는다.
 * @returns {Map<object, object> & {first?:object}} 문단 → 그 앞에 넣을 블록
 */
function readSectionLayout(sectionDocs, paragraphs) {
    const layout = new Map();
    const topLevel = new Set(paragraphs);
    const state = { header: '', footer: '', pageNumber: '' };   // 한글은 뒤 구역에서 바꾸기 전까지 이어 쓴다
    let bodyWidth = 0;
    const POSITIONS = { BOTTOM_CENTER: 'center', BOTTOM_RIGHT: 'right' };
    for (const [index, doc] of sectionDocs.entries()) {
        for (const p of childElements(descendants(doc, 'sec')[0] || doc.documentElement, 'p')) {
            if (!topLevel.has(p)) continue;
            const ctrls = childElements(p, 'run').flatMap(run => childElements(run, 'ctrl'));
            const secPr = childElements(p, 'run').flatMap(run => childElements(run, 'secPr'))[0];
            const direct = name => ctrls.flatMap(ctrl => childElements(ctrl, name))[0];
            for (const name of ['header', 'footer']) if (direct(name)) state[name] = readNoteText(direct(name));
            if (direct('pageNum')) state.pageNumber = POSITIONS[direct('pageNum').getAttribute('pos')] || '';
            const furniture = Object.fromEntries(Object.entries(state).filter(([, value]) => value));

            let pageSetup;
            if (secPr) {
                const page = descendants(secPr, 'pagePr')[0];
                const margin = page && childElements(page, 'margin')[0];
                if (page && margin) {
                    const marginsHwp = Object.fromEntries(['left', 'right', 'top', 'bottom', 'header', 'footer'].map(side => [side, Number(margin.getAttribute(side)) || 0]));
                    const landscape = page.getAttribute('landscape') === 'NARROWLY';
                    pageSetup = { widthHwp: Number(page.getAttribute('width')), heightHwp: Number(page.getAttribute('height')), orientation: landscape ? 'landscape' : 'portrait', marginsHwp };
                    bodyWidth = (landscape ? pageSetup.heightHwp : pageSetup.widthHwp) - marginsHwp.left - marginsHwp.right;
                }
            }
            const colPr = ctrls.find(ctrl => childElements(ctrl, 'colPr').length);
            const columns = colPr ? readColumns(colPr, bodyWidth) : null;
            const pageStart = secPr ? Number(descendants(secPr, 'startNum')[0]?.getAttribute('page')) || 0 : 0;
            const extra = { ...(columns ? { columns } : {}), ...(pageStart ? { pageStart } : {}) };
            if (secPr && index === 0) layout.first = { ...extra, ...(sectionDocs.length > 1 ? { pageSetup, ...(state.pageNumber ? { pageNumber: state.pageNumber } : {}) } : {}) };
            else if (secPr) layout.set(p, { type: 'section', pageSetup, ...furniture, ...extra });
            else if (colPr) layout.set(p, { type: 'section', continuous: true, ...furniture, ...extra });
        }
    }
    return layout;
}

/**
 * 연속한 list-item / code-line을 원래 블록 모양(list, code)으로 다시 묶는다.
 * 왕복 비교에서 "구조"를 보려면 이 단계가 필요하다.
 */
export function coalesceBlocks(blocks) {
    const out = [];
    for (const b of blocks) {
        const last = out[out.length - 1];
        if (b.type === 'list-item') {
            const item = { text: b.text, level: b.level, runs: b.runs, ...(b.breakBefore ? { breakBefore: b.breakBefore } : {}) };
            if (b.task) { item.task = true; item.checked = !!b.checked; }
            if (b.marker != null) item.marker = b.marker;
            item.ordered = !!b.ordered;

            // 맨 바깥 단계에서 순서 목록과 글머리 목록이 붙어 있으면 다른 목록이다.
            // 하위 단계는 종류가 달라도 같은 목록에 속한다. 나누면 뒤 항목의 번호가 1로 돌아간다.
            const sameKind = last && last.type === 'list' && (b.level > 0 || !!last.ordered === !!b.ordered);
            if (sameKind) {
                last.items.push(item);
            } else {
                out.push({ type: 'list', ...(b.ordered ? { ordered: true } : {}), items: [item] });
            }
            continue;
        }
        if (b.type === 'code-line') {
            if (last && last.type === 'code') {
                last.text += '\n' + b.text;
            } else {
                out.push({ type: 'code', text: b.text });
            }
            continue;
        }
        out.push(b);
    }
    return out;
}
