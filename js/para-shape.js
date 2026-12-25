/* ===================================================================
 * [para-shape.js] 워드·ODT의 문단 들여쓰기·간격·줄 간격·탭 → IR `paraShape`
 * ===================================================================
 * 한글과 워드는 같은 값을 다르게 센다. 그 차이를 여기서 풀고 한글 값만 적는다.
 *  - 줄 간격: 워드의 1줄은 글꼴이 정한 높이이고, 한글의 100%는 글자 크기다.
 *  - 문단 사이: 워드는 앞 문단의 아래와 뒤 문단의 위 가운데 큰 쪽만, 한글은 둘을 더한다.
 *  - 줄 나눔: 워드는 한글도 낱말째 넘긴다. 한글 파일에서 그 값은 이름과 달리 BREAK_WORD다(한글 2024 실측).
 *  - 내어쓰기: 워드의 왼쪽 들여쓰기는 둘째 줄 자리이고, 한글은 첫 줄 자리다.
 * =================================================================== */

'use strict';

const children = (el, name) => Array.from(el?.childNodes || []).filter(node => node.nodeType === 1 && (!name || node.localName === name));
const child = (el, name) => children(el, name)[0];
const attr = (el, name) => Array.from(el?.attributes || []).find(item => item.localName === name)?.value;
const isOn = value => value !== undefined && !/^(?:0|false|off)$/i.test(value);
const toHwp = twip => Math.round(twip * 5);

