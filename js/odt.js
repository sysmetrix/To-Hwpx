/* ===================================================================
 * [odt.js] ODT(OpenDocument Text) → IR
 * ===================================================================
 * parsers.js의 parseDocx()와 같은 모양의 IR을 만든다. ODT가 들어올 때만 불러온다.
 * 브라우저 DOM과 명령줄의 작은 DOM(core/node-dom.js) 양쪽에서 돈다.
 * LibreOffice와 Word가 쓰는 방식이 달라 값은 접두어가 아니라 이름공간으로 찾는다.
 * ===================================================================*/

import {
    addNotice, areaBuilder, convertWebpToPng, docxAreaHeight, docxBlockText, docxNumberText, docxSpecialPages, emptyIR, groupDocxListItems, IMAGE_LOST_MESSAGE,
    imageSizeHwp, isWebP, mergeSameRuns, noteFirstPageBoxes, normalizeHexColor, placeDocxArea, promoteHeading, sanitize, sniffImage, stripInvisibleWhiteRuns, uiYield, unpackMetafile, withoutPageMark,
    headingSourceRuns,
} from './parsers.js';
import { mathmlToRun, mathmlToText } from './equation.js';
import { lastLineLead, lineFactor, makeParaShape, makePictureGap, readOdfLevel, readOdfProps, readOdfTabs, settleParaGaps } from './para-shape.js';
import { cssLine, settleBorders } from './table-borders.js';

const ODF = 'urn:oasis:names:tc:opendocument:xmlns:';
const NS = {
    office: `${ODF}office:1.0`, style: `${ODF}style:1.0`, text: `${ODF}text:1.0`, table: `${ODF}table:1.0`,
    draw: `${ODF}drawing:1.0`, svg: `${ODF}svg-compatible:1.0`, fo: `${ODF}xsl-fo-compatible:1.0`,
    xlink: 'http://www.w3.org/1999/xlink', xml: 'http://www.w3.org/XML/1998/namespace',
    loext: 'urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0',
};
const PREFIX = Object.fromEntries(Object.entries(NS).map(([prefix, uri]) => [uri, prefix]));

// 압축을 푼 크기, 되풀이 속성으로 불어나는 글자·칸, 여러 번 놓인 그림에 두는 한도
const MAX_UNPACKED = 50 * 1024 * 1024;
const MAX_REPEATED_SPACES = 1000000;
const MAX_COLUMNS = 1000;
const MAX_GRID_CELLS = 500000;
const MAX_PICTURE_BYTES = 100 * 1024 * 1024;

const SHAPES = new Set(['custom-shape', 'rect', 'ellipse', 'circle', 'line', 'connector', 'polygon', 'polyline', 'path', 'regular-polygon', 'caption', 'measure']);
const INDEXES = new Set(['table-of-content', 'alphabetical-index', 'illustration-index', 'table-index', 'object-index', 'user-index', 'bibliography', 'index-body', 'index-title']);
// 본문에 보이지 않는 것: 변경 추적으로 지운 글, 목록 번호의 사본, 스크립트
const INVISIBLE = new Set(['tracked-changes', 'change', 'change-start', 'change-end', 'annotation-end', 'number', 'script', 'event-listeners', 'soft-page-break']);

/** attr(el, 'fo:color') — 없으면 null */
function attr(el, name) {
    const [prefix, local] = name.split(':');
    return el?.getAttributeNS(NS[prefix], local) || null;
}

function kids(el, localName) {
    return Array.from(el?.childNodes || []).filter(node => node.nodeType === 1 && (!localName || node.localName === localName));
}

/** "2.5cm" → HWPUNIT(1/7200인치). 단위가 없거나 모르면 null */
function lengthHwp(raw) {
    const found = /^\s*(-?[\d.]+)\s*(cm|mm|in|inch|pt|pc|px)\s*$/i.exec(raw || '');
    const value = found && Number(found[1]) * { cm: 7200 / 2.54, mm: 7200 / 25.4, in: 7200, inch: 7200, pt: 100, pc: 1200, px: 75 }[found[2].toLowerCase()];
    return Number.isFinite(value) ? Math.round(value) : null;
}

/** 머리글에서 쪽 번호가 있던 자리 */
const PAGE_MARK = '\uE000';

const CJK = /[\u1100-\u11FF\u2E80-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFF00-\uFFEF]/;
const positive = value => (value > 0 ? value : null);
const alignOf = value => ({ start: 'left', left: 'left', center: 'center', end: 'right', right: 'right', justify: 'justify' })[value] || null;

