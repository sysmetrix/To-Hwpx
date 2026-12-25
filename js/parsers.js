/* ===================================================================
 * [parsers.js]  포맷별 입력 파일 → IR(중간 표현 JSON) 변환 파서 모음
 * ===================================================================
 * IR 구조 예시:
 *   {
 *     title: "문서 제목",
 *     doc_type: "official" | "report" | "plain",
 *     blocks: [
 *       { type: "heading", level: 1, text: "제목" },
 *       { type: "para",    text: "본문 단락" },
 *       { type: "list",    items: ["항목 1", "항목 2"] },
 *       { type: "table",   header: ["열1","열2"], rows: [["값1","값2"]] }
 *     ]
 *   }
 *
 * [수정 가이드]
 *   새 포맷 추가 → 이 파일에 parseXxx() 함수 추가 후
 *                  맨 아래 PARSERS 맵에 "확장자" → { fn, ... } 항목 추가
 * ===================================================================*/

import { auditAndNormalizeDocxXml, collectMetrics } from './docx-audit.js';
import { sniffImage, sniffMetafile, sniffRasterImage } from './image-info.js';
import { chartToBlocks, diagramToBlocks, chartBlock, themeColors } from './docx-objects.js';
import { createWordShapes, docGridPitch, lastLineLead, makePictureGap, readWordProps, settleParaGaps } from './para-shape.js';
import { readTableStyles, settleBorders, tableLookup, tableStyleOf } from './table-borders.js';
import { latexToHwpScript, looksLikeInlineMath, mathmlToRun, mathmlToText, ommlToRun } from './equation.js';

'use strict';

// ─────────────────────────────────────────────────────────────────────────
// [공통 유틸] 파서 전반에서 재사용하는 보조 함수들
// ─────────────────────────────────────────────────────────────────────────

/**
 * 이벤트 루프에 제어권을 잠시 넘김(매크로태스크 양보). 큰 DOCX(표·문단 수백 개 이상)를
 * 파싱하는 무거운 동기 루프 중간에 주기적으로 호출해, 브라우저가 "응답 없음" 대화상자를
 * 띄우지 않고 진행률 UI를 계속 그릴 수 있게 한다.
 */
function uiYield() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