export const CJK = /[\u1100-\u11FF\u3000-\u318F\u3400-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const ALIGN = { left: 'LEFT', start: 'LEFT', center: 'CENTER', right: 'RIGHT', end: 'RIGHT', both: 'JUSTIFY', justify: 'JUSTIFY', distribute: 'DISTRIBUTE', thaiDistribute: 'DISTRIBUTE', lowKashida: 'JUSTIFY', mediumKashida: 'JUSTIFY', highKashida: 'JUSTIFY' };
const TAB_TYPES = { left: 'LEFT', start: 'LEFT', center: 'CENTER', right: 'RIGHT', end: 'RIGHT', decimal: 'DECIMAL', char: 'DECIMAL' };
const TAB_LEADERS = { dot: 'DOT', middleDot: 'DOT', dotted: 'DOT', hyphen: 'DASH', dash: 'DASH', underscore: 'SOLID', heavy: 'SOLID', solid: 'SOLID' };
const AUTO_SPACE_HWP = 1400;

/** 1줄의 높이 ÷ 글자 크기. 워드 2024에서 글꼴마다 잰 값이고, 모르는 글꼴은 가장 흔한 값을 쓴다. */
const KOREAN_FONTS = [[/맑은 ?고딕|malgun/i, 1.73], [/함초롬|HCR/i, 1.69], [/나눔고딕(?!코딩)|nanum ?gothic(?! ?coding)/i, 1.5], [/pretendard/i, 1.55], [/휴먼명조/i, 1.37],
    [/[가-힣]|batang|gulim|dotum|gungsuh|nanum|^HY/i, 1.3]];
const LATIN_FONTS = [[/calibri|aptos/i, 1.22], [/cambria/i, 1.17], [/times|arial/i, 1.15]];
const lookUp = (table, name) => table.find(([pattern]) => pattern.test(name))?.[1];

/** 글에 실제로 나온 글자 종류의 글꼴로 정한다. 한 줄에 섞이면 높은 쪽이 줄을 정한다. */
export function lineFactor(text, { latin = '', korean = '' } = {}) {
    const hasKorean = CJK.test(text);
    const west = lookUp(KOREAN_FONTS, latin) || lookUp(LATIN_FONTS, latin) || 1.2;
    const east = lookUp(KOREAN_FONTS, korean) || 1.3;
    return hasKorean ? Math.max(east, /[A-Za-z0-9]/.test(text) ? west : 0) : west;
}

/** 줄 간격 → 한글의 종류와 값. 비율은 글자 크기 기준이다. */
function lineSpacing({ line = 240, rule = 'auto' }, sizePt, factor, pitchHwp = 0) {
    if (rule === 'exact' && line > 0) return { spacingType: 'FIXED', spacing: toHwp(line) };
    const size = sizePt * 100;
    let natural = size * factor;
    if (pitchHwp > 0) natural = Math.ceil(natural / pitchHwp - 0.01) * pitchHwp;
    if (rule === 'atLeast' && toHwp(line) > natural) return { spacingType: 'AT_LEAST', spacing: toHwp(line) };
    return { spacingType: 'PERCENT', spacing: Math.max(50, Math.min(500, Math.round(natural * (rule === 'auto' ? line / 240 : 1) / size * 100))) };
}

// 문단 사이를 정하려면 앞뒤 문단을 함께 봐야 한다. 그때까지 원본 값을 모양 옆에 둔다.
const gaps = new WeakMap();

/** @param {object} props 다 겹친 속성(길이는 HWPUNIT, 줄 간격만 워드 단위) */
export function makeParaShape(props, { sizePt, factor, pitchHwp = 0, styleName = '', hang = '' }) {
    const { left = 0, right = 0, first = 0, before = 0, after = 0, tabs } = props;
    const hanging = Math.max(0, -first);
    const items = Object.entries(tabs || {}).filter(([, tab]) => tab).map(([at, tab]) => ({ posHwp: Number(at), ...tab })).filter(tab => tab.posHwp > 0).sort((a, b) => a.posHwp - b.posHwp);
    const shape = {
        align: props.align || 'LEFT', leftHwp: Math.max(0, Math.round(left - hanging)), rightHwp: Math.max(0, Math.round(right)),
        // 번호는 글자로 들어가므로 번호의 폭만큼만 내어쓴다(hang).
        intentHwp: hang ? 0 : Math.round(first), prevHwp: 0, nextHwp: 0,
        ...lineSpacing(props, sizePt, factor, props.snap === false ? 0 : pitchHwp),
        ...(hang ? { hang } : {}), ...(props.wholeWords === false ? {} : { breakWord: true }), ...(items.length ? { tabs: { items } } : {}),
    };
    // 한글은 칸의 마지막 줄 아래에 줄 간격을 두지 않는다. 그만큼을 칸 여백으로 돌려주려고 남겨 둔다.
    const size = sizePt * 100;
    const lead = Math.max(0, Math.round(shape.spacingType === 'PERCENT' ? (shape.spacing - 100) * sizePt : shape.spacing - size));
    // 워드는 글꼴 몫의 높이를 글자 위아래로 나누고, 배수로 늘린 만큼은 아래에, 고정·최소 간격은 주로 위에 둔다.
    const above = shape.spacingType === 'PERCENT' ? Math.min(lead, Math.max(0, size * (factor - 1) * 0.55)) : lead * 0.75;
    gaps.set(shape, { lead: { top: Math.round(above), bottom: lead - Math.round(above) }, before: Math.max(0, Math.round(before)), after: Math.max(0, Math.round(after)), contextual: !!props.contextual, styleName, autoBefore: !!props.autoBefore, autoAfter: !!props.autoAfter });
    return shape;
}

/** 그림만 있는 문단의 앞뒤 간격 {prevHwp, nextHwp}. 한 문단에 그림이 여럿이면 처음과 끝에만 있다. */
export function makePictureGap(shape, isFirst, isLast) {
    const own = gaps.get(shape);
    const gap = { prevHwp: 0, nextHwp: 0 };
    gaps.set(gap, { ...own, lead: null, ...(isFirst ? {} : { before: 0, autoBefore: false }), ...(isLast ? {} : { after: 0, autoAfter: false }) });
    return gap;
}

/**
 * 이어진 문단끼리 간격을 정한다. 표·그림·상자를 사이에 두면 서로 상관하지 않는다.
 * @param {object[]} blocks 목록을 묶은 뒤의 IR 블록
 * @param {{inCell?:boolean, adds?:boolean}} options adds: 앞뒤 간격을 더하는 문서(LibreOffice)
 */
export function settleParaGaps(blocks, { inCell = false, adds = false } = {}) {
    let previous = null;
    const shapeOf = block => block.paraShape || block.paraGap;
    const flat = blocks.flatMap(block => (block.type === 'list' ? block.items : [block]));
    flat.forEach((block, i) => {
        const shape = shapeOf(block);
        const own = shape && gaps.get(shape);
        if (!own) { previous = null; return; }
        let before = own.autoBefore ? (inCell && i === 0 ? 0 : AUTO_SPACE_HWP) : own.before;
        let after = own.autoAfter ? (inCell && i === flat.length - 1 ? 0 : AUTO_SPACE_HWP) : own.after;
        const next = flat[i + 1] && gaps.get(shapeOf(flat[i + 1]));
        if (own.contextual && next?.styleName === own.styleName) after = 0;
        if (own.contextual && previous?.styleName === own.styleName) before = 0;
        shape.nextHwp = after;
        shape.prevHwp = previous && !adds ? Math.max(0, before - previous.after) : before;
        previous = { styleName: own.styleName, after };
    });
}

/** 한글이 칸 끝에서 버리는 높이: 마지막 줄의 줄 간격과 마지막 문단의 아래 간격. 표·그림으로 끝나는 칸은 null */
export function lastLineLead(blocks) {
    const last = blocks.at(-1);
    const block = last?.type === 'list' ? last.items.at(-1) : last;
    const lead = block?.paraShape && gaps.get(block.paraShape)?.lead;
    return lead ? { top: lead.top, bottom: lead.bottom + block.paraShape.nextHwp } : null;
}

// ── 워드 ────────────────────────────────────────────────────────────

/** w:pPr에 적힌 것만 읽는다. 적지 않은 속성은 물려받는다. */
export function readWordProps(pPr) {
    const out = {};
    if (!pPr) return out;
    const number = (el, ...names) => {
        for (const name of names) { const raw = attr(el, name); if (raw !== undefined && Number.isFinite(parseFloat(raw))) return parseFloat(raw); }
        return undefined;
    };
    const set = (key, value) => { if (value !== undefined) out[key] = value; };
    const hwp = value => (value === undefined ? undefined : toHwp(value));
    const ind = child(pPr, 'ind');
    set('left', hwp(number(ind, 'left', 'start')));
    set('right', hwp(number(ind, 'right', 'end')));
    const hanging = number(ind, 'hanging');
    set('first', hwp(hanging !== undefined ? -hanging : number(ind, 'firstLine')));
    const spacing = child(pPr, 'spacing');
    set('before', hwp(number(spacing, 'before')));
    set('after', hwp(number(spacing, 'after')));
    if (attr(spacing, 'beforeAutospacing') !== undefined) out.autoBefore = isOn(attr(spacing, 'beforeAutospacing'));
    if (attr(spacing, 'afterAutospacing') !== undefined) out.autoAfter = isOn(attr(spacing, 'afterAutospacing'));
    set('line', number(spacing, 'line'));
    if (out.line !== undefined) out.rule = attr(spacing, 'lineRule') || 'auto';
    const flag = (name) => { const el = child(pPr, name); return el && isOn(attr(el, 'val') ?? '1'); };
    set('contextual', flag('contextualSpacing'));
    set('snap', flag('snapToGrid'));
    const wrap = flag('wordWrap');
    set('wholeWords', wrap);
    set('align', ALIGN[attr(child(pPr, 'jc'), 'val')]);
    const tabs = children(child(pPr, 'tabs'), 'tab');
    if (tabs.length) out.tabs = Object.fromEntries(tabs.map(tab => [toHwp(number(tab, 'pos') || 0), TAB_TYPES[attr(tab, 'val')] ? { type: TAB_TYPES[attr(tab, 'val')], leader: TAB_LEADERS[attr(tab, 'leader')] || 'NONE' } : null]));
    return out;
}

/** 뒤에 온 것이 앞의 것을 덮는다. 탭은 자리마다 따로 덮고, 지운 자리는 null이다. */
export const mergeParaProps = (...list) => list.reduce((all, props) => (props ? { ...all, ...props, ...(props.tabs ? { tabs: { ...all.tabs, ...props.tabs } } : {}) } : all), {});

/** 테마 글꼴 이름표(minorEastAsia 등) → 글꼴 이름 */
function themeFonts(themeDoc) {
    const out = {};
    for (const kind of ['major', 'minor']) {
        const fonts = Array.from(themeDoc?.getElementsByTagName('*') || []).find(el => el.localName === `${kind}Font`);
        const face = name => attr(child(fonts, name), 'typeface') || '';
        out[`${kind}HAnsi`] = out[`${kind}Ascii`] = face('latin');
        out[`${kind}EastAsia`] = face('ea') || attr(children(fonts, 'font').find(el => attr(el, 'script') === 'Hang'), 'typeface') || '';
    }
    return out;
}

/**
 * DOCX 한 벌의 문단 모양을 구하는 함수를 만든다.
 * 겹치는 순서: 문서 기본값 → 표 스타일 → 문단 스타일(부모부터) → 번호 수준 → 문단에 직접 적은 것
 */
export function createWordShapes({ stylesDoc = null, themeDoc = null, styleLevelProps = () => null }) {
    const theme = themeFonts(themeDoc);
    const readFonts = (rPr) => {
        const el = child(rPr, 'rFonts');
        const pick = (name, themed) => theme[attr(el, themed)] || attr(el, name);
        const [latin, korean] = [pick('ascii', 'asciiTheme') || pick('hAnsi', 'hAnsiTheme'), pick('eastAsia', 'eastAsiaTheme')];
        return { ...(latin ? { latin } : {}), ...(korean ? { korean } : {}) };
    };
    const nodes = new Map();
    let normal = '';
    const all = Array.from(stylesDoc?.getElementsByTagName('*') || []);
    for (const el of all) {
        if (el.localName !== 'style') continue;
        nodes.set(attr(el, 'styleId'), el);
        if (attr(el, 'type') === 'paragraph' && isOn(attr(el, 'default'))) normal = attr(el, 'styleId');
    }
    const defaults = all.find(el => el.localName === 'docDefaults');
    const base = {
        props: readWordProps(child(child(defaults, 'pPrDefault'), 'pPr')),
        fonts: readFonts(child(child(defaults, 'rPrDefault'), 'rPr')),
    };
    const known = new Map();
    const styleOf = (id, seen = new Set()) => {
        if (known.has(id)) return known.get(id);
        const node = nodes.get(id);
        if (!node || seen.has(id)) return { props: {}, bare: {}, fonts: {} };
        seen.add(id);
        const parent = styleOf(attr(child(node, 'basedOn'), 'val'), seen);
        const own = readWordProps(child(node, 'pPr'));
        // 스타일에 걸린 번호의 자리는 부모 스타일보다 앞서고 스타일에 적은 들여쓰기보다 뒤진다. bare는 번호를 뺀 모양이다.
        const style = { props: mergeParaProps(parent.props, styleLevelProps(id), own), bare: mergeParaProps(parent.bare, own), fonts: { ...parent.fonts, ...readFonts(child(node, 'rPr')) } };
        known.set(id, style);
        return style;
    };
    return {
        /**
         * @param {Element} pNode w:p
         * @param {{text:string, sizePt:number, pitchHwp?:number, tableProps?:object, levelProps?:object, unnumbered?:boolean, hang?:string}} facts
         */
        shape(pNode, { text, sizePt, pitchHwp = 0, tableProps = null, levelProps = null, unnumbered = false, hang = '' }) {
            const pPr = child(pNode, 'pPr');
            const styleName = attr(child(pPr, 'pStyle'), 'val') || normal;
            const style = styleOf(styleName);
            const props = mergeParaProps(base.props, tableProps, unnumbered ? style.bare : style.props, levelProps, readWordProps(pPr));
            const firstRun = Array.from(pNode.getElementsByTagName('*')).find(el => el.localName === 'r' && children(el, 't').some(t => t.textContent.trim()));
            // 문단 기호의 글꼴은 빈 문단과, 글꼴을 다른 데 적지 않은 문단에만 쓴다.
            const mark = readFonts(child(pPr, 'rPr'));
            const fonts = firstRun ? { ...mark, ...base.fonts, ...style.fonts, ...readFonts(child(firstRun, 'rPr')) } : { ...base.fonts, ...style.fonts, ...mark };
            return makeParaShape(props, { sizePt, factor: lineFactor(text, fonts), pitchHwp, styleName, hang });
        },
    };
}

// ── ODT ─────────────────────────────────────────────────────────────

/** fo: 속성(style:paragraph-properties) → makeParaShape()의 속성. @param {(raw:string)=>number|null} length 길이 → HWPUNIT */
export function readOdfProps(props, length) {
    const read = name => length(props[`fo:${name}`] ?? (name.startsWith('margin-') ? props['fo:margin'] : undefined)) || 0;
    const raw = props['fo:line-height'] || '';
    const least = length(props['style:line-height-at-least']) || 0;
    const line = /%$/.test(raw) ? { line: parseFloat(raw) * 2.4 } : length(raw) > 0 ? { line: length(raw) / 5, rule: 'exact' } : least > 0 ? { line: least / 5, rule: 'atLeast' } : {};
    return {
        left: read('margin-left'), right: read('margin-right'), before: read('margin-top'), after: read('margin-bottom'), first: read('text-indent'),
        contextual: props['style:contextual-spacing'] === 'true' || props['loext:contextual-spacing'] === 'true',
        align: ALIGN[props['fo:text-align']], ...line,
    };
}

/** 번호 수준의 자리(text:list-level-style-*) → {left, first}. 적지 않았으면 null */
export function readOdfLevel(level, length) {
    const place = child(level, 'list-level-properties');
    if (!place) return null;
    const label = child(place, 'list-level-label-alignment');
    if (label) return { left: length(attr(label, 'margin-left')) || 0, first: length(attr(label, 'text-indent')) || 0 };
    const width = length(attr(place, 'min-label-width')) || 0;
    return { left: (length(attr(place, 'space-before')) || 0) + width, first: -width };
}

/** style:tab-stops → 탭. 자리는 문단의 왼쪽 여백에서 잰다. */
export function readOdfTabs(stops, length, left) {
    const tabs = children(stops, 'tab-stop').map((stop) => {
        const style = attr(stop, 'leader-style') || 'none';
        const leader = style === 'none' ? (attr(stop, 'leader-text') || '').trim() && 'DOT' : { dotted: 'DOT', dash: 'DASH' }[style] || 'SOLID';
        return [Math.round((length(attr(stop, 'position')) || 0) + left), { type: TAB_TYPES[attr(stop, 'type') || 'left'] || 'LEFT', leader: leader || 'NONE' }];
    });
    return tabs.length ? { tabs: Object.fromEntries(tabs) } : {};
}

/** 구역의 줄 격자(w:docGrid) 간격. 격자에 맞추지 않는 구역이면 0 */
export function docGridPitch(sectPr) {
    const grid = child(sectPr, 'docGrid');
    return ['lines', 'linesAndChars', 'snapToChars'].includes(attr(grid, 'type')) ? toHwp(parseFloat(attr(grid, 'linePitch')) || 0) : 0;
}