function parseXmlPart(source, name) {
    const doc = new DOMParser().parseFromString(source.replace(/^\uFEFF/, ''), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error(`ODT 안의 ${name}을 해석할 수 없습니다. 파일이 손상되었을 수 있습니다.`);
    return doc;
}

async function openPackage(arrayBuffer) {
    const head = new TextDecoder().decode(new Uint8Array(arrayBuffer).subarray(0, 200));
    if (/^\uFEFF?\s*<\?xml/.test(head)) throw new Error('압축되지 않은 XML 문서입니다. LibreOffice에서 ODT(.odt)로 저장해 주세요.');
    let zip;
    try { zip = await JSZip.loadAsync(arrayBuffer); }
    catch (error) { throw new Error(`ODT ZIP 열기 실패: ${error.message}`); }
    let unpacked = 0;
    zip.forEach((_, entry) => { unpacked += entry._data?.uncompressedSize || 0; });
    if (unpacked > MAX_UNPACKED) throw new Error('ODT 압축 해제 크기 초과 (50MB): 처리 거부');

    const read = async name => (zip.file(name) ? zip.file(name).async('string') : '');
    if (/<(?:[\w.-]+:)?encryption-data[\s>/]/.test(await read('META-INF/manifest.xml'))) {
        throw new Error('암호가 걸린 ODT 파일입니다. LibreOffice나 Word에서 암호를 풀어 저장한 뒤 다시 넣어 주세요.');
    }
    const kind = /opendocument\.([a-z]+)/.exec(await read('mimetype'))?.[1];
    if (kind && kind !== 'text') throw new Error(wrongKind(kind));
    if (!zip.file('content.xml')) {
        const office = zip.file('word/document.xml') ? 'DOCX' : zip.file('xl/workbook.xml') ? 'XLSX' : zip.file('ppt/presentation.xml') ? 'PPTX' : '';
        throw new Error(office
            ? `이름만 ODT인 ${office} 파일입니다. 확장자를 .${office.toLowerCase()}로 바꿔 다시 넣어 주세요.`
            : 'content.xml 없음: 유효한 ODT 파일이 아닙니다.');
    }
    return { zip, read };
}

function wrongKind(kind) {
    const label = { spreadsheet: '스프레드시트(ODS)', presentation: '프레젠테이션(ODP)', graphics: '그림(ODG)', drawing: '그림(ODG)' }[kind] || '글 문서가 아닌 형식';
    return `이름만 ODT인 오픈 문서 ${label} 파일입니다. ODT는 글 문서만 변환합니다.`;
}

// ── 스타일 ──────────────────────────────────────────────────────────

/** 스타일 하나의 속성 묶음(style:text-properties 등)을 { 'fo:color': '#…' } 꼴로 읽는다. */
function propertiesOf(node, kind) {
    const out = {};
    for (const child of kids(node, `${kind}-properties`)) {
        for (const { namespaceURI, localName, value } of Array.from(child.attributes)) {
            if (PREFIX[namespaceURI]) out[`${PREFIX[namespaceURI]}:${localName}`] = value;
        }
    }
    return out;
}

/**
 * 글자 서식을 덧입힌다. 한글에는 -asian 값이, 영문에는 fo: 값이 쓰이므로 [영문, 한글]로 나눠 든다.
 * fo: 값만 적은 스타일은 한글에도 적용한다(간단한 프로그램이 만든 파일).
 */
function applyText(format, props) {
    const out = { ...format };
    const both = (key, name, read) => {
        const west = props[`fo:${name}`];
        const asian = props[`style:${name}-asian`] ?? west;
        out[key] = [west === undefined ? format[key][0] : read(west, format[key][0]), asian === undefined ? format[key][1] : read(asian, format[key][1])];
    };
    both('bold', 'font-weight', value => value === 'bold' || Number(value) >= 600);
    both('italic', 'font-style', value => value === 'italic' || value === 'oblique');
    both('size', 'font-size', (value, before) => (/%$/.test(value) ? before * parseFloat(value) / 100 : (lengthHwp(value) || 0) / 100) || before);
    const face = suffix => props[`style:font-name${suffix}`] ?? props[`${suffix ? 'style' : 'fo'}:font-family${suffix}`];
    out.font = [face('') ?? format.font[0], face('-asian') ?? format.font[1]];
    const line = name => props[`style:${name}-style`] ?? props[`style:${name}-type`];
    if (line('text-underline') !== undefined) out.underline = line('text-underline') !== 'none';
    if (line('text-line-through') !== undefined) out.strike = line('text-line-through') !== 'none';
    if (props['fo:color'] !== undefined) out.color = normalizeHexColor(props['fo:color']);
    if (props['style:use-window-font-color'] === 'true') out.color = null;
    if (props['fo:background-color'] !== undefined) out.highlight = visibleColor(props['fo:background-color']);
    if (props['style:text-position'] !== undefined) {
        const place = props['style:text-position'].trim();
        out.script = /^super|^[1-9]/.test(place) ? 'super' : /^sub|^-[\d]/.test(place) ? 'sub' : null;
    }
    if (props['text:display'] !== undefined) out.hidden = props['text:display'] === 'none';
    return out;
}

/** 줄 간격과 여백은 적는 방법이 둘이다. 뒤에 온 방법이 앞의 것을 지운다. */
function paragraphProps(list) {
    return list.reduce((all, own) => {
        const kept = { ...all };
        if (own['style:line-height-at-least']) delete kept['fo:line-height'];
        if (own['fo:line-height']) delete kept['style:line-height-at-least'];
        if (own['fo:margin']) for (const side of ['left', 'right', 'top', 'bottom']) delete kept[`fo:margin-${side}`];
        return { ...kept, ...own };
    }, {});
}

const PLAIN = { bold: [false, false], italic: [false, false], size: [12, 12], font: ['', ''], underline: false, strike: false, color: null, highlight: null, script: null, hidden: false };

/** 흰색과 투명은 바탕색이 없는 것으로 본다. */
function visibleColor(raw) {
    const color = normalizeHexColor(raw);
    return color === '#FFFFFF' ? null : color;
}

/** 본문과 머리글은 자동 스타일 이름(P1, T1)이 겹치므로 따로 찾는다. */
function createStyles(stylesDoc, contentDoc) {
    const part = (doc, name) => Array.from(doc?.documentElement?.childNodes || []).filter(node => node.localName === name).flatMap(node => kids(node));
    const common = part(stylesDoc, 'styles');
    const defaults = new Map(common.filter(node => node.localName === 'default-style').map(node => [attr(node, 'style:family'), node]));
    const scope = (automatic) => {
        const styles = new Map();
        const lists = new Map();
        const layouts = new Map();
        for (const node of [...common, ...automatic]) {
            const name = attr(node, 'style:name') || '';
            if (node.localName === 'style') styles.set(`${attr(node, 'style:family')}|${name}`, node);
            else if (node.localName === 'list-style' || node.localName === 'outline-style') lists.set(name || 'Outline', node);
            else if (node.localName === 'page-layout') layouts.set(name, node);
        }
        const outline = common.find(node => node.localName === 'outline-style');
        /** 부모부터 자기 자신까지. 순환하는 스타일은 끊는다. */
        const chain = (family, name) => {
            const out = [];
            const seen = new Set();
            for (let node = styles.get(`${family}|${name}`); node && !seen.has(node); node = styles.get(`${family}|${attr(node, 'style:parent-style-name')}`)) {
                seen.add(node);
                out.unshift(node);
            }
            return out;
        };
        const cached = (make) => {
            const memo = new Map();
            return (...key) => {
                const id = key.join('|');
                if (!memo.has(id)) memo.set(id, make(...key));
                return memo.get(id);
            };
        };
        const props = cached((family, kind, name) => Object.assign({}, ...[defaults.get(family), ...chain(family, name)].map(node => propertiesOf(node, kind))));
        const paragraph = cached((name) => {
            const nodes = chain('paragraph', name);
            const own = key => nodes.map(node => node.getAttributeNS(NS.style, key)).filter(value => value !== null).at(-1);
            return {
                props: paragraphProps([defaults.get('paragraph'), ...nodes].map(node => propertiesOf(node, 'paragraph'))),
                name: nodes.at(-1)?.parentNode?.localName === 'automatic-styles' ? attr(nodes.at(-1), 'style:parent-style-name') || name : name,
                stops: nodes.flatMap(node => kids(node, 'paragraph-properties')).flatMap(node => kids(node, 'tab-stops')).at(-1),
                // 문단에 직접 적은 여백은 번호 수준의 자리보다 앞선다.
                ownIndent: nodes.length > 0 && nodes.at(-1).parentNode?.localName === 'automatic-styles' && /^margin(?:-left)?$/.test(Object.keys(propertiesOf(nodes.at(-1), 'paragraph')).find(key => /^fo:margin(?:-left)?$/.test(key))?.slice(3) || ''),
                format: [defaults.get('paragraph'), ...nodes].reduce((format, node) => applyText(format, propertiesOf(node, 'text')), PLAIN),
                listStyle: nodes.some(node => Array.from(node.attributes).some(item => item.localName === 'list-style-name')) ? own('list-style-name') || '' : null,
                master: own('master-page-name') || '',
                isTitle: nodes.some(node => /^(title|제목)$/i.test(attr(node, 'style:display-name') || attr(node, 'style:name') || '')),
            };
        });
        const textStyle = cached(name => chain('text', name).map(node => propertiesOf(node, 'text')));
        return {
            props, paragraph, layouts,
            text: (format, name) => (name ? textStyle(name).reduce(applyText, format) : format),
            master: (family, name) => chain(family, name).map(node => attr(node, 'style:master-page-name')).filter(Boolean).at(-1) || '',
            columns: name => readColumns(chain('section', name).flatMap(node => kids(node, 'section-properties')).at(-1)),
            outlineName: outline ? attr(outline, 'style:name') || 'Outline' : '',
            listLevels: cached((name) => {
                const levels = {};
                for (const node of kids(lists.get(name))) levels[attr(node, 'text:level')] = node;
                return levels;
            }),
        };
    };
    const masters = part(stylesDoc, 'master-styles').filter(node => node.localName === 'master-page');
    return { content: scope(part(contentDoc, 'automatic-styles')), page: scope(part(stylesDoc, 'automatic-styles')), masters };
}

/** 다단 설정. 한 단이면 null */
function readColumns(properties) {
    const node = kids(properties, 'columns')[0];
    const count = Number(attr(node, 'fo:column-count')) || 1;
    if (count < 2) return null;
    const columns = kids(node, 'column');
    const gap = lengthHwp(attr(node, 'fo:column-gap'))
        ?? (columns.length > 1 ? (lengthHwp(attr(columns[0], 'fo:end-indent')) || 0) + (lengthHwp(attr(columns[1], 'fo:start-indent')) || 0) : 0);
    return { count, gapHwp: gap, ...(kids(node, 'column-sep').length ? { line: true } : {}) };
}

// ── 번호 ────────────────────────────────────────────────────────────

/** ODF 번호 형식(style:num-format) → 화면에 보이는 번호 */
function numberText(value, format, letterSync) {
    const word = { 1: 'decimal', i: 'lowerRoman', I: 'upperRoman', '가': 'ganada', 'ㄱ': 'chosung', '①': 'decimalEnclosedCircle', '일': 'koreanDigital' }[format[0]];
    if (/^a/i.test(format)) {
        if (letterSync) return docxNumberText(value, format[0] === 'a' ? 'lowerLetter' : 'upperLetter');
        let out = '';
        for (let n = value; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode((format[0] === 'a' ? 97 : 65) + (n - 1) % 26) + out;
        return out;
    }
    return docxNumberText(value, word || 'decimal');
}

/**
 * 목록 문단 하나의 번호를 매긴다. counts에는 수준별로 지금까지의 번호가 들어 있다.
 * @returns {{ordered:boolean, marker:(number|string|null), bullet?:string}|null} 번호도 글머리표도 없으면 null
 */
function nextMarker(levels, level, counts, start) {
    const def = levels[level];
    const first = Number(attr(def, 'text:start-value') ?? 1);
    counts.length = Math.max(counts.length, level);
    counts[level - 1] = start ?? (counts[level - 1] ?? (Number.isInteger(first) ? first : 1) - 1) + 1;
    counts.length = level;
    if (!def || !/^(list-level-style-number|outline-level-style)$/.test(def.localName)) {
        // 기호 전용 글꼴의 글머리표는 한글에서 다른 글자로 보이므로 기본 기호를 쓴다.
        const bullet = attr(def, 'text:bullet-char');
        return { ordered: false, marker: null, ...(/^[-–—*※○●□■◇◆△▲▷▶☞★☆◎]$/.test(bullet || '') ? { bullet } : {}) };
    }
    const shown = (at) => {
        const node = levels[at];
        const format = attr(node, 'style:num-format');
        if (!format) return '';
        return numberText(Math.max(0, counts[at - 1] ?? (Number(attr(node, 'text:start-value')) || 1)), format, attr(node, 'style:num-letter-sync') === 'true');
    };
    const pattern = attr(def, 'loext:num-list-format');
    const depth = Math.max(1, Math.min(level, Number(attr(def, 'text:display-levels')) || 1));
    const text = sanitize(pattern
        ? pattern.replace(/%(\d+)%/g, (_, at) => shown(Number(at)))
        : (attr(def, 'style:num-prefix') || '')
            + Array.from({ length: depth }, (_, i) => shown(level - depth + 1 + i)).filter(Boolean).join('.')
            + (attr(def, 'style:num-suffix') || '')).trim();
    if (!text) return null;
    return { ordered: true, marker: text === `${counts[level - 1]}.` ? counts[level - 1] : text };
}

// ── 그림과 개체 ─────────────────────────────────────────────────────

function packagePath(raw) {
    const path = String(raw || '').replace(/^\.\//, '').replace(/\/$/, '');
    return !path || /^[a-z][\w+.-]*:|^\/|^\.\.|^#/i.test(path) ? '' : path;
}

/** 본문이 가리키는 그림과 개체를 미리 읽어 둔다. 한글이 읽지 못하는 그림은 빠진다. */
async function loadParts(contentDoc, { zip, read }) {
    const pictures = new Map();
    const math = new Map();
    const ref = {};
    for (const el of Array.from(contentDoc.getElementsByTagName('*'))) {
        if (el.namespaceURI !== NS.draw || !['image', 'object'].includes(el.localName)) continue;
        const path = packagePath(attr(el, 'xlink:href'));
        if (!path) continue;
        if (el.localName === 'object') {
            const inner = kids(el, 'math')[0];
            if (math.has(path) || inner) continue;
            try {
                const root = parseXmlPart(await read(`${path}/content.xml`), path).documentElement;
                if (root.localName === 'math') math.set(path, root);
            } catch (_) { /* 읽지 못한 개체는 아래에서 빠진 것으로 센다 */ }
            continue;
        }
        if (pictures.has(path)) continue;
        let name = path;
        try { if (!zip.file(name)) name = decodeURIComponent(path); } catch (_) { /* 이름에 %가 든 파일 */ }
        const file = zip.file(name);
        if (!file) continue;
        try {
            let data = await unpackMetafile(await file.async('uint8array'), ref);
            if (isWebP(data)) data = (await convertWebpToPng(data)).bytes;
            pictures.set(path, { data, meta: sniffImage(data) });
        } catch (_) { /* SVG·SVM처럼 한글이 읽지 못하는 그림 */ }
    }
    return { pictures, math };
}

// ── 본문 ────────────────────────────────────────────────────────────

/** 문서 하나를 읽는 동안의 상태. 머리글도 같은 함수로 읽되 styles와 seen을 따로 둔다. */
class Reader {
    constructor(styles, parts, shared = {}) {
        this.styles = styles;
        this.parts = parts;
        this.shared = shared;           // 되풀이 한도와 그림 번호
        this.seen = { boxes: 0, equations: 0, comments: 0, hidden: 0, lostPictures: 0, lostObjects: 0, previews: 0, shapes: 0, headingNotes: 0 };
        this.lists = { byId: new Map(), byStyle: new Map() };
        this.onPageNumber = null;
        this.body = null;               // 본문 바로 아래를 읽을 때만 있는 쪽·구역 처리기
    }

    // ── 문단 안 ──

    /** 이어진 공백은 하나로 줄인다. ODF에서 여러 칸은 text:s로 적는다. */
    pushText(runs, state, raw, format, href) {
        let text = raw.replace(/[ \t\r\n]+/g, ' ');
        if (state.space) text = text.replace(/^ /, '');
        if (!text) return;
        state.space = text.endsWith(' ');
        this.pushRun(runs, text, format, href);
    }

    pushRun(runs, raw, format, href) {
        const text = sanitize(raw);
        if (!text || format.hidden) return;
        // 공백·숫자·문장 부호는 앞 글자의 서식을 따른다.
        const at = CJK.test(text) ? 1 : /\p{L}/u.test(text) ? 0 : this.script;
        this.script = at;
        if (text.trim() && this.faces && !this.faces[at]) this.faces[at] = format.font[at];
        runs.push({
            text, bold: format.bold[at], italic: format.italic[at], underline: format.underline, strike: format.strike,
            color: format.color === '#000000' ? null : format.color, highlight: format.highlight, sizePt: Math.round(format.size[at] * 10) / 10,
            ...(format.script ? { script: format.script } : {}),
            ...(href ? { href } : {}),
        });
    }

    inline(node, format, href, out) {
        for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === 3 || child.nodeType === 4) {
                if (format.hidden) this.seen.hidden += child.nodeValue.trim() ? 1 : 0;
                else this.pushText(out.runs, out.state, child.nodeValue, format, href);
                continue;
            }
            if (child.nodeType !== 1) continue;
            const name = child.localName;
            if (name === 'annotation') { this.seen.comments++; continue; }
            if (INVISIBLE.has(name)) continue;
            if (attr(child, 'text:display') === 'none' || attr(child, 'text:is-hidden') === 'true') continue;
            if (child.namespaceURI === NS.draw) { this.drawing(child, out); continue; }
            if (name === 's') {
                const count = Math.max(1, Number(attr(child, 'text:c')) || 1);
                this.shared.spaces = (this.shared.spaces || 0) + count;
                if (this.shared.spaces > MAX_REPEATED_SPACES) throw new Error('ODT의 공백이 너무 많습니다: 처리 거부');
                this.pushRun(out.runs, ' '.repeat(count), format, href);
                out.state.space = false;
            } else if (name === 'tab' || name === 'line-break') {
                this.pushRun(out.runs, name === 'tab' ? '\t' : '\n', format, href);
                out.state.space = name === 'line-break';
            } else if (name === 'note') {
                const text = this.plainText(kids(child, 'note-body')[0]);
                if (text) out.runs.push({ text: '', footnote: text });
                out.state.space = false;
            } else if (name === 'a') {
                const link = attr(child, 'xlink:href') || '';
                this.inline(child, this.styles.text(format, attr(child, 'text:style-name')), /^(https?:|mailto:)/i.test(link) ? link : href, out);
            } else if (name === 'page-number' && this.onPageNumber) {
                this.onPageNumber();
                out.runs.push({ text: PAGE_MARK });
                out.state.space = false;
            } else if (name === 'page-count' && this.onPageNumber) {
                continue;
            } else if (name === 'ruby-text') {
                this.pushText(out.runs, out.state, `(${child.textContent})`, format, href);
            } else {
                this.inline(child, name === 'span' ? this.styles.text(format, attr(child, 'text:style-name')) : format, href, out);
            }
        }
    }

    /** 각주처럼 글만 필요한 곳. 문단마다 한 줄이다. */
    plainText(el) {
        const lines = [];
        const saved = this.body;
        this.body = null;
        for (const block of this.blocks(el)) {
            const texts = block.type === 'list' ? block.items.map(item => `${item.marker != null ? `${item.marker}${typeof item.marker === 'number' ? '.' : ''} ` : ''}${item.text}`) : [docxBlockText(block)];
            lines.push(...texts.map(text => text.trim()).filter(Boolean));
        }
        this.body = saved;
        return lines.join('\n');
    }

    // ── 그림·글상자·개체 ──

    /** 그림은 out.before에, 글상자의 글은 out.after에 모은다. 수식은 글 사이에 넣는다. */
    drawing(el, out) {
        const name = el.localName;
        if (name === 'a' || name === 'g') {
            for (const child of kids(el)) if (child.namespaceURI === NS.draw) this.drawing(child, out);
            return;
        }
        if (SHAPES.has(name)) {
            if (!this.box(el, out)) this.seen.shapes++;
            return;
        }
        if (name !== 'frame') return;
        const place = this.styles.props('graphic', 'graphic', attr(el, 'draw:style-name') || '')['style:horizontal-pos'];
        const align = attr(el, 'text:anchor-type') !== 'as-char' && ['center', 'right'].includes(place) ? place : null;
        const anchor = this.onPageNumber && attr(el, 'text:anchor-type') !== 'as-char' ? this.anchorOf(el) : null;
        const alt = sanitize(['desc', 'title'].map(tag => kids(el, tag)[0]?.textContent.trim()).find(Boolean) || '');
        const object = kids(el, 'object')[0] || kids(el, 'object-ole')[0];
        const formula = object && (kids(object, 'math')[0] || this.parts.math.get(packagePath(attr(object, 'xlink:href'))));
        if (formula) {
            const { text, equation } = mathmlToRun(formula);
            const shown = sanitize(text) || alt;
            if (shown) out.runs.push({ text: shown, ...(equation ? { equation, plain: sanitize(mathmlToText(formula)) } : {}) });
            out.formulas = (out.formulas || 0) + 1;
            out.state.space = false;
            if (!equation) this.seen.equations++;
            return;
        }
        const box = kids(el, 'text-box')[0] || kids(el, 'table')[0] && el;
        if (box) { this.box(box, out, align); return; }
        const picture = this.picture(el, alt);
        if (picture) {
            out.before.push({ ...picture, ...(align ? { align } : {}), ...(anchor ? { anchor } : {}) });
            if (object) this.seen.previews++;
            return;
        }
        if (alt) out.before.push({ type: 'para', text: `[${object ? '개체' : '이미지'}: ${alt}]` });
        if (object || !kids(el, 'image').length) this.seen.lostObjects++;
        else this.seen.lostPictures++;
    }

    /** 머리글에 띄워 놓은 그림의 기준과 자리. DOCX의 wp:anchor와 같은 모양이다. */
    anchorOf(el) {
        const props = this.styles.props('graphic', 'graphic', attr(el, 'draw:style-name') || '');
        const axis = (name, offset) => {
            const align = props[`style:${name}-pos`] || '';
            const from = props[`style:${name}-rel`] || '';
            return { from: from === 'page' ? 'page' : name === 'vertical' && from !== 'page-content' ? 'paragraph' : 'margin',
                align: { middle: 'center', center: 'center', right: 'right', bottom: 'bottom', left: 'left', top: 'top' }[align] || '', offset: lengthHwp(attr(el, offset)) || 0 };
        };
        return { h: axis('horizontal', 'svg:x'), v: axis('vertical', 'svg:y'), behind: props['style:run-through'] === 'background' };
    }

    box(el, out, align = null) {
        const saved = [this.body, this.boxAlign];
        this.body = null;
        this.boxAlign = align;
        const blocks = this.blocks(el);
        [this.body, this.boxAlign] = saved;
        if (blocks.some(block => docxBlockText(block).trim())) this.seen.boxes++;
        // 머리글의 글상자는 상자의 자리가 글의 자리다.
        out.after.push(...(this.onPageNumber && align ? blocks.map(block => ({ ...block, align })) : blocks));
        return blocks.length > 0;
    }

    picture(frame, alt) {
        // LibreOffice는 SVG 뒤에 PNG 사본을 함께 넣는다. 한글이 읽는 첫 그림을 쓴다.
        const found = kids(frame, 'image').map(el => this.parts.pictures.get(packagePath(attr(el, 'xlink:href')))).find(Boolean);
        if (!found) return null;
        this.shared.pictureBytes = (this.shared.pictureBytes || 0) + found.data.byteLength;
        if (this.shared.pictureBytes > MAX_PICTURE_BYTES) return null;
        this.shared.pictures = (this.shared.pictures || 0) + 1;
        const natural = imageSizeHwp(found.meta);
        const width = positive(lengthHwp(attr(frame, 'svg:width')));
        const height = positive(lengthHwp(attr(frame, 'svg:height')));
        const ratio = natural.heightHwp / natural.widthHwp;
        return {
            type: 'image', binName: `image${this.shared.pictures}.${found.meta.ext}`, mimeType: found.meta.mimeType, data: found.data,
            widthHwp: width || (height ? Math.round(height / ratio) : natural.widthHwp),
            heightHwp: height || (width ? Math.round(width * ratio) : natural.heightHwp),
            alt,
        };
    }

    // ── 문단 ──

    /** @param {{ordered:boolean, marker:*, level:number}|null} item 목록 번호가 붙는 문단이면 그 정보 */
    paragraph(el, item = null) {
        const style = this.styles.paragraph(attr(el, 'text:style-name') || '');
        const align = alignOf(style.props['fo:text-align']);
        const out = { runs: [], before: [], after: [], state: { space: true } };
        this.paragraphAlign = this.boxAlign || align;
        this.script = CJK.test(el.textContent) ? 1 : 0;
        const outerFaces = this.faces;
        const faces = this.faces = ['', ''];    // 처음 나온 [영문, 한글] 글꼴
        this.inline(el, style.format, '', out);
        this.faces = outerFaces;
        // 제목에는 수식 개체를 넣지 않는다.
        const isHeading = el.localName === 'h' || style.isTitle;
        const runs = mergeSameRuns(out.runs.map(({ plain, ...run }) => (isHeading && run.equation ? { text: plain } : run)));
        const text = runs.map(run => run.text).join('').trim();
        const notes = runs.filter(run => run.footnote);
        const pictures = out.before.map(block => (block.type === 'image' && !block.align && align && align !== 'justify' ? { ...block, align } : block));
        const main = [];

        if (!text && !notes.length && !runs.some(run => /[\n\t]/.test(run.text))) {
            const line = ['fo:border', 'fo:border-top', 'fo:border-bottom'].some(key => /\d/.test(style.props[key] || '') && !/none|hidden/.test(style.props[key]));
            if (line && !pictures.length) main.push({ type: 'hr' });
            else if (!pictures.length && !out.after.length) main.push({ type: 'blank' });
        } else if (isHeading) {
            const label = this.headingLabel(el, style, item);
            const color = runs.find(run => run.text && run.color && run.color !== '#FFFFFF')?.color;
            const keepRuns = runs.some(run => run.highlight || run.script);
            main.push({
                type: 'heading', level: Math.min(Math.max(Number(attr(el, 'text:outline-level')) || 1, 1), 6), text: label + text,
                ...(color ? { color } : {}),
                ...(keepRuns ? { runs: label ? [{ text: label }, ...runs] : runs } : {}),
                ...headingSourceRuns(label ? [{ ...runs.find(run => run.text), text: label, highlight: undefined, script: undefined, underline: false, href: undefined }, ...runs.filter(run => run.text)] : runs.filter(run => run.text)),
                ...(el.localName === 'p' ? { docTitle: true } : {}),
            });
            // 한글 제목에는 각주를 달지 않으므로 바로 아래 문단으로 둔다.
            for (const note of notes) main.push({ type: 'para', text: `[각주] ${note.footnote}` });
            this.seen.headingNotes += notes.length;
        } else if (item) {
            main.push({ type: '_list_item', text, runs, level: item.level - 1, ordered: item.ordered, marker: item.marker, bullet: item.bullet });
        } else {
            const onlyFormula = out.formulas && runs.length === out.formulas && el.localName === 'p';
            const placed = onlyFormula ? 'center' : align;
            const block = { type: 'para', runs, ...(placed ? { align: placed } : {}) };
            const bg = visibleColor(style.props['fo:background-color']);
            main.push(bg && !this.onPageNumber ? { type: 'quote', bg: bg.slice(1), blocks: [block] } : block);
        }
        // 배경 상자 안의 문단은 상자의 모양을 따르고, 머리글은 자리를 따로 잡는다.
        for (const block of main) if (!this.onPageNumber && !['quote', 'hr'].includes(block.type)) block.paraShape = this.shapeOf(block, style, item, runs, el, faces);
        if (!main.length && !this.onPageNumber && pictures.length && pictures.every(block => block.type === 'image')) {
            const shape = this.shapeOf({ type: 'blank' }, style, null, runs, el, faces);
            pictures.forEach((block, i) => { block.paraGap = makePictureGap(shape, i === 0, i === pictures.length - 1); });
        }
        const blocks = [...pictures, ...main, ...out.after];
        if (this.body) this.body.weigh(style, text.length);
        return { blocks, style };
    }

    shapeOf(block, style, item, runs, el, faces) {
        const text = el.textContent;
        const sizePt = Math.max(0, ...runs.filter(run => (run.text || '').trim()).map(run => run.sizePt || 0)) || style.format.size[CJK.test(text) ? 1 : 0];
        if (block.type === 'blank') block.sizePt = sizePt;
        const props = readOdfProps(style.props, lengthHwp);
        const place = item && !style.ownIndent && readOdfLevel(this.styles.listLevels(item.listStyle || '')[item.level], lengthHwp);
        if (place) Object.assign(props, place);
        Object.assign(props, readOdfTabs(style.stops, lengthHwp, props.left));
        const isItem = block.type === '_list_item';
        return makeParaShape(props, {
            sizePt, factor: lineFactor(text, { latin: faces[0] || style.format.font[0], korean: faces[1] || style.format.font[1] }), styleName: style.name,
            hang: isItem ? (block.ordered ? `${block.marker}${typeof block.marker === 'number' ? '.' : ''}` : block.bullet || ['·', '◦', '▪'][Math.min(block.level, 2)]) : '',
        });
    }

    /** 제목 앞에 보이는 번호. LibreOffice는 목록이 아니라 개요 번호로 매긴다. */
    headingLabel(el, style, item) {
        let found = item;
        if (!item && el.localName === 'h' && !this.inList && attr(el, 'text:is-list-header') !== 'true' && style.listStyle !== '') {
            const name = style.listStyle || this.styles.outlineName;
            // 워드가 저장한 ODT는 같은 제목 번호를 개요와 목록 스타일로 나누어 적는다. 번호는 하나로 이어진다.
            const start = attr(el, 'text:restart-numbering') === 'true' ? Number(attr(el, 'text:start-value') ?? 1) : null;
            if (name) found = nextMarker(this.styles.listLevels(name), Math.max(1, Math.min(10, Number(attr(el, 'text:outline-level')) || 1)), this.countsOf(this.styles.outlineName.startsWith('WW_') ? this.styles.outlineName : name), start);
        }
        return found?.ordered ? `${found.marker}${typeof found.marker === 'number' ? '.' : ''} ` : '';
    }

    countsOf(name) {
        if (!this.lists.byStyle.has(name)) this.lists.byStyle.set(name, []);
        return this.lists.byStyle.get(name);
    }

    // ── 목록 ──

    list(el, outer = null) {
        const level = Math.min(10, (outer?.level || 0) + 1);
        const name = attr(el, 'text:style-name') || outer?.name || '';
        let counts = outer?.counts;
        if (!counts) {
            const before = this.lists.byId.get(attr(el, 'text:continue-list'));
            const follow = attr(el, 'text:continue-numbering') === 'true' || name === this.styles.outlineName;
            counts = before || (follow && this.lists.byStyle.get(name)) || [];
            this.lists.byStyle.set(name, counts);
        }
        const id = attr(el, 'xml:id');
        if (id) this.lists.byId.set(id, counts);
        const out = [];
        for (const entry of kids(el)) {
            if (!['list-item', 'list-header'].includes(entry.localName)) continue;
            let numbered = entry.localName === 'list-item';
            const start = attr(entry, 'text:start-value');
            for (const child of kids(entry)) {
                if (child.localName === 'list') { out.push(...this.list(child, { level, name, counts })); continue; }
                if (child.localName !== 'p' && child.localName !== 'h') { out.push(...this.block(child)); continue; }
                const styleName = name || this.styles.paragraph(attr(child, 'text:style-name') || '').listStyle || '';
                const marker = numbered ? nextMarker(this.styles.listLevels(styleName), level, counts, start === null ? null : Number(start)) : null;
                numbered = false;
                this.inList = true;
                out.push(...this.place(child, () => this.paragraph(child, marker && { ...marker, level, listStyle: styleName }).blocks));
                this.inList = false;
            }
        }
        return out;
    }

    // ── 표 ──

    table(el) {
        const styles = this.styles;
        const name = attr(el, 'table:style-name') || '';
        const look = styles.props('table', 'table', name);
        const columns = [];
        const readColumn = (node) => {
            for (const child of kids(node)) {
                if (['table-columns', 'table-header-columns', 'table-column-group'].includes(child.localName)) readColumn(child);
                if (child.localName !== 'table-column') continue;
                const props = styles.props('table-column', 'table-column', attr(child, 'table:style-name') || '');
                const column = {
                    width: positive(lengthHwp(props['style:column-width'])),
                    share: positive(parseFloat(props['style:rel-column-width'])),
                    cellStyle: attr(child, 'table:default-cell-style-name') || '',
                };
                const repeat = Math.max(1, Number(attr(child, 'table:number-columns-repeated')) || 1);
                if (columns.length + repeat > MAX_COLUMNS) throw new Error('ODT 표의 열이 너무 많습니다: 처리 거부');
                for (let i = 0; i < repeat; i++) columns.push(column);
            }
        };
        readColumn(el);

        const rowNodes = [];
        const readRow = (node, header) => {
            for (const child of kids(node)) {
                if (['table-rows', 'table-header-rows', 'table-row-group'].includes(child.localName)) readRow(child, header || child.localName === 'table-header-rows');
                if (child.localName !== 'table-row') continue;
                const repeat = Math.max(1, Number(attr(child, 'table:number-rows-repeated')) || 1);
                if (rowNodes.length + repeat > MAX_GRID_CELLS) throw new Error('ODT 표의 행이 너무 많습니다: 처리 거부');
                for (let i = 0; i < repeat; i++) rowNodes.push({ node: child, header });
            }
        };
        readRow(el, false);
        if (!rowNodes.length) return null;

        const taken = rowNodes.map(() => []);
        const placed = [];
        const rowMeta = [];
        const rows = rowNodes.map(({ node, header }, r) => {
            const row = [];
            const props = styles.props('table-row', 'table-row', attr(node, 'table:style-name') || '');
            const fixed = positive(lengthHwp(props['style:row-height']));
            rowMeta.push({
                heightHwp: fixed || positive(lengthHwp(props['style:min-row-height'])), heightRule: fixed ? 'exact' : 'auto',
                repeatHeader: header, cantSplit: props['fo:keep-together'] === 'always',
            });
            let c = 0;
            for (const cell of kids(node)) {
                if (!['table-cell', 'covered-table-cell'].includes(cell.localName)) continue;
                const repeat = Math.max(1, Number(attr(cell, 'table:number-columns-repeated')) || 1);
                if (c + repeat > MAX_COLUMNS) throw new Error('ODT 표의 열이 너무 많습니다: 처리 거부');
                for (let i = 0; i < repeat; i++, c++) {
                    if (taken[r][c]) {
                        if (cell.localName === 'covered-table-cell') continue;
                        // 가려진 칸을 적지 않은 파일: 비어 있는 다음 자리로 간다.
                        while (taken[r][c]) c++;
                    }
                    this.shared.cells = (this.shared.cells || 0) + 1;
                    if (this.shared.cells > MAX_GRID_CELLS) throw new Error('ODT 표의 칸이 너무 많습니다: 처리 거부');
                    const span = (kind, limit) => Math.max(1, Math.min(Number(attr(cell, `table:number-${kind}-spanned`)) || 1, limit));
                    let colSpan = span('columns', MAX_COLUMNS - c);
                    for (let k = 1; k < colSpan; k++) if (taken[r][c + k]) colSpan = k;
                    const rowSpan = span('rows', rowNodes.length - r);
                    for (let y = r; y < r + rowSpan; y++) for (let x = c; x < c + colSpan; x++) taken[y][x] = true;
                    const made = this.cell(cell, { colSpan, rowSpan }, columns[c]?.cellStyle, visibleColor(props['fo:background-color']) || visibleColor(look['fo:background-color']));
                    const edges = this.styles.props('table-cell', 'table-cell', attr(cell, 'table:style-name') || columns[c]?.cellStyle || '');
                    placed.push({ cell: made, row: r, col: c, colSpan, rowSpan, edges: Object.fromEntries(['top', 'left', 'bottom', 'right'].map(side => [side, cssLine(edges[`fo:border-${side}`] ?? edges['fo:border'])])) });
                    row.push(made);
                }
            }
            return row;
        });

        settleBorders(placed);
        const known = key => columns.length && columns.every(column => column[key]);
        const widthHwp = positive(lengthHwp(look['style:width']));
        const shares = columns.reduce((sum, column) => sum + (column.share || 0), 0);
        const columnWidthsHwp = known('width') ? columns.map(column => column.width)
            : known('share') ? columns.map(column => Math.round(column.share / shares * (widthHwp || 48000))) : [];
        return {
            type: 'table', header: rows[0], rows: rows.slice(1), rowMeta, columnWidthsHwp,
            widthHwp: widthHwp || (known('width') ? columnWidthsHwp.reduce((sum, width) => sum + width, 0) : null),
            align: ['center', 'right'].includes(look['table:align']) ? look['table:align'] : 'left',
            cellMarginsHwp: {},
            // ODF는 적지 않은 칸 여백이 0이다.
            styleCellMarginsHwp: { left: 0, right: 0, top: 0, bottom: 0 },
        };
    }

    cell(el, spans, columnStyle, rowBg) {
        const props = this.styles.props('table-cell', 'table-cell', attr(el, 'table:style-name') || columnStyle || '');
        const saved = [this.body, this.inList];
        this.body = null;
        this.inList = false;
        const blocks = el.localName === 'covered-table-cell' ? [] : this.blocks(el, true);
        [this.body, this.inList] = saved;
        settleParaGaps(blocks, { inCell: true, adds: this.shared.addsGaps });
        const lead = lastLineLead(blocks);
        const bg = visibleColor(props['fo:background-color']) || rowBg;
        if (!bg) stripInvisibleWhiteRuns(blocks);
        const marginsHwp = {};
        for (const side of ['left', 'right', 'top', 'bottom']) {
            const value = lengthHwp(props[`fo:padding-${side}`] ?? props['fo:padding']);
            if (value > 0) marginsHwp[side] = value;
        }
        const vertAlign = { top: 'top', middle: 'center', bottom: 'bottom' }[props['style:vertical-align']];
        return {
            text: blocks.map(docxBlockText).filter(Boolean).join('\n').trim(), blocks, ...spans, align: 'left',
            ...(bg ? { bg: bg.slice(1) } : {}),
            ...(vertAlign ? { vertAlign } : {}),
            ...(Object.keys(marginsHwp).length ? { marginsHwp } : {}),
            ...(lead ? { lastLineLeadHwp: lead } : {}),
        };
    }

    // ── 블록 ──

    /** 본문 바로 아래의 문단과 표에만 쪽 나눔과 구역을 적용한다. */
    place(el, make) {
        if (!this.body) return make();
        const isTable = el.localName === 'table';
        const name = attr(el, isTable ? 'table:style-name' : 'text:style-name') || '';
        const props = isTable ? this.styles.props('table', 'table', name) : this.styles.paragraph(name).props;
        this.body.before(props, isTable ? this.styles.master('table', name) : this.styles.paragraph(name).master);
        const blocks = make();
        this.body.after(props, blocks);
        return blocks;
    }

    block(el) {
        const name = el.localName;
        if (name === 'p' || name === 'h') return this.place(el, () => this.paragraph(el).blocks);
        if (name === 'list') return this.list(el);
        if (name === 'table') return this.place(el, () => [this.table(el)].filter(Boolean));
        if (name === 'numbered-paragraph') {
            const level = Math.max(1, Math.min(10, Number(attr(el, 'text:level')) || 1));
            const style = attr(el, 'text:style-name') || '';
            const start = attr(el, 'text:start-value');
            const marker = nextMarker(this.styles.listLevels(style), level, this.countsOf(attr(el, 'text:list-id') || style), start === null ? null : Number(start));
            return kids(el).filter(child => ['p', 'h'].includes(child.localName)).flatMap(child => this.place(child, () => this.paragraph(child, marker && { ...marker, level, listStyle: style }).blocks));
        }
        if (name === 'section') {
            if (attr(el, 'text:display') === 'none') { this.seen.hidden++; return []; }
            const columns = this.body && this.styles.columns(attr(el, 'text:style-name') || '');
            if (!columns) return this.children(el);
            this.body.columns(columns);
            const blocks = this.children(el);
            this.body.columns(null);
            return blocks;
        }
        if (INDEXES.has(name)) return this.children(el);
        if (el.namespaceURI === NS.draw) {
            const out = { runs: [], before: [], after: [], state: { space: true } };
            this.drawing(el, out);
            return this.body ? this.body.push([...out.before, ...(out.runs.length ? [{ type: 'para', runs: out.runs }] : []), ...out.after])
                : [...out.before, ...(out.runs.length ? [{ type: 'para', runs: out.runs }] : []), ...out.after];
        }
        return [];
    }

    children(el) {
        return kids(el).flatMap(child => this.block(child));
    }

    /** 칸·글상자·머리글 안의 블록. 빈 줄은 칸 안에서만 남긴다. */
    blocks(el, keepBlank = false) {
        return groupListItems(this.children(el).filter(block => keepBlank || block.type !== 'blank').map(({ docTitle: _, ...block }) => block));
    }
}

/** 이어진 목록 항목을 한 목록으로 묶고 글머리표 글자를 붙인다. */
function groupListItems(blocks) {
    const bullets = blocks.filter(block => block.type === '_list_item').map(block => block.bullet);
    const out = groupDocxListItems(blocks);
    for (const item of out.filter(block => block.type === 'list').flatMap(block => block.items)) {
        const bullet = bullets.shift();
        if (bullet) item.bullet = bullet;
    }
    return out;
}

// ── 쪽과 구역 ───────────────────────────────────────────────────────

function pageProps(master, styles, seen, parts, shared) {
    const layout = styles.page.layouts.get(attr(master, 'style:page-layout-name'));
    const page = propertiesOf(layout, 'page-layout');
    const area = (kind, name = kind) => {
        const node = kids(master, name)[0];
        if (!node) return null;
        if (attr(node, 'style:display') === 'false') return { text: '', blocks: null, hasPage: false, heightHwp: 0 };
        const reader = new Reader(styles.page, parts, shared);
        let side = null;
        reader.onPageNumber = () => {};
        // 쪽 번호는 한글의 쪽 번호로 넣는다. "- 3 -", "3 / 10쪽"의 남은 장식은 지운다.
        const clean = slot => (text) => {
            if (!text.includes(PAGE_MARK)) return text;
            side = side || slot;
            return withoutPageMark(text.replaceAll(PAGE_MARK, ''));
        };
        const builder = areaBuilder();
        const paragraph = (raw, align) => {
            // 탭으로 나눈 글이면 번호가 든 조각의 순서가 자리다.
            const at = raw.split('\t').findIndex(part => part.includes(PAGE_MARK));
            builder.paragraph(raw, align, clean(align === 'left' && at > 0 ? ['left', 'center', 'right'][Math.min(at, 2)] : align));
        };
        const alignOfBlock = block => (['center', 'right'].includes(block.align) ? block.align : 'left');
        for (const block of reader.blocks(node)) {
            if (block.type === 'image') builder.pictures([{ ...block, align: alignOfBlock(block) }]);
            else if (block.type === 'table') for (const row of [block.header, ...block.rows]) {
                builder.row(row.map((cell, i) => cell.blocks.map(item => ({
                    align: alignOfBlock(item), pictures: item.type === 'image' ? [{ ...item, align: alignOfBlock(item) }] : [],
                    text: item.type === 'image' ? '' : clean(row.length === 1 ? alignOfBlock(item) : i === 0 ? 'left' : i === row.length - 1 ? 'right' : 'center')(docxBlockText(item).replace(/\s+/g, ' ').trim()),
                }))));
            } else if (block.type === 'list') for (const item of block.items) paragraph(item.text, 'left');
            else paragraph(docxBlockText(block), alignOfBlock(block));
        }
        const { text, blocks } = builder.done();
        const found = { text, blocks, hasPage: !!side, side };
        seen.headerPictures = (seen.headerPictures || 0) + reader.seen.lostPictures + reader.seen.lostObjects;
        const size = propertiesOf(kids(layout, `${kind}-style`)[0], 'header-footer');
        const spacing = lengthHwp(size[kind === 'header' ? 'fo:margin-bottom' : 'fo:margin-top']) || 0;
        const height = lengthHwp(size['svg:height']) || lengthHwp(size['fo:min-height']) || 0;
        return { ...found, heightHwp: Math.max(height, docxAreaHeight(found)) + spacing };
    };
    // 왼쪽 쪽(header-left)은 짝수 쪽이고, 첫 쪽(header-first)은 그 쪽 모양이 시작하는 쪽이다. 적지 않은 것은 보통 쪽과 같다.
    const variants = { default: {}, first: {}, even: {} };
    for (const kind of ['header', 'footer']) {
        variants.default[kind] = area(kind);
        variants.first[kind] = area(kind, `${kind}-first`) || variants.default[kind];
        variants.even[kind] = area(kind, `${kind}-left`) || variants.default[kind];
    }
    const tallest = kind => Math.max(0, ...Object.values(variants).map(variant => variant[kind]?.heightHwp || 0));
    const width = lengthHwp(page['fo:page-width']);
    const height = lengthHwp(page['fo:page-height']);
    const marginsHwp = { header: tallest('header'), footer: tallest('footer') };
    for (const side of ['left', 'right', 'top', 'bottom']) {
        const value = lengthHwp(page[`fo:margin-${side}`] ?? page['fo:margin']);
        if (value >= 0 && value !== null) marginsHwp[side] = value;
    }
    const columns = readColumns(kids(layout, 'page-layout-properties')[0]);
    const pageSetup = width > 0 && height > 0
        ? { widthHwp: Math.min(width, height), heightHwp: Math.max(width, height), orientation: width > height ? 'landscape' : 'portrait', marginsHwp } : null;
    for (const variant of Object.values(variants)) for (const kind of ['header', 'footer']) {
        if (variant[kind]) variant[kind] = { ...variant[kind], blocks: placeDocxArea(variant[kind].blocks, kind, pageSetup) };
    }
    const has = which => ['header', 'footer'].some(kind => kids(master, `${kind}-${which}`).length);
    return {
        ...(pageSetup ? { pageSetup } : {}),
        ...areaProps(variants.default),
        ...docxSpecialPages(variants, has('first'), has('left'), false),
        ...(columns ? { columns } : {}),
    };
}

/** 보통 쪽의 머리글·바닥글 → IR 값 */
function areaProps({ header, footer }) {
    return {
        ...(header?.text ? { header: header.text } : {}),
        ...(header?.blocks ? { headerBlocks: header.blocks } : {}),
        ...(footer?.text ? { footer: footer.text } : {}),
        ...(footer?.blocks ? { footerBlocks: footer.blocks } : {}),
        ...(header?.hasPage || footer?.hasPage ? { pageNumber: (footer?.hasPage ? footer : header).side } : {}),
    };
}

/** 본문을 차례로 읽으며 쪽 나눔과 구역(마스터 쪽)을 IR에 적는다. */
class Body {
    constructor(ir, styles, seen, parts, shared) {
        this.parts = parts;
        this.shared = shared;
        this.ir = ir;
        this.styles = styles;
        this.seen = seen;
        this.pages = new Map();
        this.sizes = { lines: new Map() };
        this.master = null;
        this.pending = null;
        this.started = false;
    }

    find(name) { return this.styles.masters.find(node => attr(node, 'style:name') === name) || null; }

    propsOf(master) {
        if (!this.pages.has(master)) this.pages.set(master, pageProps(master, this.styles, this.seen, this.parts, this.shared));
        return this.pages.get(master);
    }

    start(master, extra = {}) {
        this.master = master || this.find('Standard') || this.styles.masters[0] || null;
        Object.assign(this.ir, this.master ? this.propsOf(this.master) : {}, extra);
        this.started = true;
    }

    /** 첫 쪽 전용 마스터처럼 다음 쪽부터 다른 마스터로 넘어가는 경우 */
    nextMaster() {
        const next = this.find(attr(this.master, 'style:next-style-name') || '');
        // 왼쪽·오른쪽이 번갈아 나오는 마스터는 하나로 본다.
        return next && next !== this.master && this.find(attr(next, 'style:next-style-name') || '') !== this.master ? next : null;
    }

    before(props, masterName) {
        const number = Number(props['style:page-number']);
        const extra = Number.isInteger(number) && number > 0 ? { pageStart: number } : {};
        const named = this.find(masterName);
        if (!this.started) { this.start(named, extra); return; }
        const breaks = { page: 'page', 'even-page': 'page', 'odd-page': 'page', column: 'column' }[props['fo:break-before']];
        if (!named && breaks !== 'page') { this.pending = breaks || this.pending; return; }
        const master = named || this.nextMaster() || this.master;
        this.turned = true;
        const changed = master !== this.master && JSON.stringify(this.propsOf(master)) !== JSON.stringify(this.propsOf(this.master));
        this.master = master;
        if (!changed && !extra.pageStart) { this.pending = 'page'; return; }
        this.pending = null;
        this.ir.blocks.push({ type: 'section', ...(master ? this.propsOf(master) : {}), ...extra });
    }

    after(props, blocks) {
        this.push(blocks);
        if (props['fo:break-after'] === 'page' || props['fo:break-after'] === 'column') this.pending = props['fo:break-after'];
    }

    push(blocks) {
        // 쪽 나눔을 달려고 둔 빈 문단은 빈 줄이 아니다.
        const list = this.pending ? blocks.filter(block => block.type !== 'blank') : blocks;
        if (list.length && this.pending) { list[0].breakBefore = this.pending; this.pending = null; }
        this.ir.blocks.push(...list);
        return [];
    }

    /** 단이 있는 구획. 같은 쪽에서 단만 바꾼다. */
    columns(columns) {
        const { firstPage: _, ...props } = this.master ? this.propsOf(this.master) : {};
        if (!this.started) {
            this.start(null, { columns: { ...columns, balanced: true } });
            return;
        }
        this.ir.blocks.push({ type: 'section', ...props, ...(columns ? { columns: { ...columns, balanced: true } } : {}), continuous: true });
    }

    /** 첫 쪽 전용 마스터로 끝까지 갔으면 나머지 쪽의 머리글을 쓰고, 그 마스터의 것은 첫 쪽에만 둔다. */
    finish() {
        const next = !this.turned && this.nextMaster();
        if (!next) return;
        const [own, rest] = [this.propsOf(this.master), this.propsOf(next)];
        const keys = ['header', 'headerBlocks', 'footer', 'footerBlocks', 'pageNumber', 'evenPage'];
        for (const key of keys) {
            if (rest[key]) this.ir[key] = rest[key];
            else delete this.ir[key];
        }
        const view = props => Object.fromEntries(['header', 'footer'].map(kind => [kind,
            { text: props[kind] || '', blocks: props[`${kind}Blocks`] || null, ...(kind === 'footer' && props.pageNumber ? { hasPage: true, side: props.pageNumber } : {}) }]));
        delete this.ir.firstPage;
        Object.assign(this.ir, docxSpecialPages({ default: view(rest), first: view(own) }, true, false, true));
    }

    weigh(style, length) {
        const raw = style.props['fo:line-height'] || '';
        // ODF의 100%는 글꼴이 정한 줄 높이(글자 크기의 1.3배쯤)이고, 한글의 100%는 글자 크기다.
        const percent = /%$/.test(raw) ? parseFloat(raw) * 1.3 : (lengthHwp(raw) || 0) / style.format.size[1];
        if (percent > 0) this.sizes.lines.set(Math.round(percent), (this.sizes.lines.get(Math.round(percent)) || 0) + length);
    }
}

const heaviest = map => [...map].sort((a, b) => b[1] - a[1])[0]?.[0];

/** 본문에서 가장 많이 쓴 글자 크기를 기본으로 삼고, 그 크기의 run에서는 크기를 뺀다. */
function settleTypography(ir, lines, fallbackPt) {
    const groups = { body: [], cell: [] };
    const collect = (blocks, group) => {
        for (const block of blocks) {
            if (block.type === 'table') for (const cell of [block.header, ...block.rows].flat()) collect(cell.blocks, groups.cell);
            else if (block.type === 'quote') collect(block.blocks, group);
            else for (const item of block.items || [block]) group.push(...(item.runs || []));
        }
    };
    collect(ir.blocks, groups.body);
    const weights = new Map();
    for (const run of groups.body.some(run => run.sizePt) ? groups.body : groups.cell) if (run.sizePt) weights.set(run.sizePt, (weights.get(run.sizePt) || 0) + run.text.length);
    const base = heaviest(weights) || fallbackPt;
    for (const run of [...groups.body, ...groups.cell]) if (run.sizePt === base) run.sizePt = null;
    const line = heaviest(lines);
    ir.typography = { baseFontSizePt: base, ...(line ? { lineSpacingPercent: Math.max(100, Math.min(300, line)) } : {}) };
}

export async function parseOdt(arrayBuffer, docType = 'plain') {
    if (typeof JSZip === 'undefined') throw new Error('JSZip 미로드: ODT 처리 불가');
    const pack = await openPackage(arrayBuffer);
    const contentDoc = parseXmlPart(await pack.read('content.xml'), 'content.xml');
    const stylesXml = await pack.read('styles.xml');
    let stylesDoc = null;
    // 스타일이 깨져도 글은 옮긴다. 모양이 빠진 것은 아래에서 알린다.
    try { if (stylesXml) stylesDoc = parseXmlPart(stylesXml, 'styles.xml'); } catch (_) { /* 아래 안내 */ }

    const officeBody = kids(contentDoc.documentElement, 'body')[0];
    const text = kids(officeBody, 'text')[0];
    if (!text) throw new Error(officeBody && kids(officeBody)[0] ? wrongKind(kids(officeBody)[0].localName) : 'ODT 본문(office:text)이 없습니다. 유효한 ODT 파일이 아닙니다.');

    const ir = emptyIR('', docType);
    ir.schemaVersion = 2;
    const styles = createStyles(stylesDoc, contentDoc);
    const reader = new Reader(styles.content, await loadParts(contentDoc, pack));
    const pageParts = stylesDoc ? await loadParts(stylesDoc, pack) : { pictures: new Map(), math: new Map() };
    const body = reader.body = new Body(ir, styles, reader.seen, pageParts, reader.shared);
    // LibreOffice는 이 설정이 켜진 문서에서만 문단 사이의 아래·위 간격을 더한다.
    reader.shared.addsGaps = /config:name="AddParaTableSpacing"[^>]*>\s*true/.test(await pack.read('settings.xml'));
    let count = 0;
    for (const node of kids(text)) {
        if (++count % 40 === 0) await uiYield();
        reader.block(node);
    }
    if (!body.started) body.start(null);
    body.finish();

    ir.blocks = groupListItems(ir.blocks);
    settleParaGaps(ir.blocks, { adds: reader.shared.addsGaps });
    while (ir.blocks.at(-1)?.type === 'blank' && !ir.blocks.at(-1).breakBefore) ir.blocks.pop();
    settleTypography(ir, body.sizes.lines, styles.content.paragraph('Standard').format.size[1]);
    // 제목 스타일의 첫 문단은 문서 제목이다(DOCX와 같은 규칙).
    const title = ir.blocks.findIndex(block => block.docTitle);
    if (title !== -1) {
        promoteHeading(ir, ir.blocks[title]);
        ir.blocks.splice(title, 1);
    }
    for (const block of ir.blocks) delete block.docTitle;
    stripInvisibleWhiteRuns(ir.blocks);

    const { seen } = reader;
    addNotice(ir, 'ODT_STYLES_MISSING', '문서의 스타일을 읽지 못해 글자 모양과 용지 설정이 빠졌을 수 있습니다. 원본과 견주어 확인해 주세요.', stylesDoc ? 0 : 1);
    addNotice(ir, 'IMAGE_NOT_EMBEDDED', IMAGE_LOST_MESSAGE, seen.lostPictures);
    addNotice(ir, 'TEXT_BOX_FLATTENED', '글상자의 글을 본문 문단으로 옮겼습니다. 글상자의 위치와 테두리는 옮기지 않으니 글의 순서를 확인해 주세요.', seen.boxes);
    addNotice(ir, 'EQUATION_KEPT_AS_TEXT', '한글 수식으로 바꾸지 못한 수식은 한 줄 글자로 남겼습니다. 원본과 견주어 확인해 주세요.', seen.equations);
    addNotice(ir, 'ODT_OBJECT_FLATTENED', '끼워 넣은 차트나 표 계산 개체는 파일에 든 미리 보기 그림으로 옮겼습니다. 한글에서 편집할 수 없습니다.', seen.previews);
    addNotice(ir, 'ODT_OBJECT_SKIPPED', '옮기지 못한 차트나 끼워 넣은 개체가 있습니다. 원본에서 그림으로 바꿔 넣은 뒤 다시 변환해 주세요.', seen.lostObjects);
    addNotice(ir, 'ODT_SHAPE_SKIPPED', '글이 없는 선·도형은 옮기지 않았습니다. 필요하면 원본에서 그림으로 바꿔 넣어 주세요.', seen.shapes);
    addNotice(ir, 'ODT_COMMENT_SKIPPED', '원본의 주석(메모)은 옮기지 않았습니다.', seen.comments);
    addNotice(ir, 'ODT_HIDDEN_SKIPPED', '원본에서 숨긴 글은 옮기지 않았습니다.', seen.hidden);
    noteFirstPageBoxes(ir);
    addNotice(ir, 'ODT_HEADER_PICTURE_SKIPPED', '머리글·바닥글의 그림이나 개체 일부를 옮기지 못했습니다. 한글에서 다시 넣어 주세요.', seen.headerPictures || 0);
    addNotice(ir, 'ODT_HEADING_NOTE_MOVED', '제목에 달린 각주는 제목 바로 아래 문단으로 옮겼습니다.', seen.headingNotes);
    return ir;
}