/** 텍스트에서 제어 문자(비표시 문자) 제거 — XML 생성 시 오류 방지 */
function sanitize(s) {
    // \x00-\x08 등 XML에서 허용되지 않는 제어 문자를 공백으로 치환
    return String(s || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/** 빈 IR 기본 객체 반환 */
function emptyIR(title = '제목 없음', docType = 'plain') {
    return { title: sanitize(title), doc_type: docType, blocks: [] };
}

/**
 * 변환에서 빠지거나 바뀐 내용을 IR에 적는다. 결과 카드·CLI·MCP가 같은 목록을 보여 준다.
 * 조용히 버리지 않는 것이 규칙이다 — 옮기지 못하면 개수와 함께 남긴다.
 */
export function addNotice(ir, code, message, count = 1) {
    if (!(count > 0)) return;
    ir.notices = ir.notices || [];
    const same = ir.notices.find(notice => notice.code === code);
    if (same) same.count += count;
    else ir.notices.push({ code, count, message });
}

// GFM 각주 처리용 모듈 레벨 Map — parseMd 호출마다 초기화된다.
const _mdFnMap = new Map();

/**
 * YAML frontmatter 추출 (---\n...\n--- 블록).
 * title: 같은 key: value 쌍을 meta 객체로 반환하고, body는 frontmatter 제거 후 본문이다.
 */
function parseFrontmatter(text) {
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!m) return { meta: {}, body: text };
    const meta = {};
    for (const line of m[1].split(/\r?\n/)) {
        const kv = /^([\w-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
        if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^['"]|['"]$/g, '');
    }
    return { meta, body: text.slice(m[0].length) };
}

/** 코드 펜스 밖의 줄에만 fn을 적용한다. 펜스 안은 글자 하나도 바꾸지 않는다. */
function mapMdProseLines(text, fn) {
    let fence = null;
    return text.split('\n').map(line => {
        const mark = /^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?(`{3,}|~{3,})/.exec(line);
        if (fence) {
            if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !line.slice(mark[0].length).trim()) fence = null;
            return line;
        }
        if (mark) { fence = mark[1]; return line; }
        return fn(line);
    }).join('\n');
}

/**
 * "2026. 12. 24."처럼 숫자와 마침표가 이어지는 줄은 Markdown 문법상 겹친 순서 목록이라
 * 날짜가 여러 줄로 쪼개진다. 첫 마침표를 이스케이프해 원문 그대로 둔다.
 */
function protectMdDateLines(text) {
    return mapMdProseLines(text, line =>
        line.replace(/^(\s*(?:>\s*)*(?:[-*+]\s+)?\d{1,4})\.(?=\s+\d{1,2}\.(?:\s|\(|$))/, '$1\\.'));
}

/**
 * GFM 각주 전처리.
 * [^id]: text 정의(들여쓴 이어지는 줄 포함)를 _mdFnMap에 저장하고 본문에서 제거한다.
 * [^id] 참조를 U+FFF9 N U+FFFA 마커로 치환해 markdownInlineRuns에서 footnote run으로 복원한다.
 * 코드 블록과 인라인 코드 안의 [^id]는 건드리지 않는다.
 */
function preProcessMdFootnotes(text) {
    const defs = {};
    let openId = null;
    const body = mapMdProseLines(text, line => {
        const def = /^\[\^([^\]\n]+)\]:[ \t]*(.*)$/.exec(line);
        if (def) {
            openId = def[1].trim();
            defs[openId] = def[2].trim();
            return '';
        }
        if (openId && /^(?: {2,}|\t)\S/.test(line)) {
            defs[openId] = `${defs[openId]} ${line.trim()}`.trim();
            return '';
        }
        openId = null;
        return line;
    });
    return mapMdProseLines(body, line => line.split(/(`+[^`]*`+)/).map((part, index) => index % 2 ? part
        : part.replace(/\[\^([^\]\n]+)\]/g, (whole, id) => {
            const fnText = defs[id.trim()];
            if (fnText === undefined) return whole;
            const idx = _mdFnMap.size;
            _mdFnMap.set(idx, plainMdText(marked.lexer(fnText)));
            return `￹${idx}￺`;
        })).join(''));
}

/**
 * 수식($$…$$, $…$, \\[…\\], \\(…\\))을 각주와 같은 자리 표시로 바꾼다.
 * Markdown 해석을 거치면 _·\\·* 가 사라지므로 먼저 떼어 둔다. 옮기지 못하는 수식은 원문 글자로 남긴다.
 */
let _mdKeptMath = 0;
function preProcessMdMath(text) {
    _mdFnMap.clear();
    _mdKeptMath = 0;
    if (!/\$|\\[([]/.test(text)) return text;
    const store = (latex, raw) => {
        const result = latexToHwpScript(latex);
        if (!result.script) _mdKeptMath++;
        const idx = _mdFnMap.size;
        _mdFnMap.set(idx, result.script ? { text: latex.trim(), equation: result.script } : { text: raw });
        return `\uFFF9${idx}\uFFFA`;
    };
    const DROP = '\u0000';
    let open = null;
    const out = mapMdProseLines(text, line => {
        if (open) {
            const end = line.indexOf(open.close);
            if (end < 0) { open.lines.push(line); return DROP; }
            open.lines.push(line.slice(0, end));
            const latex = open.lines.join('\n');
            const rest = line.slice(end + 2);
            const lead = open.lead;
            open = null;
            return `${lead}${store(latex, `$$${latex}$$`)}${rest}`;
        }
        const whole = /^(\s*)(?:\$\$(.+?)\$\$|\\\[(.+?)\\\])\s*$/.exec(line);
        if (whole) return `${whole[1]}${store(whole[2] ?? whole[3], line.trim())}`;
        const start = /^(\s*)(\$\$|\\\[)(?!.*(?:\$\$|\\\]))(.*)$/.exec(line);
        if (start) { open = { lead: start[1], close: start[2] === '$$' ? '$$' : '\\]', lines: [start[3]] }; return DROP; }
        return line.split(/(`+[^`]*`+)/).map((part, index) => index % 2 ? part : part
            .replace(/\\\((.+?)\\\)/g, (raw, latex) => store(latex, raw))
            .replace(/(?<![\\$])\$([^$\n]+?)(?<!\\)\$(?!\$)/g, (raw, latex, at, full) =>
                (looksLikeInlineMath(latex, full[at + raw.length]) ? store(latex, raw) : raw))).join('');
    });
    if (open) { _mdFnMap.clear(); _mdKeptMath = 0; return text; }   // 닫히지 않은 수식 — 원문을 그대로 둔다
    return out.replace(/\u0000\n?/g, '');
}

/** "~"는 한국어에서 범위 기호(1~3월)다. 취소선은 물결표 두 개(~~)일 때만 인정한다. */
let _markedConfigured = false;
function configureMarked() {
    if (_markedConfigured || typeof marked.use !== 'function') return;
    marked.use({ tokenizer: { del(src) { return src.startsWith('~~') ? false : undefined; } } });
    _markedConfigured = true;
}

/**
 * 텍스트를 GFM 각주 마커(￹N￺)로 분리해 footnote run과 일반 run을 섞어 반환.
 * 각주가 없으면 splitInlineEmphasis를 그대로 위임한다.
 */
function splitWithFnRefs(text) {
    if (!_mdFnMap.size || !text.includes('￹')) return splitInlineEmphasis(text);
    const re = /￹(\d+)￺/g;
    const parts = [];
    let last = 0, m;
    while ((m = re.exec(text)) !== null) {
        if (m.index > last) parts.push(...splitInlineEmphasis(text.slice(last, m.index)));
        const fnText = _mdFnMap.get(Number(m[1]));
        if (fnText && typeof fnText === 'object') parts.push({ ...fnText });
        else if (fnText != null) parts.push({ text: '', footnote: fnText });
        last = re.lastIndex;
    }
    if (last < text.length) parts.push(...splitInlineEmphasis(text.slice(last)));
    return parts.length ? parts : splitInlineEmphasis(text);
}

/** 평문에 남은 자리 표시를 걷는다. 각주는 빼고, 수식은 LaTeX 원문을 남긴다. */
function dropMdMarks(text) {
    return text.replace(/\uFFF9(\d+)\uFFFA/g, (_, idx) => _mdFnMap.get(Number(idx))?.text || '');
}

/** WebP 매직 바이트 판별 (RIFF....WEBP) */
function isWebP(bytes) {
    return bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

/**
 * Canvas API를 이용해 WebP → PNG 변환.
 * HWPX는 BMP/PNG/JPEG/GIF만 지원하므로 WebP는 반드시 변환해야 한다.
 * 반환: { bytes: Uint8Array, width: number, height: number }
 */
function convertWebpToPng(bytes) {
    return new Promise((resolve, reject) => {
        const blob = new Blob([bytes], { type: 'image/webp' });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d').drawImage(img, 0, 0);
            canvas.toBlob(b => {
                URL.revokeObjectURL(url);
                if (!b) { reject(new Error('WebP를 PNG로 변환하지 못했습니다.')); return; }
                b.arrayBuffer().then(ab => resolve({
                    bytes: new Uint8Array(ab),
                    width: img.naturalWidth,
                    height: img.naturalHeight,
                })).catch(reject);
            }, 'image/png');
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('WebP 이미지를 불러오지 못했습니다.')); };
        img.src = url;
    });
}


// ─────────────────────────────────────────────────────────────────────────
// [1] Markdown 파서
//     방법: 자체 호스팅 marked.js로 MD→HTML 변환 후, HTML 파서 재사용
//     장점: marked.js가 CommonMark 표준을 처리하므로 별도 MD 파싱 불필요
// ─────────────────────────────────────────────────────────────────────────
export function parseMd(text, docType = 'plain', { promoteTitle = true } = {}) {
    // marked.js 고정 파일이 로드되지 않았으면 TXT 파서로 폴백
    if (typeof marked === 'undefined') {
        console.warn('[parsers] marked.js 미로드 — TXT 파서로 폴백');
        return parseTxt(text, docType);
    }
    configureMarked();
    // YAML frontmatter 추출 → title/meta 분리
    const { meta: fmMeta, body: fmBody } = parseFrontmatter(text);
    // 날짜 줄 보호 → GFM 각주 전처리: [^id]: text 정의 추출 + [^id] 참조를 마커로 치환
    const preprocessed = preProcessMdFootnotes(protectMdDateLines(preProcessMdMath(fmBody)));
    if (typeof marked.lexer === 'function') {
        try {
            const tokens = marked.lexer(preprocessed);
            const ir = emptyIR('제목 없음', docType);
            _mdSkippedImages = 0;
            extractMarkdownTokens(tokens, ir.blocks);
            addNotice(ir, 'EQUATION_KEPT_AS_TEXT', '한글 수식으로 바꾸지 못한 수식은 원문 글자로 남겼습니다.', _mdKeptMath);
            addNotice(ir, 'HTML_IMAGE_SKIPPED', HTML_IMAGE_LOST_MESSAGE, _mdSkippedImages);
            const firstH1Idx = promoteTitle ? ir.blocks.findIndex(b => b.type === 'heading' && b.level === 1) : -1;
            if (firstH1Idx !== -1) {
                promoteHeading(ir, ir.blocks[firstH1Idx]);
                ir.blocks.splice(firstH1Idx, 1);
            } else if (fmMeta.title) {
                ir.title = sanitize(fmMeta.title);
            }
            applyFrontmatterInfo(ir, fmMeta);
            ir.codeAudit = collectCodeAudit(ir.blocks);
            return ir;
        } catch (e) {
            console.warn('[parsers] marked lexer 실패 — HTML 파서로 폴백', e);
        }
    }
    let html = marked.parse(preprocessed);
    // CommonMark 엣지 케이스 폴백: **"텍스트"** 처럼 유니코드 구두점에 인접한 ** / * 를
    // marked.js가 right-flanking delimiter로 인식하지 못해 변환 실패하는 경우 보정
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
    const ir = parseHtml(html, docType);
    if (fmMeta.title && ir.title === '제목 없음') ir.title = sanitize(fmMeta.title);
    applyFrontmatterInfo(ir, fmMeta);
    return ir;
}

/** 머리 정보의 요지·키워드 → 한글 문서 정보. */
function applyFrontmatterInfo(ir, meta) {
    const summary = sanitize(meta.summary || meta.description || '');
    const keywords = sanitize(meta.keywords || meta.tags || '').replace(/^\[|\]$/g, '').replace(/["']/g, '').trim();
    if (summary) ir.summary = summary;
    if (keywords) ir.keywords = keywords;
}

/**
 * marked 인라인 토큰의 .text는 HTML 엔티티로 이스케이프돼 있다(&quot; &amp; &lt; 등).
 * 이를 디코드하지 않으면 hwpx 생성 시 xmlEsc가 한 번 더 이스케이프해 한컴에서
 * `A &amp; B`, `"` → `&quot;` 처럼 깨져 보인다. 알려진 엔티티만 역변환(&amp;는 마지막).
 * (펜스 코드블록 .text는 이스케이프되지 않으므로 이 함수를 적용하지 않는다)
 */
const HTML_ENTITIES = {
    quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', middot: '·', hellip: '…', ndash: '–', mdash: '—',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', times: '×', divide: '÷', plusmn: '±', deg: '°',
    copy: '©', reg: '®', trade: '™', larr: '←', rarr: '→', uarr: '↑', darr: '↓', bull: '•', sect: '§', amp: '&',
};
function decodeMdEntities(s) {
    return String(s == null ? '' : s).replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (whole, dec, hex, name) => {
        if (name) return HTML_ENTITIES[name] ?? whole;
        const code = parseInt(dec || hex, dec ? 10 : 16);
        return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : whole;
    });
}

/** HTML 태그 이름과 style 속성이 정한 첨자. 정하지 않았으면 undefined, 되돌렸으면 ''. */
function htmlScript(tag, style) {
    const align = /(?:^|[;"'\s])vertical-align\s*:\s*(super|sub|baseline)\b/i.exec(style || '')?.[1].toLowerCase();
    return align ? { super: 'super', sub: 'sub', baseline: '' }[align] : { sup: 'super', sub: 'sub' }[tag];
}

/** 제목은 글만 옮긴다. 첨자가 있을 때만 글과 첨자로 된 runs를 함께 둔다. */
function headingScript(runs) {
    const parts = mergeSameRuns((runs || []).filter(run => run.text).map(({ text, script }) => ({ text, ...(script ? { script } : {}) })));
    if (!parts.some(run => run.script)) return {};
    parts[0].text = parts[0].text.trimStart();
    parts.at(-1).text = parts.at(-1).text.trimEnd();
    return { runs: parts.filter(run => run.text) };
}

/**
 * 원본 제목의 글자 모양. 제목 크기를 원본대로 할 때만 쓰므로 runs와 따로 둔다.
 * 흰 글자는 배경을 알 수 없어 색을 뺀다. @returns {{sourceRuns?: object[]}}
 */
export function headingSourceRuns(runs) {
    const kept = runs.filter(run => run.text || run.footnote).map(run => (run.color === '#FFFFFF' && !run.highlight ? { ...run, color: null } : { ...run }));
    const texts = kept.filter(run => run.text);
    if (!texts.length) return {};
    texts[0].text = texts[0].text.trimStart();
    texts.at(-1).text = texts.at(-1).text.trimEnd();
    return { sourceRuns: kept.filter(run => run.text || run.footnote) };
}

/** 제목 블록을 문서 제목으로 올린다. 첨자는 titleRuns에 남긴다. */
export function promoteHeading(ir, heading) {
    ir.title = heading.text;
    if (heading.runs?.some(run => run.script)) ir.titleRuns = heading.runs;
}

/** 문장 안에 섞인 HTML 태그. 아는 태그만 서식·줄바꿈으로 바꾸고, List<String> 같은 글자는 그대로 둔다. */
const INLINE_HTML_RE = /^<(\/?)(br|b|strong|i|em|u|ins|s|strike|del|sub|sup|mark|span|font|small|big|kbd|code|a|wbr|center)\b([^>]*)>$/i;
const INLINE_HTML_STYLE = {
    b: 'bold', strong: 'bold', i: 'italic', em: 'italic', u: 'underline', ins: 'underline',
    s: 'strike', strike: 'strike', del: 'strike', code: 'code', kbd: 'code',
};
function inlineHtmlTag(token) {
    if (token?.type !== 'html') return null;
    const raw = String(token.raw || token.text || '').trim();
    if (raw.startsWith('<!--')) return { name: 'comment' };
    const m = INLINE_HTML_RE.exec(raw);
    return m ? { close: !!m[1], name: m[2].toLowerCase(), attrs: m[3] } : null;
}

function plainMdText(token) {
    if (!token) return '';
    if (typeof token === 'string') return sanitize(decodeMdEntities(token));
    if (Array.isArray(token)) return sanitize(token.map(plainMdText).join(''));
    if (token.type === 'codespan') return sanitize(decodeMdEntities(token.text || token.raw || ''));
    if (token.type === 'br') return '\n';
    const tag = inlineHtmlTag(token);
    if (tag) return tag.name === 'br' ? '\n' : '';
    if (token.tokens) return plainMdText(token.tokens);
    return dropMdMarks(sanitize(decodeMdEntities(token.text || token.raw || '')));
}

/**
 * marked가 구두점 인접(flanking) 규칙으로 놓친 인라인 강조를 텍스트에서 복구.
 *   `**굵게**`(strong) · `*기울임*`(em) · `~~취소~~`(del) 를 런 배열로 분리한다.
 * marked가 정상 토큰화한 경우 text 토큰에는 `*`/`~`가 남지 않으므로 중복 처리되지 않는다.
 * (예: `"**굵게**"`, `(**굵게**)`, `**굵게**:` 처럼 따옴표·괄호·콜론에 붙은 경우 복구)
 */
function splitInlineEmphasis(text) {
    const src = String(text == null ? '' : text);
    if (!/[*~]/.test(src)) return [{ text: src }];
    const runs = [];
    // **굵게** | *기울임*(첫 글자 공백 아님) | ~~취소~~
    const re = /\*\*([^*]+?)\*\*|\*([^*\s][^*]*?)\*|~~([^~]+?)~~/g;
    let last = 0, m;
    while ((m = re.exec(src)) !== null) {
        if (m.index > last) runs.push({ text: src.slice(last, m.index) });
        if (m[1] != null)      runs.push({ text: m[1], bold: true });
        else if (m[2] != null) runs.push({ text: m[2], italic: true });
        else if (m[3] != null) runs.push({ text: m[3], strike: true });
        last = re.lastIndex;
    }
    if (last < src.length) runs.push({ text: src.slice(last) });
    return runs.length ? runs : [{ text: src }];
}

/**
 * marked 인라인 토큰 → 공통 IR run.
 * 링크는 표시 문자열과 href/title을 분리해 보존하고, strong/em/del의 중첩 서식을 유지한다.
 * image 토큰은 문단 블록 분할이 필요하므로 processMdInlineBlocks()에서 처리한다.
 */
function markdownInlineRuns(tokens, base = {}) {
    const runs = [];
    const source = Array.isArray(tokens) ? tokens : [];
    let inherited = base;
    const openTags = [];
    for (const token of source) {
        if (!token || token.type === 'image') continue;
        const tag = inlineHtmlTag(token);
        if (tag) {
            if (tag.name === 'br') runs.push({ ...inherited, text: '\n' });
            else if (tag.close) {
                const at = openTags.map(open => open.name).lastIndexOf(tag.name);
                if (at >= 0) openTags.splice(at, 1);
            } else if (!['wbr', 'comment'].includes(tag.name)) openTags.push(tag);
            inherited = { ...base };
            for (const open of openTags) {
                if (INLINE_HTML_STYLE[open.name]) inherited[INLINE_HTML_STYLE[open.name]] = true;
                const script = htmlScript(open.name, open.attrs);
                if (script) inherited.script = script;
                else if (script === '') delete inherited.script;
                const color = /color\s*[:=]\s*["']?\s*(#[\da-f]{3,6}|[a-z]+)/i.exec(open.attrs || '');
                if (color && ['span', 'font'].includes(open.name)) inherited.color = normalizeHexColor(color[1]) || inherited.color;
                const href = /href\s*=\s*["']([^"']+)["']/i.exec(open.attrs || '');
                if (href && /^(https?:|mailto:)/i.test(href[1])) inherited.href = sanitize(decodeMdEntities(href[1]));
            }
            continue;
        }
        if (token.type === 'br') {
            runs.push({ ...inherited, text: '\n' });
            continue;
        }
        if (token.type === 'codespan') {
            const text = sanitize(decodeMdEntities(token.text || token.raw || ''));
            if (text) runs.push({ ...inherited, text, code: true });
            continue;
        }
        if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
            const next = {
                ...inherited,
                bold: inherited.bold || token.type === 'strong',
                italic: inherited.italic || token.type === 'em',
                strike: inherited.strike || token.type === 'del',
            };
            runs.push(...markdownInlineRuns(token.tokens || [{ type: 'text', text: token.text || '' }], next));
            continue;
        }
        if (token.type === 'link') {
            const rawHref = sanitize(decodeMdEntities(token.href || ''));
            // IR 레벨에서 위험 스킴 차단(defense-in-depth) — hwpx.js와 preview도 각자 검증함
            const href = /^(https?:|mailto:|#)/i.test(rawHref) ? rawHref : '';
            const title = sanitize(decodeMdEntities(token.title || ''));
            const next = { ...inherited, href, title };
            runs.push(...markdownInlineRuns(token.tokens || [{ type: 'text', text: token.text || href }], next));
            continue;
        }
        if (token.tokens) {
            runs.push(...markdownInlineRuns(token.tokens, inherited));
            continue;
        }
        const text = sanitize(decodeMdEntities(token.text || token.raw || ''));
        if (text) {
            for (const run of splitWithFnRefs(text)) runs.push({ ...inherited, ...run });
        }
    }
    return mergeSameRuns(runs);
}

/** 서식이 같은 이웃 run을 합친다. 이스케이프 문자 때문에 "2026", "." 처럼 쪼개진 것을 되돌린다. */
function mergeSameRuns(runs) {
    const format = ({ text: _text, ...rest }) => JSON.stringify(rest);
    const out = [];
    for (const run of runs) {
        const last = out[out.length - 1];
        if (last && !run.footnote && !last.footnote && !run.equation && !last.equation && format(last) === format(run)) last.text += run.text;
        else out.push({ ...run });
    }
    return out;
}

/**
 * Markdown 표 셀 → 문자열 또는 서식 있는 공통 셀 객체.
 * 평문 셀은 기존 문자열 IR을 유지하고, 서식·링크·각주가 있을 때만
 * { text, runs }로 승격한다. 링크·각주도 run으로 보존하고, 이미지는 표시 텍스트만 남긴다.
 */
function markdownTableCell(cell) {
    const source = cell?.tokens || cell?.text || cell || '';
    const text = sanitize(plainMdText(source).trim());
    const runs = markdownInlineRuns(Array.isArray(source) ? source : [{ type: 'text', text: source }])
        .map(({ text: runText, bold, italic, code, underline, strike, script, color, href, title, footnote, equation }) => ({
            text: sanitize(runText ?? ''),
            ...(bold ? { bold: true } : {}),
            ...(italic ? { italic: true } : {}),
            ...(code ? { code: true } : {}),
            ...(underline ? { underline: true } : {}),
            ...(strike ? { strike: true } : {}),
            ...(script ? { script } : {}),
            ...(color ? { color } : {}),
            ...(href ? { href, ...(title ? { title } : {}) } : {}),
            ...(footnote ? { footnote } : {}),
            ...(equation ? { equation } : {}),
        }))
        .filter(run => run.text || run.footnote);
    const hasFormatting = runs.some(run => Object.keys(run).length > 1);
    return hasFormatting ? { text, runs } : text;
}

function markdownImageSource(token) {
    return {
        type: 'image-source',
        src: sanitize(decodeMdEntities(token?.href || '')),
        alt: sanitize(decodeMdEntities(token?.text || '')),
        title: sanitize(decodeMdEntities(token?.title || '')),
        sourceFormat: 'md',
    };
}

/** <img> 태그 → Markdown 그림 토큰. README류 문서는 크기를 주려고 그림을 태그로 넣는다. */
const HTML_IMG_RE = /<img\b[^>]*>/gi;
function htmlImageToken(raw) {
    const attr = name => (new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(raw) || [])
        .slice(1).find(value => value !== undefined) || '';
    return { type: 'image', href: attr('src'), text: attr('alt'), title: attr('title') };
}

function processMdInlineBlocks(tokens, blocks) {
    const source = (Array.isArray(tokens) ? tokens : []).map(token => (
        token?.type === 'html' && /^\s*<img\b[^>]*>\s*$/i.test(token.raw || '') ? htmlImageToken(token.raw) : token));
    const meaningful = source.filter(token => {
        if (!token) return false;
        if (token.type === 'br') return true;
        return plainMdText(token.tokens || token.text || token.raw).trim() !== '';
    });
    // 문단 전체가 단일 인라인 코드인 경우에만 기존 코드 블록(표) 표현을 유지한다.
    if (meaningful.length === 1 && meaningful[0].type === 'codespan') {
        blocks.push({
            type: 'code',
            text: sanitize(decodeMdEntities(meaningful[0].text || '')),
            inline: true,
        });
        return;
    }

    let paraRuns = [];
    let pending = [];
    function flushPara() {
        // 태그 여닫음(<u>…</u>)이 여러 토큰에 걸치므로 그림 사이의 토큰은 한꺼번에 넘긴다.
        paraRuns.push(...markdownInlineRuns(pending));
        pending = [];
        const hasText = paraRuns.some(r => (r.text && r.text.trim()) || r.footnote);
        const onlyMath = paraRuns.some(r => r.equation) && paraRuns.every(r => r.equation || !(r.text || '').trim());
        if (hasText) blocks.push({ type: 'para', runs: paraRuns, ...(onlyMath ? { align: 'center' } : {}) });
        paraRuns = [];
    }
    for (const token of source) {
        if (token.type === 'image') {
            flushPara();
            blocks.push(markdownImageSource(token));
            continue;
        }
        pending.push(token);
    }
    flushPara();
}

/**
 * marked list 토큰을 재귀적으로 평면화 — 중첩 항목을 잃지 않고 level로 들여쓰기 보존.
 * 각 항목: {text, codeBlocks, level, ordered, marker(번호|null), task, checked}
 */
function flattenMdList(listToken, level, out) {
    const ordered = !!listToken.ordered;
    let n = (typeof listToken.start === 'number' && listToken.start > 0) ? listToken.start : 1;
    for (const item of (listToken.items || [])) {
        const ownBlocks = [];
        const nested = [];
        for (const t of (item.tokens || [])) {
            if (t.type === 'list') nested.push(t);          // 하위 목록은 레벨+1로 따로
            // marked 18은 태스크리스트의 체크박스를 raw가 "[ ] "/"[x] "인 별도 checkbox
            // 토큰으로 낸다. 체크 상태는 item.task/item.checked로 이미 받아 ▣/□ 마커를
            // 붙이므로, 이 토큰을 텍스트로 흘리면 "□ [ ] 할 일"처럼 표기가 중복된다.
            else if (t.type !== 'checkbox') extractMarkdownTokens([t], ownBlocks);
        }
        const textParts = ownBlocks
            .filter(b => b.type === 'para' || b.type === 'heading')
            .map(b => b.text ? sanitize(decodeMdEntities(b.text)) : plainMdText(b.runs || ''))
            .filter(Boolean);
        const runs = [];
        for (const token of (item.tokens || [])) {
            if (token.type === 'list' || token.type === 'code' || token.type === 'checkbox') continue;
            const inlineTokens = token.tokens || [token];
            const tokenRuns = markdownInlineRuns(inlineTokens);
            if (!tokenRuns.length) continue;
            if (runs.length) runs.push({ text: ' ' });
            runs.push(...tokenRuns);
        }
        if (!runs.length) {
            for (const block of ownBlocks.filter(b => b.type === 'para')) {
                const blockRuns = Array.isArray(block.runs) && block.runs.length
                    ? block.runs.map(run => ({ ...run }))
                    : (block.text ? [{ text: block.text }] : []);
                if (!blockRuns.length) continue;
                if (runs.length) runs.push({ text: ' ' });
                runs.push(...blockRuns);
            }
        }
        const codeBlocks = ownBlocks.filter(b => b.type === 'code');
        const fallbackText = typeof item.text === 'string' ? decodeMdEntities(item.text) : '';
        const text = dropMdMarks(sanitize(textParts.join(' ').trim() || fallbackText));
        if (text || codeBlocks.length) {
            out.push({
                text, runs, codeBlocks, level, ordered,
                marker: ordered ? (n++) : null,
                task: item.task === true,
                checked: !!item.checked,
            });
        } else if (ordered) {
            n++;   // 빈 항목도 번호는 소비해 순서 유지
        }
        for (const sub of nested) flattenMdList(sub, level + 1, out);
    }
}

/** Markdown에 섞인 HTML 덩어리. Node(CLI·MCP)에는 DOM이 없으므로 태그만 걷고 글자는 남긴다. */
function markdownHtmlBlocks(html) {
    if (typeof DOMParser !== 'undefined') {
        const ir = parseHtml(html, 'plain', { promoteTitle: false });
        _mdSkippedImages += ir.notices?.find(notice => notice.code === 'HTML_IMAGE_SKIPPED')?.count || 0;
        return ir.blocks;
    }
    const text = decodeMdEntities(html
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
        .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
        .replace(/<\/(?:td|th)>/gi, '\t')
        .replace(/<[^>]+>/g, ''));
    return text.split(/\n+/).map(line => sanitize(line.trim())).filter(Boolean).map(line => ({ type: 'para', text: line }));
}

/** HTML 덩어리 안의 그림을 순서대로 살린다. 표는 칸의 자리를 알아야 하므로 HTML 파서가 통째로 읽는다. */
let _mdSkippedImages = 0;
function pushMarkdownHtml(html, blocks) {
    const images = html.replace(/<!--[\s\S]*?-->/g, '').match(HTML_IMG_RE) || [];
    if (!images.length || /<table\b/i.test(html)) {
        if (typeof DOMParser === 'undefined') _mdSkippedImages += images.length;
        blocks.push(...markdownHtmlBlocks(html));
        return;
    }
    html.replace(/<!--[\s\S]*?-->/g, '').split(HTML_IMG_RE).forEach((part, index) => {
        if (part.trim()) blocks.push(...markdownHtmlBlocks(part));
        if (images[index]) blocks.push(markdownImageSource(htmlImageToken(images[index])));
    });
}

function extractMarkdownTokens(tokens, blocks) {
    for (const token of (tokens || [])) {
        if (!token) continue;
        if (token.type === 'heading') {
            const text = sanitize(plainMdText(token.tokens || token.text).trim());
            const runs = markdownInlineRuns(token.tokens || []);
            if (text) blocks.push({
                type: 'heading', level: token.depth || 1, text,
                ...(runs.some(run => run.footnote || run.equation) ? { runs } : headingScript(runs)),
            });
        } else if (token.type === 'paragraph') {
            processMdInlineBlocks(token.tokens || [{ type: 'text', text: token.text || '' }], blocks);
        } else if (token.type === 'image') {
            blocks.push(markdownImageSource(token));
        } else if (token.type === 'code') {
            blocks.push({ type: 'code', text: sanitize(token.text || ''), lang: sanitize(token.lang || '').trim() });
        } else if (token.type === 'space') {
            blocks.push({ type: 'blank' });
            // 빈 줄이 둘 이상이면 의도한 간격으로 보고 한 줄 더 남긴다.
            if ((String(token.raw || '').match(/\n/g) || []).length >= 3) blocks.push({ type: 'blank' });
        } else if (token.type === 'hr') {
            blocks.push({ type: 'hr' });
        } else if (token.type === 'list') {
            // 중첩 목록을 평면화하되 각 항목에 level(들여쓰기)·번호·태스크를 보존
            const items = [];
            flattenMdList(token, 0, items);
            if (items.length) blocks.push({ type: 'list', items });
        } else if (token.type === 'blockquote') {
            const quoteBlocks = [];
            extractMarkdownTokens(token.tokens || [], quoteBlocks);
            blocks.push({ type: 'quote', blocks: quoteBlocks });
        } else if (token.type === 'table') {
            const header = (token.header || []).map(markdownTableCell);
            const rows = (token.rows || []).map(row =>
                row.map(markdownTableCell)
            );
            blocks.push({ type: 'table', header, rows });
        } else if (token.type === 'html') {
            pushMarkdownHtml(token.raw || token.text || '', blocks);
        } else if (token.tokens) {
            extractMarkdownTokens(token.tokens, blocks);
        } else if (token.text) {
            blocks.push({ type: 'para', text: sanitize(decodeMdEntities(token.text)) });
        }
    }
}

function collectCodeAudit(blocks) {
    const codeBlocks = [];
    function walk(list) {
        for (const block of (list || [])) {
            if (block.type === 'code') {
                const lines = String(block.text ?? '').split('\n');
                codeBlocks.push({
                    lang: block.lang || '',
                    lineCount: lines.length,
                    firstLine: lines[0] ?? '',
                    lastLine: lines[lines.length - 1] ?? '',
                });
            } else if (block.type === 'quote') {
                walk(block.blocks);
            } else if (block.type === 'list') {
                for (const item of (block.items || [])) walk(item.codeBlocks);
            }
        }
    }
    walk(blocks);
    return {
        blockCount: codeBlocks.length,
        lineCount: codeBlocks.reduce((sum, b) => sum + b.lineCount, 0),
        blocks: codeBlocks,
    };
}


// ─────────────────────────────────────────────────────────────────────────
// [2] HTML 파서
//     방법: DOMParser API로 HTML DOM을 생성하고 요소 순회하며 IR 블록 추출
//     보안: 파싱 결과를 textContent로만 읽어 XSS 실행 불가
// ─────────────────────────────────────────────────────────────────────────
export function parseHtml(htmlText, docType = 'plain', options = {}) {
    return htmlDocumentToIr(new DOMParser().parseFromString(htmlText, 'text/html'), docType, options);
}

/** 읽어 둔 HTML 문서 → IR. notes를 주면 href가 'tohwpx-note:번호'인 링크를 그 글의 각주로 바꾼다(전자책). */
export function htmlDocumentToIr(doc, docType = 'plain', { promoteTitle = true, notes = [] } = {}) {
    // <title> 태그가 있으면 문서 제목으로 사용
    const titleEl = doc.querySelector('title');
    const explicitTitle = titleEl ? sanitize(titleEl.textContent.trim()) : '';
    const ir = emptyIR(explicitTitle || '제목 없음', docType);

    _htmlImages = { read: 0, linked: 0 };
    _htmlKeptMath = new Set();
    removeMathCopies(doc);
    _htmlNotes = notes;
    extractFromNode(doc.body || doc.documentElement, ir.blocks);
    _htmlNotes = [];

    // <title> 없는 경우(Markdown→HTML 변환 등): 첫 번째 H1 블록을 문서 제목으로 승격
    // 승격된 H1은 본문 목록에서 제거 (buildSection이 ir.title을 별도로 출력)
    // 읽지 않는 요소(메뉴·바닥글 등) 밖의 그림 가운데 놓을 자리를 찾지 못한 것만 센다.
    const countShown = tag => Array.from(doc.querySelectorAll(tag))
        .filter(el => !el.closest(HTML_SKIP_SELECTOR) && !el.parentNode?.closest?.('svg')).length;
    addNotice(ir, 'HTML_IMAGE_SKIPPED', HTML_IMAGE_LOST_MESSAGE, countShown('img') - _htmlImages.read);
    addNotice(ir, 'HTML_SVG_SKIPPED', 'SVG로 그린 그림은 옮기지 않고 그 안의 글자만 남겼습니다. 필요한 그림은 PNG로 저장해 한글에서 넣어 주세요.', countShown('svg'));
    addNotice(ir, 'HTML_IMAGE_LINK_SKIPPED', '그림에 걸린 링크는 옮기지 않았습니다. 필요하면 한글에서 그림에 링크를 넣어 주세요.', _htmlImages.linked);
    addNotice(ir, 'EQUATION_KEPT_AS_TEXT', '한글 수식으로 바꾸지 못한 수식은 한 줄 글자로 남겼습니다. 원본과 견주어 확인해 주세요.', _htmlKeptMath.size);
    if (!explicitTitle && promoteTitle) {
        const firstH1Idx = ir.blocks.findIndex(b => b.type === 'heading' && b.level === 1);
        if (firstH1Idx !== -1) {
            promoteHeading(ir, ir.blocks[firstH1Idx]);
            ir.blocks.splice(firstH1Idx, 1);
        }
    }

    return ir;
}

/** 색상 문자열(#rgb/#rrggbb/rgb()/일부 색이름) → #RRGGBB 정규화. 실패 시 null */
function normalizeHexColor(raw) {
    if (!raw) return null;
    raw = String(raw).trim();
    let m = /^#([0-9a-fA-F]{6})$/.exec(raw);
    if (m) return '#' + m[1].toUpperCase();
    m = /^#([0-9a-fA-F]{3})$/.exec(raw);
    if (m) return '#' + m[1].split('').map(c => c + c).join('').toUpperCase();
    m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(raw);
    if (m) return '#' + [m[1], m[2], m[3]]
        .map(n => Math.max(0, Math.min(255, parseInt(n, 10))).toString(16).padStart(2, '0')).join('').toUpperCase();
    const named = { red: '#FF0000', blue: '#0000FF', green: '#008000', black: '#000000',
        white: '#FFFFFF', gray: '#808080', grey: '#808080', orange: '#FFA500',
        purple: '#800080', yellow: '#FFFF00', navy: '#000080', teal: '#008080' };
    return named[raw.toLowerCase()] || null;
}

/** 요소의 글자색을 style="color:" 또는 <font color>에서 추출 → #RRGGBB | null */
function extractNodeColor(node) {
    if (!node || node.nodeType !== 1 || typeof node.getAttribute !== 'function') return null;
    const style = node.getAttribute('style');
    if (style) {
        const m = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(style);
        const c = m && normalizeHexColor(m[1]);
        if (c) return c;
    }
    return normalizeHexColor(node.getAttribute('color'));
}

const HTML_SKIP_TAGS = new Set(['script', 'style', 'head', 'nav', 'footer', 'aside', 'template', 'noscript']);
const HTML_SKIP_SELECTOR = [...HTML_SKIP_TAGS].join(',');
const HTML_IMAGE_LOST_MESSAGE = 'HTML로 넣은 그림 가운데 옮기지 못한 것이 있습니다. 필요한 그림은 한글에서 직접 넣어 주세요.';
const HTML_BLOCK_SELECTOR = 'p,div,section,article,main,header,h1,h2,h3,h4,h5,h6,ul,ol,table,pre,blockquote,hr,dl,figure,form';

/** 문장 앞뒤 공백과 줄바꿈 옆 공백, 이어진 공백을 화면에 보이는 모양으로 정리한다. */
function trimHtmlRuns(runs) {
    const out = [];
    let atStart = true;
    for (const run of runs) {
        if (run.footnote || run.equation) { out.push(run); atStart = false; continue; }
        const text = atStart ? run.text.replace(/^ +/, '') : run.text;
        if (!text) continue;
        out.push({ ...run, text });
        atStart = /[ \n]$/.test(text);
    }
    while (out.length) {
        const last = out[out.length - 1];
        if (last.footnote || last.equation) break;
        last.text = last.text.replace(/[ \n]+$/, '');
        if (last.text) break;
        out.pop();
    }
    while (out.length && !out[0].footnote && !out[0].text.trim()) out.shift();
    return out;
}

const isFormattedRun = run => run.bold || run.italic || run.code || run.underline || run.strike || run.script || run.color || run.href || run.footnote || run.equation;
const runsPlainText = runs => runs.map(run => run.text).join('');

/** 이번 HTML에서 읽은 그림 수(read)와 링크가 걸려 있던 그림 수(linked). */
let _htmlImages = { read: 0, linked: 0 };
/** 이번 HTML에서 한글 수식으로 바꾸지 못한 수식. 제목은 두 번 읽으므로 요소로 센다. */
let _htmlKeptMath = new Set();

/** 수식을 그려 주는 도구(KaTeX·MathJax·위키백과)는 같은 수식을 MathML과 화면용으로 두 번 적는다. 화면용을 뺀다. */
function removeMathCopies(doc) {
    if (!doc.querySelector('math')) return;
    for (const el of Array.from(doc.getElementsByTagName('*'))) {
        const tag = (el.tagName || '').toLowerCase();
        const name = el.getAttribute('class') || '';
        const copy = /(?:^|\s)(?:katex-html|MathJax_Preview|MathJax_SVG)(?:\s|$)|mwe-math-fallback/.test(name) || tag === 'mjx-math'
            || (tag === 'svg' && (el.parentNode?.tagName || '').toLowerCase() === 'mjx-container');
        if (copy && el.parentNode?.querySelector?.('math')) el.remove();
    }
}

/** 이번 HTML의 각주 글. 전자책만 쓴다. */
let _htmlNotes = [];

/** srcset에서 문서에 쓸 주소 하나를 고른다. 너비(w)로 적었으면 가장 큰 것, 배율(x)이면 가장 작은 것. */
function pickSrcset(value) {
    const list = [];
    // 주소 안에도 쉼표가 있을 수 있다(data URL). 주소는 빈칸까지, 크기는 그다음 쉼표까지다.
    const item = /[\s,]*([^\s,]\S*)([^,]*)/y;
    for (let match; (match = item.exec(value || ''));) {
        const alone = match[1].endsWith(',');
        if (alone) item.lastIndex -= match[2].length;
        const [, number, unit] = (!alone && /^([\d.]+)([wx])/.exec(match[2].trim())) || [null, 1, 'x'];
        list.push({ url: match[1].replace(/,+$/, ''), unit, number: Number(number) || 1 });
    }
    const wide = list.filter(item => item.unit === 'w').sort((a, b) => b.number - a.number);
    return (wide[0] || list.sort((a, b) => a.number - b.number)[0])?.url || '';
}

/** <img>의 실제 그림 주소. 늦게 불러오는 그림은 src에 임시 그림이 들어 있다. */
function htmlImageUrl(img) {
    const attr = (el, name) => (el.getAttribute(name) || '').trim();
    const src = attr(img, 'src');
    const lazy = attr(img, 'data-src') || attr(img, 'data-original') || pickSrcset(attr(img, 'data-srcset'));
    const sources = Array.from(img.closest('picture')?.children || [])
        .filter(el => el.tagName.toLowerCase() === 'source' && !/svg|avif|jxl/i.test(attr(el, 'type')));
    const url = (src && !(lazy && /^data:/i.test(src)) ? src : lazy)
        || pickSrcset(attr(img, 'srcset'))
        || sources.map(el => pickSrcset(attr(el, 'srcset'))).find(Boolean) || '';
    return url.startsWith('//') ? `https:${url}` : url;
}

/** 화면에 보이던 크기(px). 픽셀이 아니거나 적지 않았으면 null. */
function htmlImageLength(img, name) {
    const px = value => { const m = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*(?:!important)?\s*$/i.exec(value || ''); return m ? Number(m[1]) : null; };
    const styled = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, 'i').exec(img.getAttribute('style') || '')?.[1] || '';
    if (/^\s*auto/i.test(styled)) return null;
    return px(styled) ?? px(img.getAttribute(name));
}

/** <img> → image-source 블록. 방문 추적용 1픽셀 그림과 내용이 없는 태그는 null. */
function htmlImageSource(img) {
    const width = htmlImageLength(img, 'width'), height = htmlImageLength(img, 'height');
    const sizes = [width, height].filter(size => size !== null);
    if (sizes.length && sizes.every(size => size <= 1)) return null;
    const label = name => sanitize(img.getAttribute(name) || '').replace(/\s+/g, ' ').trim();
    const src = sanitize(htmlImageUrl(img)), alt = label('alt');
    if (!src && !alt) return null;
    if (/^(https?:|mailto:)/i.test((img.closest('a')?.getAttribute('href') || '').trim())) _htmlImages.linked++;
    return { type: 'image-source', src, alt, title: label('title'), sourceFormat: 'html',
        ...(width > 1 ? { widthPx: width } : {}), ...(height > 1 ? { heightPx: height } : {}) };
}

/**
 * DOM 요소 안의 인라인 서식을 runs 배열로 추출(제목용). 제목에는 수식 개체를 넣지 않으므로 수식은 한 줄 글자가 된다.
 * bold/italic/code 외에 underline(u/ins)·strike(s/strike/del)·color(style/font)·첨자(sup/sub/vertical-align)도 보존.
 * hwpx.js buildParaRuns()와 대응됨
 */
function extractInlineRuns(el) {
    return trimHtmlRuns(collectInlineRuns(el).filter(run => !run.image).map(({ block, plain, ...run }) => (plain ? { text: plain } : run)));
}

/** 글과 그림이 섞인 요소를 순서대로 나눈다: [{ runs } | { image }] */
function extractInlineParts(el) {
    const parts = [];
    let pending = [];
    const flush = () => {
        const runs = trimHtmlRuns(pending);
        pending = [];
        if (runs.length) parts.push({ runs });
    };
    for (const run of collectInlineRuns(el)) {
        if (run.block) {
            // 따로 놓인 수식은 앞뒤 글과 나눠 가운데에 둔다.
            const { block, plain, ...equation } = run;
            flush();
            parts.push({ runs: [equation], align: 'center' });
            continue;
        }
        if (!run.image) { const { plain, ...rest } = run; pending.push(rest); continue; }
        _htmlImages.read++;
        const image = htmlImageSource(run.image);
        if (!image) continue;
        flush();
        parts.push({ image });
    }
    flush();
    return parts;
}

/** 다듬기 전의 run 목록. 그림이 있던 자리에는 { image: <img> }가 들어간다. */
function collectInlineRuns(el) {
    const runs = [];
    const pushText = (text, st) => {
        if (text) runs.push({ text, bold: st.bold, italic: st.italic, code: st.code,
            underline: st.underline, strike: st.strike, color: st.color || null,
            href: st.href || undefined, title: st.title || undefined, ...(st.script ? { script: st.script } : {}) });
    };
    function walk(node, st) {
        if (node.nodeType === 3) {
            // 소스의 줄바꿈·들여쓰기는 화면에서 공백 하나로 보인다. 실제 줄바꿈은 <br>뿐이다.
            pushText(sanitize(node.textContent || '').replace(/[ \t\r\n\f]+/g, ' '), st);
        } else if (node.nodeType === 1) {
            const t = (node.tagName || '').toLowerCase();
            if (HTML_SKIP_TAGS.has(t)) return;
            if (t === 'br') { runs.push({ text: '\n' }); return; }
            if (t === 'img') { runs.push({ image: node }); return; }
            if (t === 'math') {
                const { text, equation } = mathmlToRun(node);
                if (!equation) { _htmlKeptMath.add(node); pushText(sanitize(text), st); return; }
                runs.push({ text: sanitize(text), equation, plain: sanitize(mathmlToText(node)), ...(node.getAttribute('display') === 'block' ? { block: true } : {}) });
                return;
            }
            // 루비(글자 위에 작게 적는 읽는 소리)는 본문과 섞이지 않게 글(읽기)로 적는다.
            if (t === 'rp') return;
            if (t === 'rt') {
                const reading = sanitize(node.textContent).replace(/\s+/g, ' ').trim();
                pushText(reading && `(${reading})`, st);
                return;
            }
            // <a href>는 Markdown link 토큰과 같은 공통 run 계약(href/title)으로 보존한다.
            // IR 레벨에서 위험 스킴을 차단한다(defense-in-depth) — hwpx.js와 preview도 각자 검증.
            let href = st.href, title = st.title;
            if (t === 'a') {
                const rawHref = sanitize(node.getAttribute('href') || '');
                const footnote = _htmlNotes[/^tohwpx-note:(\d+)$/.exec(rawHref)?.[1]];
                if (footnote) { runs.push({ text: '', footnote }); return; }
                href = /^(https?:|mailto:|#)/i.test(rawHref) ? rawHref : st.href;
                title = sanitize(node.getAttribute('title') || '') || st.title;
            }
            const next = {
                bold:      st.bold      || t === 'strong' || t === 'b',
                italic:    st.italic    || t === 'em'     || t === 'i',
                code:      st.code      || t === 'code',
                underline: st.underline || t === 'u'      || t === 'ins',
                strike:    st.strike    || t === 's'      || t === 'strike' || t === 'del',
                color:     extractNodeColor(node) || st.color,
                script:    htmlScript(t, node.getAttribute('style')) ?? st.script,
                href, title,
            };
            for (const ch of node.childNodes) walk(ch, next);
        }
    }
    for (const ch of el.childNodes || el) walk(ch, { bold: false, italic: false, code: false, underline: false, strike: false, color: null, href: '', title: '' });
    return runs;
}

/** 서식이 없으면 { text }만, 있으면 { runs }로 담은 문단 블록. */
function htmlPara(runs, align) {
    const formatted = runs.some(isFormattedRun);
    return formatted ? { type: 'para', runs, ...(align ? { align } : {}) } : { type: 'para', text: runsPlainText(runs) };
}

/** HTML 노드 재귀 순회 → 의미 있는 요소를 IR 블록으로 추출 */
function extractFromNode(node, blocks) {
    // 블록 태그 사이에 놓인 글자와 인라인 태그는 한 문단으로 이어진다(<div>가 <b>나</b>다</div>).
    let inline = [];
    const flushInline = () => {
        for (const part of extractInlineParts(inline)) blocks.push(part.image || htmlPara(part.runs, part.align));
        inline = [];
    };
    for (const child of node.childNodes) {
        const tag = (child.tagName || '').toLowerCase();
        const isCaption = tag === 'figcaption' && !!child.closest('figure')?.querySelector('img');
        const isInline = child.nodeType === 3
            || (!isCaption && child.nodeType === 1 && !HTML_SKIP_TAGS.has(tag)
                && !child.matches(HTML_BLOCK_SELECTOR) && !child.querySelector(HTML_BLOCK_SELECTOR));
        if (isInline) { inline.push(child); continue; }
        flushInline();

        if (/^h[1-6]$/.test(tag)) {
            // h1~h6 → heading 블록 (level = 숫자 부분)
            // 제목 글은 나누지 않는다. 글 앞의 그림은 제목 위에, 나머지 그림은 아래에 둔다.
            const headingRuns = extractInlineRuns(child);
            const text = runsPlainText(headingRuns);
            const parts = extractInlineParts(child);
            const textAt = parts.findIndex(part => part.runs);
            blocks.push(...parts.slice(0, Math.max(0, textAt)).map(part => part.image));
            if (text) blocks.push({ type: 'heading', level: parseInt(tag[1], 10), text, ...(headingRuns.some(run => run.footnote) ? { runs: headingRuns } : headingScript(headingRuns)) });
            blocks.push(...parts.slice(Math.max(0, textAt)).map(part => part.image).filter(Boolean));

        } else if (isCaption) {
            // 그림 설명은 그림처럼 가운데에 둔다.
            const caption = [];
            extractFromNode(child, caption);
            blocks.push(...caption.map(block => (block.type === 'para' ? { ...block, align: 'center' } : block)));

        } else if (tag === 'p') {
            // <p> → 인라인 서식 보존 runs 배열로 추출
            // textContent 대신 DOM 순회 → bold/italic/code 플래그 유지
            // 문단 안의 그림은 따로 떼어 글과 같은 순서로 놓는다.
            const parts = extractInlineParts(child);
            if (parts.length) {
                blocks.push(...parts.map(part => part.image || { type: 'para', runs: part.runs, ...(part.align ? { align: part.align } : {}) }));
            } else {
                blocks.push({ type: 'blank' });
            }

        } else if (tag === 'ul' || tag === 'ol') {
            // 들여쓴 HTML과 중첩 목록도 직접 항목 텍스트·레벨·번호를 보존
            // 목록 항목에는 그림 자리가 없다. 그림이 나오면 목록을 끊고 그 사이에 넣는다(번호는 항목이 들고 있다).
            let list = null;
            for (const entry of extractHtmlList(child)) {
                if (entry.type) { blocks.push(entry); list = null; continue; }
                if (!list) blocks.push(list = { type: 'list', ordered: tag === 'ol', items: [] });
                list.items.push(entry);
            }

        } else if (tag === 'table') {
            // <table> → table 블록
            const tb = extractHtmlTable(child);
            if (tb) blocks.push(tb);

        } else if (tag === 'pre') {
            // <pre> 또는 <pre><code> → code 블록 (코드 스타일 9pt 들여쓰기)
            const codeEl = child.querySelector('code') || child;
            // 첫 줄 들여쓰기도 코드의 일부이므로 앞뒤 빈 줄만 뗀다.
            const text = sanitize(codeEl.textContent.replace(/\r\n?/g, '\n').replace(/^\s*\n|\s+$/g, ''));
            if (text) blocks.push({ type: 'code', text });

        } else if (tag === 'blockquote') {
            // 인용 → quote IR. HWPX 출력에서 전용 문단 모양(왼쪽 선+배경)을 적용한다.
            const quoteBlocks = [];
            extractFromNode(child, quoteBlocks);
            if (quoteBlocks.length) {
                blocks.push({ type: 'quote', blocks: quoteBlocks });
            } else {
                const text = sanitize(child.textContent.trim());
                if (text) blocks.push({ type: 'quote', blocks: [{ type: 'para', text }] });
            }

        } else if (tag === 'hr') {
            // 수평선 → HR 블록 (hwpx.js buildHrPara()에서 단락 하단 테두리 선으로 렌더링)
            blocks.push({ type: 'hr' });

        } else if (child.childNodes && child.childNodes.length > 0
            && !HTML_SKIP_TAGS.has(tag)) {
            // div, section, article 등 컨테이너는 재귀 탐색
            // script/style/nav/footer 등 비콘텐츠 요소는 건너뜀
            extractFromNode(child, blocks);
        }
    }
    flushInline();
}

/** 목록 → 항목 배열. 항목 안의 그림과 그 뒤의 글은 type이 있는 블록으로 사이에 끼운다. */
function extractHtmlList(listEl, level = 0, out = []) {
    const ordered = (listEl.tagName || '').toLowerCase() === 'ol';
    const start = ordered ? (parseInt(listEl.getAttribute('start') || '1', 10) || 1) : null;
    const children = Array.from(listEl.children || []).filter(el => (el.tagName || '').toLowerCase() === 'li');
    children.forEach((li, index) => {
        const clone = li.cloneNode(true);
        clone.querySelectorAll('ul, ol').forEach(nested => nested.remove());
        // 항목 텍스트만 담으면 <li> 안의 굵게·기울임·글자색과 <a href> 링크가 통째로
        // 사라진다. Markdown 목록과 같은 공통 run 계약({text, runs})으로 함께 보존한다.
        let written = false;
        for (const { runs, image } of extractInlineParts(clone)) {
            if (image) out.push(image);
            else if (written) out.push({ type: 'para', runs });
            else {
                written = true;
                out.push({ text: runsPlainText(runs), level, ordered, marker: ordered ? start + index : null, runs });
            }
        }
        // <li><div><ul>처럼 한 겹 싸인 목록도 이 항목의 아래 목록이다.
        Array.from(li.querySelectorAll('ul, ol'))
            .filter(el => el.parentNode.closest('li, ul, ol') === li)
            .forEach(nested => extractHtmlList(nested, level + 1, out));
    });
    return out;
}

/** <table> DOM 요소 → IR table 블록 변환 */
function extractHtmlTable(tableEl) {
    // 칸 안에 든 표의 행까지 세면 같은 내용이 두 번 나온다. 이 표에 직접 속한 행만 쓴다.
    const rows = Array.from(tableEl.querySelectorAll('tr')).filter(tr => tr.closest('table') === tableEl);
    if (!rows.length) return null;

    const allRows = Array.from(rows).map(tr =>
        Array.from(tr.querySelectorAll(':scope > th, :scope > td')).map(td => {
            const span = {
                colSpan: Math.max(1, parseInt(td.getAttribute('colspan') || '1', 10) || 1),
                rowSpan: Math.max(1, parseInt(td.getAttribute('rowspan') || '1', 10) || 1),
            };
            if (td.querySelector(HTML_BLOCK_SELECTOR)) {
                // 문단·목록·표가 든 칸은 구조를 유지한다.
                const blocks = [];
                extractFromNode(td, blocks);
                const text = blocks.map(docxBlockText).filter(Boolean).join('\n');
                return blocks.every(block => block.type === 'para' && !block.runs?.some(run => run.footnote || run.equation || run.script)) ? { text, ...span } : { text, blocks, ...span };
            }
            const parts = extractInlineParts(td);
            if (parts.length > 1 || parts[0]?.image) {
                const blocks = parts.map(part => part.image || htmlPara(part.runs, part.align));
                return { text: blocks.map(docxBlockText).filter(Boolean).join('\n'), blocks, ...span };
            }
            const runs = parts[0]?.runs || [];
            const formatted = runs.some(isFormattedRun);
            return { text: runsPlainText(runs), ...(formatted ? { runs } : {}), ...span };
        })
    );

    if (!allRows.length) return null;
    // 첫 행을 항상 헤더 행으로 처리 (D9D9D9 배경색 적용)
    return { type: 'table', header: allRows[0], rows: allRows.slice(1) };
}


// ─────────────────────────────────────────────────────────────────────────
// [3] 일반 텍스트(TXT) 파서
//     방법: 빈 줄로 단락 구분, '#' 접두어로 제목 인식
// ─────────────────────────────────────────────────────────────────────────
export function parseTxt(text, docType = 'plain') {
    const ir = emptyIR('텍스트 문서', docType);
    // 2개 이상 연속 줄바꿈을 단락 구분자로 사용
    const paragraphs = text.split(/\n{2,}/);
    let titleSet = false;

    for (const para of paragraphs) {
        const trimmed = sanitize(para.trim());
        if (!trimmed) continue;

        // 간이 Markdown 제목 인식 (####, ###, ##, #)
        const headMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
        if (headMatch) {
            const level = headMatch[1].length;
            const headText = headMatch[2];
            if (level === 1 && !titleSet) {
                // 첫 번째 H1 → 문서 제목으로 승격
                ir.title = headText;
                titleSet = true;
            } else {
                ir.blocks.push({ type: 'heading', level, text: headText });
            }
            continue;
        }

        // 줄 단위 목록 인식 ("- " / "* " / "+ " 으로 시작하는 항목들)
        const lines = para.split('\n').map(l => sanitize(l.trim())).filter(Boolean);
        // "2026. 12. 24." 같은 날짜는 번호 목록이 아니다.
        const numbered = l => /^\d{1,3}\.\s/.test(l) && !/^\d+\.\s+\d{1,2}\./.test(l);
        const isList = lines.every(l => /^[-*+]\s/.test(l) || numbered(l));
        if (isList && lines.length > 0) {
            // 번호는 원문 값을 그대로 쓴다. 3부터 시작하는 목록이 1부터로 바뀌면 안 된다.
            const items = lines.map(l => numbered(l)
                ? { text: l.replace(/^\d+\.\s+/, ''), level: 0, ordered: true, marker: parseInt(l, 10) }
                : { text: l.replace(/^[-*+]\s+/, ''), level: 0, ordered: false, marker: null });
            ir.blocks.push({ type: 'list', ordered: items[0].ordered, items });
            continue;
        }

        // 코드 블록 (``` 로 감싼 경우)
        if (trimmed.startsWith('```')) {
            const codeText = trimmed.replace(/^```[^\n]*\n?/, '').replace(/```$/, '').trim();
            if (codeText) ir.blocks.push({ type: 'code', text: codeText });
            continue;
        }

        ir.blocks.push({ type: 'para', text: trimmed });
    }

    return ir;
}


// ─────────────────────────────────────────────────────────────────────────
// [4] CSV 파서
//     방법: RFC 4180 표준 CSV 파싱, 첫 행을 헤더로 사용
//     의존성 없음 — 순수 JS 구현
// ─────────────────────────────────────────────────────────────────────────
export function parseCsv(text, docType = 'plain') {
    const ir = emptyIR('스프레드시트', docType);
    const delimiter = detectDelimitedTextSeparator(text);
    const rows = csvToRows(text, delimiter);
    if (!rows.length) return ir;

    // 붙여넣기 표에서 행별 열 수가 다르면 가장 넓은 행에 맞춰 빈 셀을 보충한다.
    // 데이터가 조용히 잘리거나 HWPX 표 격자가 어긋나는 것을 막는다.
    const columnCount = Math.max(...rows.map(row => row.length));
    const normalizeRow = row => Array.from(
        { length: columnCount },
        (_, index) => sanitize(row[index] ?? '')
    );
    const header = normalizeRow(rows[0]);
    const dataRows = rows.slice(1).map(normalizeRow);

    if (dataRows.length) {
        // 데이터가 있으면 table 블록
        ir.blocks.push({ type: 'table', header, rows: dataRows });
    } else {
        // 1행만 있으면 목록으로 처리
        ir.blocks.push({ type: 'list', items: header });
    }
    return ir;
}

/**
 * CSV/TSV 문자열 → 2차원 배열
 * 따옴표 안 구분자, 이중 따옴표 이스케이프(""), CRLF/LF 모두 처리
 */
function csvToRows(text, delimiter = ',') {
    const rows = [];
    let row = [], field = '', inQuote = false;

    for (let i = 0; i < text.length; i++) {
        const c = text[i];

        if (inQuote) {
            if (c === '"' && text[i + 1] === '"') {
                // 이중 따옴표("") → 따옴표 문자 하나로 처리
                field += '"';
                i++;
            } else if (c === '"') {
                inQuote = false;
            } else {
                field += c;
            }
        } else if (c === '"') {
            inQuote = true;
        } else if (c === delimiter) {
            row.push(field);
            field = '';
        } else if (c === '\r' && text[i + 1] === '\n') {
            // CRLF 줄바꿈
            row.push(field); field = '';
            if (row.some(v => v.trim())) rows.push(row);
            row = []; i++;
        } else if (c === '\n') {
            row.push(field); field = '';
            if (row.some(v => v.trim())) rows.push(row);
            row = [];
        } else {
            field += c;
        }
    }
    if (inQuote) {
        throw new Error('표 데이터 파싱 오류: 닫히지 않은 따옴표가 있습니다.');
    }
    // 마지막 행 처리 (줄바꿈 없이 끝나는 경우)
    row.push(field);
    if (row.some(v => v.trim())) rows.push(row);
    return rows;
}

/**
 * CSV 파일의 쉼표와 Excel/Google Sheets에서 복사한 TSV의 탭을 자동 판별한다.
 * 따옴표 안 구분자는 셀 내용이므로 개수에서 제외한다.
 */
function detectDelimitedTextSeparator(text) {
    let commaCount = 0;
    let tabCount = 0;
    let inQuote = false;
    let recordCount = 0;

    for (let i = 0; i < text.length && recordCount < 20; i++) {
        const c = text[i];
        if (c === '"' && inQuote && text[i + 1] === '"') {
            i++;
        } else if (c === '"') {
            inQuote = !inQuote;
        } else if (!inQuote && c === ',') {
            commaCount++;
        } else if (!inQuote && c === '\t') {
            tabCount++;
        } else if (!inQuote && c === '\n') {
            recordCount++;
        }
    }

    return tabCount > commaCount ? '\t' : ',';
}


// ─────────────────────────────────────────────────────────────────────────
// [5] XLSX 파서
//     방법: 자체 호스팅 SheetJS 0.20.3을 Web Worker에서 실행해 보이는 시트의 칸 글자와 병합 범위를 읽음
//     악성·과대 입력이 UI를 멈추지 않도록 15초 시간 제한과 행/열/셀 한도를 둔다.
// ─────────────────────────────────────────────────────────────────────────
/** 시트 읽기 작업자. 브라우저는 Web Worker, Node는 core/node-input.js가 넣어 준 것을 쓴다. */
let readSheet = readSheetInWebWorker;
export function setSheetReader(reader) { readSheet = reader; }

async function readSheetInWebWorker(arrayBuffer) {
    if (typeof Worker === 'undefined') {
        throw new Error('이 브라우저는 안전한 XLSX 처리(Web Worker)를 지원하지 않습니다. 최신 브라우저를 사용해 주세요.');
    }

    const workerUrl = new URL('js/xlsx-worker.js', document.baseURI);
    return await new Promise((resolve, reject) => {
        const worker = new Worker(workerUrl);
        const timer = setTimeout(() => {
            worker.terminate();
            reject(new Error('XLSX 처리 시간 초과(15초): 파일을 CSV로 저장하거나 크기를 줄여 주세요.'));
        }, 15000);
        worker.addEventListener('message', event => {
            clearTimeout(timer);
            worker.terminate();
            resolve(event.data || {});
        }, { once: true });
        worker.addEventListener('error', () => {
            clearTimeout(timer);
            worker.terminate();
            reject(new Error('XLSX 안전 처리 작업자를 시작하지 못했습니다.'));
        }, { once: true });
        worker.postMessage({ buffer: arrayBuffer }, [arrayBuffer]);
    });
}

/**
 * 시트 하나 → 블록. 빈 행과 오른쪽 끝의 빈 열을 빼고, 병합한 칸은 첫 칸만 남긴다.
 * 빈 행을 빼면 그 행을 지나던 세로 병합도 한 줄 줄인다.
 */
function sheetToBlocks({ rows, merges, fills = [], widths = null, marks = null, rich = [], links = [] }, looks = []) {
    const keyOf = (row, col) => row * 16384 + col;   // 큰 시트에서는 글자 열쇠를 만드는 시간이 길다
    const byCell = list => new Map(list.map(([row, col, value]) => [keyOf(row, col), value]));
    const [fillAt, richAt, linkAt] = [fills, rich, links].map(byCell);
    const sheetColumns = marks ? marks.length / rows.length : 0;
    // 병합으로 가려진 칸에 남은 값은 엑셀에서도 보이지 않는다.
    for (const { row, col, rowSpan, colSpan } of merges) {
        for (let r = row; r < Math.min(row + rowSpan, rows.length); r++) {
            for (let c = col; c < Math.min(col + colSpan, rows[r].length); c++) if (r !== row || c !== col) rows[r][c] = '';
        }
    }
    const text = (row, col) => sanitize(rows[row]?.[col] ?? '').trim();
    const kept = rows.map((_, index) => index).filter(row => rows[row].some((_, col) => text(row, col)));
    if (!kept.length) return [];
    const spans = new Map();
    const covered = new Set();
    let columnCount = Math.max(...kept.map(row => rows[row].reduce((last, _, col) => (text(row, col) ? col + 1 : last), 0)));
    for (const { row, col, rowSpan, colSpan } of merges) {
        const inside = kept.filter(index => index >= row && index < row + rowSpan);
        if (!inside.length || (inside.length === 1 && colSpan === 1)) continue;
        // 병합 칸의 값은 첫 행에 있다. 첫 행이 비어서 빠졌다면 값도 없다.
        spans.set(keyOf(inside[0], col), { rowSpan: inside.length, colSpan });
        if (text(row, col)) columnCount = Math.max(columnCount, col + colSpan);
        for (const index of inside) for (let c = col; c < col + colSpan; c++) covered.add(keyOf(index, c));
    }
    // 바탕색을 옮기지 못한 자리의 흰 글자는 흰 종이에서 사라진다. 색만 뺀다.
    const visible = ({ color, ...look }, bg) => ({ ...look, ...(color && (bg || !isNearWhite(color.slice(1))) ? { color } : {}) });
    const wholeLooks = [false, true].map(bg => [{}, ...looks].map(({ align, ...look }) => ({ align, look: visible(look, bg) })));
    /** 칸의 글자 서식 → 공용 칸 값(align·color·runs). 칸 전체의 색만 다르면 color, 나머지는 runs로 쓴다. 기본 서식이면 null. */
    const formatOf = (at, mark, value, bg) => {
        // 색을 읽지 못한 파일(구형 XLS)은 어두운 바탕에 검은 글자가 되지 않도록 흰색으로 추정한다.
        if (!marks) return bg && isDarkColor(bg) ? { color: '#FFFFFF' } : null;
        const parts = richAt.get(at);
        const href = linkAt.get(at);
        if (!mark && !parts && !href) return null;
        const { align, look } = wholeLooks[bg ? 1 : 0][mark];
        const whole = href ? { ...look, href } : look;
        const runs = parts
            ? mergeSameRuns(parts.map(run => ({ text: sanitize(run.text), ...(run.look ? { ...visible(run.look, bg), ...(href ? { href } : {}) } : whole) })))
            : [{ text: value, ...whole }];
        const format = align ? { align } : {};
        if (runs.length > 1 || Object.keys(runs[0]).some(key => key !== 'text' && key !== 'color')) format.runs = runs;
        else if (runs[0].color) format.color = runs[0].color;
        else if (!align) return null;
        return format;
    };
    // 한 줄뿐이면 표로 만들 것이 없다. 목록에는 칸 바탕이 없다.
    const single = kept.length === 1;
    const table = kept.map(row => {
        const cells = [];
        for (let col = 0; col < columnCount; col++) {
            const at = keyOf(row, col);
            const span = spans.get(at);
            if (covered.has(at) && !span) continue;
            const value = sanitize(rows[row][col] ?? '');
            const colSpan = span ? Math.min(span.colSpan, columnCount - col) : 1;
            const bg = single ? undefined : fillAt.get(at);
            const format = value.trim() ? formatOf(at, marks?.[row * sheetColumns + col], value, bg) : null;
            cells.push(span || bg || format ? {
                text: value, ...(colSpan > 1 ? { colSpan } : {}), ...(span?.rowSpan > 1 ? { rowSpan: span.rowSpan } : {}),
                ...(bg ? { bg } : {}), ...format,
            } : value);
        }
        return cells;
    });
    if (single) {
        return [{ type: 'list', items: table[0].map(cell => {
            const runs = cell.runs || (cell.color && [{ text: cell.text, color: cell.color }]);
            return runs ? { text: cell.text, runs } : cell.text ?? cell;
        }) }];
    }
    // 너비의 비율만 쓰고 표는 본문 폭에 맞춘다. 아주 좁거나 넓은 열은 한쪽으로 쏠리지 않게 묶는다.
    const kinds = widths?.slice(0, columnCount).map(width => Math.min(60, Math.max(4, width)));
    const total = kinds?.reduce((sum, width) => sum + width, 0);
    return [{
        type: 'table', header: table[0], rows: table.slice(1),
        ...(kinds?.length === columnCount ? { columnWidthsHwp: kinds.map(width => Math.round(width / total * FULL_WIDTH_HWP)) } : {}),
    }];
}

const FULL_WIDTH_HWP = 200000;   // 어떤 용지보다 넓은 값. 렌더러가 본문 폭으로 줄인다.
const brightness = hex => [0.299, 0.587, 0.114].reduce((sum, weight, i) => sum + weight * parseInt(hex.slice(i * 2, i * 2 + 2), 16), 0);
const isDarkColor = hex => brightness(hex) < 128;
const isNearWhite = hex => brightness(hex) >= 240;

/**
 * 명단 파일(xlsx·xls·csv·tsv) → 시트별 칸 글자. 문서로 바꾸지 않고 줄과 칸만 읽는다.
 * 세로로 병합한 칸은 아래 줄에도 같은 글을 넣는다(부서 칸을 묶어 둔 명단).
 * @returns {Promise<{sheets:{name:string, rows:string[][]}[], emptyFormulas:number}>}
 */
export async function readRows(ext, buffer) {
    if (ext === 'csv' || ext === 'tsv') {
        const text = decodeTextBuffer(buffer);
        return { sheets: [{ name: '', rows: csvToRows(text, detectDelimitedTextSeparator(text)).map(row => row.map(sanitize)) }], emptyFormulas: 0 };
    }
    const result = await readSheet(buffer);
    if (!result.ok) throw new Error(result.error || '엑셀 파일을 읽지 못했습니다.');
    const sheets = result.sheets.map(({ name, rows, merges }) => {
        const cells = rows.map(row => Array.from(row, cell => sanitize(cell ?? '')));
        for (const { row, col, rowSpan } of merges) {
            for (let r = row + 1; r < Math.min(row + rowSpan, cells.length); r++) cells[r][col] = cells[row]?.[col] ?? '';
        }
        return { name: sanitize(name), rows: cells };
    });
    return { sheets, emptyFormulas: result.emptyFormulas || 0 };
}

/** 시트 XML → 열 너비와 행 높이(HWPUNIT). 차트의 크기는 어느 칸에서 어느 칸까지인지로만 적혀 있다. */
function xlsxGrid(xml) {
    const number = (tag, name) => Number(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]) || 0;
    const size = (tag, value) => (/\shidden="(?:1|true)"/.test(tag) ? 0 : value);
    const format = /<(?:\w+:)?sheetFormatPr\b[^>]*>/.exec(xml)?.[0] || '';
    const column = chars => (chars || 8.75) * 600;   // 한 글자 8픽셀(맑은 고딕 11pt), 1픽셀 = 75
    const row = points => (points || 16.5) * 100;
    const cols = new Map();
    const rows = new Map();
    for (const [tag] of xml.matchAll(/<(?:\w+:)?col\s[^>]*>/g)) {
        const last = Math.min(number(tag, 'max'), 16384);
        for (let i = number(tag, 'min'); i <= last; i++) cols.set(i - 1, size(tag, column(number(tag, 'width'))));
    }
    for (const [tag] of xml.matchAll(/<(?:\w+:)?row\s[^>]*>/g)) {
        if (/\s(?:ht|hidden)="/.test(tag)) rows.set(number(tag, 'r') - 1, size(tag, row(number(tag, 'ht') || number(format, 'defaultRowHeight'))));
    }
    const span = (sizes, fallback, from, to) => {
        let sum = 0;
        for (let i = from; i < Math.min(to, from + 2000); i++) sum += sizes.get(i) ?? fallback;
        return sum;
    };
    return {
        width: (from, to) => span(cols, column(number(format, 'defaultColWidth')), from, to),
        height: (from, to) => span(rows, row(number(format, 'defaultRowHeight')), from, to),
    };
}

/** 차트가 가리키는 시트 이름들. 예) '내 시트'!$A$1 → 내 시트 */
function chartSourceSheets(xml) {
    const plain = text => text.replace(/&(apos|quot|lt|gt|amp);/g, (_, name) => ({ apos: "'", quot: '"', lt: '<', gt: '>', amp: '&' })[name]);
    return [...xml.matchAll(/<(?:\w+:)?f>([^<]*)</g)].map(([, formula]) => {
        const name = /^\(?(?:'((?:[^']|'')+)'|([^'!]+))!/.exec(plain(formula));
        return name ? (name[1]?.replace(/''/g, "'") ?? name[2]) : null;
    });
}

/**
 * XLSX의 보이는 시트마다 놓인 차트와 그림. 놓인 자리의 위에서 아래, 왼쪽에서 오른쪽 순서다.
 * SheetJS 무료판은 그림과 차트를 주지 않아 압축 파일에서 직접 읽는다. 구형 XLS는 압축 파일이 아니어서 읽지 못한다.
 * @returns {Promise<{sheets:{name:string, blocks:object[]}[], placed:number, lost:number}>}
 */
async function readXlsxObjects(arrayBuffer) {
    const found = { format: 'xlsx', sheets: [], placed: 0, lost: 0 };
    const LIMIT = 50 * 1024 * 1024;
    let zip;
    try { zip = await JSZip.loadAsync(arrayBuffer); } catch (_) { return found; }
    const sizeOf = entry => entry?._data?.uncompressedSize || 0;
    let total = 0;
    zip.forEach((name, entry) => { if (!/^xl\/(worksheets\/[^/]+|sharedStrings\.xml)$/.test(name)) total += sizeOf(entry); });
    if (total > LIMIT) { found.lost = Object.keys(zip.files).filter(name => /^xl\/(charts\/chart|media\/)[^/]+$/.test(name)).length; return found; }

    const read = async part => {
        const file = part && zip.file(part);
        return file ? new DOMParser().parseFromString(await file.async('string'), 'application/xml') : null;
    };
    const elements = (node, name) => Array.from(node?.getElementsByTagName('*') || []).filter(el => el.localName === name);
    const child = (node, name) => Array.from(node?.childNodes || []).find(el => el.localName === name);
    const relations = async part => {
        const dir = part.replace(/\/[^/]+$/, '');
        const map = {};
        for (const rel of elements(await read(`${dir}/_rels/${part.split('/').pop()}.rels`), 'Relationship')) {
            map[rel.getAttribute('Id')] = { type: (rel.getAttribute('Type') || '').split('/').pop(), part: resolvePptxRelPath(dir, rel.getAttribute('Target')) };
        }
        return map;
    };

    const colors = await readThemeColors(zip, 'xl/theme/theme1.xml');
    const bookRels = await relations('xl/workbook.xml');
    const visible = elements(await read('xl/workbook.xml'), 'sheet').filter(sheet => !/hidden/i.test(sheet.getAttribute('state') || ''));
    const names = new Set(visible.map(sheet => sheet.getAttribute('name')));
    for (const sheet of visible) {
        const entry = { name: sheet.getAttribute('name'), blocks: [] };
        found.sheets.push(entry);
        const sheetPart = bookRels[sheet.getAttributeNS(DOCX_NS_R, 'id') || sheet.getAttribute('r:id')]?.part;
        const drawingPart = sheetPart && Object.values(await relations(sheetPart)).find(rel => rel.type === 'drawing')?.part;
        const drawing = await read(drawingPart);
        if (!drawing) continue;
        const file = zip.file(sheetPart);
        const grid = xlsxGrid(sizeOf(file) > LIMIT ? '' : await file.async('string'));
        const rels = await relations(drawingPart);
        const parts = Object.fromEntries(Object.entries(rels).map(([id, rel]) => [id, rel.part && `/${rel.part}`]));
        const anchors = Array.from(drawing.documentElement?.childNodes || []).filter(node => /Anchor$/.test(node.localName || '')).map((anchor, order) => {
            const at = (corner, name) => Number(child(child(anchor, corner), name)?.textContent) || 0;
            const ext = child(anchor, 'ext');
            const [row, col] = [at('from', 'row'), at('from', 'col')];
            const measure = (axis, from, to, offset) => Math.round(grid[axis](from, to) + (at('to', offset) - at('from', offset)) / 127);
            const size = ext ? { widthHwp: Math.round(Number(ext.getAttribute('cx')) / 127) || 0, heightHwp: Math.round(Number(ext.getAttribute('cy')) / 127) || 0 }
                : { widthHwp: measure('width', col, at('to', 'col'), 'colOff'), heightHwp: measure('height', row, at('to', 'row'), 'rowOff') };
            return { anchor, order, row, col, size: size.widthHwp > 0 && size.heightHwp > 0 ? size : null };
        }).sort((a, b) => a.row - b.row || a.col - b.col || a.order - b.order);

        const collect = async (container, size) => {
            for (const node of Array.from(container.childNodes)) {
                if (node.localName === 'grpSp') await collect(node, null);
                // 새 기능으로 만든 개체. Fallback에는 "이 차트는 볼 수 없습니다" 같은 안내만 있다.
                else if (node.localName === 'AlternateContent' && child(node, 'Choice')) await collect(child(node, 'Choice'), size);
                else if (node.localName === 'graphicFrame') {
                    const blocks = await extractOfficeObject(node, zip, rId => rels[rId]?.part, colors, size);
                    if (blocks) {
                        const sources = blocks[0].type === 'chart' ? chartSourceSheets(blocks[0].xml) : [];
                        // 값이 보이는 시트에 있으면 그 표가 이미 문서에 있다. 숨긴 시트나 다른 파일의 값이면 값 표를 남긴다.
                        entry.blocks.push(...(sources.length && sources.every(name => names.has(name)) ? blocks.slice(0, 1) : blocks));
                        found.placed++;
                    } else if (/chart|diagram/.test(elements(node, 'graphicData')[0]?.getAttribute('uri') || '')) found.lost++;
                } else if (node.localName === 'pic') {
                    const image = await extractPptxImage(node, parts, zip, '', found);
                    if (image?.type === 'image') {
                        if (size && !elements(node, 'ext').some(el => Number(el.getAttribute('cx')))) Object.assign(image, size);
                        found.placed++;
                    } else found.lost++;
                    if (image) entry.blocks.push(image);
                }
            }
        };
        for (const { anchor, size } of anchors) await collect(anchor, size);
    }
    return found;
}

async function parseXlsx(arrayBuffer, docType = 'plain') {
    // 작업자에 넘긴 버퍼는 여기서 다시 읽을 수 없다. 압축 파일(xlsx)이면 먼저 복사해 둔다.
    const isZip = new Uint8Array(arrayBuffer, 0, Math.min(2, arrayBuffer.byteLength)).join() === '80,75';
    const copy = isZip && typeof JSZip !== 'undefined' ? arrayBuffer.slice(0) : null;
    const result = await readSheet(arrayBuffer);
    if (!result.ok) throw new Error(result.error || 'XLSX 파싱 실패');
    const ir = emptyIR('XLSX 문서', docType);
    // 그림을 읽다가 실패해도 표는 옮긴다.
    const objects = copy ? await readXlsxObjects(copy).catch(() => ({ sheets: [], placed: 0, lost: 1 })) : { sheets: [], placed: 0, lost: 0 };
    const objectsOf = new Map(objects.sheets.map(sheet => [sheet.name, sheet.blocks]));
    const tables = new Map(result.sheets.map(sheet => [sheet.name, sheetToBlocks(sheet, result.looks)]));
    // 그림만 있는 시트는 작업자의 결과에 없다. 통합 문서의 시트 순서를 따른다.
    const sheets = [...new Set([...objectsOf.keys(), ...tables.keys()])]
        .map(name => ({ name: sanitize(name), blocks: [...(tables.get(name) || []), ...(objectsOf.get(name) || [])] })).filter(sheet => sheet.blocks.length);
    const skipped = (result.skippedSheets || []).filter(name => !objectsOf.get(name)?.length);
    // 첫 시트 이름은 문서 제목이 되고, 다음 시트부터는 이름을 제목 줄로 넣는다.
    sheets.forEach((sheet, index) => {
        if (index === 0) ir.title = sheet.name || ir.title;
        else ir.blocks.push({ type: 'heading', level: 1, text: sheet.name });
        ir.blocks.push(...sheet.blocks);
    });
    addNotice(ir, 'XLSX_SHEETS_MERGED', `보이는 시트를 모두 옮겼습니다: ${sheets.slice(0, 5).map(sheet => sheet.name).join(', ')}${sheets.length > 5 ? ' 등' : ''}. 필요 없는 시트는 엑셀에서 숨긴 뒤 다시 변환하세요.`, sheets.length > 1 ? sheets.length : 0);
    addNotice(ir, 'XLSX_SHEETS_SKIPPED', `차트만 있는 시트는 옮기지 못했습니다: ${skipped.slice(0, 5).map(sanitize).join(', ')}`, skipped.length);
    addNotice(ir, 'XLSX_OBJECT_PLACED', '차트와 그림을 그 시트의 표 아래에 옮겼습니다. 차트의 글꼴과 간격, 색을 따로 정하지 않은 차트의 색은 다를 수 있습니다.', objects.placed);
    addNotice(ir, 'XLSX_OBJECT_SKIPPED', '옮기지 못한 차트나 그림이 있습니다. 엑셀에서 열어 저장하거나 그림으로 바꿔 넣은 뒤 다시 변환해 주세요.', objects.lost);
    addNotice(ir, 'XLSX_FORMULA_WITHOUT_VALUE', '계산값이 저장되지 않은 수식 칸이 비어 있습니다. 엑셀에서 열어 저장한 뒤 다시 변환해 주세요.', result.emptyFormulas || 0);
    return ir;
}


// ─────────────────────────────────────────────────────────────────────────
// [6] JSON 파서
//     방법: IR 형식이면 직접 사용; 아니면 key-value 구조를 표/목록으로 변환
// ─────────────────────────────────────────────────────────────────────────
export function parseJson(text, docType = 'plain') {
    let obj;
    try {
        obj = JSON.parse(text);
    } catch (e) {
        throw new Error('JSON 파싱 오류: ' + e.message);
    }

    // IR 형식 판별: { blocks: [...] } 구조면 직접 사용
    if (obj && typeof obj === 'object' && Array.isArray(obj.blocks)) {
        return {
            title: sanitize(obj.title || 'JSON 문서'),
            doc_type: obj.doc_type || docType,
            blocks: obj.blocks.map(sanitizeIrBlock),
        };
    }

    // 일반 JSON → key-value 표/목록으로 변환
    const ir = emptyIR('JSON 문서', docType);
    let content = obj;
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.title === 'string') {
        ir.title = sanitize(obj.title) || ir.title;
        content = { ...obj };
        delete content.title;
    }
    jsonToBlocks(content, ir.blocks, 0);
    return ir;
}

/** JSON 값을 재귀적으로 IR 블록으로 변환 */
function jsonToBlocks(value, blocks, depth) {
    if (Array.isArray(value)) {
        // 모든 항목이 단순값(문자열/숫자)이면 list 블록
        const allSimple = value.every(v => typeof v !== 'object' || v === null);
        if (allSimple) {
            blocks.push({ type: 'list', items: value.map(v => sanitize(String(v))) });
        } else if (value.length && value.every(v => v && typeof v === 'object' && !Array.isArray(v))) {
            // 객체 배열은 key 합집합을 열로 사용해 실제 데이터 표로 변환
            const keys = [...new Set(value.flatMap(v => Object.keys(v)))];
            blocks.push({
                type: 'table',
                header: keys.map(sanitize),
                rows: value.map(v => keys.map(k => {
                    const cell = v[k];
                    return cell && typeof cell === 'object' ? JSON.stringify(cell) : sanitize(String(cell ?? ''));
                })),
            });
        } else {
            // 복잡한 배열: 인덱스 제목 + 재귀
            value.forEach((v, i) => {
                blocks.push({ type: 'heading', level: Math.min(depth + 2, 6), text: `[${i}]` });
                jsonToBlocks(v, blocks, depth + 1);
            });
        }
    } else if (value && typeof value === 'object') {
        // 단순값은 키/값 표, 중첩 객체·배열은 키 제목 아래 구조적으로 재귀 전개
        const entries = Object.entries(value);
        const simple = entries.filter(([, v]) => typeof v !== 'object' || v === null);
        if (simple.length) {
            blocks.push({
                type: 'table',
                header: ['키', '값'],
                rows: simple.map(([k, v]) => [sanitize(k), sanitize(String(v ?? ''))]),
            });
        }
        for (const [key, nested] of entries.filter(([, v]) => v && typeof v === 'object')) {
            blocks.push({ type: 'heading', level: Math.min(depth + 2, 6), text: sanitize(key) });
            jsonToBlocks(nested, blocks, depth + 1);
        }
    } else {
        blocks.push({ type: 'para', text: sanitize(String(value)) });
    }
}


// ─────────────────────────────────────────────────────────────────────────
// [7] IPYNB 파서 (Jupyter Notebook)
//     방법: IPYNB는 JSON 구조. cell_type에 따라 markdown/code/raw 처리
//     지원: nbformat 3(worksheets) / 4(cells) 모두 처리
//     이미지 출력(image/png, image/jpeg)은 base64 → HWPX 그림 블록으로 변환
// ─────────────────────────────────────────────────────────────────────────
function parseIpynb(text, docType = 'plain') {
    let nb;
    try {
        nb = JSON.parse(text);
    } catch (e) {
        throw new Error('IPYNB 파싱 오류: JSON 형식이 아님 (' + e.message + ')');
    }

    const ir = emptyIR('Jupyter Notebook', docType);
    // nbformat 3: nb.worksheets[0].cells / nbformat 4: nb.cells
    const cells = nb.cells || (nb.worksheets && nb.worksheets[0] && nb.worksheets[0].cells) || [];
    let imageCounter = 1;

    for (const cell of cells) {
        // source는 문자열 배열 또는 단일 문자열로 올 수 있음
        const rawSource = cell.source ?? cell.input;   // nbformat 3은 코드가 input에 있다
        const source = Array.isArray(rawSource) ? rawSource.join('') : (rawSource || '');

        if (cell.cell_type === 'markdown') {
            // 마크다운 셀 → MD 파서 재사용
            // 제목으로 올리는 것은 첫 H1 하나뿐이다. 뒤 셀의 H1은 본문 제목으로 남긴다.
            const mdIR = parseMd(source, docType, { promoteTitle: ir.title === 'Jupyter Notebook' });
            if (mdIR.title && mdIR.title !== '제목 없음') promoteHeading(ir, { text: mdIR.title, runs: mdIR.titleRuns });
            ir.blocks.push(...mdIR.blocks);

        } else if (cell.cell_type === 'code') {
            // 코드 셀: 등폭 코드 블록으로 출력
            if (source.trim()) {
                ir.blocks.push({ type: 'code', text: sanitize(source.replace(/\s+$/, '')) });
            }
            // 실행 출력 처리
            for (const out of (cell.outputs || [])) {
                const otype = out.output_type;
                if (otype === 'error' || otype === 'pyerr') {
                    ir.blocks.push({ type: 'para', text: `[오류] ${sanitize(out.ename || '')}: ${sanitize(out.evalue || '')}` });
                } else if (['stream', 'execute_result', 'display_data', 'pyout'].includes(otype)) {
                    // text 출력만 처리. stream은 out.text를 쓰지만 execute_result와
                    // display_data는 out.data['text/plain']에 값을 둔다 — 이걸 안 보면
                    // 셀 결과값(노트북에서 가장 흔한 출력)이 통째로 사라진다.
                    const rawText = out.text
                        ?? (out.data && (out.data['text/plain'] ?? out.data['text/html']));
                    const joined = Array.isArray(rawText) ? rawText.join('') : (rawText || '');
                    // 터미널 색상 코드는 글자가 아니다. 그림이 있으면 "<Figure size …>" 설명도 뺀다.
                    const plain = String(joined).replace(/\x1B\[[\d;]*[A-Za-z]/g, '');
                    const hasImage = !!(out.data?.['image/png'] || out.data?.['image/jpeg']);
                    const txt = hasImage && /^<[^>]+>$/.test(plain.trim()) ? '' : plain;
                    if (txt.trim()) {
                        ir.blocks.push({ type: 'para', text: '[출력] ' + sanitize(txt) });
                    }
                    // 이미지 출력(image/png, image/jpeg) → HWPX 그림 블록
                    const imageMime = out.data && (out.data['image/png'] ? 'image/png' : out.data['image/jpeg'] ? 'image/jpeg' : null);
                    if (imageMime) {
                        const raw = out.data[imageMime];
                        const b64 = Array.isArray(raw) ? raw.join('') : (raw || '');
                        try {
                            const imageBytes = decodeBase64Bytes(b64);
                            const imageMeta = sniffRasterImage(imageBytes, imageMime);
                            const size = imageSizeHwp(imageMeta);
                            // binName은 markdown 셀 이미지가 resolveMarkdownAssets()에서
                            // 별도로 image1.png부터 다시 번호를 매기므로, 접두사를 달리해
                            // 같은 문서 안에서 binName(=BinData 파일명/manifest id)이 겹치지 않게 한다.
                            ir.blocks.push({
                                type: 'image',
                                binName: `ipynb-out${imageCounter++}.${imageMeta.ext}`,
                                mimeType: imageMeta.mimeType,
                                data: imageBytes,
                                ...size,
                                alt: '노트북 출력 그림',
                                title: '',
                                sourceFormat: 'ipynb',
                            });
                        } catch (e) {
                            ir.blocks.push({ type: 'para', text: '[그림 — HWPX에서 이미지 삽입 미지원]' });
                        }
                    }
                }
            }

        } else if (cell.cell_type === 'raw') {
            if (source.trim()) ir.blocks.push({ type: 'para', text: sanitize(source) });
        }
    }

    return ir;
}


// ─────────────────────────────────────────────────────────────────────────
// [8] DOCX 파서
//     방법: DOCX(ZIP+XML)를 JSZip으로 열고 word/document.xml을 DOMParser로 파싱
//     네임스페이스: http://schemas.openxmlformats.org/wordprocessingml/2006/main
//     지원: 이미지(word/media/) 삽입, 머리글/바닥글 추출
//     [주의] ArrayBuffer를 받는 비동기 함수 (async)
// ─────────────────────────────────────────────────────────────────────────
const DOCX_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DOCX_NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function docxAttr(element, localName, fallback = '') {
    if (!element) return fallback;
    for (const attr of Array.from(element.attributes || [])) {
        if (attr.localName === localName) return attr.value;
    }
    return fallback;
}

function docxTwipToHwp(raw, fallback = null) {
    const number = Number(raw);
    return Number.isFinite(number) ? Math.round(number * 5) : fallback;
}

/** 구역의 단 설정(w:cols). 한 단이면 null. */
function extractDocxColumns(sectPr) {
    const cols = docxDirectChildren(sectPr, 'cols')[0];
    if (!cols) return null;
    const equal = !/^(0|false|off)$/i.test(docxAttr(cols, 'equalWidth', '1'));
    const sizes = equal ? [] : docxDirectChildren(cols, 'col')
        .map(col => ({ width: docxTwipToHwp(docxAttr(col, 'w', '')) || 0, gap: docxTwipToHwp(docxAttr(col, 'space', '0')) || 0 }));
    const count = sizes.length || Number(docxAttr(cols, 'num', '1')) || 1;
    if (count < 2) return null;
    return {
        count,
        gapHwp: docxTwipToHwp(docxAttr(cols, 'space', '720'), 3600),
        ...(sizes.length ? { sizes } : {}),
        ...(/^(1|true|on)$/i.test(docxAttr(cols, 'sep', '0')) ? { line: true } : {}),
    };
}

/**
 * 문단 맨 앞·맨 뒤의 쪽 나눔과 단 나눔을 떼어 낸다. 글 사이에 낀 것은 줄바꿈으로 남는다.
 * 떼지 않으면 쪽 나눔이 빈 줄 하나로 바뀐다.
 * @returns {{before:string|null, after:string|null, removed:number}}
 */
function takeDocxBreaks(pNode) {
    const kindOf = br => ({ page: 'page', column: 'column' })[docxAttr(br, 'type', '')] || null;
    const breaks = Array.from(pNode.getElementsByTagNameNS(DOCX_NS, 'br')).filter(kindOf);
    const pPr = docxDirectChildren(pNode, 'pPr')[0];
    const always = pPr && docxDirectChildren(pPr, 'pageBreakBefore')[0];
    const found = { before: always && !/^(0|false|off)$/i.test(docxAttr(always, 'val', '1')) ? 'page' : null, after: null, removed: 0 };
    if (!breaks.length) return found;
    const content = Array.from(pNode.getElementsByTagNameNS(DOCX_NS, '*'))
        .filter(el => ['t', 'tab', 'drawing', 'pict', 'object', 'cr', 'br', 'footnoteReference', 'endnoteReference'].includes(el.localName)
            && !(el.localName === 't' && !el.textContent.trim()) && nearestDocxRunParent(el));
    const take = (br, side) => { found[side] = kindOf(br); found.removed++; br.remove(); };
    while (content.length && breaks.includes(content[0])) take(content.shift(), content.length ? 'before' : 'after');
    while (content.length && breaks.includes(content.at(-1))) take(content.pop(), 'after');
    return found;
}

/** w:pPr 안의 탭 정의(w:tabs/w:tab)는 글자가 아니다. */
function nearestDocxRunParent(el) {
    return el.parentNode?.localName !== 'tabs';
}

/** 구역 하나(w:sectPr)의 페이지 크기·방향·여백을 공통 IR pageSetup으로 변환한다. */
function extractDocxPageSetup(sectPr) {
    if (!sectPr) return null;
    const pgSz = sectPr.getElementsByTagNameNS(DOCX_NS, 'pgSz')[0];
    const pgMar = sectPr.getElementsByTagNameNS(DOCX_NS, 'pgMar')[0];
    const rawWidth = Number(docxAttr(pgSz, 'w', ''));
    const rawHeight = Number(docxAttr(pgSz, 'h', ''));
    const orientAttr = docxAttr(pgSz, 'orient', '').toLowerCase();
    const landscape = orientAttr === 'landscape'
        || (Number.isFinite(rawWidth) && Number.isFinite(rawHeight) && rawWidth > rawHeight);

    let widthHwp = docxTwipToHwp(rawWidth);
    let heightHwp = docxTwipToHwp(rawHeight);
    if (widthHwp && heightHwp && widthHwp > heightHwp) [widthHwp, heightHwp] = [heightHwp, widthHwp];
    const marginsHwp = {};
    for (const side of ['left', 'right']) {
        const value = docxTwipToHwp(docxAttr(pgMar, side, ''));
        if (value != null && value >= 0) marginsHwp[side] = value;
    }
    // Word의 위 여백은 종이 끝에서 본문까지, 한글의 위 여백은 종이 끝에서 머리말까지다. 본문은 머리말 여백만큼 더 내려간다.
    // Word에서 음수는 머리글이 길어도 본문을 밀지 않는다는 뜻이다.
    for (const [side, area] of [['top', 'header'], ['bottom', 'footer']]) {
        const toBody = docxTwipToHwp(Math.abs(Number(docxAttr(pgMar, side, '') || NaN)));
        if (toBody == null) continue;
        const toArea = Math.min(toBody, docxTwipToHwp(docxAttr(pgMar, area, '720')) ?? toBody);
        marginsHwp[side] = toArea;
        marginsHwp[area] = toBody - toArea;
    }
    if (!widthHwp || !heightHwp) return null;
    return {
        widthHwp,
        heightHwp,
        orientation: landscape ? 'landscape' : 'portrait',
        marginsHwp,
    };
}

/**
 * word/numbering.xml 파싱 → numId·abstractNumId 매핑 + 레벨별 순서/글머리 정보.
 * 반환: { numMap: {numId→absId}, abstractMap: {absId→{lvls:{ilvl→{ordered,start}}}} }
 */
async function parseDocxNumbering(zip, stylesDoc = null) {
    const styles = readStyleNumbers(stylesDoc);
    const numMap = {};
    const abstractMap = {};
    const numFile = zip.file('word/numbering.xml');
    const restarts = {};
    if (!numFile) return { numMap, abstractMap, restarts, styles: new Map(), counters: {}, started: new Set() };
    try {
        const xml = await numFile.async('string');
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        for (const abs of doc.getElementsByTagNameNS(DOCX_NS, 'abstractNum')) {
            const absId = abs.getAttributeNS(DOCX_NS, 'abstractNumId')
                       || abs.getAttribute('w:abstractNumId') || '';
            if (!absId) continue;
            const lvls = {};
            for (const lvl of abs.getElementsByTagNameNS(DOCX_NS, 'lvl')) {
                const ilvl = parseInt(
                    lvl.getAttributeNS(DOCX_NS, 'ilvl') || lvl.getAttribute('w:ilvl') || '0', 10);
                const numFmtEl = lvl.getElementsByTagNameNS(DOCX_NS, 'numFmt')[0];
                const fmt = numFmtEl
                    ? (numFmtEl.getAttributeNS(DOCX_NS, 'val') || numFmtEl.getAttribute('w:val') || 'bullet')
                    : 'bullet';
                const startEl = lvl.getElementsByTagNameNS(DOCX_NS, 'start')[0];
                const start = startEl
                    ? (parseInt(startEl.getAttributeNS(DOCX_NS, 'val') || startEl.getAttribute('w:val') || '1', 10) || 1)
                    : 1;
                const textEl = lvl.getElementsByTagNameNS(DOCX_NS, 'lvlText')[0];
                lvls[ilvl] = {
                    props: readWordProps(docxDirectChildren(lvl, 'pPr')[0]),
                    ordered: !['bullet', 'none', 'chicago'].includes(fmt),
                    start, fmt,
                    pattern: textEl ? docxAttr(textEl, 'val', '') : `%${ilvl + 1}.`,
                    styleId: docxAttr(docxDirectChildren(lvl, 'pStyle')[0], 'val', ''),
                };
            }
            abstractMap[absId] = { lvls, link: docxAttr(docxDirectChildren(abs, 'numStyleLink')[0], 'val', '') };
        }
        for (const num of doc.getElementsByTagNameNS(DOCX_NS, 'num')) {
            const numId = num.getAttributeNS(DOCX_NS, 'numId')
                       || num.getAttribute('w:numId') || '';
            const absRefEl = num.getElementsByTagNameNS(DOCX_NS, 'abstractNumId')[0];
            const absId = absRefEl
                ? (absRefEl.getAttributeNS(DOCX_NS, 'val') || absRefEl.getAttribute('w:val') || '')
                : '';
            if (numId && absId) numMap[numId] = absId;
            for (const override of num.getElementsByTagNameNS(DOCX_NS, 'lvlOverride')) {
                const startEl = override.getElementsByTagNameNS(DOCX_NS, 'startOverride')[0];
                if (!startEl) continue;
                restarts[numId] = restarts[numId] || {};
                restarts[numId][docxAttr(override, 'ilvl', '0')] = parseInt(docxAttr(startEl, 'val', '1'), 10) || 1;
            }
        }
        // 목록 스타일을 가리키기만 하는 정의는 그 스타일이 쓰는 정의를 따른다.
        for (const def of Object.values(abstractMap)) {
            const target = abstractMap[numMap[styles.get(def.link)?.numId]];
            if (def.link && target) def.lvls = target.lvls;
        }
    } catch (_) {}
    return { numMap, abstractMap, restarts, styles, counters: {}, started: new Set() };
}

/** 스타일에 걸린 번호(w:style/w:pPr/w:numPr). 부모 스타일에서 물려받는다. → Map(styleId → {numId, ilvl, own}) */
function readStyleNumbers(stylesDoc) {
    const nodes = new Map(Array.from(stylesDoc?.getElementsByTagNameNS(DOCX_NS, 'style') || []).map(el => [docxAttr(el, 'styleId', ''), el]));
    const found = new Map();
    const read = (id, seen) => {
        if (found.has(id)) return found.get(id);
        const node = nodes.get(id);
        if (!node || seen.has(id)) return {};
        seen.add(id);
        const own = readNumPr(docxDirectChildren(node, 'pPr')[0]);
        const value = { ...read(docxAttr(docxDirectChildren(node, 'basedOn')[0], 'val', ''), seen), ...own, own: own.numId !== undefined };
        found.set(id, value);
        return value;
    };
    for (const id of nodes.keys()) read(id, new Set());
    return found;
}

/** pPr에 직접 적힌 번호. 고친 내용 추적(pPrChange) 안의 옛 번호는 보지 않는다. */
function readNumPr(pPr) {
    const numPr = pPr && docxDirectChildren(pPr, 'numPr')[0];
    const value = name => (numPr ? docxAttr(docxDirectChildren(numPr, name)[0], 'val', '') : '');
    return { ...(value('numId') ? { numId: value('numId') } : {}), ...(value('ilvl') ? { ilvl: parseInt(value('ilvl'), 10) || 0 } : {}) };
}

/** 스타일에 걸린 번호의 수준. 번호 정의가 스타일을 가리키면 그 수준이다. */
function styleNumberLevel(info, styleId) {
    const { numId, ilvl = 0 } = info.styles.get(styleId) || {};
    const lvls = info.abstractMap[info.numMap[numId]]?.lvls || {};
    const linked = Object.keys(lvls).find(level => lvls[level].styleId === styleId);
    return linked === undefined ? ilvl : Number(linked);
}

/** 문단의 번호. 문단에 적은 것이 먼저고, 없으면 스타일의 것이다. numId 0은 번호를 뺀 것이다. */
function docxParagraphNumber(pPr, styleId, info) {
    const direct = readNumPr(pPr);
    const numId = direct.numId ?? info.styles.get(styleId)?.numId;
    if (!numId || numId === '0') return null;
    const ilvl = direct.ilvl ?? (direct.numId ? 0 : styleNumberLevel(info, styleId));
    return { numId, ilvl, def: info.abstractMap[info.numMap[numId]]?.lvls?.[ilvl], direct: direct.numId !== undefined };
}

/** 글머리표 글자. 기호 전용 글꼴의 글자는 한글에서 다른 글자로 보이므로 앱의 기본 기호를 쓴다. */
export const PLAIN_BULLET = /^[-–—*※○●□■◇◆△▲▷▶☞★☆◎]$/;

function romanNumeral(value) {
    let n = value, out = '';
    for (const [unit, mark] of [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
        [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]) {
        while (n >= unit) { out += mark; n -= unit; }
    }
    return out;
}

/** Word 번호 형식(w:numFmt) → 화면에 보이는 번호 글자 */
function docxNumberText(value, fmt) {
    const pick = (letters) => letters[(value - 1) % letters.length];
    switch (fmt) {
        case 'lowerLetter': return pick('abcdefghijklmnopqrstuvwxyz').repeat(Math.ceil(value / 26));
        case 'upperLetter': return pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ').repeat(Math.ceil(value / 26));
        case 'lowerRoman': return romanNumeral(value).toLowerCase();
        case 'upperRoman': return romanNumeral(value);
        case 'ganada': return pick('가나다라마바사아자차카타파하');
        case 'chosung': return pick('ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ');
        case 'decimalEnclosedCircle':
        case 'decimalEnclosedCircleChinese': return value <= 20 ? String.fromCodePoint(0x2460 + value - 1) : String(value);
        case 'decimalZero': return String(value).padStart(2, '0');
        case 'koreanDigital':
        case 'koreanCounting': return pick('일이삼사오육칠팔구십');
        default: return String(value);
    }
}

/**
 * 문서에 나온 순서대로 번호를 센다. Word의 번호는 중간에 본문이 끼어도 이어지고,
 * startOverride가 있는 목록에서만 다시 시작한다.
 * @returns {number|string|null} "1." 꼴이면 숫자, 그 밖의 형식이면 "가."·"(1)"·"제1조" 같은 글자
 */
function nextDocxMarker(info, numId, ilvl) {
    const absId = info.numMap[numId];
    const levels = info.abstractMap[absId]?.lvls;
    if (!levels?.[ilvl]?.ordered) return null;
    const counters = info.counters[absId] = info.counters[absId] || {};
    if (!info.started.has(numId)) {
        info.started.add(numId);
        for (const [level, start] of Object.entries(info.restarts[numId] || {})) counters[level] = start - 1;
    }
    counters[ilvl] = (counters[ilvl] ?? levels[ilvl].start - 1) + 1;
    for (const level of Object.keys(counters)) if (Number(level) > ilvl) delete counters[level];
    const text = String(levels[ilvl].pattern || '').replace(/%(\d)/g, (_, digit) => {
        const level = Number(digit) - 1;
        return docxNumberText(counters[level] ?? levels[level]?.start ?? 1, levels[level]?.fmt);
    }).trim();
    if (!text) return null;
    return text === `${counters[ilvl]}.` ? counters[ilvl] : sanitize(text);
}

/**
 * parseDocx 내부 전용: 연속된 _list_item 블록을 list 블록으로 묶는 후처리.
 * 번호는 문단을 읽을 때 nextDocxMarker()가 문서 순서대로 이미 매겼다.
 */
function groupDocxListItems(blocks) {
    const result = [];
    let i = 0;
    while (i < blocks.length) {
        if (blocks[i]?.type !== '_list_item') { result.push(blocks[i++]); continue; }
        const items = [];
        while (i < blocks.length && blocks[i]?.type === '_list_item') {
            const b = blocks[i++];
            const lvl = Math.max(0, Math.min(b.level || 0, 2));
            items.push({
                text: b.text || '',
                runs: b.runs || [],
                level: lvl,
                ordered: b.ordered || false,
                marker: b.marker ?? null,
                ...(b.bullet ? { bullet: b.bullet } : {}),
                ...(b.paraShape ? { paraShape: b.paraShape } : {}),
                ...(b.breakBefore ? { breakBefore: b.breakBefore } : {}),
                task: false, checked: false, codeBlocks: [],
            });
        }
        result.push({ type: 'list', items });
    }
    return result;
}

/**
 * w:p 단락에서 인라인 런 배열 추출.
 * w:r, w:hyperlink(URL 포함), ins/del/sdt 컨테이너를 재귀 순회해
 * 공통 run 계약({text,bold,italic,underline,strike,color,script?,href?})으로 반환한다.
 */
function extractDocxInlineRuns(pNode, relsMap = {}, footnotesMap = {}, commentsMap = {}, styleFormatMap = {}, paraStyleId = '') {
    const runs = [];
    function walk(node, href) {
        for (const child of node.childNodes) {
            if (child.nodeType !== 1) continue;
            const local = child.localName;
            if (local === 'pPr' || local === 'rPr') continue;
            // 기본 계약은 Word의 "최종 문서" 보기: 삽입은 포함하고 삭제는 제외한다.
            if (local === 'del' || local === 'moveFrom') continue;
            if (local === 'oMathPara') {
                // 수식 문단 하나에 수식이 여럿이면 줄마다 하나씩이다.
                docxDirectChildren(child, 'oMath').forEach((math, index) => {
                    if (index) runs.push({ text: '\n' });
                    runs.push(docxMathRun(math));
                });
            } else if (local === 'oMath') {
                runs.push(docxMathRun(child));
            } else if (local === 'r') {
                const fnRef = child.getElementsByTagNameNS(DOCX_NS, 'footnoteReference')[0];
                if (fnRef) {
                    const fnId = fnRef.getAttributeNS(DOCX_NS, 'id') || fnRef.getAttribute('w:id') || '';
                    if (fnId && footnotesMap[fnId]) runs.push({ text: '', footnote: footnotesMap[fnId] });
                }
                const enRef = child.getElementsByTagNameNS(DOCX_NS, 'endnoteReference')[0];
                const endnote = enRef && footnotesMap[`endnote:${docxAttr(enRef, 'id', '')}`];
                if (endnote) runs.push({ text: '', footnote: endnote });
                // 주석(comments.xml)도 각주와 같은 run.footnote 필드로 본문에 삽입한다(별도 렌더 경로 없이
                // 기존 각주 출력 방식을 재사용 — QUALITY_HISTORY의 "주석을 각주 형태로 변환" 계획대로).
                const cmRef = child.getElementsByTagNameNS(DOCX_NS, 'commentReference')[0];
                if (cmRef) {
                    const cmId = cmRef.getAttributeNS(DOCX_NS, 'id') || cmRef.getAttribute('w:id') || '';
                    if (cmId && commentsMap[cmId]) runs.push({ text: '', footnote: commentsMap[cmId] });
                }
                // w:t뿐 아니라 w:tab, w:br/w:cr을 문서 순서대로 보존한다.
                // HWPX 렌더러가 \t와 \n을 hp:tab/hp:lineBreak로 직렬화한다.
                let rawText = '';
                for (const runChild of child.childNodes) {
                    if (runChild.nodeType !== 1 || runChild.localName === 'rPr') continue;
                    if (runChild.localName === 't') rawText += runChild.textContent || '';
                    else if (runChild.localName === 'tab') rawText += '\t';
                    else if (runChild.localName === 'br' || runChild.localName === 'cr') rawText += '\n';
                }
                const text = sanitize(rawText);
                if (!text) continue;
                // 서식 우선순위: run 직접 지정 > w:rStyle(문자 스타일) > 문단 스타일.
                // Word는 반복되는 서식을 스타일에만 두는 일이 흔해서(예: 콜아웃 라벨 문자
                // 스타일 "lbl2" = 굵게+#8A5A08), 상속을 따르지 않으면 그 run이 통째로
                // 서식 없는 검은 글자가 된다.
                const rPrEl = docxDirectChildren(child, 'rPr')[0];
                const rStyleEl = rPrEl ? docxDirectChildren(rPrEl, 'rStyle')[0] : null;
                const inherited = {
                    ...(styleFormatMap[paraStyleId] || {}),
                    ...(rStyleEl ? (styleFormatMap[docxAttr(rStyleEl, 'val', '')] || {}) : {}),
                };
                const has = (tag) => !!(rPrEl && docxDirectChildren(rPrEl, tag).length);
                const run = {
                    text,
                    bold:      has('b') ? docxRunToggle(child, 'b') : !!inherited.bold,
                    italic:    has('i') ? docxRunToggle(child, 'i') : !!inherited.italic,
                    underline: has('u') ? docxRunToggle(child, 'u') : !!inherited.underline,
                    strike:    has('strike') || has('dstrike')
                        ? (docxRunToggle(child, 'strike') || docxRunToggle(child, 'dstrike'))
                        : !!inherited.strike,
                    color:     docxRunColor(child) || inherited.color || null,
                    highlight: docxRunHighlight(child) || inherited.highlight || null,
                    sizePt:    docxRunSizePt(child) || inherited.sizePt || null,
                };
                const script = (rPrEl && docxRunScript(rPrEl)) ?? inherited.script;
                if (script) run.script = script;
                if (href) run.href = href;
                runs.push(run);
            } else if (local === 'hyperlink') {
                const rId = child.getAttributeNS(DOCX_NS_R, 'id') || child.getAttribute('r:id') || '';
                const rawHref = (rId && relsMap[rId]?.target)
                    || child.getAttributeNS(DOCX_NS, 'url') || child.getAttribute('w:url') || '';
                const safeHref = /^https?:|^mailto:/i.test(rawHref) ? rawHref : '';
                walk(child, safeHref || href);
            } else {
                walk(child, href);
            }
        }
    }
    walk(pNode, '');
    return runs;
}

/** 워드 수식 → 한글 수식 run. 바꾸지 못하면 한 줄 글자로 남는다. */
function docxMathRun(math) {
    const run = ommlToRun(math);
    return { ...run, text: sanitize(run.text) };
}

const HIDDEN_TEXT_MESSAGE = '원본에서 숨긴 글자는 옮기지 않았습니다. 필요하면 원본에서 숨김을 풀고 다시 변환해 주세요.';

/**
 * 워드에서 숨긴 글(w:vanish)과 숨긴 행을 지운다. 화면에도 인쇄에도 나오지 않던 글이 결과에 드러나면 안 된다.
 * 목차의 w:webHidden은 웹 보기에서만 숨기는 표시라 건드리지 않는다.
 * @returns {{texts:number, changed:boolean}} 숨긴 글이 있던 문단 수, 무엇이든 지웠는지
 */
function dropDocxHiddenText(doc, styleFormatMap) {
    const all = name => Array.from(doc.getElementsByTagNameNS(DOCX_NS, name));
    const child = (el, name) => el && docxDirectChildren(el, name)[0];
    const styleHidden = (el, name) => !!styleFormatMap[docxAttr(child(el, name), 'val', '')]?.hidden;
    const hasText = el => Array.from(el.getElementsByTagNameNS(DOCX_NS, 't')).some(t => t.textContent.trim());
    const paragraphOf = (node) => { while (node && node.localName !== 'p') node = node.parentNode; return node; };
    const holders = new Set();
    const touched = new Set();
    for (const run of all('r')) {
        const rPr = child(run, 'rPr');
        const own = child(rPr, 'vanish');
        const p = paragraphOf(run.parentNode);
        const hidden = own ? docxFlag(own)
            : child(rPr, 'rStyle') && styleFormatMap[docxAttr(child(rPr, 'rStyle'), 'val', '')]?.hidden !== undefined ? styleHidden(rPr, 'rStyle')
            : styleHidden(child(p, 'pPr'), 'pStyle');
        if (!hidden) continue;
        if (hasText(run)) holders.add(p);
        touched.add(p);
        // 필드의 시작·끝 표시는 숨겨 두어도 뒤의 글이 어디까지 필드인지를 정한다.
        for (const el of docxDirectChildren(run)) if (!['rPr', 'fldChar', 'instrText'].includes(el.localName)) el.remove();
        if (docxDirectChildren(run).every(el => el.localName === 'rPr')) run.remove();
    }
    let changed = touched.size > 0;
    // 문단 기호까지 숨긴 빈 문단은 줄도 차지하지 않는다. 구역 설정을 가진 문단과 칸의 하나뿐인 문단은 남긴다.
    for (const p of touched) {
        const pPr = child(p, 'pPr');
        const mark = child(child(pPr, 'rPr'), 'vanish');
        const left = docxDirectChildren(p).some(el => el.localName !== 'pPr' && (hasText(el)
            || Array.from(el.getElementsByTagName('*')).some(node => ['drawing', 'pict', 'object', 'oMath', 'fldChar'].includes(node.localName))));
        const siblings = p.parentNode && docxDirectChildren(p.parentNode, 'p').length;
        if (!left && siblings > 1 && !child(pPr, 'sectPr') && (mark ? docxFlag(mark) : styleHidden(pPr, 'pStyle'))) p.remove();
    }
    for (const row of all('tr')) {
        if (!docxFlag(child(child(row, 'trPr'), 'hidden'))) continue;
        // 세로 병합이 시작되는 행을 지우면 아래 칸이 갈 곳을 잃는다. 글이 보이는 행은 워드도 보여 준다.
        if (hasText(row) || row.getElementsByTagNameNS(DOCX_NS, 'vMerge').length) continue;
        const table = row.parentNode;
        if (docxUnwrappedChildren(table, 'tr').length > 1) row.remove();
        else if (docxDirectChildren(table.parentNode, 'p').length) table.remove();
        else continue;
        changed = true;
    }
    return { texts: holders.size, changed };
}

/**
 * 글상자 안의 문단을 글상자가 달린 문단 바로 뒤로 꺼낸다. 그대로 두면 글이 통째로 사라진다.
 * 같은 내용의 구형 사본(mc:Fallback)은 먼저 지운다.
 * @param {Set} [hosts] 글상자가 달려 있던 문단을 담는다. 글이 없으면 빈 줄이 아니다.
 * @returns {number} 글이 들어 있던 글상자 수
 */
function hoistDocxTextBoxes(doc, hosts = new Set()) {
    const byName = name => Array.from(doc.getElementsByTagName('*')).filter(el => el.localName === name);
    for (const alternate of byName('AlternateContent')) {
        const fallbacks = docxDirectChildren(alternate, 'Fallback');
        if (docxDirectChildren(alternate, 'Choice').some(choice => docxDirectChildren(choice).length)) fallbacks.forEach(el => el.remove());
    }
    let count = 0;
    // 뒤에서부터 꺼내면 상자 안의 상자가 바깥 상자와 함께 움직이고, 나란한 상자의 순서도 그대로다.
    const heads = new Map();
    for (const box of byName('txbxContent').reverse()) {
        let host = box.parentNode;
        while (host && host.localName !== 'p') host = host.parentNode;
        if (!host?.parentNode) continue;
        if (Array.from(box.getElementsByTagNameNS(DOCX_NS, 't')).some(t => t.textContent.trim())) count++;
        // 구역의 마지막 문단에 달린 글상자는 그 구역 안에 남아야 한다.
        const next = docxSectPrOf(host) ? heads.get(host) || host : host.nextSibling;
        const children = docxDirectChildren(box);
        hosts.add(host);
        for (const child of children) host.parentNode.insertBefore(child, next);
        if (children.length) heads.set(host, children[0]);
    }
    return count;
}

const IMAGE_LOST_MESSAGE = '원본의 그림 일부를 옮기지 못했습니다(한글이 읽지 못하는 TIFF 같은 형식이거나 손상된 그림). PNG로 바꿔 넣어 주세요.';

/** 한글이 읽는 형식(PNG·JPG·GIF·BMP·EMF·WMF)인지 실제 바이트로 본다. 확장자만 믿으면 빈 그림이 들어간다. */
function isEmbeddableImage(bytes) {
    try { return !!sniffImage(bytes); } catch { return false; }
}

/**
 * w:p 단락에서 이미지 블록 추출
 * wp:extent(크기), a:blip(관계 ID)를 localName으로 탐색
 * 옛 방식 그림과 끼워 넣은 개체의 미리 보기(w:pict·w:object)는 v:imagedata와 v:shape의 style에 적혀 있다.
 * @param {Element} pNode   w:p 노드
 * @param {object}  relsMap rId → {target, type} 맵
 * @param {JSZip}   zip     열린 JSZip 인스턴스
 * @param {{value:number}} counter 이미지 카운터 (1부터). 압축 그림을 푼 크기도 여기에 센다
 * @returns {object|null}   image IR 블록 또는 null
 */
async function extractDocxImage(pNode, relsMap, zip, counter) {
    const allEls = pNode.getElementsByTagName('*');
    let extentEl = null, blipEl = null, altText = '';
    for (const el of allEls) {
        if (el.localName === 'extent' && !extentEl) extentEl = el;
        if (['blip', 'imagedata'].includes(el.localName) && !blipEl) blipEl = el;
        // docPr @descr / @title / @name → alt text (WMF/EMF fallback용 포함)
        if (el.localName === 'docPr' && !altText) {
            altText = sanitize(
                el.getAttribute('descr') || el.getAttribute('title') || el.getAttribute('name') || ''
            ).trim();
        }
    }
    if (!blipEl) return null;

    const shape = blipEl.localName === 'imagedata' ? blipEl.parentNode : null;
    if (shape && !altText) altText = sanitize(shape.getAttribute('alt') || blipEl.getAttribute('o:title') || '').trim();
    const rId = (shape && (blipEl.getAttribute('r:id') || blipEl.getAttributeNS(DOCX_NS_R, 'id')))
             || blipEl.getAttribute('r:embed')
             || blipEl.getAttributeNS(DOCX_NS_R, 'embed')
             || blipEl.getAttribute('embed')
             || '';
    if (!rId || !relsMap[rId]) return null;

    const target = relsMap[rId].target; // e.g. "media/image1.png"
    const ext    = target.split('.').pop().toLowerCase();

    const mimeTypes = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
        gif: 'image/gif',  bmp: 'image/bmp',   tiff: 'image/tiff',
        webp: 'image/webp',
    };
    const mimeType = mimeTypes[ext] || 'image/jpeg';

    const imgFile = zip.file('word/' + target);
    if (!imgFile) return null;
    let imgData = await unpackMetafile(await imgFile.async('uint8array'), counter);
    const vector = sniffMetafile(imgData);
    if (!vector && METAFILE_EXT.test(ext)) return altText ? { type: 'para', text: `[벡터 이미지: ${altText}]` } : null;
    if (ext !== 'webp' && !isEmbeddableImage(imgData)) return altText ? { type: 'para', text: `[이미지: ${altText}]` } : null;

    // EMU → HWPX 단위: 1 inch = 914400 EMU = 7200 HWP units → divide EMU by 127
    const cx = parseInt(extentEl ? (extentEl.getAttribute('cx') || '0') : '0', 10);
    const cy = parseInt(extentEl ? (extentEl.getAttribute('cy') || '0') : '0', 10);
    let widthHwp  = Math.round(cx / 127);
    let heightHwp = Math.round(cy / 127);
    if (shape) [widthHwp, heightHwp] = ['width', 'height'].map(name => vmlLengthHwp(shape.getAttribute('style'), name));

    // WebP → PNG 변환 (HWPX는 PNG/JPEG/GIF/BMP와 EMF/WMF만 지원)
    let finalExt = vector?.ext || ext, finalMime = vector?.mimeType || mimeType;
    if ((vector || (shape && ext !== 'webp')) && !(widthHwp && heightHwp)) ({ widthHwp, heightHwp } = imageSizeHwp(sniffImage(imgData)));
    if (!vector && ext === 'webp') {
        try {
            const conv = await convertWebpToPng(imgData);
            imgData = conv.bytes;
            finalExt = 'png'; finalMime = 'image/png';
            // EMU 크기가 없으면 canvas 크기 사용
            if (!widthHwp || !heightHwp) {
                const sz = imageSizeHwp({ width: conv.width, height: conv.height });
                widthHwp = sz.widthHwp; heightHwp = sz.heightHwp;
            }
        } catch (_) { return altText ? { type: 'para', text: `[이미지: ${altText}]` } : null; }
    }

    return {
        type:      'image',
        binName:   `image${counter.value}.${finalExt}`,
        mimeType:  finalMime,
        data:      imgData,
        widthHwp,
        heightHwp,
        alt:       altText,
    };
}

/** v:shape의 style에 적힌 길이("width:120pt") → HWPUNIT. 없거나 모르는 단위면 0. */
function vmlLengthHwp(style, name) {
    const found = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([\\d.]+)(pt|in|cm|mm|px)`, 'i').exec(style || '');
    return found ? Math.round(Number(found[1]) * { pt: 100, in: 7200, cm: 7200 / 2.54, mm: 7200 / 25.4, px: 75 }[found[2].toLowerCase()]) || 0 : 0;
}

/** 차트는 한글 차트와 값 표로, 스마트아트는 글 목록으로 바꾼다. 읽지 못하면 null. */
async function extractOfficeObject(drawing, zip, partOf, colors, anchorSize = null) {
    const graphic = Array.from(drawing.getElementsByTagName('*')).find(el => el.localName === 'graphicData');
    const kind = /\/(chart|diagram)$/.exec(docxAttr(graphic, 'uri', ''))?.[1];
    const ref = kind && Array.from(graphic.childNodes).find(node => node.nodeType === 1);
    const rId = ref && (kind === 'chart' ? ref.getAttributeNS(DOCX_NS_R, 'id') || ref.getAttribute('r:id') : ref.getAttributeNS(DOCX_NS_R, 'dm') || ref.getAttribute('r:dm'));
    const part = rId && partOf(rId);
    const file = part && zip.file(part);
    if (!file) return null;
    try {
        const xml = await file.async('string');
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        if (kind === 'diagram') return diagramToBlocks(doc);
        // EMU ÷ 127 = HWPUNIT
        const size = Array.from(drawing.getElementsByTagName('*')).find(el => ['extent', 'ext'].includes(el.localName) && el.getAttribute('cx'));
        const hwp = name => Math.round((Number(size?.getAttribute(name)) || 0) / 127);
        return chartToBlocks(doc, chartBlock(xml, { widthHwp: hwp('cx'), heightHwp: hwp('cy'), ...anchorSize, colors }));
    } catch (_) { return null; }
}

/** 테마 파일의 색. 없거나 읽지 못하면 빈 값이며 그때는 한글의 기본 색을 쓴다. */
async function readThemeColors(zip, part) {
    const file = part && zip.file(part);
    if (!file) return {};
    try { return themeColors(new DOMParser().parseFromString(await file.async('string'), 'application/xml')); }
    catch (_) { return {}; }
}

/** 한 문단에 그림이 여러 개 있어도 모두 옮긴다. 정렬은 문단 정렬을 따른다. */
async function extractDocxParagraphImages(pNode, context) {
    const blocks = [];
    const align = docxParagraphAlign(pNode);
    const isDrawing = el => ['drawing', 'pict', 'object'].includes(el.localName);
    const drawings = Array.from(pNode.getElementsByTagName('*')).filter(el => isDrawing(el)
        // 글상자 안의 그림이 바깥 drawing과 함께 두 번 잡히지 않게 한다.
        && !Array.from(el.getElementsByTagName('*')).some(isDrawing));
    for (const drawing of drawings) {
        const object = await extractOfficeObject(drawing, context.zip, rId => {
            const target = context.relsMap?.[rId]?.target;
            return target && (target.startsWith('/') ? target.slice(1) : `word/${target}`);
        }, context.themeColors);
        if (object) {
            if (['center', 'right', 'left'].includes(align)) object.filter(block => block.type === 'chart').forEach(block => { block.align = align; });
            context.imageCounter.objects = [...(context.imageCounter.objects || []), ...object];
            context.imageCounter.converted = (context.imageCounter.converted || 0) + 1;
            blocks.push(...object);
            continue;
        }
        const block = await extractDocxImage(drawing, context.relsMap || {}, context.zip, context.imageCounter);
        if (block?.type !== 'image' && Array.from(drawing.getElementsByTagName('*')).some(el => ['blip', 'imagedata'].includes(el.localName))) {
            context.imageCounter.lost = (context.imageCounter.lost || 0) + 1;
        }
        if (!block) continue;
        if (block.type === 'image') {
            if (['center', 'right', 'left'].includes(align)) block.align = align;
            const anchor = context.anchors && docxAnchor(drawing);
            if (anchor) block.anchor = anchor;
            context.imageCounter.value++;
        }
        blocks.push(block);
    }
    return blocks;
}

async function parseDocx(arrayBuffer, docType = 'plain') {
    if (typeof JSZip === 'undefined') {
        throw new Error('JSZip 미로드: DOCX 처리 불가');
    }

    let zip;
    try {
        zip = await JSZip.loadAsync(arrayBuffer);
    } catch (e) {
        throw new Error('DOCX ZIP 열기 실패: ' + e.message);
    }

    // [보안] Zip Bomb 방지: 압축 해제 예상 크기 합산
    let totalUncompressed = 0;
    zip.forEach((_, entry) => {
        totalUncompressed += entry._data ? (entry._data.uncompressedSize || 0) : 0;
    });
    if (totalUncompressed > 50 * 1024 * 1024) {
        throw new Error('DOCX 압축 해제 크기 초과 (50MB): 처리 거부');
    }

    // word/document.xml이 DOCX의 본문 파일
    const docFile = zip.file('word/document.xml');
    if (!docFile) {
        throw new Error('word/document.xml 없음: 유효한 DOCX 파일이 아닙니다.');
    }

    const xmlText = await docFile.async('string');
    const normalizedDocx = auditAndNormalizeDocxXml(xmlText);
    if (normalizedDocx.report.status === 'blocked') {
        throw new Error(normalizedDocx.report.issues[0]?.message || 'DOCX 본문 XML을 해석할 수 없습니다.');
    }
    const xmlDoc = normalizedDocx.document;
    // 제목은 본문에서 추출(아래 첫 제목 승격). 못 찾으면 빈 제목으로 둔다("DOCX 문서" 같은 자리표시 방지)
    const ir = emptyIR('', docType);
    ir.schemaVersion = 2;
    ir.audit = { sourceFormat: 'docx', ...normalizedDocx.report };

    // word/_rels/document.xml.rels 로드 → rId → {target, type} 맵
    // 이미지 관계(type ends /image)와 머리글/바닥글 관계(type ends /header, /footer) 모두 수집
    const relsMap = {};
    const relsFile = zip.file('word/_rels/document.xml.rels');
    if (relsFile) {
        try {
            const relsXml = await relsFile.async('string');
            const relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
            for (const rel of relsDoc.getElementsByTagName('Relationship')) {
                const id     = rel.getAttribute('Id')     || '';
                const type   = rel.getAttribute('Type')   || '';
                const target = rel.getAttribute('Target') || '';
                const targetMode = rel.getAttribute('TargetMode') || '';
                if (id) relsMap[id] = { target, type, targetMode };
            }
        } catch (_) {}
    }
    const externalRelationships = Object.values(relsMap).filter(rel => /^external$/i.test(rel.targetMode)).length;
    if (externalRelationships) {
        ir.audit.warnings = [{
            code: 'EXTERNAL_RELATIONSHIP_IGNORED',
            count: externalRelationships,
            message: '외부 관계는 개인정보·보안 경계를 위해 가져오지 않았습니다.',
        }];
    }

    // word/styles.xml 로드 → 스타일 ID → 이름 맵 (제목 감지 정확도 향상)
    const stylesMap = {};
    // 스타일 ID → 그 스타일 자체의 글자색(#RRGGBB). 제목 스타일은 색을 직접 run에 반복하지 않고
    // styles.xml의 rPr@color로만 정의하는 경우가 많아(예: "heading 2" → 12326E), 직접 run에
    // 색이 없을 때 이 맵으로 제목 색을 복원한다(basedOn 상속은 따라가지 않고 스타일 자체 값만 봄).
    const styleColorMap = {};
    const styleAlignMap = {};
    // 스타일 ID → 그 스타일이 정의하는 글자 서식 전체({bold,italic,underline,strike,script,color,highlight}).
    // 문자 스타일(w:rStyle, 예: "lbl2" = 굵게+#8A5A08)과 문단 스타일(w:pStyle, 예: "none1" =
    // 기울임+#8B95A1)은 서식을 run마다 반복하지 않고 styles.xml에만 두는 경우가 많다. 이 맵이
    // 없으면 그런 run은 서식 없는 검은 글자로 떨어진다(실제 원본에서 콜아웃 라벨 전체가 유실됨).
    // basedOn 체인을 따라가되 순환은 방문 집합으로 끊는다.
    const styleFormatMap = {};
    let tableStyles = null;
    let paraStyles = null;
    const stylesFile = zip.file('word/styles.xml');
    if (stylesFile) {
        try {
            const stylesXml = await stylesFile.async('string');
            const stylesDoc = new DOMParser().parseFromString(stylesXml, 'application/xml');
            const halfPointValue = (root) => {
                const sz = root?.getElementsByTagNameNS(DOCX_NS, 'sz')[0];
                const value = Number(docxAttr(sz, 'val', ''));
                return Number.isFinite(value) && value > 0 ? value : null;
            };
            tableStyles = readTableStyles(stylesDoc);
            paraStyles = stylesDoc;
            const rawStyleNodes = {};
            const docDefaults = stylesDoc.getElementsByTagNameNS(DOCX_NS, 'docDefaults')[0];
            let defaultHalfPoints = halfPointValue(docDefaults);
            let defaultParagraphStyle = null;
            for (const style of stylesDoc.getElementsByTagNameNS(DOCX_NS, 'style')) {
                const sid = style.getAttributeNS(DOCX_NS, 'styleId')
                         || style.getAttribute('w:styleId')
                         || style.getAttribute('styleId') || '';
                const nameEl = style.getElementsByTagNameNS(DOCX_NS, 'name')[0];
                if (sid && nameEl) {
                    const sval = nameEl.getAttributeNS(DOCX_NS, 'val')
                              || nameEl.getAttribute('w:val')
                              || nameEl.getAttribute('val') || '';
                    if (sval) stylesMap[sid] = sval;
                }
                const styleColor = docxRunColor(style);
                if (sid && styleColor) styleColorMap[sid] = styleColor;
                if (sid) styleAlignMap[sid] = docxAttr(style.getElementsByTagNameNS(DOCX_NS, 'jc')[0], 'val', '');
                if (sid) rawStyleNodes[sid] = style;
                const styleType = docxAttr(style, 'type', '');
                const isDefault = docxAttr(style, 'default', '') === '1' || sid === 'Normal';
                if (styleType === 'paragraph' && isDefault) defaultParagraphStyle = style;
                if (!defaultHalfPoints && styleType === 'paragraph' && isDefault) {
                    defaultHalfPoints = halfPointValue(style);
                }
            }
            // basedOn 체인을 따라 스타일별 글자 서식을 합성한다(부모 먼저, 자식이 덮어씀).
            const resolveStyleFormat = (sid, seen) => {
                if (!sid || seen.has(sid)) return {};
                seen.add(sid);
                if (styleFormatMap[sid]) return styleFormatMap[sid];
                const node = rawStyleNodes[sid];
                if (!node) return {};
                const basedOnEl = docxDirectChildren(node, 'basedOn')[0];
                const parentId = basedOnEl ? docxAttr(basedOnEl, 'val', '') : '';
                const fmt = { ...resolveStyleFormat(parentId, seen) };
                const ownAlign = docxParagraphAlign(node);
                if (ownAlign) fmt.align = ownAlign;
                const rPr = docxDirectChildren(node, 'rPr')[0];
                if (rPr) {
                    for (const [key, tag] of [['bold', 'b'], ['italic', 'i'], ['underline', 'u'], ['strike', 'strike']]) {
                        if (docxDirectChildren(rPr, tag).length) fmt[key] = docxRunToggle(rPr, tag);
                    }
                    if (docxDirectChildren(rPr, 'dstrike').length && docxRunToggle(rPr, 'dstrike')) fmt.strike = true;
                    const hidden = docxDirectChildren(rPr, 'vanish')[0];
                    if (hidden) fmt.hidden = docxFlag(hidden);
                    const script = docxRunScript(rPr);
                    if (script !== null) fmt.script = script;
                    const sizePt = docxRunSizePt(rPr);
                    if (sizePt) fmt.sizePt = sizePt;
                    const color = docxRunColor(rPr);
                    if (color) fmt.color = color;
                    const highlight = docxRunHighlight(rPr);
                    if (highlight) fmt.highlight = highlight;
                }
                styleFormatMap[sid] = fmt;
                return fmt;
            };
            for (const sid of Object.keys(rawStyleNodes)) resolveStyleFormat(sid, new Set());

            if (defaultHalfPoints) {
                ir.typography = { baseFontSizePt: defaultHalfPoints / 2 };
                const spacing = (defaultParagraphStyle || docDefaults)
                    ?.getElementsByTagNameNS(DOCX_NS, 'spacing')[0];
                const line = Number(docxAttr(spacing, 'line', ''));
                const lineRule = docxAttr(spacing, 'lineRule', '').toLowerCase();
                if (Number.isFinite(line) && line > 0) {
                    const percent = !lineRule || lineRule === 'auto'
                        ? line / 2.4
                        : line / (defaultHalfPoints * 10) * 100;
                    ir.typography.lineSpacingPercent = Math.max(100, Math.min(300, Math.round(percent)));
                }
            }
        } catch (_) {}
    }

    // 숨긴 글은 글을 읽기 전에 지운다. 본문·각주·주석·머리글이 저마다 글을 읽으므로 뒤에서 거르면 한 곳씩 샌다.
    let hiddenTexts = 0;
    const dropHidden = (doc) => {
        const found = dropDocxHiddenText(doc, styleFormatMap);
        hiddenTexts += found.texts;
        return found.changed;
    };
    if (dropHidden(xmlDoc)) ir.audit.metrics = collectMetrics(xmlDoc);

    // word/numbering.xml 로드 → numId·abstractNumId → 레벨별 순서/글머리 정보
    const numberingInfo = await parseDocxNumbering(zip, paraStyles);

    // word/footnotes.xml 로드 → 각주 ID → 텍스트 맵
    const footnotesMap = {};
    // 미주(endnotes.xml)도 같은 방식으로 읽어 각주로 옮긴다.
    for (const [path, tag, prefix] of [['word/footnotes.xml', 'footnote', ''], ['word/endnotes.xml', 'endnote', 'endnote:']]) {
        const noteFile = zip.file(path);
        if (!noteFile) continue;
        try {
            const noteDoc = new DOMParser().parseFromString(await noteFile.async('string'), 'application/xml');
            dropHidden(noteDoc);
            for (const note of noteDoc.getElementsByTagNameNS(DOCX_NS, tag)) {
                const id = docxAttr(note, 'id', '');
                // separator 등 특수 항목은 구분선이지 주석이 아니다.
                if (!id || /separator|continuation/i.test(docxAttr(note, 'type', '')) || id === '-1') continue;
                const text = docxParagraphsText(note);
                if (text) footnotesMap[prefix + id] = text;
            }
        } catch (_) {}
    }

    // word/comments.xml 로드 → 주석 ID → "[주석] 작성자: 내용" 텍스트 맵.
    // comments.xml은 header/footer와 달리 고정 경로라 rels 조회 없이 바로 연다.
    const commentsMap = {};
    const commentsFile = zip.file('word/comments.xml');
    if (commentsFile) {
        try {
            const commentsXml = await commentsFile.async('string');
            const commentsDoc = new DOMParser().parseFromString(commentsXml, 'application/xml');
            dropHidden(commentsDoc);
            for (const comment of commentsDoc.getElementsByTagNameNS(DOCX_NS, 'comment')) {
                const cId = comment.getAttributeNS(DOCX_NS, 'id') || comment.getAttribute('w:id') || '';
                const author = sanitize(comment.getAttributeNS(DOCX_NS, 'author') || comment.getAttribute('w:author') || '').trim();
                const tEls = comment.getElementsByTagNameNS(DOCX_NS, 't');
                const cText = sanitize(Array.from(tEls).map(t => t.textContent).join('').trim());
                if (cId && cText) commentsMap[cId] = author ? `[주석] ${author}: ${cText}` : `[주석] ${cText}`;
            }
        } catch (_) {}
    }

    // 머리글/바닥글은 종류(default·first·even)마다 따로 있다. 관계 파일 순서로 고르면
    // 다른 종류가 뽑힐 수 있다. 그 종류의 참조가 없는 구역은 앞 구역 것을 이어 쓴다(null).
    const furniture = async (sectPr, kind, type, isFirst) => {
        const refs = sectPr ? docxDirectChildren(sectPr, `${kind}Reference`) : [];
        const ref = refs.find(el => docxAttr(el, 'type', 'default') === type);
        if (!ref && !(isFirst && type === 'default')) return null;
        const relId = ref ? (ref.getAttributeNS(DOCX_NS_R, 'id') || ref.getAttribute('r:id') || '') : '';
        const target = relsMap[relId]?.target
            || (isFirst && !hasFurnitureRefs && Object.values(relsMap).find(rel => rel.type.endsWith(`/${kind}`))?.target);
        const f = target && zip.file('word/' + target);
        if (!f) return null;
        try {
            const doc = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
            dropHidden(doc);
            hoistDocxTextBoxes(doc);
            const hasPage = /<w:instrText[^>]*>\s*PAGE\b|w:instr="\s*PAGE\b/.test(new XMLSerializer().serializeToString(doc));
            const page = hasPage ? takeDocxPageField(doc, styleAlignMap) : null;
            const { text, blocks } = await docxAreaContent(doc, target, page, { zip, styleAlignMap, imageCounter });
            if (page) return { text, blocks, hasPage, side: page.side };
            return { text, blocks, hasPage };
        } catch (_) { return null; }
    };

    // w:body 직계 자식 순회 (단락: w:p, 표: w:tbl)
    const body = xmlDoc.getElementsByTagNameNS(DOCX_NS, 'body')[0];
    if (!body) return ir;
    const emptiedHosts = new Set();
    const textBoxes = hoistDocxTextBoxes(xmlDoc, emptiedHosts);
    const keptMath = Array.from(body.getElementsByTagName('*')).filter(el => el.localName === 'oMath' && !ommlToRun(el).equation).length;
    const lostObjects = Array.from(body.getElementsByTagName('*'))
        .filter(el => el.localName === 'graphicData' && /\/(?:chart|chartex|diagram)$/.test(docxAttr(el, 'uri', ''))).length;
    const hasFurnitureRefs = ['header', 'footer'].some(kind => xmlDoc.getElementsByTagNameNS(DOCX_NS, `${kind}Reference`).length);

    const imageCounter = { value: 1 };
    // 구역: 중간 구역의 설정은 그 구역 마지막 문단에, 마지막 구역의 설정은 본문 끝에 있다.
    const sectPrs = [...docxUnwrappedChildren(body, 'p').map(docxSectPrOf).filter(Boolean), docxDirectChildren(body, 'sectPr').at(-1) || null];
    const sections = [];
    const hasTitlePage = sectPr => !!sectPr && docxFlag(docxDirectChildren(sectPr, 'titlePg')[0]);
    const settings = await zip.file('word/settings.xml')?.async('string').catch(() => '') || '';
    const evenAndOddTag = /<w:evenAndOddHeaders\b[^>]*>/.exec(settings);
    const evenAndOdd = !!evenAndOddTag && !/w:val=["'](?:0|false|off)["']/i.test(evenAndOddTag[0]);
    const variants = evenAndOdd || sectPrs.some(hasTitlePage);
    const areas = { default: {}, first: {}, even: {} };
    for (const [i, sectPr] of sectPrs.entries()) {
        for (const [type, area] of Object.entries(areas)) {
            for (const kind of ['header', 'footer']) area[kind] = await furniture(sectPr, kind, type, i === 0) || area[kind];
        }
        const pgNum = sectPr && docxDirectChildren(sectPr, 'pgNumType')[0];
        const columns = sectPr && extractDocxColumns(sectPr);
        const pageStart = pgNum ? Number(docxAttr(pgNum, 'start', '')) || 0 : 0;
        const typeEl = sectPr && docxDirectChildren(sectPr, 'type')[0];
        const pageSetup = extractDocxPageSetup(sectPr);
        // Word는 머리글이 여백보다 길면 본문을 민다. 한글은 겹치므로 한 줄 높이는 남긴다.
        for (const kind of ['header', 'footer']) {
            const heights = Object.values(areas).map(area => docxAreaHeight(area[kind]));
            if (pageSetup?.marginsHwp[kind] < Math.max(...heights)) pageSetup.marginsHwp[kind] = Math.max(...heights);
        }
        // 띄워 놓은 그림의 자리는 용지와 여백에서 나오므로 구역마다 다시 정한다.
        const placed = {};
        for (const [type, area] of Object.entries(areas)) {
            placed[type] = {};
            for (const kind of ['header', 'footer']) placed[type][kind] = area[kind] && { ...area[kind], blocks: placeDocxArea(area[kind].blocks, kind, pageSetup) };
        }
        const { header, footer } = placed.default;
        const special = variants ? docxSpecialPages(placed, hasTitlePage(sectPr), evenAndOdd, i === 0 && !pageStart) : null;
        sections.push({
            startsNewPage: !typeEl || docxAttr(typeEl, 'val', 'nextPage') !== 'continuous',
            props: {
                pageSetup,
                ...(header?.text ? { header: header.text } : {}),
                ...(header?.blocks ? { headerBlocks: header.blocks } : {}),
                ...(footer?.text ? { footer: footer.text } : {}),
                ...(footer?.blocks ? { footerBlocks: footer.blocks } : {}),
                ...(header?.hasPage || footer?.hasPage ? { pageNumber: (footer?.hasPage ? footer : header).side } : {}),
                ...(columns ? { columns } : {}),
                ...(pageStart ? { pageStart } : {}),
                ...special,
            },
        });
    }
    // Word는 다음 구역이 같은 쪽에 이어지면 단의 길이를 고르게 맞춘다.
    sections.forEach(({ props }, i) => {
        if (props.columns && sections[i + 1] && !sections[i + 1].startsNewPage) props.columns.balanced = true;
    });
    Object.assign(ir, sections[0].props);
    let sectionIndex = 0;
    const nextSection = () => {
        const before = sections[sectionIndex].props;
        const { props, startsNewPage } = sections[++sectionIndex];
        // 용지가 달라지면 Word도 새 쪽에서 시작한다.
        const continuous = !startsNewPage && JSON.stringify(props.pageSetup) === JSON.stringify(before.pageSetup);
        // 같은 쪽에 이어지는 구역의 첫 쪽에는 앞 구역의 머리글이 나온다.
        if (continuous) delete props.firstPage;
        if (continuous && sameFurniture(props, { ...before, firstPage: undefined })) return;
        ir.blocks.push({ type: 'section', ...props, ...(continuous ? { continuous } : {}) });
        if (!continuous) pendingBreak = null;
    };
    let pendingBreak = null;
    let removedBreaks = 0;
    const pushBlocks = (blocks) => {
        const list = blocks.filter(Boolean);
        if (list.length && pendingBreak) { list[0].breakBefore = pendingBreak; pendingBreak = null; }
        ir.blocks.push(...list);
    };

    const docxContext = {
        stylesMap,
        styleColorMap,
        styleFormatMap,
        tableStyles,
        footnotesMap,
        relsMap,
        numberingInfo,
        commentsMap,
        zip,
        imageCounter,
        themeColors: await readThemeColors(zip, 'word/theme/theme1.xml'),
        wordShapes: createWordShapes({ stylesDoc: paraStyles, themeDoc: await readXmlPart(zip, 'word/theme/theme1.xml'),
            styleLevelProps: id => (numberingInfo.styles.get(id)?.own ? numberingInfo.abstractMap[numberingInfo.numMap[numberingInfo.styles.get(id).numId]]?.lvls?.[styleNumberLevel(numberingInfo, id)]?.props : null) }),
        baseSizePt: ir.typography?.baseFontSizePt || 10,
        pitchHwp: docGridPitch(sectPrs[0]),
    };
    let bodyNodeCount = 0;
    for (const node of docxUnwrappedChildren(body)) {
        if (++bodyNodeCount % 40 === 0) await uiYield();
        const localName = node.localName || '';

        if (localName === 'p') {
            const breaks = takeDocxBreaks(node);
            removedBreaks += breaks.removed;
            pendingBreak = breaks.before || pendingBreak;
            const images = await extractDocxParagraphImages(node, docxContext);
            pushBlocks(images);
            const block = extractDocxParagraph(node, stylesMap, footnotesMap, relsMap, numberingInfo, commentsMap, styleColorMap, styleFormatMap);
            if (!block) shapeDocxImages(images, node, docxContext);
            // 쪽 나눔·구역·그림만 담은 문단은 빈 줄이 아니다.
            const isBlank = !block && !images.length && !breaks.removed && !docxSectPrOf(node) && !emptiedHosts.has(node);
            if (block || isBlank) pushBlocks([shapeDocxParagraph(block || { type: 'blank' }, node, docxContext)].map(shaped => (block ? wrapDocxCalloutBlock(shaped, node) : shaped)));
            pendingBreak = breaks.after || pendingBreak;
            if (docxSectPrOf(node)) {
                nextSection();
                docxContext.pitchHwp = docGridPitch(sectPrs[sectionIndex]);
            }
        } else if (localName === 'tbl') {
            pushBlocks([await extractDocxTable(node, docxContext)]);
        }
    }

    // 쪽·단 나눔으로 옮긴 것은 줄바꿈이 아니다. 입력과 출력의 줄바꿈 수를 같은 기준으로 센다.
    if (removedBreaks) ir.audit.metrics.lineBreaks -= removedBreaks;

    addNotice(ir, 'IMAGE_NOT_EMBEDDED', IMAGE_LOST_MESSAGE, imageCounter.lost || 0);
    addNotice(ir, 'HIDDEN_TEXT_SKIPPED', HIDDEN_TEXT_MESSAGE, hiddenTexts);
    noteFirstPageBoxes(ir);
    addNotice(ir, 'TEXT_BOX_FLATTENED', '글상자의 글을 본문 문단으로 옮겼습니다. 글상자의 위치와 테두리는 옮기지 않으니 글의 순서를 확인해 주세요.', textBoxes);
    addNotice(ir, 'EQUATION_KEPT_AS_TEXT', '한글 수식으로 바꾸지 못한 수식은 한 줄 글자로 남겼습니다. 원본과 견주어 확인해 주세요.', keptMath);
    addNotice(ir, 'DOCX_OBJECT_FLATTENED', '차트는 한글 차트와 값 표로, 스마트아트는 글 목록으로 옮겼습니다. 차트의 글꼴과 간격은 조금 다를 수 있습니다. 필요 없는 쪽은 한글에서 지우세요.', imageCounter.converted || 0);
    addNotice(ir, 'DOCX_OBJECT_SKIPPED', '옮기지 못한 차트나 스마트아트가 있습니다. 워드에서 그림으로 바꿔 넣은 뒤 다시 변환해 주세요.', lostObjects - (imageCounter.converted || 0));
    // 차트에서 만든 표까지 세어야 다른 표가 사라졌을 때 가려지지 않는다.
    for (const table of (imageCounter.objects || []).filter(block => block.type === 'table')) {
        ir.audit.metrics.tables += 1;
        ir.audit.metrics.rows += table.rows.length + 1;
        ir.audit.metrics.cells += (table.rows.length + 1) * table.header.length;
    }

    // 연속된 _list_item 블록 → list 블록으로 묶기
    ir.blocks = groupDocxListItems(ir.blocks);
    settleParaGaps(ir.blocks);
    // 표로 끝나는 문서에 워드가 꼭 붙이는 빈 문단은 빈 쪽을 만들 수 있다.
    while (ir.blocks.at(-1)?.type === 'blank' && !ir.blocks.at(-1).breakBefore) ir.blocks.pop();

    // Word '제목(Title)' 스타일 단락만 문서 제목으로 승격하고 본문에서 제거.
    // (섹션 제목인 '제목 1'/Heading 1 등은 본문에 그대로 둔다 — 잘못된 제목 방지)
    const titleIdx = ir.blocks.findIndex(b => b.type === 'heading' && b.docTitle);
    if (titleIdx !== -1) {
        promoteHeading(ir, ir.blocks[titleIdx]);
        ir.blocks.splice(titleIdx, 1);
    }
    // docTitle 표시는 IR 밖으로 내보내지 않음 (렌더에 불필요)
    for (const b of ir.blocks) if (b && b.docTitle) delete b.docTitle;

    // 표 밖 문단의 흰 글자는 배경을 알 수 없으므로(문단 음영 미보존) 흰 바탕에 흰 글자로
    // 안 보이는 사고를 막기 위해 강조 표시가 없는 흰 글자를 기본색으로 되돌린다.
    stripInvisibleWhiteRuns(ir.blocks);

    return ir;
}

/** 그림만 있는 문단의 앞뒤 간격을 그림에 단다. */
function shapeDocxImages(images, pNode, context, inCell = false) {
    const { paraShape } = shapeDocxParagraph({ type: 'blank' }, pNode, context, inCell);
    if (images.every(block => block.type === 'image')) images.forEach((block, i) => { block.paraGap = makePictureGap(paraShape, i === 0, i === images.length - 1); });
}

/** 문단에 원본의 들여쓰기·간격·줄 간격·탭을 단다. 배경 상자 안의 문단은 상자의 모양을 따른다. */
function shapeDocxParagraph({ levelProps, ...block }, pNode, context, inCell = false) {
    if (!context.wordShapes || block.type === 'hr' || (block.type !== 'blank' && block.type !== '_list_item' && docxParagraphShd(pNode))) return block;
    const pPr = docxDirectChildren(pNode, 'pPr')[0];
    const style = context.styleFormatMap[docxAttr(pPr && docxDirectChildren(pPr, 'pStyle')[0], 'val', '')];
    const mark = pPr && docxDirectChildren(pPr, 'rPr')[0];
    const sizes = (block.runs || []).filter(run => (run.text || '').trim()).map(run => run.sizePt || context.baseSizePt);
    const firstRun = !sizes.length && block.type !== 'blank' && pNode.getElementsByTagNameNS(DOCX_NS, 'r')[0];
    const sizePt = sizes.length ? Math.max(...sizes) : (firstRun ? docxRunSizePt(firstRun) : mark && docxRunSizePt(mark)) || style?.sizePt || context.baseSizePt;
    const isItem = block.type === '_list_item';
    const paraShape = context.wordShapes.shape(pNode, {
        text: docxBlockText(block), sizePt, pitchHwp: inCell ? 0 : context.pitchHwp, tableProps: context.tableProps, levelProps, unnumbered: readNumPr(pPr).numId === '0',
        hang: isItem ? (block.ordered ? `${block.marker}${typeof block.marker === 'number' ? '.' : ''}` : block.bullet || ['·', '◦', '▪'][block.level]) : '',
    });
    return { ...block, paraShape, ...(block.type === 'blank' && sizePt !== context.baseSizePt ? { sizePt } : {}) };
}

/** 켜고 끄는 요소. 있으면 켜짐이고 w:val이 0·false·off면 꺼짐이다. */
function docxFlag(el) {
    return !!el && !/^(?:0|false|off)$/i.test(docxAttr(el, 'val', '1'));
}

/** 첫 쪽 전용 머리글은 한글에서 글상자가 된다. */
export function noteFirstPageBoxes(ir) {
    addNotice(ir, 'FIRST_PAGE_AREA_BOXED', '첫 쪽에만 있는 머리글·바닥글은 그 쪽의 글상자로 옮겼습니다. 한글에서 고칠 때는 머리말이 아니라 글상자를 누르세요.',
        [ir, ...ir.blocks.filter(block => block.type === 'section')].filter(({ firstPage: f }) => f && (f.header || f.footer || f.headerBlocks || f.footerBlocks || (f.pageNumber && f.pageNumber !== 'none'))).length);
}

/** 그림 바이트는 빼고 견준다. */
function sameFurniture(a, b) {
    const bare = value => JSON.stringify(value, (key, item) => (key === 'data' ? undefined : item));
    return bare(a) === bare(b);
}

const AREA_SHAPE = { align: 'LEFT', leftHwp: 0, rightHwp: 0, intentHwp: 0, prevHwp: 0, nextHwp: 0, spacingType: 'PERCENT', spacing: 0 };
/** 머리글 안에서 기관명·제목·문서번호를 나누는 자리. 가운데 탭과 오른쪽 탭이 놓인다. */
const areaTabs = widthHwp => ({ ...AREA_SHAPE, tabs: { items: [{ posHwp: Math.round(widthHwp / 2), type: 'CENTER', leader: 'NONE' }, { posHwp: widthHwp, type: 'RIGHT', leader: 'NONE' }] } });
/** 그림 한 줄. 줄 간격이 %면 그림 높이에 곱해져 아래가 크게 벌어지므로 100%로 둔다. */
const areaPictureLine = align => ({ ...AREA_SHAPE, align: { center: 'CENTER', right: 'RIGHT' }[align] || 'LEFT', spacing: 100 });
/** 머리글의 마지막 한 줄이 쓰는 높이와, 줄이 더 있을 때 한 줄의 높이 */
const AREA_LINE_HWP = 1500;
const AREA_NEXT_LINE_HWP = 1950;
const PAGE_LEFTOVER = /^(?:[\s\d/|·•\-–—]|쪽|페이지|page|of)*$/i;

/**
 * 머리글·바닥글 파일 하나 → 글 한 줄(text)과 맞춤·그림을 담은 blocks.
 * 왼쪽 글 한 줄뿐이면 blocks는 null이다. 표로 짠 머리글은 한 행을 왼쪽·가운데·오른쪽 자리로 옮긴다.
 */
async function docxAreaContent(doc, target, page, { zip, styleAlignMap, imageCounter }) {
    const relsMap = {};
    try {
        const rels = await zip.file(`word/_rels/${target}.rels`)?.async('string');
        for (const rel of rels ? Array.from(new DOMParser().parseFromString(rels, 'application/xml').getElementsByTagName('Relationship')) : []) {
            relsMap[rel.getAttribute('Id')] = { target: rel.getAttribute('Target') || '', type: rel.getAttribute('Type') || '' };
        }
    } catch (_) { /* 관계가 깨진 머리글은 글만 옮긴다 */ }
    const context = { zip, relsMap, imageCounter, anchors: true };
    const area = areaBuilder();
    const alignOf = (p) => {
        const pPr = docxDirectChildren(p, 'pPr')[0];
        const value = docxAttr(pPr && docxDirectChildren(pPr, 'jc')[0], 'val', '') || styleAlignMap[docxAttr(pPr && docxDirectChildren(pPr, 'pStyle')[0], 'val', '')];
        return /^(?:right|end)$/.test(value) ? 'right' : value === 'center' ? 'center' : 'left';
    };
    const pictures = async (p, align) => (await extractDocxParagraphImages(p, context)).filter(block => block.type === 'image').map(block => ({ ...block, align }));
    const clean = p => (page?.paragraphs.has(p) ? withoutPageMark : text => text);
    for (const el of docxUnwrappedChildren(docxDirectChildren(doc, '')[0] || doc.documentElement)) {
        if (el.localName === 'p') {
            const align = alignOf(el);
            area.pictures(await pictures(el, align));
            area.paragraph(docxTabbedText(el), align, clean(el));
        } else if (el.localName === 'tbl') {
            for (const row of docxUnwrappedChildren(el, 'tr')) {
                const cells = [];
                for (const cell of docxUnwrappedChildren(row, 'tc')) {
                    const items = [];
                    for (const p of Array.from(cell.getElementsByTagNameNS(DOCX_NS, 'p'))) {
                        const align = alignOf(p);
                        items.push({ align, pictures: await pictures(p, align), text: clean(p)(docxTabbedText(p).replace(/\t/g, ' ').trim()) });
                    }
                    cells.push(items);
                }
                area.row(cells);
            }
        }
    }
    return area.done();
}

/** 쪽 번호를 뺀 자리에 남은 장식('- -', '/ 10쪽')을 지운다. */
export function withoutPageMark(text) {
    return PAGE_LEFTOVER.test(text) ? '' : text.replace(/^[\s/|·•\-–—]+|[\s/|·•\-–—]+$/g, '');
}

/** 머리글 한 칸을 모은다. DOCX와 ODT가 함께 쓴다. */
export function areaBuilder() {
    const blocks = [];
    const SLOTS = ['left', 'center', 'right'];
    // 세 자리(왼쪽·가운데·오른쪽)에 든 글을 한 문단으로 만든다.
    const line = (slots) => {
        const used = slots.map((text, i) => (text ? i : -1)).filter(i => i >= 0);
        if (!used.length) return;
        if (used.length === 1) blocks.push({ type: 'para', text: slots[used[0]], align: SLOTS[used[0]] });
        else blocks.push({ type: 'para', text: slots.slice(0, used.at(-1) + 1).join('\t'), align: 'left', tabbed: true });
    };
    const paragraph = (raw, align, clean = text => text) => {
        const parts = raw.split('\t').map(part => part.trim());
        // 머리글 스타일의 탭은 가운데와 오른쪽 두 곳이다. 그보다 많으면 자리를 알 수 없어 띄어쓰기로 잇는다.
        if (align === 'left' && parts.length > 1 && parts.length < 4) line(clean(parts.join(' ')) ? parts.map(clean) : []);
        else line(SLOTS.map(slot => (slot === align ? clean(parts.filter(Boolean).join(' ')) : '')));
    };
    /** 표의 한 행. 칸마다 [{align, pictures, text}] */
    const row = (cells) => {
        const slots = ['', '', ''];
        cells.forEach((items, i) => items.forEach(({ align, pictures, text }) => {
            const at = cells.length === 1 ? SLOTS.indexOf(align) : i === 0 ? 0 : i === cells.length - 1 ? 2 : 1;
            // 표의 그림은 옆 칸의 글과 나란히 놓는다.
            blocks.push(...pictures.map(block => (cells.length === 1 || block.anchor ? block
                : { ...block, align: SLOTS[at], beside: true, anchor: { h: { from: 'margin', align: SLOTS[at] }, v: { from: 'paragraph', offset: 0 } } })));
            slots[at] = [slots[at], text].filter(Boolean).join(' ');
        }));
        line(slots);
    };
    const done = () => finishArea(blocks);
    return { paragraph, row, pictures: list => blocks.push(...list), done };
}

function finishArea(blocks) {
    const text = blocks.map(block => block.text || '').filter(Boolean).join(' ').replace(/\t+/g, ' ').trim();
    const plain = blocks.every(block => block.type === 'para' && block.align === 'left' && !block.tabbed);
    return { text, blocks: blocks.length && !(plain && blocks.length < 2) ? blocks : null };
}

/** 문단의 글. 탭은 살린다. */
function docxTabbedText(p) {
    return sanitize(Array.from(p.getElementsByTagName('*')).map(el => (el.localName === 't' ? el.textContent
        : (el.localName === 'tab' || el.localName === 'ptab') && el.parentNode.localName === 'r' ? '\t' : '')).join(''));
}

/** 머리글 한 칸이 차지하는 높이. 쪽 번호만 있어도 한 줄은 쓴다. */
export function docxAreaHeight(area) {
    if (!area?.text && !area?.hasPage && !area?.blocks) return 0;
    const lines = (area.blocks || []).filter(block => !block.anchor);
    const beside = (area.blocks || []).filter(block => block.beside).map(block => block.heightHwp + 100);
    const pictures = lines.filter(block => block.type === 'image');
    const text = lines.length - pictures.length;
    return Math.max(AREA_LINE_HWP, ...beside, pictures.reduce((sum, block) => sum + block.heightHwp + 100, 0) + (text ? AREA_LINE_HWP + (text - 1) * AREA_NEXT_LINE_HWP : 0));
}

/** 띄워 놓은 그림(wp:anchor)의 자리를 종이 왼쪽 위에서 잰 값으로 바꾸고, 탭으로 나눈 글에 탭 자리를 준다. */
export function placeDocxArea(blocks, kind, setup) {
    if (!blocks) return null;
    const land = setup?.orientation === 'landscape';
    const [width, height] = setup ? (land ? [setup.heightHwp, setup.widthHwp] : [setup.widthHwp, setup.heightHwp]) : [59528, 84188];
    const m = { left: 5670, right: 5670, top: 4252, bottom: 4252, header: 2835, footer: 2835, ...setup?.marginsHwp };
    const body = { left: m.left, top: m.top + m.header, right: width - m.right, bottom: height - m.bottom - m.footer };
    const spans = {
        h: { page: [0, width], leftMargin: [0, m.left], rightMargin: [body.right, width] },
        v: { page: [0, height], margin: [body.top, body.bottom], topMargin: [0, body.top], bottomMargin: [body.bottom, height] },
    };
    const line = kind === 'header' ? [m.top, body.top] : [body.bottom, height - m.bottom];
    const at = ({ from, align, offset }, table, fallback, size) => {
        const [start, end] = table[from] || fallback;
        return Math.round({ center: (start + end - size) / 2, right: end - size, outside: end - size, bottom: end - size }[align] ?? start + (align ? 0 : offset));
    };
    return blocks.map(({ anchor, tabbed, beside: _, ...block }) => {
        if (tabbed) return { ...block, paraShape: areaTabs(width - m.left - m.right) };
        if (!anchor) return block.type === 'image' ? { ...block, paraShape: areaPictureLine(block.align) } : block;
        return { ...block, place: { xHwp: at(anchor.h, spans.h, [body.left, body.right], block.widthHwp), yHwp: at(anchor.v, spans.v, line, block.heightHwp), ...(anchor.behind ? { behind: true } : {}) } };
    });
}

/** wp:anchor의 기준과 자리. 글과 함께 놓인 그림(wp:inline)이면 null. */
function docxAnchor(drawing) {
    const el = docxDirectChildren(drawing, 'anchor')[0];
    if (!el) return null;
    const axis = (name) => {
        const position = Array.from(el.childNodes).find(node => node.localName === name);
        const value = tag => (Array.from(position?.childNodes || []).find(node => node.localName === tag)?.textContent || '').trim();
        return { from: docxAttr(position, 'relativeFrom', ''), align: value('align'), offset: Math.round(Number(value('posOffset')) / 127) || 0 };
    };
    return { h: axis('positionH'), v: axis('positionV'), behind: docxAttr(el, 'behindDoc', '0') === '1' };
}

/** 쪽 번호 필드의 자리와 그 문단을 읽고, 필드에 저장된 옛 숫자를 지운다. */
function takeDocxPageField(doc, styleAlignMap) {
    let side = 'left';
    const paragraphs = new Set();
    for (const p of Array.from(doc.getElementsByTagNameNS(DOCX_NS, 'p'))) {
        let tabs = 0, code = null, inResult = false, found = false, aligned = '';
        for (const el of Array.from(p.getElementsByTagName('*'))) {
            const name = el.localName;
            if (name === 'tab' && el.parentNode.localName === 'r' && !found) tabs++;
            else if (name === 'ptab' && !found) aligned = docxAttr(el, 'alignment', '');
            else if (name === 'fldSimple' && /^\s*PAGE\b/.test(docxAttr(el, 'instr', ''))) {
                found = true;
                for (const t of Array.from(el.getElementsByTagNameNS(DOCX_NS, 't'))) t.remove();
            } else if (name === 'fldChar') {
                const type = docxAttr(el, 'fldCharType', '');
                if (type === 'begin') { code = ''; inResult = false; }
                else if (type === 'separate') inResult = /^\s*PAGE\b/.test(code || '');
                else { found = found || /^\s*PAGE\b/.test(code || ''); code = null; inResult = false; }
            } else if (name === 'instrText' && code !== null) code += el.textContent;
            else if (name === 't' && inResult) el.remove();
        }
        if (!found) continue;
        paragraphs.add(p);
        const pPr = docxDirectChildren(p, 'pPr')[0];
        const value = aligned || docxAttr(pPr && docxDirectChildren(pPr, 'jc')[0], 'val', '')
            || docxAttr(pPr && docxDirectChildren(pPr, 'framePr')[0], 'xAlign', '') || ['', 'center'][tabs] || (tabs ? 'right' : '')
            || styleAlignMap[docxAttr(pPr && docxDirectChildren(pPr, 'pStyle')[0], 'val', '')];
        side = /^(?:right|end|outside)$/.test(value) ? 'right' : value === 'center' ? 'center' : 'left';
    }
    return { side, paragraphs };
}

/**
 * 첫 쪽·짝수 쪽이 보통 쪽과 다른 값만 모은다. 켜졌는데 정의가 없으면 Word처럼 빈 쪽이 된다.
 * @returns {{firstPage?:object, evenPage?:object}}
 */
export function docxSpecialPages(areas, titlePage, evenAndOdd, startsOdd) {
    const view = ({ header, footer }) => {
        const numbered = footer?.hasPage ? footer : header?.hasPage ? header : null;
        return { header: header?.text || '', headerBlocks: header?.blocks || null, footer: footer?.text || '', footerBlocks: footer?.blocks || null, pageNumber: numbered ? numbered.side : 'none' };
    };
    const differing = (page, others) => {
        const entries = Object.entries(page).filter(([key, value]) => others.some(other => !sameFurniture(other[key], value)));
        const found = Object.fromEntries(entries);
        // 글과 모양은 함께 다닌다. 모양만 달라도 글을 함께 적는다.
        for (const kind of ['header', 'footer']) {
            if (found[`${kind}Blocks`] === undefined) { if (kind in found && page[`${kind}Blocks`]) found[`${kind}Blocks`] = page[`${kind}Blocks`]; continue; }
            found[kind] = page[kind];
            if (!found[`${kind}Blocks`]) delete found[`${kind}Blocks`];
        }
        return entries.length ? found : null;
    };
    const base = view(areas.default);
    const even = evenAndOdd ? view(areas.even) : base;
    const evenPage = differing(even, [base]);
    const firstPage = titlePage ? differing(view(areas.first), startsOdd ? [base] : [base, even]) : null;
    return { ...(firstPage ? { firstPage } : {}), ...(evenPage ? { evenPage } : {}) };
}

/** 문단에 붙은 구역 설정(w:pPr/w:sectPr). 이 문단이 그 구역의 끝이다. */
function docxSectPrOf(pNode) {
    const pPr = docxDirectChildren(pNode, 'pPr')[0];
    return (pPr && docxDirectChildren(pPr, 'sectPr')[0]) || null;
}

/** 문단마다 글자를 이어 붙인다. run 사이에 공백을 넣으면 한 낱말이 쪼개진다. */
function docxParagraphsText(root, separator = '\n') {
    return Array.from(root.getElementsByTagNameNS(DOCX_NS, 'p'))
        .map(p => sanitize(Array.from(p.getElementsByTagNameNS(DOCX_NS, 't')).map(t => t.textContent).join('')).trim())
        .filter(Boolean).join(separator);
}

/** 콘텐츠 컨트롤(w:sdt)·사용자 XML은 껍데기다. 안의 문단·표를 원래 자리의 직계 자식처럼 펼친다. */
function docxUnwrappedChildren(el, localName) {
    const out = [];
    for (const child of docxDirectChildren(el)) {
        if (child.localName === 'sdt') {
            for (const content of docxDirectChildren(child, 'sdtContent')) out.push(...docxUnwrappedChildren(content, localName));
        } else if (['customXml', 'smartTag', 'ins', 'moveTo'].includes(child.localName)) {
            out.push(...docxUnwrappedChildren(child, localName));
        } else if (!localName || child.localName === localName) out.push(child);
    }
    return out;
}

/** w:p 단락의 정렬(w:pPr/w:jc) → 'center'|'right'|'left'|'justify'|null */
function docxParagraphAlign(pNode) {
    const pPrEl = pNode.getElementsByTagNameNS(DOCX_NS, 'pPr')[0];
    if (!pPrEl) return null;
    const jcEl = pPrEl.getElementsByTagNameNS(DOCX_NS, 'jc')[0];
    if (!jcEl) return null;
    const v = jcEl.getAttributeNS(DOCX_NS, 'val')
           || jcEl.getAttribute('w:val')
           || jcEl.getAttribute('val') || '';
    if (v === 'center') return 'center';
    if (v === 'right')  return 'right';
    if (v === 'left')   return 'left';
    if (v === 'both' || v === 'distribute') return 'justify';
    return null;
}

/** w:r 안의 토글 속성(w:u/w:strike 등) on/off 판정 — val=0/false/none/off면 off */
function docxRunToggle(r, name) {
    const el = r.getElementsByTagNameNS(DOCX_NS, name)[0];
    if (!el) return false;
    const v = el.getAttributeNS(DOCX_NS, 'val') || el.getAttribute('w:val') || el.getAttribute('val');
    if (v == null || v === '') return true;   // 속성만 있고 val 없으면 on
    return !/^(0|false|none|off)$/i.test(v);
}

/** w:rPr의 위·아래 첨자(w:vertAlign@val). 적지 않았으면 null, baseline이면 '' */
function docxRunScript(rPr) {
    const el = docxDirectChildren(rPr, 'vertAlign')[0];
    return el ? ({ superscript: 'super', subscript: 'sub' }[docxAttr(el, 'val', '')] || '') : null;
}

/** w:rPr 안의 글자 크기(w:sz@val, half-point) → pt | null */
function docxRunSizePt(r) {
    const rPr = r.localName === 'rPr' ? r : docxDirectChildren(r, 'rPr')[0];
    if (!rPr) return null;
    const el = docxDirectChildren(rPr, 'sz')[0];
    if (!el) return null;
    const v = Number(docxAttr(el, 'val', ''));
    return Number.isFinite(v) && v > 0 ? v / 2 : null;
}

/** w:r 안의 글자색(w:color@val) → #RRGGBB | null (auto/지정없음 제외) */
function docxRunColor(r) {
    const el = r.getElementsByTagNameNS(DOCX_NS, 'color')[0];
    if (!el) return null;
    const v = el.getAttributeNS(DOCX_NS, 'val') || el.getAttribute('w:val') || el.getAttribute('val') || '';
    if (!v || /^auto$/i.test(v)) return null;
    return normalizeHexColor(v.startsWith('#') ? v : '#' + v);
}

/**
 * run 강조 배경 → HWPX shadeColor용 #RRGGBB. 두 가지 DOCX 표현을 모두 본다:
 *   1) w:highlight — Word 고정 형광펜 팔레트(이름만 지정)
 *   2) w:rPr/w:shd@w:fill — 임의 RRGGBB 배경(예: "제1기"·"착수" 같은 인라인 배지에 흔함).
 *      셀 배경(w:tcPr/w:shd)과 동일한 요소 이름이지만 위치가 run 속성(rPr) 안이라는 점으로
 *      구분한다. auto/nil/흰색은 배경 없음으로 취급한다.
 */
function docxRunHighlight(r) {
    const el = r.getElementsByTagNameNS(DOCX_NS, 'highlight')[0];
    if (el) {
        const value = String(docxAttr(el, 'val', '')).toLowerCase();
        const colors = {
            yellow: '#FFFF00', green: '#00FF00', cyan: '#00FFFF', magenta: '#FF00FF',
            blue: '#0000FF', red: '#FF0000', darkblue: '#000080', darkcyan: '#008080',
            darkgreen: '#008000', darkmagenta: '#800080', darkred: '#800000',
            darkyellow: '#808000', darkgray: '#808080', lightgray: '#C0C0C0',
            black: '#000000', white: '#FFFFFF',
        };
        if (colors[value]) return colors[value];
    }
    // w:r을 받으면 그 안의 rPr을, 스타일 정의에서 rPr 자체를 받으면 그대로 쓴다.
    const rPr = r.localName === 'rPr' ? r : r.getElementsByTagNameNS(DOCX_NS, 'rPr')[0];
    const shd = rPr?.getElementsByTagNameNS(DOCX_NS, 'shd')[0];
    if (shd) {
        const fill = shd.getAttributeNS(DOCX_NS, 'fill') || shd.getAttribute('w:fill') || shd.getAttribute('fill') || '';
        if (fill && !/^(auto|nil|FFFFFF|ffffff)$/.test(fill)) {
            return '#' + fill.replace(/^#/, '').toUpperCase().padStart(6, '0');
        }
    }
    return null;
}

/** w:p 단락 노드 → IR 블록 (텍스트 추출 + 스타일 판별 + 각주 + 목록 + 하이퍼링크) */
function extractDocxParagraph(pNode, stylesMap = {}, footnotesMap = {}, relsMap = {}, numberingInfo = null, commentsMap = {}, styleColorMap = {}, styleFormatMap = {}, inCell = false) {
    const pStyles = pNode.getElementsByTagNameNS(DOCX_NS, 'pStyle');
    let styleId = '';
    if (pStyles.length) {
        styleId = pStyles[0].getAttributeNS(DOCX_NS, 'val') || '';
        if (!styleId) styleId = pStyles[0].getAttribute('w:val') || '';
        if (!styleId) styleId = pStyles[0].getAttribute('val') || '';
    }

    const pPrEl = pNode.getElementsByTagNameNS(DOCX_NS, 'pPr')[0];
    // 단락 정렬 (w:pPr/w:jc). 적지 않았으면 문단 스타일의 정렬
    const align = docxParagraphAlign(pNode) || styleFormatMap[styleId]?.align || null;

    // 스타일 이름이나 개요 수준으로 제목인지 먼저 본다. 제목의 번호는 목록이 아니라 제목 글의 앞부분이다.
    const resolvedStyle = stylesMap[styleId] || styleId;
    const outlineLevel = parseInt(docxAttr(pPrEl && docxDirectChildren(pPrEl, 'outlineLvl')[0], 'val', ''), 10);
    const isHeading = /heading|제목|title/i.test(resolvedStyle) || (outlineLevel >= 0 && outlineLevel <= 8);
    const number = numberingInfo && docxParagraphNumber(pPrEl, styleId, numberingInfo);
    // 번호 자리만 잡고 글자는 없는 수준이다.
    const silent = number?.def && !number.def.ordered && number.def.fmt !== 'bullet' && !number.def.pattern.trim();
    const levelProps = number?.direct ? number.def?.props : undefined;

    // 인라인 런 추출 — w:r, w:hyperlink, 변경 추적 컨테이너를 통합 처리
    const inlineRuns = extractDocxInlineRuns(pNode, relsMap, footnotesMap, commentsMap, styleFormatMap, styleId);
    let text = sanitize(inlineRuns.filter(r => r.text).map(r => r.text).join('').trim());
    if (number && !silent && (text || (!isHeading && inlineRuns.some(r => r.footnote)))) {
        const marker = nextDocxMarker(numberingInfo, number.numId, number.ilvl);
        const ordered = marker != null;
        const bullet = !ordered && PLAIN_BULLET.test(number.def?.pattern || '') ? number.def.pattern : '';
        if (!isHeading) {
            // "글머리 기호 2"처럼 수준마다 스타일이 따로인 목록은 번호 정의의 수준이 늘 0이다.
            const styleLevel = number.ilvl ? 0 : Number(/^(?:list (?:bullet|number)|글머리 기호|번호 매기기) ([2-5])$/i.exec(resolvedStyle)?.[1] || 1) - 1;
            return { type: '_list_item', text, runs: inlineRuns, level: Math.min(number.ilvl || styleLevel, 2), ordered, marker, ...(bullet ? { bullet } : {}), levelProps };
        }
        const label = `${ordered ? marker : bullet || '·'}${typeof marker === 'number' ? '.' : ''} `;
        const first = inlineRuns.find(r => r.text);
        inlineRuns.unshift({ text: label, bold: first.bold, italic: first.italic, color: first.color, sizePt: first.sizePt });
        text = label + text;
    } else if (number && !silent && !isHeading && !text) {
        return null;
    }
    // 각주만 있고 텍스트가 없는 경우도 각주 런이 있으면 null 반환 안 함
    const hasFootnotes = inlineRuns.some(r => r.footnote);
    const hasStructuralBreak = inlineRuns.some(r => typeof r.text === 'string' && /[\n\t]/.test(r.text));
    if (!text && !hasFootnotes && !hasStructuralBreak) {
        // 글자 없이 위/아래 테두리만 있는 문단은 Word의 가로 구분선 표현이다.
        // 그대로 버리면 원본의 구분선이 통째로 사라지므로 hr 블록으로 살린다.
        const pBdr = pPrEl ? docxDirectChildren(pPrEl, 'pBdr')[0] : null;
        if (pBdr && ['top', 'bottom'].some(side => docxDirectChildren(pBdr, side)
            .some(el => docxAttr(el, 'val', 'none') !== 'none'))) {
            return { type: 'hr' };
        }
        return null;
    }

    // 제목 단락의 글자색 — 1순위 직접 run의 색, 2순위 문단 스타일 자체에 정의된 색
    // (Word 제목 스타일은 색을 run마다 반복하지 않고 styles.xml의 rPr@color로만 주는 경우가
    // 많아, 직접 색이 없을 때 스타일 색으로 폴백해야 제목이 검정으로 보이지 않는다).
    // 흰색은 후보에서 제외한다 — 제목은 항상 한 가지 색으로 렌더되는 한 줄이라 배경을 따로
    // 그리지 않으므로, 문단 안에 섞인 "신규"류 배지 run(어두운 배경 위 흰 글자 전제)의 색이나
    // 배지 전용 문단 스타일(예: 커스텀 "badge1" 스타일)의 흰색이 헤딩 전체에 새면 흰 바탕에
    // 흰 제목이 된다. 실제 헤딩 스타일(heading 2/3/4 등)은 흰색을 쓰지 않으므로 안전하다.
    const headColorCandidate = inlineRuns.find(r => r.text && r.color && r.color !== '#FFFFFF');
    const headColor = (headColorCandidate || {}).color
        || (styleId && styleColorMap[styleId] !== '#FFFFFF' ? styleColorMap[styleId] : null)
        || null;
    // 제목 안 인라인 배지(run 배경색, 예: 초록 "신규")는 제목을 통짜 문자열로 만들면
    // 통째로 사라진다. 배지가 있을 때만 runs를 함께 넘겨 렌더러가 run별 서식을 살리게 한다.
    const hasBadgeRun = inlineRuns.some(r => r.text && r.highlight);
    const hasMath = inlineRuns.some(r => r.equation);
    const withColor = (b) => {
        const out = { ...b, ...(headColor ? { color: headColor } : {}), ...(levelProps ? { levelProps } : {}) };
        if (hasBadgeRun || hasMath) out.runs = inlineRuns;
        else Object.assign(out, headingScript(inlineRuns));
        // 스타일 정의가 없는 파일은 원본 크기를 모르므로 앱의 제목 크기를 쓴다.
        if (styleFormatMap[styleId] || inlineRuns.some(r => r.sizePt)) Object.assign(out, headingSourceRuns(inlineRuns));
        return out;
    };

    // 1) 스타일 이름으로 제목 판별 — 한글 "제목 N" / 영문 "Heading N" / "Title"
    if (/heading|제목|title/i.test(resolvedStyle)) {
        const digits = resolvedStyle.replace(/\D/g, '') || styleId.replace(/\D/g, '');
        const level = parseInt(digits || '1', 10) || 1;
        // Word '제목(Title)' 스타일(번호 없음)만 문서 제목으로 표시. '제목 1'(Heading 1)은
        // 섹션 제목이므로 docTitle로 보지 않음 → 본문에 그대로 남는다.
        const block = withColor({ type: 'heading', level: Math.min(level, 6), text });
        if (!digits && (/title/i.test(resolvedStyle) || /^\s*제목\s*$/.test(resolvedStyle) || /title/i.test(styleId))) {
            block.docTitle = true;
        }
        return block;
    }
    // 2) 스타일명 매칭 실패 시 w:outlineLvl(0~8)을 보조 신호로 사용 (val+1 = 제목 레벨)
    if (pPrEl) {
        const olEl = pPrEl.getElementsByTagNameNS(DOCX_NS, 'outlineLvl')[0];
        if (olEl) {
            const ov = olEl.getAttributeNS(DOCX_NS, 'val') || olEl.getAttribute('w:val') || olEl.getAttribute('val');
            const lvl = parseInt(ov, 10);
            if (Number.isFinite(lvl) && lvl >= 0 && lvl <= 8) {
                return withColor({ type: 'heading', level: Math.min(lvl + 1, 6), text });
            }
        }
    }

    // bold 런(w:b)이 단락 전체를 덮고 있으면 소제목으로 처리 (텍스트 런만 확인).
    // 단, 글자색/밑줄/취소선이 있으면 그 서식을 보존해야 하므로 heading으로 바꾸지 않고
    // 색 있는 단락(runs)으로 둔다(소제목 변환 시 색이 사라지던 문제 방지).
    // 표 칸의 굵은 글은 항목 이름이지 소제목이 아니다.
    const textRuns = inlineRuns.filter(r => r.text);
    const allBold = textRuns.length > 0 && textRuns.every(r => r.bold);
    const hasExtFmt = textRuns.some(r => r.color || r.underline || r.strike);
    if (allBold && !hasExtFmt && !inCell) {
        return { type: 'heading', level: 3, text, ...headingScript(inlineRuns), ...headingSourceRuns(inlineRuns) };
    }

    const base = inlineRuns.length ? { type: 'para', runs: inlineRuns } : { type: 'para', text };
    // 수식만 있는 문단은 Word처럼 가운데에 놓는다.
    const mathOnly = hasMath && inlineRuns.every(r => r.equation || !(r.text || '').trim());
    const placed = align || (mathOnly ? 'center' : null);
    return placed ? { ...base, align: placed } : base;
}

/** 요소의 직계 자식 중 해당 localName 만 반환 (네임스페이스 prefix 무관) */
function docxDirectChildren(el, localName) {
    const out = [];
    for (const c of el.childNodes) {
        if (c.nodeType === 1 && (!localName || c.localName === localName)) out.push(c);
    }
    return out;
}

async function readXmlPart(zip, part) {
    try { return new DOMParser().parseFromString(await zip.file(part).async('string'), 'application/xml'); }
    catch (_) { return null; }
}

function docxBlockText(block) {
    if (!block) return '';
    if (typeof block.text === 'string') return block.text;
    if (Array.isArray(block.runs)) return block.runs.map(run => run?.text || '').join('');
    if (block.type === 'list') return (block.items || []).map(item => item?.text || '').join(' ');
    if (block.type === 'table') {
        return (block.header || []).concat(...(block.rows || [])).map(cell => cell?.text || cell || '').join(' ');
    }
    return '';
}

/** 셀의 직계 문단·중첩 표를 IR blocks로 보존한다. */
async function extractDocxCellBlocks(tc, context = {}) {
    const blocks = [];
    for (const child of docxUnwrappedChildren(tc)) {
        if (child.localName === 'p') {
            const images = context.zip && context.imageCounter ? await extractDocxParagraphImages(child, context) : [];
            blocks.push(...images);
            const paragraph = extractDocxParagraph(
                child,
                context.stylesMap || {},
                context.footnotesMap || {},
                context.relsMap || {},
                context.numberingInfo || null,
                context.commentsMap || {},
                context.styleColorMap || {},
                context.styleFormatMap || {},
                true
            );
            if (!paragraph) shapeDocxImages(images, child, context, true);
            if (paragraph) blocks.push(wrapDocxCalloutBlock(shapeDocxParagraph(paragraph, child, context, true), child));
            else if (!images.length) blocks.push(shapeDocxParagraph({ type: 'blank' }, child, context, true));
        } else if (child.localName === 'tbl') {
            const nested = await extractDocxTable(child, context);
            if (nested) blocks.push(nested);
        }
    }
    const grouped = groupDocxListItems(blocks);
    settleParaGaps(grouped, { inCell: true });
    // 표로 끝나는 칸에는 빈 문단이 꼭 하나 붙는다. 워드는 그 문단의 높이를 없앤다.
    const last = grouped.at(-1);
    if (last?.type === 'blank' && last.paraShape && grouped.at(-2)?.type === 'table') {
        grouped[grouped.length - 1] = { type: 'blank', sizePt: 1, paraShape: { ...last.paraShape, prevHwp: 0, nextHwp: 0, spacingType: 'PERCENT', spacing: 100 } };
    }
    return grouped;
}

/**
 * 배경 없는 곳(셀 bg 없음/표 밖 문단)의 흰 글자 run.color를 제거해 흰 바탕에 흰 글자로
 * 보이지 않는 사고를 막는다. run.highlight(강조 표시)가 있으면 그 자체가 배경이므로 보존한다.
 */
function stripInvisibleWhiteRuns(blocks) {
    for (const block of (blocks || [])) {
        if (block.type === 'para' && Array.isArray(block.runs)) {
            for (const run of block.runs) {
                if (run && run.color === '#FFFFFF' && !run.highlight) run.color = null;
            }
        } else if (block.type === 'list') {
            for (const item of (block.items || [])) {
                for (const run of (item.runs || [])) {
                    if (run && run.color === '#FFFFFF' && !run.highlight) run.color = null;
                }
                stripInvisibleWhiteRuns(item.codeBlocks || []);
            }
        } else if (block.type === 'quote') {
            stripInvisibleWhiteRuns(block.blocks || []);
        }
    }
}

/**
 * 문단 배경이 있는 일반 문단/제목을 인용구(quote) 블록으로 감싸 HWPX에서 왼쪽 강조선+배경
 * 박스로 렌더되게 한다("쉽게 말하면"류 콜아웃). 목록 항목(_list_item)과 문서 제목(docTitle —
 * 별도 추출 로직이 type==='heading'을 직접 찾으므로 감싸면 안 됨)은 감싸지 않는다.
 */
function wrapDocxCalloutBlock(block, pNode) {
    if (!block || block.type === '_list_item' || block.docTitle) return block;
    const bg = docxParagraphShd(pNode);
    return bg ? { type: 'quote', bg, blocks: [block] } : block;
}

/**
 * 문단 배경(w:pPr/w:shd@w:fill) → #RRGGBB | null. "쉽게 말하면"류 콜아웃 박스가 이 방식을 씀
 * (표 셀이 아니라 문단 자체에 옅은 배경을 준 경우). auto/nil/흰색은 배경 없음으로 취급한다.
 */
function docxParagraphShd(pNode) {
    const pPrEl = pNode.getElementsByTagNameNS(DOCX_NS, 'pPr')[0];
    if (!pPrEl) return null;
    const shd = docxDirectChildren(pPrEl, 'shd')[0];
    if (!shd) return null;
    const fill = shd.getAttributeNS(DOCX_NS, 'fill') || shd.getAttribute('w:fill') || shd.getAttribute('fill') || '';
    if (!fill || /^(auto|nil|FFFFFF|ffffff)$/.test(fill)) return null;
    return fill.replace(/^#/, '').toUpperCase().padStart(6, '0');
}

/** 칸 바로 안의 글 run. 중첩 표의 글은 그 표가 따로 다룬다. */
function docxCellTextRuns(blocks) {
    return (blocks || []).flatMap(block => (block.type === 'list' ? block.items : block.type === 'quote' ? docxCellTextRuns(block.blocks).map(run => ({ runs: [run] })) : [block]))
        .flatMap(block => block.runs || []).filter(run => (run.text || '').trim());
}

function docxBoxMargins(parent) {
    const result = {};
    if (!parent) return result;
    for (const side of ['left', 'right', 'top', 'bottom']) {
        const el = docxDirectChildren(parent, side)[0];
        const value = docxTwipToHwp(docxAttr(el, 'w', ''));
        if (value != null && value >= 0) result[side] = value;
    }
    return result;
}

function extractDocxTableGeometry(tblNode) {
    const tblGrid = docxDirectChildren(tblNode, 'tblGrid')[0];
    const columnWidthsHwp = tblGrid
        ? docxDirectChildren(tblGrid, 'gridCol')
            .map(col => docxTwipToHwp(docxAttr(col, 'w', '')))
            .filter(width => width != null && width > 0)
        : [];
    const tblPr = docxDirectChildren(tblNode, 'tblPr')[0];
    const jc = tblPr?.getElementsByTagNameNS(DOCX_NS, 'jc')[0];
    const alignValue = docxAttr(jc, 'val', '').toLowerCase();
    const align = alignValue === 'center' ? 'center' : alignValue === 'right' || alignValue === 'end' ? 'right' : 'left';
    const tblW = tblPr?.getElementsByTagNameNS(DOCX_NS, 'tblW')[0];
    const widthHwp = /^dxa$/i.test(docxAttr(tblW, 'type', ''))
        ? docxTwipToHwp(docxAttr(tblW, 'w', ''))
        : null;
    const tblCellMar = tblPr?.getElementsByTagNameNS(DOCX_NS, 'tblCellMar')[0];
    return {
        columnWidthsHwp,
        widthHwp: widthHwp && widthHwp > 0 ? widthHwp : (columnWidthsHwp.reduce((sum, width) => sum + width, 0) || null),
        align,
        cellMarginsHwp: docxBoxMargins(tblCellMar),
    };
}

/** w:tbl 표 노드 → IR table 블록. 셀 문단·원본 격자·병합을 보존한다. */
async function extractDocxTable(tblNode, context = {}) {
    // 직계 자식 행/셀만 사용해 중첩 표가 바깥 격자에 누수되지 않게 한다.
    const rowEls = docxUnwrappedChildren(tblNode, 'tr');
    if (!rowEls.length) return null;

    const geometry = extractDocxTableGeometry(tblNode);
    const tableStyle = tableStyleOf(tblNode, context.tableStyles);
    if (tableStyle) context = { ...context, tableProps: tableStyle.paraProps };

    // 1단계: 물리 행/열 원시 데이터 수집
    const rawRows = [];
    const rowMeta = [];
    const cellNodes = [];
    let tableRowCount = 0;
    for (const tr of rowEls) {
        if (++tableRowCount % 25 === 0) await uiYield();
        const rawCells = [];
        const cells = docxUnwrappedChildren(tr, 'tc');
        for (const tc of cells) {
            const blocks = await extractDocxCellBlocks(tc, context);
            const text = sanitize(blocks.map(docxBlockText).filter(Boolean).join('\n').trim());

            const tcPr = docxDirectChildren(tc, 'tcPr')[0];
            let bg = null, color = null, colSpan = 1, vMergeType = null;
            let widthHwp = null, vertAlign = 'top', marginsHwp = {};

            if (tcPr) {
                // 가로 병합 (w:gridSpan)
                const gs = tcPr.getElementsByTagNameNS(DOCX_NS, 'gridSpan')[0];
                if (gs) {
                    colSpan = parseInt(gs.getAttributeNS(DOCX_NS, 'val') || gs.getAttribute('w:val') || '1', 10) || 1;
                }
                // 세로 병합 (w:vMerge)
                const vm = tcPr.getElementsByTagNameNS(DOCX_NS, 'vMerge')[0];
                if (vm) {
                    const vmVal = vm.getAttributeNS(DOCX_NS, 'val') || vm.getAttribute('w:val') || '';
                    vMergeType = (vmVal === 'restart') ? 'restart' : 'continue';
                }
                const tcW = tcPr.getElementsByTagNameNS(DOCX_NS, 'tcW')[0];
                if (tcW && /^dxa$/i.test(docxAttr(tcW, 'type', ''))) {
                    widthHwp = docxTwipToHwp(docxAttr(tcW, 'w', ''));
                }
                const vAlign = tcPr.getElementsByTagNameNS(DOCX_NS, 'vAlign')[0];
                const v = docxAttr(vAlign, 'val', '').toLowerCase();
                if (['top', 'center', 'bottom'].includes(v)) vertAlign = v;
                const tcMar = tcPr.getElementsByTagNameNS(DOCX_NS, 'tcMar')[0];
                marginsHwp = docxBoxMargins(tcMar);
            }
            rawCells.push({ tcPr, col: rawCells.length ? rawCells.at(-1).col + rawCells.at(-1).colSpan : 0, text, blocks, bg, color, colSpan, vMergeType, widthHwp, vertAlign, marginsHwp });
        }
        rawRows.push(rawCells);
        const trPr = docxDirectChildren(tr, 'trPr')[0];
        const trHeight = trPr?.getElementsByTagNameNS(DOCX_NS, 'trHeight')[0];
        cellNodes.push(cells);
        rowMeta.push({
            heightHwp: docxTwipToHwp(docxAttr(trHeight, 'val', '')),
            heightRule: docxAttr(trHeight, 'hRule', '') || 'auto',
            repeatHeader: !!trPr?.getElementsByTagNameNS(DOCX_NS, 'tblHeader').length,
            cantSplit: !!trPr?.getElementsByTagNameNS(DOCX_NS, 'cantSplit').length,
        });
    }

    // 테두리·바탕색·글자색은 표 스타일과 칸의 자리로 정해지므로 모든 행을 읽은 뒤에 구한다.
    const lookAt = tableLookup(tblNode, rawRows.map((cells, r) => ({ tr: rowEls[r], cells })), context.tableStyles);
    rawRows.forEach((cells, r) => cells.forEach((raw, index) => {
        const look = lookAt(r, index);
        raw.edges = look.edges;
        raw.bg = look.fill || null;
        raw.align = look.align || 'left';
        const runs = docxCellTextRuns(raw.blocks);
        // 색을 적지 않은 글자는 표 스타일의 색을 쓰고, 그것도 없으면 워드처럼 어두운 바탕에서 흰색이 된다.
        raw.color = runs.length && runs.every(run => run.color) ? runs[0].color : look.color || (raw.bg && isDarkColor(raw.bg) ? '#FFFFFF' : null);
        if (look.bold && !Array.from(cellNodes[r][index].getElementsByTagNameNS(DOCX_NS, 'b')).some(el => !docxFlag(el))) runs.forEach((run) => { run.bold = true; });
        // 바탕이 없는 칸의 흰 글자는 흰 종이에서 보이지 않으므로 기본색으로 되돌린다.
        if (!raw.bg) {
            if (raw.color === '#FFFFFF') raw.color = null;
            stripInvisibleWhiteRuns(raw.blocks);
        }
    }));

    // 2단계: 논리 그리드 구성 — vMerge 연속 셀은 시작 셀 rowSpan으로 합친다.
    const activeVerticalMerges = new Map();
    const outputRows = [];
    const placed = new Map();

    for (let r = 0; r < rawRows.length; r++) {
        const outRow = [];
        let logicalCol = 0;
        const extendedThisRow = new Set();

        for (const raw of rawRows[r]) {
            if (raw.vMergeType === 'continue') {
                const startCell = activeVerticalMerges.get(logicalCol);
                if (startCell && !extendedThisRow.has(startCell)) {
                    startCell.rowSpan++;
                    // 세로로 합친 칸의 아래 선은 마지막 칸에 적혀 있다.
                    Object.assign(placed.get(startCell), { rowSpan: startCell.rowSpan, edges: { ...placed.get(startCell).edges, bottom: raw.edges.bottom } });
                    extendedThisRow.add(startCell);
                }
            } else {
                for (let c = logicalCol; c < logicalCol + raw.colSpan; c++) activeVerticalMerges.delete(c);
                const cell = {
                    text: raw.text,
                    blocks: raw.blocks,
                    colSpan: raw.colSpan,
                    rowSpan: 1,
                    align: raw.align,
                };
                const lead = lastLineLead(raw.blocks);
                if (lead) cell.lastLineLeadHwp = lead;
                if (raw.bg) cell.bg = raw.bg;
                if (raw.color) cell.color = raw.color;
                if (raw.widthHwp) cell.widthHwp = raw.widthHwp;
                if (raw.vertAlign) cell.vertAlign = raw.vertAlign;
                if (Object.keys(raw.marginsHwp || {}).length) cell.marginsHwp = raw.marginsHwp;

                if (raw.vMergeType === 'restart') {
                    for (let c = logicalCol; c < logicalCol + raw.colSpan; c++) activeVerticalMerges.set(c, cell);
                }
                outRow.push(cell);
                placed.set(cell, { cell, row: r, col: logicalCol, rowSpan: 1, colSpan: raw.colSpan, edges: raw.edges });
            }

            logicalCol += raw.colSpan;
        }
        outputRows.push(outRow);
    }
    settleBorders([...placed.values()]);

    return {
        type: 'table',
        header: outputRows[0] || [],
        rows: outputRows.slice(1),
        rowMeta,
        ...geometry,
        // 원본의 문단 간격을 쓸 때만 표 스타일의 칸 여백도 쓴다.
        ...(tableStyle ? { styleCellMarginsHwp: { ...tableStyle.cellMargins, ...geometry.cellMarginsHwp } } : {}),
    };
}


// ─────────────────────────────────────────────────────────────────────────
// [8] PPTX 파서 (PowerPoint)
//     방법: JSZip으로 열고 ppt/presentation.xml의 슬라이드 순서(p:sldIdLst) +
//           ppt/_rels/presentation.xml.rels로 실제 슬라이드 파일 경로를 확정.
//           실패 시 ppt/slides/slideN.xml 파일명 숫자 정렬로 폴백.
//           슬라이드 안 p:spTree를 도형 순서대로 순회해 텍스트(p:sp)·표
//           (p:graphicFrame의 a:tbl)·이미지(p:pic)를 각각 IR로 변환한다.
//     글자 서식·링크·표 색은 직접 준 것만 옮긴다. 흰 종이에서 읽기 어려운 색은 버린다.
//     한계: 레이아웃·애니메이션·도형(표/그림 제외)은 다루지 않는다.
// ─────────────────────────────────────────────────────────────────────────

/**
 * 글자색을 옮길 최저 명도 대비(바탕은 흰 종이, 표 안에서는 칸 바탕색).
 * 노랑·금색·연두·연회색은 이보다 낮아 버리고, 파워포인트 기본 강조색(초록·하늘·주황)은 남는다.
 */
const PPTX_MIN_CONTRAST = 2.2;

const pptxChild = (node, ...names) => names.reduce((at, name) => Array.from(at?.childNodes || []).find(child => child.localName === name), node);
const hexChannels = hex => [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);

function colorContrast(a, b) {
    const [low, high] = [a, b].map(hex => hexChannels(hex)
        .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)).sort((x, y) => x - y);
    return (high + 0.05) / (low + 0.05);
}

/** 색을 담은 요소(a:solidFill 등) → 'RRGGBB'. 정확히 알 수 없는 색은 짐작하지 않고 ''를 돌려준다. */
function pptxColor(holder, palette) {
    const node = Array.from(holder?.childNodes || []).find(child => /Clr$/.test(child.localName || ''));
    if (!node) return '';
    const value = node.getAttribute('val') || '';
    const hex = { srgbClr: value, schemeClr: palette[value], sysClr: node.getAttribute('lastClr') }[node.localName];
    if (!/^[\da-f]{6}$/i.test(hex || '')) return '';
    let channels = hexChannels(hex);
    for (const change of Array.from(node.childNodes).filter(child => child.nodeType === 1)) {
        const amount = Number(change.getAttribute('val')) / 100000;
        if (change.localName === 'alpha') {
            channels = channels.map(v => v * amount + 1 - amount);
        } else if (change.localName === 'lumMod' || change.localName === 'lumOff') {
            // 색상과 채도는 두고 밝기(HSL의 L)만 바꾼다.
            const [min, max] = [Math.min(...channels), Math.max(...channels)];
            const light = (min + max) / 2;
            const next = Math.min(1, Math.max(0, change.localName === 'lumMod' ? light * amount : light + amount));
            const room = 1 - Math.abs(2 * light - 1);
            const scale = room > 0 ? (1 - Math.abs(2 * next - 1)) / room : 0;
            channels = channels.map(v => next + (v - light) * scale);
        } else {
            return '';
        }
    }
    return channels.map(v => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** 색 이름(tx1·bg1·accent1…) → RGB. 어두운 서식은 마스터의 색 대응표에서 tx1을 흰색으로 바꿔 둔다. */
function pptxPalette(slideDoc, inherited) {
    const colors = inherited.colors || {};
    const first = (docs, tag) => docs.map(doc => doc.getElementsByTagName(tag)[0]).find(Boolean);
    const map = first([slideDoc, ...inherited], 'a:overrideClrMapping') || first(inherited, 'p:clrMap');
    const palette = { ...colors };
    for (const { name, value } of Array.from(map?.attributes || [])) if (colors[value]) palette[name] = colors[value];
    return palette;
}

/**
 * a:p → {text, runs, formatted}. 직접 준 서식만 옮긴다. 마스터에서 물려받은 굵기와 색은 디자인이라 적지 않는다.
 * @param {{links:object, palette:object}} style 슬라이드의 링크 주소와 색 이름표
 * @param {string} bg   글자 뒤의 바탕색
 * @param {string} base 칸의 기본 글자색. 비어 있으면 검정
 */
function pptxRuns(p, { links, palette }, bg = 'FFFFFF', base = '') {
    const runs = [];
    for (const node of Array.from(p.getElementsByTagName('*'))) {
        if (node.tagName === 'a:br') { runs.push({ text: '\n' }); continue; }
        // a:fld는 날짜·쪽 번호처럼 저절로 바뀌는 글이다. 저장된 글자를 쓴다.
        if (node.tagName !== 'a:r' && node.tagName !== 'a:fld') continue;
        const text = sanitize(pptxChild(node, 't')?.textContent);
        if (!text) continue;
        const pr = pptxChild(node, 'rPr');
        const flag = name => ['1', 'true'].includes(pr?.getAttribute(name));
        const link = pptxChild(pr, 'hlinkClick');
        const target = link && links[link.getAttributeNS(DOCX_NS_R, 'id') || link.getAttribute('r:id') || ''];
        const href = /^(https?:|mailto:)/i.test(target || '') ? sanitize(target) : '';
        const title = href && sanitize(link.getAttribute('tooltip') || '');
        // 파워포인트는 링크에 준 글자색을 무시한다. "링크 색 대신 글자색"을 고른 링크만 예외다.
        const ownColor = !href || Array.from(link.getElementsByTagName('*')).some(el => el.localName === 'hlinkClr' && el.getAttribute('val') === 'tx');
        const color = ownColor ? pptxColor(pptxChild(pr, 'solidFill'), palette) : '';
        const isDefault = base ? color === base : color === '000000' || color === palette.tx1?.toUpperCase();
        runs.push({
            text,
            ...(flag('b') ? { bold: true } : {}),
            ...(flag('i') ? { italic: true } : {}),
            ...(!['none', ''].includes(pr?.getAttribute('u') || '') ? { underline: true } : {}),
            ...(!['noStrike', ''].includes(pr?.getAttribute('strike') || '') ? { strike: true } : {}),
            ...(Number.parseFloat(pr?.getAttribute('baseline')) ? { script: Number.parseFloat(pr.getAttribute('baseline')) > 0 ? 'super' : 'sub' } : {}),
            ...(color && !isDefault && colorContrast(color, bg) >= PPTX_MIN_CONTRAST ? { color: `#${color}` } : {}),
            ...(href ? { href, ...(title ? { title } : {}) } : {}),
        });
    }
    while (runs[0]?.text === '\n') runs.shift();
    while (runs.at(-1)?.text === '\n') runs.pop();
    const merged = mergeSameRuns(runs);
    return { text: merged.map(run => run.text).join(''), runs: merged, formatted: merged.some(run => Object.keys(run).length > 1) };
}

/** 표 스타일이 정한 머리행의 바탕색과 글자색. 파워포인트는 쓰인 스타일을 tableStyles.xml에 함께 저장한다. */
function pptxHeaderStyle(tblNode, { palette, tableStyles }) {
    const tblPr = pptxChild(tblNode, 'tblPr');
    const id = pptxChild(tblPr, 'tableStyleId')?.textContent.trim();
    if (!id || !tableStyles || !['1', 'true'].includes(tblPr.getAttribute('firstRow'))) return {};
    const style = Array.from(tableStyles.getElementsByTagName('a:tblStyle')).find(el => el.getAttribute('styleId') === id);
    const row = pptxChild(style, 'firstRow');
    return { bg: pptxColor(pptxChild(row, 'tcStyle', 'fill', 'solidFill'), palette), color: pptxColor(pptxChild(row, 'tcTxStyle'), palette) };
}

/** a:tc → 공통 셀. 서식이 없으면 {text}만 둔다. */
function pptxCell(tc, style, header = {}) {
    const tcPr = pptxChild(tc, 'tcPr');
    const fill = Array.from(tcPr?.childNodes || []).find(child => /Fill$/.test(child.localName || ''));
    const found = fill ? (fill.localName === 'solidFill' ? pptxColor(fill, style.palette) : '') : header.bg;
    const bg = found && found !== 'FFFFFF' ? found : '';
    // 칸 바탕이 어두우면 검은 글자가 보이지 않는다.
    let base = '';
    if (bg && header.color && colorContrast(header.color, bg) >= PPTX_MIN_CONTRAST) base = header.color;
    else if (bg && isDarkColor(bg)) base = 'FFFFFF';
    if (base === '000000') base = '';
    const paras = Array.from(pptxChild(tc, 'txBody')?.getElementsByTagName('a:p') || []).map(p => {
        const { text, runs, formatted } = pptxRuns(p, style, bg || undefined, base);
        const align = { ctr: 'center', r: 'right' }[pptxChild(p, 'pPr')?.getAttribute('algn')];
        return { type: 'para', text, ...(formatted ? { runs } : {}), ...(align ? { align } : {}) };
    }).filter(para => para.text.trim());
    const [only] = paras;
    return {
        text: paras.map(para => para.text).join('\n').trim(),
        ...(bg ? { bg } : {}),
        ...(base ? { color: `#${base}` } : {}),
        // 문단이 여럿이거나 맞춤이 있으면 문단째 옮긴다.
        ...(paras.length > 1 || only?.align ? { blocks: paras } : only?.runs ? { runs: only.runs } : {}),
    };
}

/**
 * a:tbl(DrawingML 표) → IR table 블록.
 * PPTX 표는 병합된 칸도 각 열마다 별도 a:tc(hMerge="1"/vMerge="1")로 나오므로
 * DOCX(gridSpan 압축형)와 달리 매 a:tc가 논리 열 하나에 대응한다.
 */
function extractPptxTable(tblNode, style) {
    const rowEls = Array.from(tblNode.getElementsByTagName('a:tr'));
    if (!rowEls.length) return null;

    const headerStyle = pptxHeaderStyle(tblNode, style);
    const rawRows = rowEls.map((tr, r) => Array.from(tr.getElementsByTagName('a:tc')).map(tc => ({
        cell: pptxCell(tc, style, r ? {} : headerStyle),
        colSpan: parseInt(tc.getAttribute('gridSpan') || '1', 10) || 1,
        hMerge: tc.getAttribute('hMerge') === '1',
        vMerge: tc.getAttribute('vMerge') === '1',
    })));

    const vMergeStart = {};     // logicalCol → 병합 시작 행 인덱스
    const mergeStartCells = {}; // "행_열" → 병합 시작 셀 객체 (rowSpan 증가 대상)
    const outputRows = [];

    for (let r = 0; r < rawRows.length; r++) {
        const outRow = [];
        let logicalCol = 0;
        for (const raw of rawRows[r]) {
            if (raw.hMerge || raw.vMerge) {
                // 가로/세로 병합 연속 칸 — 출력 없음. 세로 병합이면 시작 셀 rowSpan만 증가.
                // 가로로도 합친 칸은 첫 열에서 이미 셌다. 또 세면 위쪽 엉뚱한 칸이 늘어난다.
                if (raw.vMerge && !raw.hMerge) {
                    const startKey = `${vMergeStart[logicalCol]}_${logicalCol}`;
                    if (mergeStartCells[startKey]) mergeStartCells[startKey].rowSpan++;
                }
                logicalCol++;
                continue;
            }
            const cell = { ...raw.cell, colSpan: raw.colSpan, rowSpan: 1 };
            vMergeStart[logicalCol] = r;
            mergeStartCells[`${r}_${logicalCol}`] = cell;
            outRow.push(cell);
            logicalCol++;
        }
        outputRows.push(outRow);
    }

    if (!outputRows.some(row => row.length)) return null;
    return { type: 'table', header: outputRows[0] || [], rows: outputRows.slice(1) };
}

/**
 * 슬라이드 상대 경로 rels Target을 zip 절대 경로로 정규화.
 * 예) baseDir="ppt/slides", target="../media/image1.png" → "ppt/media/image1.png"
 */
function resolvePptxRelPath(baseDir, target) {
    if (!target || /^https?:/i.test(target)) return null;
    const stack = [];
    for (const part of (target.startsWith('/') ? target : baseDir + '/' + target).split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') stack.pop();
        else stack.push(part);
    }
    return stack.join('/');
}

/**
 * p:pic·xdr:pic(그림 도형) → IR image 블록. r:embed로 슬라이드 rels에서 실제 media 경로를 찾는다.
 * @param {Element} picNode
 * @param {object}  relsMap   슬라이드 rels의 rId → Target 맵
 * @param {JSZip}   zip
 * @param {string}  slideDir  슬라이드 파일이 위치한 디렉터리(예: "ppt/slides")
 * @param {{n:number}} counterRef  문서 전체에서 공유하는 이미지 카운터(참조로 증가)
 */
async function extractPptxImage(picNode, relsMap, zip, slideDir, counterRef) {
    const blipEl = picNode.getElementsByTagName('a:blip')[0];
    if (!blipEl) return null;
    const rId = blipEl.getAttributeNS(DOCX_NS_R, 'embed') || blipEl.getAttribute('r:embed') || '';
    const target = rId && relsMap[rId];
    if (!target) return null;

    const resolved = resolvePptxRelPath(slideDir, target);
    if (!resolved) return null;
    const ext = resolved.split('.').pop().toLowerCase();

    const cNvPr = Array.from(picNode.getElementsByTagName('*')).find(el => el.localName === 'cNvPr');
    const altText = cNvPr
        ? sanitize(cNvPr.getAttribute('descr') || cNvPr.getAttribute('title') || cNvPr.getAttribute('name') || '').trim()
        : '';

    const mimeTypes = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
        gif: 'image/gif',  bmp: 'image/bmp',   tiff: 'image/tiff',
        webp: 'image/webp',
    };
    const mimeType = mimeTypes[ext];
    if (!mimeType && !METAFILE_EXT.test(ext)) return null;

    const imgFile = zip.file(resolved);
    if (!imgFile) return null;
    let imgData;
    try {
        imgData = await unpackMetafile(await imgFile.async('uint8array'), counterRef);
    } catch (_) { return null; }

    const vector = sniffMetafile(imgData);
    if (!vector && METAFILE_EXT.test(ext)) return altText ? { type: 'para', text: `[벡터 이미지: ${altText}]` } : null;
    if (ext !== 'webp' && !isEmbeddableImage(imgData)) return altText ? { type: 'para', text: `[이미지: ${altText}]` } : null;

    // EMU → HWPX 단위: 1 inch = 914400 EMU = 7200 HWP units → divide EMU by 127
    // 확장 목록에도 이름이 같은 a:ext가 앞서 나온다. 크기가 적힌 것을 고른다.
    const extEl = Array.from(picNode.getElementsByTagName('a:ext')).find(el => el.getAttribute('cx'));
    const cx = extEl ? parseInt(extEl.getAttribute('cx') || '0', 10) : 0;
    const cy = extEl ? parseInt(extEl.getAttribute('cy') || '0', 10) : 0;
    let widthHwp  = Math.round(cx / 127);
    let heightHwp = Math.round(cy / 127);

    // WebP → PNG 변환 (HWPX는 PNG/JPEG/GIF/BMP와 EMF/WMF만 지원)
    let finalExt = vector?.ext || ext, finalMime = vector?.mimeType || mimeType;
    if (!vector && ext === 'webp') {
        try {
            const conv = await convertWebpToPng(imgData);
            imgData = conv.bytes;
            finalExt = 'png'; finalMime = 'image/png';
            if (!widthHwp || !heightHwp) {
                const sz = imageSizeHwp({ width: conv.width, height: conv.height });
                widthHwp = sz.widthHwp; heightHwp = sz.heightHwp;
            }
        } catch (_) { return altText ? { type: 'para', text: `[이미지: ${altText}]` } : null; }
    }
    // 슬라이드 도형 크기(a:ext)가 없거나 0이면 픽셀 크기로 보정
    if (!widthHwp || !heightHwp) {
        try {
            const meta = sniffImage(imgData, finalMime);
            const sz = imageSizeHwp(meta);
            widthHwp = sz.widthHwp; heightHwp = sz.heightHwp;
        } catch (_) {}
    }

    counterRef.n = (counterRef.n || 0) + 1;
    return {
        type: 'image',
        binName: `${counterRef.format || 'pptx'}-img${counterRef.n}.${finalExt}`,
        mimeType: finalMime,
        data: imgData,
        widthHwp: widthHwp || 40000,
        heightHwp: heightHwp || 30000,
        alt: altText,
        sourceFormat: counterRef.format || 'pptx',
    };
}

/**
 * 슬라이드 XML(ppt/slides/slideN.xml)을 p:spTree 자식 순서대로 순회해
 * 텍스트(kind: title/para/listItem)·표(kind: table)·이미지(kind: image) 항목을 만든다.
 * @returns {Promise<Array<object>>}
 */
async function parsePptxSlideItems(xmlText, zip, slidePath, imageCounterRef) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) return [];
    const spTree = doc.getElementsByTagName('p:spTree')[0];
    if (!spTree) return [];

    // 슬라이드별 관계 파일 — p:pic의 r:embed를 실제 media 경로로 바꾸는 데 필요
    const slideDir = slidePath.replace(/\/[^/]+$/, '');
    const relsMap = {};
    const relsFile = zip.file(`${slideDir}/_rels/${slidePath.split('/').pop()}.rels`);
    if (relsFile) {
        try {
            const relsXml = await relsFile.async('string');
            const relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
            for (const rel of relsDoc.getElementsByTagName('Relationship')) {
                const id = rel.getAttribute('Id') || '';
                if (id) relsMap[id] = rel.getAttribute('Target') || '';
            }
        } catch (_) {}
    }

    relsMap.inherited = await readPptxInheritedStyles(zip, slideDir, relsMap, imageCounterRef);
    if (imageCounterRef.tableStyles === undefined) {
        const stylesFile = zip.file('ppt/tableStyles.xml');
        imageCounterRef.tableStyles = stylesFile ? new DOMParser().parseFromString(await stylesFile.async('string'), 'application/xml') : null;
    }
    relsMap.style = { links: { ...relsMap }, palette: pptxPalette(doc, relsMap.inherited), tableStyles: imageCounterRef.tableStyles };
    const items = [];
    await collectPptxSpTreeItems(spTree, zip, relsMap, slideDir, imageCounterRef, items);
    return items;
}

/** 슬라이드가 쓰는 레이아웃과 마스터. 본문 상자의 글머리표는 슬라이드가 아니라 여기에 적혀 있다. */
async function readPptxInheritedStyles(zip, slideDir, relsMap, cache) {
    const layoutPath = resolvePptxRelPath(slideDir, Object.values(relsMap).find(target => /slideLayouts\/[^/]+\.xml$/.test(target)));
    if (!layoutPath) return [];
    cache.layouts ||= new Map();
    if (!cache.layouts.has(layoutPath)) {
        const read = async part => {
            const file = part && zip.file(part);
            return file ? new DOMParser().parseFromString(await file.async('string'), 'application/xml') : null;
        };
        const load = async () => {
            const dir = layoutPath.replace(/\/[^/]+$/, '');
            const rels = await read(`${dir}/_rels/${layoutPath.split('/').pop()}.rels`);
            const master = rels && Array.from(rels.getElementsByTagName('Relationship')).find(rel => (rel.getAttribute('Type') || '').endsWith('/slideMaster'));
            const masterPath = master && resolvePptxRelPath(dir, master.getAttribute('Target'));
            const docs = [await read(layoutPath), await read(masterPath)].filter(Boolean);
            const masterDir = (masterPath || '').replace(/\/[^/]+$/, '');
            const masterRels = masterPath && await read(`${masterDir}/_rels/${masterPath.split('/').pop()}.rels`);
            const theme = masterRels && Array.from(masterRels.getElementsByTagName('Relationship')).find(rel => (rel.getAttribute('Type') || '').endsWith('/theme'));
            docs.colors = await readThemeColors(zip, theme && resolvePptxRelPath(masterDir, theme.getAttribute('Target')));
            return docs;
        };
        cache.layouts.set(layoutPath, await load().catch(() => []));
    }
    return cache.layouts.get(layoutPath);
}

/** 문단에 직접 적은 글머리표가 없을 때 물려받는 글머리표: 'char' | 'num' | '' */
function inheritedPptxBullet(shape, ph, level, inherited) {
    const tag = `a:lvl${level + 1}pPr`;
    const phType = ph?.getAttribute('type') || 'body';
    const sameHolder = doc => Array.from(doc.getElementsByTagName('p:sp')).find(sp => {
        const other = sp.getElementsByTagName('p:ph')[0];
        if (!other) return false;
        const idx = ph.getAttribute('idx');
        return idx && other.getAttribute('idx') ? other.getAttribute('idx') === idx : (other.getAttribute('type') || 'body') === phType;
    });
    const sources = [shape.getElementsByTagName('a:lstStyle')[0]];
    if (ph && ['body', 'obj'].includes(phType)) {
        for (const doc of inherited) {
            sources.push(sameHolder(doc)?.getElementsByTagName('a:lstStyle')[0], doc.getElementsByTagName('p:bodyStyle')[0]);
        }
    }
    for (const source of sources) {
        const style = source?.getElementsByTagName(tag)[0];
        if (!style) continue;
        if (style.getElementsByTagName('a:buNone')[0]) return '';
        if (style.getElementsByTagName('a:buAutoNum')[0]) return 'num';
        if (style.getElementsByTagName('a:buChar')[0] || style.getElementsByTagName('a:buBlip')[0]) return 'char';
    }
    return '';
}

/**
 * p:spTree(또는 그 안의 p:grpSp) 직계 자식을 순회해 items에 push한다.
 * p:grpSp(그룹 도형)는 여러 도형을 하나로 묶은 컨테이너라 자식 도형이 spTree의
 * 직계가 아니게 되므로, 그룹을 만나면 재귀로 내부까지 펼쳐서 콘텐츠 누락을 막는다.
 */
async function collectPptxSpTreeItems(container, zip, relsMap, slideDir, imageCounterRef, items) {
    for (const child of Array.from(container.childNodes)) {
        if (child.nodeType !== 1) continue;
        const local = child.localName;

        if (local === 'sp') {
            const nvPr = child.getElementsByTagName('p:nvSpPr')[0];
            const ph = nvPr ? nvPr.getElementsByTagName('p:ph')[0] : null;
            const phType = ph ? (ph.getAttribute('type') || '') : '';
            const isTitle = phType === 'title' || phType === 'ctrTitle';
            const txBody = child.getElementsByTagName('p:txBody')[0];
            if (!txBody) continue;
            for (const p of Array.from(txBody.getElementsByTagName('a:p'))) {
                const { text, runs, formatted } = pptxRuns(p, relsMap.style);
                if (!text.trim()) continue;
                const pPr = p.getElementsByTagName('a:pPr')[0];
                const lvl = pPr ? parseInt(pPr.getAttribute('lvl') || '0', 10) || 0 : 0;
                const hasBuNone = !!(pPr && pPr.getElementsByTagName('a:buNone')[0]);
                const hasBuAutoNum = !!(pPr && pPr.getElementsByTagName('a:buAutoNum')[0]);
                const hasBuChar = !!(pPr && pPr.getElementsByTagName('a:buChar')[0]);
                const inherited = isTitle || hasBuNone || hasBuAutoNum || hasBuChar ? '' : inheritedPptxBullet(child, ph, lvl, relsMap.inherited);
                const bullet = !isTitle && !hasBuNone && (hasBuAutoNum || hasBuChar || inherited);
                // 제목은 제목 서식이 따로 있다. 글만 옮기고, 모양을 맞추려고 나눈 줄은 잇는다.
                if (isTitle) items.push({ kind: 'title', text: text.replace(/[ \t]*\n[ \t]*/g, ' '), ...headingScript(runs.map(run => ({ ...run, text: run.text.replace(/[ \t]*\n[ \t]*/g, ' ') }))) });
                else if (bullet) items.push({ kind: 'listItem', text, runs, level: Math.max(0, Math.min(lvl, 2)), ordered: hasBuAutoNum || inherited === 'num' });
                else items.push({ kind: 'para', text, ...(formatted ? { runs } : {}) });
            }
        } else if (local === 'graphicFrame') {
            const tbl = child.getElementsByTagName('a:tbl')[0];
            if (tbl) {
                const table = extractPptxTable(tbl, relsMap.style);
                if (table) items.push({ kind: 'table', table });
                continue;
            }
            const blocks = await extractOfficeObject(child, zip, rId => relsMap[rId] && resolvePptxRelPath(slideDir, relsMap[rId]), relsMap.inherited.colors);
            // 끼워 넣은 엑셀·워드 개체는 미리 보기 그림을 함께 저장한다.
            const preview = !blocks && Array.from(child.getElementsByTagName('p:pic')).pop();
            const image = preview && await extractPptxImage(preview, relsMap, zip, slideDir, imageCounterRef);
            if (blocks) {
                imageCounterRef.converted = (imageCounterRef.converted || 0) + 1;
                items.push(...blocks.map(block => ({ kind: 'block', block })));
            } else if (image?.type === 'image') {
                items.push({ kind: 'image', image });
            } else {
                imageCounterRef.lostObjects = (imageCounterRef.lostObjects || 0) + 1;
            }
        } else if (local === 'pic') {
            const result = await extractPptxImage(child, relsMap, zip, slideDir, imageCounterRef);
            if (result?.type !== 'image') imageCounterRef.lost = (imageCounterRef.lost || 0) + 1;
            if (result?.type === 'image') items.push({ kind: 'image', image: result });
            else if (result?.type === 'para') items.push({ kind: 'para', text: result.text });
        } else if (local === 'grpSp') {
            await collectPptxSpTreeItems(child, zip, relsMap, slideDir, imageCounterRef, items);
        } else if (local === 'AlternateContent') {
            // 새 기능으로 만든 도형은 Choice에, 옛 프로그램용 대체 그림은 Fallback에 있다. 둘 다 옮기면 두 번 나온다.
            const branch = name => Array.from(child.childNodes).find(node => node.localName === name);
            const before = [items.length, imageCounterRef.lostObjects, imageCounterRef.lost];
            if (branch('Choice')) await collectPptxSpTreeItems(branch('Choice'), zip, relsMap, slideDir, imageCounterRef, items);
            if (items.length === before[0] && branch('Fallback')) {
                const missed = [imageCounterRef.lostObjects, imageCounterRef.lost];
                [, imageCounterRef.lostObjects, imageCounterRef.lost] = before;
                await collectPptxSpTreeItems(branch('Fallback'), zip, relsMap, slideDir, imageCounterRef, items);
                if (items.length === before[0]) [imageCounterRef.lostObjects, imageCounterRef.lost] = missed;
            }
        }
    }
}

/**
 * 슬라이드별 발표자 노트 텍스트 추출.
 *   ppt/slides/_rels/slideN.xml.rels에서 notesSlide 관계를 찾아 대상 파일을 열고,
 *   a:t 텍스트를 모두 이어붙인다(슬라이드 축소 이미지 placeholder에는 텍스트가 없어
 *   실질적으로 노트 본문만 걸린다).
 */
async function extractPptxNotesText(zip, slidePath) {
    const slideDir = slidePath.replace(/\/[^/]+$/, '');
    const relsFile = zip.file(`${slideDir}/_rels/${slidePath.split('/').pop()}.rels`);
    if (!relsFile) return '';
    let notesTarget = '';
    try {
        const relsXml = await relsFile.async('string');
        const relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
        for (const rel of relsDoc.getElementsByTagName('Relationship')) {
            if ((rel.getAttribute('Type') || '').endsWith('/notesSlide')) {
                notesTarget = rel.getAttribute('Target') || '';
                break;
            }
        }
    } catch (_) { return ''; }
    if (!notesTarget) return '';

    // Target은 slideDir 기준 상대경로(예: "../notesSlides/notesSlide1.xml") — 세그먼트 단위로 정규화
    const parts = slideDir.split('/').concat(notesTarget.split('/'));
    const resolved = [];
    for (const seg of parts) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') resolved.pop();
        else resolved.push(seg);
    }
    const notesFile = zip.file(resolved.join('/'));
    if (!notesFile) return '';
    try {
        const notesXml = await notesFile.async('string');
        const notesDoc = new DOMParser().parseFromString(notesXml, 'application/xml');
        return sanitize(Array.from(notesDoc.getElementsByTagName('a:t')).map(t => t.textContent || '').join('').trim());
    } catch (_) { return ''; }
}

async function parsePptx(arrayBuffer, docType = 'plain') {
    if (typeof JSZip === 'undefined') {
        throw new Error('JSZip 미로드: PPTX 처리 불가');
    }

    let zip;
    try {
        zip = await JSZip.loadAsync(arrayBuffer);
    } catch (e) {
        throw new Error('PPTX ZIP 열기 실패: ' + e.message);
    }

    // [보안] Zip Bomb 방지: 압축 해제 예상 크기 합산 (DOCX와 동일 기준)
    let totalUncompressed = 0;
    zip.forEach((_, entry) => {
        totalUncompressed += entry._data ? (entry._data.uncompressedSize || 0) : 0;
    });
    if (totalUncompressed > 50 * 1024 * 1024) {
        throw new Error('PPTX 압축 해제 크기 초과 (50MB): 처리 거부');
    }

    const presFile = zip.file('ppt/presentation.xml');
    if (!presFile) {
        throw new Error('ppt/presentation.xml 없음: 유효한 PPTX 파일이 아닙니다.');
    }

    // 슬라이드 순서: p:sldIdLst의 r:id → presentation.xml.rels → 실제 슬라이드 경로
    let slidePaths = [];
    try {
        const presXml = await presFile.async('string');
        const presDoc = new DOMParser().parseFromString(presXml, 'application/xml');
        const relsMap = {};
        const relsFile = zip.file('ppt/_rels/presentation.xml.rels');
        if (relsFile) {
            const relsXml = await relsFile.async('string');
            const relsDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
            for (const rel of relsDoc.getElementsByTagName('Relationship')) {
                const id = rel.getAttribute('Id') || '';
                if (id) relsMap[id] = rel.getAttribute('Target') || '';
            }
        }
        for (const sldId of Array.from(presDoc.getElementsByTagName('p:sldId'))) {
            const rid = sldId.getAttributeNS(DOCX_NS_R, 'id') || sldId.getAttribute('r:id') || '';
            const target = rid && relsMap[rid];
            if (target) slidePaths.push('ppt/' + target.replace(/^\.?\/?/, ''));
        }
    } catch (_) {}

    // presentation.xml에서 순서를 못 얻으면 파일명 숫자 정렬로 폴백
    if (!slidePaths.length) {
        slidePaths = Object.keys(zip.files)
            .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
            .sort((a, b) => {
                const na = parseInt((/slide(\d+)\.xml$/.exec(a) || [])[1] || '0', 10);
                const nb = parseInt((/slide(\d+)\.xml$/.exec(b) || [])[1] || '0', 10);
                return na - nb;
            });
    }
    if (!slidePaths.length) {
        throw new Error('슬라이드를 찾을 수 없습니다: 유효한 PPTX 파일이 아닙니다.');
    }

    const ir = emptyIR('', docType);
    const imageCounterRef = { n: 0 };
    let slideNum = 0;
    for (const path of slidePaths) {
        slideNum++;
        const slideFile = zip.file(path);
        if (!slideFile) continue;
        let xmlText;
        try {
            xmlText = await slideFile.async('string');
        } catch (_) { continue; }
        const items = await parsePptxSlideItems(xmlText, zip, path, imageCounterRef);
        const notesText = await extractPptxNotesText(zip, path);
        if (!items.length && !notesText) continue;

        ir.blocks.push({ type: 'heading', level: 2, text: `슬라이드 ${slideNum}` });
        let listBuf = [];
        const flushList = () => {
            if (listBuf.length) {
                ir.blocks.push({ type: 'list', items: listBuf });
                listBuf = [];
            }
        };
        for (const item of items) {
            if (item.kind === 'title') {
                flushList();
                ir.blocks.push({ type: 'heading', level: 3, text: item.text, ...(item.runs ? { runs: item.runs } : {}) });
            } else if (item.kind === 'listItem') {
                listBuf.push({
                    text: item.text,
                    runs: item.runs,
                    level: item.level,
                    ordered: item.ordered,
                    marker: null,
                    task: false, checked: false, codeBlocks: [],
                });
            } else if (item.kind === 'table') {
                flushList();
                ir.blocks.push(item.table);
            } else if (item.kind === 'image') {
                flushList();
                ir.blocks.push(item.image);
            } else if (item.kind === 'block') {
                flushList();
                ir.blocks.push(item.block);
            } else {
                flushList();
                ir.blocks.push({ type: 'para', text: item.text, ...(item.runs ? { runs: item.runs } : {}) });
            }
        }
        flushList();

        if (notesText) ir.blocks.push({ type: 'para', text: `[발표자 노트] ${notesText}` });
    }
    addNotice(ir, 'IMAGE_NOT_EMBEDDED', IMAGE_LOST_MESSAGE, imageCounterRef.lost || 0);
    addNotice(ir, 'PPTX_OBJECT_FLATTENED', '차트는 한글 차트와 값 표로, 스마트아트는 글 목록으로 옮겼습니다. 차트의 글꼴과 간격은 조금 다를 수 있습니다. 필요 없는 쪽은 한글에서 지우세요.', imageCounterRef.converted || 0);
    addNotice(ir, 'PPTX_OBJECT_SKIPPED', '옮기지 못한 차트나 끼워 넣은 개체가 있습니다. 파워포인트에서 그림으로 바꿔 넣은 뒤 다시 변환해 주세요.', imageCounterRef.lostObjects || 0);

    return ir;
}

// ─────────────────────────────────────────────────────────────────────────
// [7] HWP 파서
//     HWP 포맷에는 두 가지 종류가 있음:
//       HWP5 : 바이너리 OLE2 컴파운드 도큐먼트 (D0 CF 11 E0 마법 바이트)
//       HWPX : ZIP + XML 기반 (HWP 포맷의 새로운 버전, PK 헤더)
//     HWPX(ZIP) 형식이면 text XML에서 텍스트 추출 시도
//     HWP5 바이너리는 클라이언트에서 완전 파싱 불가 → 안내 메시지 반환
// ─────────────────────────────────────────────────────────────────────────

/**
 * HWPX <hp:tbl> 요소 → IR table 블록 변환
 * <hp:tr> → <hp:tc> → <hp:subList> → <hp:p> → <hp:t> 구조 탐색
 */
function extractHwpxTable(tblEl, NS_HP) {
    const trEls = tblEl.getElementsByTagNameNS(NS_HP, 'tr');
    if (!trEls.length) return null;

    const rows = Array.from(trEls).map(tr => {
        const tcEls = tr.getElementsByTagNameNS(NS_HP, 'tc');
        return Array.from(tcEls).map(tc => {
            const tEls = tc.getElementsByTagNameNS(NS_HP, 't');
            return sanitize(Array.from(tEls).map(e => e.textContent).join('').trim());
        });
    });

    if (!rows.length) return null;
    // 첫 행 셀에 header="1" 속성이 있으면 헤더 행으로 분리
    const firstTr = trEls[0];
    const firstTc = firstTr.getElementsByTagNameNS(NS_HP, 'tc')[0];
    const isHeader = firstTc && (firstTc.getAttribute('header') === '1');
    if (isHeader && rows.length > 1) {
        return { type: 'table', header: rows[0], rows: rows.slice(1) };
    }
    return { type: 'table', header: null, rows };
}

/**
 * ArrayBuffer의 첫 바이트들을 비교해 파일 시그니처(매직 바이트) 확인
 * OLE2 컴파운드 도큐먼트(HWP5): D0 CF 11 E0 A1 B1 1A E1
 * ZIP 기반(HWPX/HWP 신형):      50 4B 03 04 (PK header)
 */
function detectHwpFormat(buffer) {
    const bytes = new Uint8Array(buffer, 0, 8);
    // OLE2 마법 바이트 (HWP5 바이너리)
    if (bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0) {
        return 'ole2';
    }
    // ZIP PK 헤더 (HWPX 또는 구버전 HWP의 ZIP 래퍼)
    if (bytes[0] === 0x50 && bytes[1] === 0x4B) {
        return 'zip';
    }
    return 'unknown';
}

// @rhwp/core — Rust+WASM HWP5/HWPX 파서(MIT). 0.8.4 JS/WASM을 vendor에 고정해
// 같은 서비스 도메인에서 제공한다. HWP5 입력 처리에만 동적 import한다.
const RHWP_CORE_URL = new URL('./vendor/rhwp-core-0.8.4/rhwp.js', import.meta.url).href;

/**
 * HWPX 바이트 → 원본 보존 IR. HWP5도 엔진이 HWPX로 바꿔 준 뒤 이 길을 쓴다.
 * 표·병합·그림·번호·머리말·각주·구역을 옮기고, 읽을 내용이 없으면 null을 돌려준다.
 */
async function hwpxBytesToSourceIr(bytes, docType) {
    const { hwpxToIr, coalesceBlocks } = await import('./core/hwpx-to-ir.js');
    const { ir, notices, ownDocument } = await hwpxToIr(bytes, { embedAssets: true });
    const names = { n: 0, lost: 0 };
    const finish = blocks => coalesceBlocks(blocks).flatMap(block => {
        if (block.type === 'table') {
            for (const cell of [block.header || [], ...block.rows].flat()) if (cell.blocks) cell.blocks = finish(cell.blocks);
        } else if (block.type === 'quote' && !block.blocks) {
            return [{ type: 'quote', blocks: [{ type: 'para', text: block.text, runs: block.runs }] }];
        } else if (block.type === 'image') {
            try {
                const meta = sniffImage(block.data);
                const size = block.widthHwp > 0 && block.heightHwp > 0 ? {} : imageSizeHwp(meta);
                return [{ ...block, ...size, binName: `hwp-img${++names.n}.${meta.ext}`, mimeType: meta.mimeType, title: '', sourceFormat: 'hwp' }];
            } catch (_) {
                names.lost++;
                return [];
            }
        }
        return [block];
    });
    const out = { ...ir, title: ownDocument ? ir.title : '', doc_type: docType, blocks: finish(ir.blocks) };
    if (!out.blocks.some(block => !['blank', 'section'].includes(block.type))) return null;
    for (const notice of notices) addNotice(out, notice.code, notice.message, notice.count);
    addNotice(out, 'IMAGE_NOT_EMBEDDED', IMAGE_LOST_MESSAGE, names.lost);
    return out;
}

/** IR에 담긴 글자 수(빈칸 제외). 구조로 읽은 결과가 글을 빠뜨렸는지 견줄 때 쓴다. */
function irTextLength(blocks) {
    return (blocks || []).reduce((sum, block) => sum + (block.type === 'list'
        ? irTextLength(block.items)
        : block.type === 'table' ? irTextLength([block.header || [], ...block.rows].flat())
            : block.type === 'quote' ? irTextLength(block.blocks)
                : String(block.text || '').replace(/\s+/g, '').length), 0);
}

/**
 * HWP5(OLE2) 바이너리를 읽는다. @rhwp/core가 원본 레코드를 HWPX로 바꾸면 그 구조를 IR로 옮긴다.
 * 바꾸지 못했거나 본문 글이 줄었으면 예전처럼 글만 문단 단위로 읽고 그 사실을 알린다.
 */
async function parseHwp5WithRhwp(buffer, ir, docType) {
    // CFBF(OLE2) 헤더 섹터는 항상 512바이트 — 이보다 작으면 유효한 구조가 될 수 없으므로
    // WASM 엔진을 내려받기 전에 즉시 거부한다(손상 파일에서 불필요한 네트워크 요청 방지).
    if (buffer.byteLength < 512) {
        throw new Error('HWP5 바이너리 구조가 아닙니다(파일이 손상되었을 수 있습니다). 한컴오피스에서 HWPX로 다시 저장해 주세요.');
    }
    let HwpDocument;
    try {
        // URL은 사용자 입력이 아닌 위의 버전 고정 상수다. HWP5 요청 때만 WASM을 지연 로드한다.
        // eslint-disable-next-line no-unsanitized/method
        const rhwp = await import(/* webpackIgnore: true */ RHWP_CORE_URL);
        await rhwp.default();
        HwpDocument = rhwp.HwpDocument;
    } catch (err) {
        throw new Error('HWP5 읽기 엔진을 불러오지 못했습니다(처음 한 번은 인터넷 연결이 필요합니다. 연결 후 다시 시도하거나, 한컴오피스에서 HWPX로 다시 저장해 주세요).');
    }

    let doc;
    try {
        doc = new HwpDocument(new Uint8Array(buffer));
    } catch (err) {
        throw new Error('HWP5 바이너리를 열지 못했습니다(암호 보호 또는 손상된 파일일 수 있습니다). 한컴오피스에서 HWPX로 다시 저장해 주세요.');
    }

    try {
        const sectionCount = doc.getSectionCount();
        for (let s = 0; s < sectionCount; s++) {
            const paraCount = doc.getParagraphCount(s);
            for (let p = 0; p < paraCount; p++) {
                const len = doc.getParagraphLength(s, p);
                const text = sanitize((len > 0 ? doc.getTextRange(s, p, 0, len) : '').trim());
                if (!text) { ir.blocks.push({ type: 'blank' }); continue; }
                ir.blocks.push({ type: 'para', text });
            }
        }
        try {
            const source = await hwpxBytesToSourceIr(doc.exportHwpx(), docType);
            if (source && irTextLength(source.blocks) >= irTextLength(ir.blocks)) return source;
        } catch (err) {
            console.warn('[HWP] 구조를 읽지 못해 글만 옮깁니다.', err);
        }
        addNotice(ir, 'HWP_TEXT_ONLY', '이 문서는 표·그림을 읽지 못해 본문 글만 옮겼습니다. 한글에서 HWPX로 저장하면 원본 그대로 쓸 수 있습니다.');
    } finally {
        doc.free();
    }

    if (!ir.blocks.some(b => b.type !== 'blank')) {
        throw new Error('HWP5 문서에서 추출할 본문 텍스트를 찾지 못했습니다.');
    }
    return ir;
}

/**
 * HWP/HWPX 파서
 *   ZIP 형식(HWPX)이면 구조를 그대로 읽고, 규격에서 벗어난 파일이면 XML 섹션의 글과 표만 읽는다.
 *   OLE2(HWP5)이면 @rhwp/core(WASM)로 HWPX를 만든 뒤 같은 방법으로 읽는다.
 */
async function parseHwp(buffer, docType = 'plain') {
    const ir = emptyIR('HWP 문서', docType);
    const fmt = detectHwpFormat(buffer);

    if (fmt === 'ole2') {
        return await parseHwp5WithRhwp(buffer, ir, docType);
    }

    if (fmt === 'zip') {
        // ZIP 기반 HWP/HWPX — 내부 XML에서 텍스트 추출 시도
        if (typeof JSZip === 'undefined') {
            throw new Error('JSZip 라이브러리가 로드되지 않아 HWP/HWPX 파싱 불가');
        }
        try {
            const zip = await JSZip.loadAsync(buffer);

            let totalUncompressed = 0;
            zip.forEach((_, entry) => {
                totalUncompressed += entry._data ? (entry._data.uncompressedSize || 0) : 0;
            });
            if (totalUncompressed > 50 * 1024 * 1024) {
                throw new Error('압축 해제 크기 초과 (50MB): 처리 거부');
            }

            try {
                const source = await hwpxBytesToSourceIr(buffer, docType);
                if (source) return source;
            } catch (err) {
                console.warn('[HWPX] 구조를 읽지 못해 글과 표만 옮깁니다.', err);
            }

            // HWPX 섹션 파일 패턴 (Contents/section0.xml 등)
            const sectionPatterns = [
                /^Contents\/section\d+\.xml$/i,
                /^BodyText\/Section\d+$/i,
                /^Section\d+\.xml$/i,
            ];

            // HWPX 정식 네임스페이스 (2011 버전 — 2012가 아님)
            const NS_HS = 'http://www.hancom.co.kr/hwpml/2011/section';
            const NS_HP = 'http://www.hancom.co.kr/hwpml/2011/paragraph';

            const entries = Object.keys(zip.files).sort();
            for (const path of entries) {
                if (!sectionPatterns.some(re => re.test(path))) continue;

                const xmlText = await zip.files[path].async('string');
                const xmlDoc  = new DOMParser().parseFromString(xmlText, 'application/xml');
                const secEl   = xmlDoc.getElementsByTagNameNS(NS_HS, 'sec')[0]
                              || xmlDoc.documentElement;

                // 섹션 직계 <hp:p> 순회 (표 안의 셀 단락은 제외)
                for (const child of secEl.childNodes) {
                    const ln = (child.localName || '').toLowerCase();

                    if (ln === 'p') {
                        // 이 단락이 표를 포함하는지 확인
                        const tblEl = child.getElementsByTagNameNS(NS_HP, 'tbl')[0];
                        if (tblEl) {
                            const tblBlock = extractHwpxTable(tblEl, NS_HP);
                            if (tblBlock) ir.blocks.push(tblBlock);
                            continue;
                        }
                        // 일반 텍스트 단락 — <hp:t> 텍스트 합산
                        const tEls = child.getElementsByTagNameNS(NS_HP, 't');
                        const text = sanitize(Array.from(tEls).map(e => e.textContent).join('').trim());
                        if (!text) { ir.blocks.push({ type: 'blank' }); continue; }
                        // paraPrIDRef로 제목 레벨 추정 (우리 스키마: 1=H1, 2=H2, 3=H3, 4=H4)
                        const pprId = parseInt(child.getAttribute('paraPrIDRef') || '0', 10);
                        if (pprId >= 1 && pprId <= 4) {
                            if (!ir.title) {
                                ir.title = text;  // 첫 제목 → 문서 제목
                            } else {
                                ir.blocks.push({ type: 'heading', level: pprId, text });
                            }
                        } else {
                            ir.blocks.push({ type: 'para', text });
                        }

                    } else if (ln === 'secpr') {
                        // 섹션 설정 — 건너뜀
                    }
                }
            }

            // 텍스트가 전혀 없으면 네임스페이스 폴백 (서드파티 HWPX 대응)
            if (!ir.blocks.length && !ir.title) {
                for (const path of entries) {
                    if (!sectionPatterns.some(re => re.test(path))) continue;
                    const xmlText = await zip.files[path].async('string');
                    const xmlDoc  = new DOMParser().parseFromString(xmlText, 'application/xml');
                    const allT    = xmlDoc.querySelectorAll('t');
                    const text    = sanitize(Array.from(allT).map(e => e.textContent).join('\n').trim());
                    if (text) { ir.blocks.push({ type: 'para', text }); break; }
                }
            }

            if (!ir.blocks.length && !ir.title) {
                throw new Error('HWPX에서 변환 가능한 본문 텍스트를 추출하지 못했습니다.');
            }
        } catch (err) {
            throw new Error(`HWP/HWPX 파싱 오류: ${err.message}`);
        }
        return ir;
    }

    // 알 수 없는 형식
    throw new Error('알 수 없는 HWP 파일 구조입니다. HWP 또는 HWPX 파일이 맞는지 확인해 주세요.');
}

function sanitizeIrCell(cell) {
    if (cell && typeof cell === 'object' && !Array.isArray(cell)) {
        return {
            ...cell,
            text: sanitize(cell.text ?? ''),
            runs: Array.isArray(cell.runs)
                ? cell.runs.map(run => ({ ...run, text: sanitize(run?.text ?? '') }))
                : undefined,
        };
    }
    return sanitize(cell ?? '');
}

function sanitizeIrBlock(block) {
    if (!block || typeof block !== 'object') return { type: 'para', text: sanitize(block ?? '') };
    const clean = { ...block };
    if ('text' in clean) clean.text = sanitize(clean.text ?? '');
    if (Array.isArray(clean.runs)) clean.runs = clean.runs.map(run => ({ ...run, text: sanitize(run?.text ?? '') }));
    if (Array.isArray(clean.items)) {
        clean.items = clean.items.map(item => item && typeof item === 'object'
            ? {
                ...item,
                text: sanitize(item.text ?? ''),
                runs: Array.isArray(item.runs)
                    ? item.runs.map(run => ({ ...run, text: sanitize(run?.text ?? '') }))
                    : undefined,
                codeBlocks: (item.codeBlocks || []).map(sanitizeIrBlock),
            }
            : sanitize(item ?? ''));
    }
    if (Array.isArray(clean.header)) clean.header = clean.header.map(sanitizeIrCell);
    if (Array.isArray(clean.rows)) clean.rows = clean.rows.map(row => Array.isArray(row) ? row.map(sanitizeIrCell) : []);
    if (Array.isArray(clean.blocks)) clean.blocks = clean.blocks.map(sanitizeIrBlock);
    return clean;
}

const MARKDOWN_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const MARKDOWN_IMAGE_TOTAL_MAX_BYTES = 20 * 1024 * 1024;

function decodeBase64Bytes(base64) {
    const binary = atob(base64.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function decodePercentBytes(value) {
    const source = String(value || '');
    const out = [];
    for (let i = 0; i < source.length; i++) {
        if (source[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(source.slice(i + 1, i + 3))) {
            out.push(parseInt(source.slice(i + 1, i + 3), 16));
            i += 2;
        } else {
            const encoded = new TextEncoder().encode(source[i]);
            out.push(...encoded);
        }
    }
    return new Uint8Array(out);
}

function decodeDataImageUrl(src) {
    const match = /^data:(image\/[a-z0-9.+-]+)(;base64)?,(.*)$/is.exec(String(src || ''));
    if (!match) throw new Error('지원하는 이미지 data URL이 아닙니다.');
    const mimeType = match[1].toLowerCase();
    let bytes;
    try {
        bytes = match[2]
            ? decodeBase64Bytes(match[3])
            : decodePercentBytes(match[3]);
    } catch (_) {
        throw new Error('이미지 data URL을 해석하지 못했습니다.');
    }
    return { bytes, mimeType };
}

const METAFILE_EXT = /^(emf|wmf|emz|wmz)$/i;
const METAFILE_MAX_BYTES = 16 * 1024 * 1024;
const METAFILE_TOTAL_MAX_BYTES = 50 * 1024 * 1024;

/**
 * 오피스가 gzip으로 줄여 둔 EMF·WMF(.emz·.wmz)를 푼다. 그림 하나와 문서 전체에 한도를 둔다.
 * 압축이 아니거나 풀지 못하면 받은 그대로 돌려주고, 뒤의 형식 검사가 거절한다.
 * @param {{unpacked?:number}} ref 문서 하나에서 함께 쓰는 기록. 지금까지 푼 크기를 센다
 */
async function unpackMetafile(bytes, ref) {
    if (bytes?.[0] !== 0x1F || bytes[1] !== 0x8B || typeof DecompressionStream === 'undefined') return bytes;
    try {
        const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
        const chunks = [];
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            ref.unpacked = (ref.unpacked || 0) + value.byteLength;
            if (size > METAFILE_MAX_BYTES || ref.unpacked > METAFILE_TOTAL_MAX_BYTES) {
                await reader.cancel();
                return bytes;
            }
            chunks.push(value);
        }
        const out = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
        return out;
    } catch (_) { return bytes; }
}

export { sniffImage, sniffMetafile, sniffRasterImage };

// odt.js가 함께 쓰는 것
export {
    convertWebpToPng, docxBlockText, docxNumberText, emptyIR, groupDocxListItems, IMAGE_LOST_MESSAGE,
    isWebP, mergeSameRuns, normalizeHexColor, sanitize, stripInvisibleWhiteRuns, uiYield, unpackMetafile,
};

export function imageSizeHwp(meta) {
    const pxToHwp = 75; // 96dpi 기준: 7200 HWPUNIT / 96px
    const width = Math.max(1, Number(meta.width) || 0);
    const height = Math.max(1, Number(meta.height) || 0);
    let widthHwp = Math.round(width * pxToHwp);
    let heightHwp = Math.round(height * pxToHwp);
    const maxDefaultWidth = 40000;
    if (widthHwp > maxDefaultWidth) {
        heightHwp = Math.round(heightHwp * maxDefaultWidth / widthHwp);
        widthHwp = maxDefaultWidth;
    }
    return { widthHwp, heightHwp };
}

function markdownImageFallback(block, reason) {
    const alt = String(block.alt || '').trim();
    const src = normalizeMarkdownImageSource(block.src);
    const sourceLabel = src.startsWith('data:') ? '삽입 데이터' : src.slice(0, 240);
    const label = alt ? `[이미지: ${alt}]` : '[이미지]';
    const message = `${label} — 불러오지 못했습니다${reason ? ` (${reason})` : ''}`;
    if (/^https?:/i.test(src)) {
        return {
            type: 'para',
            runs: [
                { text: `${message} · ` },
                { text: '원본 이미지 열기', href: src, title: alt || '원본 이미지' },
            ],
        };
    }
    return {
        type: 'para',
        text: `${message}${sourceLabel ? ` · 원본: ${sourceLabel}` : ''}`,
    };
}

function normalizeMarkdownImageSource(raw) {
    let src = String(raw || '').trim();
    const nestedLink = /^\[[^\]]*\]\(\s*(https?:\/\/[\s\S]+)\s*\)$/.exec(src);
    if (nestedLink) src = nestedLink[1].trim();
    const angleUrl = /^<(https?:\/\/[\s\S]+)>$/.exec(src);
    if (angleUrl) src = angleUrl[1].trim();
    return src;
}

/** 원본에 적힌 표시 크기(px)를 비율을 지키며 따른다. 적지 않았으면 그림의 원래 크기다. */
function displayImageSize(block, meta) {
    const scales = [block.widthPx / meta.width, block.heightPx / meta.height].filter(scale => scale > 0 && Number.isFinite(scale));
    const scale = scales.length ? Math.min(...scales) : 1;
    return { width: meta.width * scale, height: meta.height * scale };
}

/** 표의 칸 가운데 블록을 가진 칸 */
const cellsWithBlocks = table => [table.header || [], ...(table.rows || [])].flat().filter(cell => Array.isArray(cell?.blocks));

async function fetchMarkdownImage(src) {
    const url = new URL(src);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('허용하지 않는 이미지 주소입니다.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
        const response = await fetch(url.href, {
            signal: controller.signal,
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentLength = Number(response.headers.get('content-length') || 0);
        if (contentLength > MARKDOWN_IMAGE_MAX_BYTES) throw new Error('이미지 용량이 8MB를 초과합니다.');
        let bytes;
        if (response.body?.getReader) {
            const reader = response.body.getReader();
            const chunks = [];
            let size = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > MARKDOWN_IMAGE_MAX_BYTES) {
                    await reader.cancel();
                    throw new Error('이미지 용량이 8MB를 초과합니다.');
                }
                chunks.push(value);
            }
            bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
        } else {
            bytes = new Uint8Array(await response.arrayBuffer());
        }
        return { bytes, mimeType: response.headers.get('content-type') || '' };
    } catch (error) {
        if (error?.name === 'AbortError') throw new Error('이미지 요청 시간이 초과되었습니다.');
        if (error instanceof TypeError && /failed to fetch/i.test(error.message || '')) {
            throw new Error('이미지 서버의 브라우저 접근 정책(CORS)으로 가져오지 못했습니다.');
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 그림 주소를 실제 그림으로 바꾼다. 실패하면 설명 글과 assetWarnings를 남긴다.
 * CLI·MCP는 allowRemote=false로 인터넷 접속을 막고 readLocal로 문서 폴더의 파일을 읽는다.
 */
export async function resolveMarkdownAssets(ir, sourceFormat = 'md', { allowRemote = true, readLocal = null } = {}) {
    let imageCounter = 1;
    let totalBytes = 0;
    const unpacked = {};
    const warnings = [];
    const tasks = [];
    const collectTasks = (blocks) => {
        for (const block of (blocks || [])) {
            if (block?.type === 'quote') collectTasks(block.blocks || []);
            else if (block?.type === 'table') cellsWithBlocks(block).forEach(cell => collectTasks(cell.blocks));
            else if (block?.type === 'image-source') tasks.push(block);
        }
    };
    collectTasks(ir.blocks || []);
    /** 전자책 안에서 이미 꺼낸 그림 */
    const inBook = block => block.data instanceof Uint8Array;
    const externalFetchCount = tasks.filter(block => /^https?:/i.test(normalizeMarkdownImageSource(block.src))).length;

    const loadOne = async (block) => {
        try {
            const src = normalizeMarkdownImageSource(block.src);
            let loaded;
            if (block.missing) throw new Error(block.missing);
            if (!src && block.sourceFormat === 'html') throw new Error('그림 주소가 없습니다.');
            if (inBook(block)) loaded = { bytes: block.data, mimeType: '' };
            else if (/^data:/i.test(src)) loaded = decodeDataImageUrl(src);
            else if (/^https?:/i.test(src)) {
                if (!allowRemote) throw new Error('인터넷 그림은 내려받지 않습니다. 파일로 저장해 문서 옆에 두세요.');
                loaded = await fetchMarkdownImage(src);
            } else if (readLocal) loaded = readLocal(src);
            else throw new Error('상대경로 이미지는 이미지 파일을 함께 선택하는 방식이 아직 필요합니다.');
            if (loaded.bytes.byteLength > MARKDOWN_IMAGE_MAX_BYTES) throw new Error('이미지 용량이 8MB를 초과합니다.');

            let imageBytes = await unpackMetafile(loaded.bytes, unpacked);
            if (imageBytes.byteLength > MARKDOWN_IMAGE_MAX_BYTES) throw new Error('이미지 용량이 8MB를 초과합니다.');
            let imageMeta;
            if (isWebP(imageBytes)) {
                if (typeof Image === 'undefined') throw new Error('WebP 그림은 명령줄에서 변환하지 못합니다. PNG로 저장해 주세요.');
                const conv = await convertWebpToPng(imageBytes);
                imageBytes = conv.bytes;
                imageMeta = { ext: 'png', mimeType: 'image/png', width: conv.width, height: conv.height };
            } else {
                imageMeta = sniffImage(imageBytes, loaded.mimeType);
            }
            return { imageBytes, imageMeta };
        } catch (error) {
            return { error };
        }
    };

    // 네트워크 대기는 겹치되 동시 요청은 4개로 제한한다. 결과 배열은 원문 순서를
    // 유지하고, 20MB 총량과 binName은 아래에서 그 순서대로 확정한다.
    const loaded = new Array(tasks.length);
    let nextTask = 0;
    const worker = async () => {
        while (nextTask < tasks.length) {
            const index = nextTask++;
            loaded[index] = await loadOne(tasks[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, worker));

    const replacements = new Map();
    const keepBreak = block => (block.breakBefore ? { breakBefore: block.breakBefore } : {});
    const placed = new Map();   // 전자책에서 여러 번 나오는 그림은 한 벌만 담는다
    tasks.forEach((block, index) => {
        const result = loaded[index];
        // 웹 문서의 1x1 그림은 방문 추적이나 간격 맞추기용이다.
        if (block.sourceFormat === 'html' && result.imageMeta?.width === 1 && result.imageMeta.height === 1) {
            replacements.set(block, null);
            return;
        }
        let reason = result?.error?.message || '';
        const same = !reason && inBook(block) ? placed.get(block.data) : null;
        if (!reason && !same && totalBytes + result.imageBytes.byteLength > MARKDOWN_IMAGE_TOTAL_MAX_BYTES) {
            reason = '문서 이미지 총용량이 20MB를 초과합니다.';
        }
        if (reason) {
            warnings.push({ assetType: 'image', source: block.src || '', reason });
            replacements.set(block, { ...markdownImageFallback(block, reason), ...keepBreak(block) });
            return;
        }
        const image = same || { binName: `image${imageCounter++}.${result.imageMeta.ext}`, mimeType: result.imageMeta.mimeType, data: result.imageBytes };
        if (!same) totalBytes += result.imageBytes.byteLength;
        if (inBook(block)) placed.set(block.data, image);
        replacements.set(block, {
            type: 'image',
            ...image,
            ...imageSizeHwp(displayImageSize(block, result.imageMeta)),
            alt: block.alt || '',
            title: block.title || '',
            ...keepBreak(block),
            sourceFormat: block.sourceFormat === 'html' ? 'html' : sourceFormat,
        });
    });
    const replaceBlocks = blocks => (blocks || []).map(block => {
        if (block?.type === 'quote') return { ...block, blocks: replaceBlocks(block.blocks || []) };
        if (block?.type === 'table') {
            for (const cell of cellsWithBlocks(block)) {
                const hasImage = cell.blocks.some(item => replacements.has(item));
                cell.blocks = replaceBlocks(cell.blocks);
                // 불러오지 못한 그림의 설명 글이 칸의 글에도 보이게 한다.
                if (hasImage) cell.text = cell.blocks.map(docxBlockText).filter(Boolean).join('\n');
            }
        }
        return replacements.has(block) ? replacements.get(block) : block;
    }).filter(Boolean);
    ir.blocks = replaceBlocks(ir.blocks || []);
    if (warnings.length) ir.assetWarnings = warnings;
    if (externalFetchCount > 0) ir.externalImageCount = externalFetchCount;
    return ir;
}

/** 텍스트 입력 디코딩: BOM 우선, 유효 UTF-8, 마지막으로 EUC-KR(CP949) */
export function decodeTextBuffer(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    let text;
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
        text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
        return text.replace(/\r\n?/g, '\n');
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
        text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
        return text.replace(/\r\n?/g, '\n');
    }
    const utf8Bytes = bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF
        ? bytes.subarray(3) : bytes;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(utf8Bytes);
    } catch (_) {
        try {
            text = new TextDecoder('euc-kr', { fatal: true }).decode(bytes);
        } catch (e) {
            throw new Error('텍스트 인코딩을 해석할 수 없습니다. UTF-8 또는 EUC-KR로 다시 저장해 주세요.');
        }
    }
    // textarea는 줄바꿈을 LF로 정규화한다. 파일 입력도 같은 기준을 써야
    // 문단·목록·표 파싱 결과가 운영체제의 CRLF/LF 차이에 좌우되지 않는다.
    return text.replace(/\r\n?/g, '\n');
}


// ─────────────────────────────────────────────────────────────────────────
// [포맷 레지스트리]
//   확장자 → 파서 정보 맵
//   [수정 시] 새 포맷 추가는 여기에 항목만 추가하면 됨
//   accept: 'text'(텍스트 읽기) | 'buffer'(ArrayBuffer 읽기)
//   async:  true = parseXxx가 async 함수
// ─────────────────────────────────────────────────────────────────────────
const PARSERS = {
    'md':       { fn: parseMd,    async: false, label: 'Markdown', accept: 'text'   },
    'markdown': { fn: parseMd,    async: false, label: 'Markdown', accept: 'text'   },
    'html':     { fn: parseHtml,  async: false, label: 'HTML',     accept: 'text'   },
    'htm':      { fn: parseHtml,  async: false, label: 'HTML',     accept: 'text'   },
    'txt':      { fn: parseTxt,   async: false, label: 'TXT',      accept: 'text'   },
    'text':     { fn: parseTxt,   async: false, label: 'TXT',      accept: 'text'   },
    'csv':      { fn: parseCsv,   async: false, label: 'CSV',      accept: 'text'   },
    'xlsx':     { fn: parseXlsx,  async: true,  label: 'XLSX',     accept: 'buffer', maxMb: 20 },
    'xls':      { fn: parseXlsx,  async: true,  label: 'XLS',      accept: 'buffer', maxMb: 20 },
    'json':     { fn: parseJson,  async: false, label: 'JSON',     accept: 'text'   },
    'ipynb':    { fn: parseIpynb, async: false, label: 'IPYNB',    accept: 'text'   },
    'docx':     { fn: parseDocx,  async: true,  label: 'DOCX',     accept: 'buffer' },
    'pptx':     { fn: parsePptx,  async: true,  label: 'PPTX',     accept: 'buffer' },
    'odt':      { fn: parseOdtLazy, async: true, label: 'ODT',     accept: 'buffer' },
    'rtf':      { fn: parseRtfLazy, async: true, label: 'RTF',     accept: 'buffer' },
    'hwp':      { fn: parseHwp,   async: true,  label: 'HWP',      accept: 'buffer' },
    'hwpx':     { fn: parseHwp,   async: true,  label: 'HWPX',     accept: 'buffer' },
    'epub':     { fn: parseEpubLazy, async: true, label: 'EPUB',   accept: 'buffer' },
    // PDF는 레이아웃 형식이라 구조를 좌표에서 추론한다. 엔진(pdf.js)이 크므로
    // PDF 입력이 실제로 들어왔을 때만 동적 import한다.
    'pdf':      { fn: parsePdfLazy, async: true, label: 'PDF',     accept: 'buffer', maxMb: 50 },
};

/** 전자책 파서 지연 로드 */
async function parseEpubLazy(buffer, docType = 'plain') {
    const { parseEpub } = await import('./epub.js');
    return await parseEpub(buffer, docType);
}

/** PDF 파서 지연 로드 — 초기 로딩에 pdf.js를 얹지 않는다. */
async function parsePdfLazy(buffer, docType = 'plain', options = {}) {
    const { parsePdf } = await import('./pdf-parser.js');
    return await parsePdf(buffer, { ...options, docType });
}

/** ODT 파서 지연 로드 — ODT가 들어왔을 때만 읽는다. */
async function parseOdtLazy(buffer, docType = 'plain') {
    const { parseOdt } = await import('./odt.js');
    return await parseOdt(buffer, docType);
}

/** RTF 지연 로드 — 같은 워드 문서 모형이라 DOCX로 바꿔 적은 뒤 DOCX 해석기에 넘긴다. */
async function parseRtfLazy(buffer, docType = 'plain') {
    const { rtfToDocx } = await import('./rtf.js');
    const { docx, seen } = await rtfToDocx(buffer);
    const ir = await parseDocx(docx, docType);
    // 구조 감사는 원본 DOCX의 XML을 보는 것이다. 여기서 만든 XML의 값은 원본의 것이 아니다.
    ir.audit = { sourceFormat: 'rtf' };
    addNotice(ir, 'IMAGE_NOT_EMBEDDED', IMAGE_LOST_MESSAGE, seen.pictures);
    addNotice(ir, 'HIDDEN_TEXT_SKIPPED', HIDDEN_TEXT_MESSAGE, seen.hidden);
    return ir;
}

/**
 * 파일명에서 소문자 확장자 추출
 * 예) "report.v2.DOCX" → "docx"
 */
function getExtension(filename) {
    return filename.split('.').pop().toLowerCase().trim();
}

/**
 * File 객체를 IR로 변환하는 통합 진입점
 * [보안] 파일 크기 20MB 제한 적용
 * [수정 시] 지원 포맷 추가 후에는 이 함수 수정 불필요 (PARSERS 맵만 수정)
 */
export async function fileToIR(file, docType = 'plain', options = {}) {
    const ext = getExtension(file.name);
    const parser = PARSERS[ext];

    if (!parser) {
        throw new Error(`지원하지 않는 형식: .${ext}`);
    }

    // 포맷별 파일 크기 제한: 바이너리(buffer) 50MB, 텍스트 100MB
    const maxMb    = parser.maxMb || (parser.accept === 'buffer' ? 50 : 100);
    const MAX_BYTES = maxMb * 1024 * 1024;
    if (file.size > MAX_BYTES) {
        throw new Error(`파일 크기 초과: ${(file.size / 1024 / 1024).toFixed(1)}MB (최대 ${maxMb}MB)`);
    }

    const ir = await parseBytes(ext, await file.arrayBuffer(), docType, options);
    const assetFormat = { md: 'md', markdown: 'md', ipynb: 'ipynb', html: 'html', htm: 'html', epub: 'epub' }[ext];
    return assetFormat ? await resolveMarkdownAssets(ir, assetFormat) : ir;
}

/** 바이트 → IR. 그림 주소는 아직 풀지 않는다(웹앱과 Node가 다르게 푼다). */
export async function parseBytes(ext, buffer, docType = 'plain', options = {}) {
    const parser = PARSERS[ext];
    if (!parser) throw new Error(`지원하지 않는 형식: .${ext}`);
    return await parser.fn(parser.accept === 'text' ? decodeTextBuffer(buffer) : buffer, docType, options);
}

// golden test의 page.evaluate()에서 전역 접근이 필요한 함수만 노출(과도기 — 추후 제거 예정)
if (typeof window !== 'undefined') {
    window.normalizeMarkdownImageSource = normalizeMarkdownImageSource;
    window.markdownImageFallback = markdownImageFallback;
}
