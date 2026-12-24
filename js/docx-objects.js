/* ===================================================================
 * [docx-objects.js] 오피스 차트 → 한글 차트와 값 표, 스마트아트 → 글 목록
 * ===================================================================
 * 한글의 차트 개체는 오피스와 같은 차트 XML을 쓴다. 그대로 넣고, 저장된 값은 표로도 적는다.
 * 스마트아트는 모양을 옮기지 않고 적힌 글과 상하 관계를 읽는다.
 * 읽을 수 없으면 null을 돌려준다. 부르는 쪽이 빠졌다고 알린다.
 * ===================================================================*/

'use strict';

const MAX_ROWS = 500;

const kids = (node, name) => Array.from(node?.childNodes || []).filter(child => child.nodeType === 1 && (!name || child.localName === name));
const kid = (node, ...path) => path.reduce((at, name) => kids(at, name)[0], node);
/** 이름이 같은 모든 후손. 명령줄의 작은 XML 파서에는 getElementsByTagName이 없어 직접 내려간다. */
function all(node, name, out = []) {
    for (const child of kids(node)) {
        if (child.localName === name) out.push(child);
        all(child, name, out);
    }
    return out;
}
const val = node => node?.getAttribute('val') ?? '';
const richText = node => all(node, 'p').map(p => all(p, 't').map(t => t.textContent).join('')).filter(line => line.trim()).join('\n');

/** 엑셀 날짜 번호 → 연-월-일 */
const serialDate = serial => new Date(Math.round((serial - 25569) * 86400000)).toISOString().slice(0, 10);

/** 저장된 값을 차트의 숫자 서식에 맞춘 글자로. 4.4000000000000004 같은 계산 찌꺼기는 걷는다. */
function formatValue(raw, format) {
    const number = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(number)) return raw;
    const code = (format || '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '').split(';')[0];
    if (/[yd]/i.test(code) && number > 0) return serialDate(number);
    const digits = /\.(0+)/.exec(code)?.[1].length;
    const scaled = Number((/%/.test(code) ? number * 100 : number).toPrecision(12));
    const fixed = /0/.test(code) ? { minimumFractionDigits: digits || 0, maximumFractionDigits: digits || 0 } : { maximumFractionDigits: 10 };
    return scaled.toLocaleString('en-US', { useGrouping: /,/.test(code), ...fixed }) + (/%/.test(code) ? '%' : '');
}

/** c:cat·c:val·c:xVal·c:yVal·c:tx → 번호 순서대로의 글자 */
function readPoints(node) {
    const levels = all(node, 'lvl');
    if (levels.length) {
        // 여러 단계 항목: 안쪽 단계가 먼저 적혀 있고, 바깥 단계는 묶음의 첫 칸에만 있다.
        const columns = levels.map(level => pointList(level, ''));
        const size = Math.max(...columns.map(column => column.length));
        const filled = columns.map((column, depth) => {
            let last = '';
            return Array.from({ length: size }, (_, i) => (depth ? (last = column[i] || last) : column[i] || ''));
        });
        return Array.from({ length: size }, (_, i) => filled.map(column => column[i]).reverse().filter(Boolean).join(' / '));
    }
    const cache = all(node, 'strCache')[0] || all(node, 'numCache')[0] || all(node, 'strLit')[0] || all(node, 'numLit')[0];
    return cache ? pointList(cache, kid(cache, 'formatCode')?.textContent) : [];
}

function pointList(cache, format) {
    const isNumber = /^num/.test(cache.localName);
    const out = Array.from({ length: Math.min(Number(val(kid(cache, 'ptCount'))) || 0, MAX_ROWS + 1) }, () => '');
    for (const point of kids(cache, 'pt')) {
        const text = kid(point, 'v')?.textContent || '';
        out[Number(point.getAttribute('idx'))] = isNumber ? formatValue(text, point.getAttribute('formatCode') || format) : text;
    }
    return Array.from(out, value => value ?? '');
}

/** 테마 XML → 색 이름별 RGB. 차트의 accent1 같은 이름은 파일마다 다른 색을 가리킨다. */
export function themeColors(doc) {
    const colors = {};
    for (const slot of kids(all(doc, 'clrScheme')[0])) {
        const color = kids(slot)[0];
        const rgb = color?.getAttribute('lastClr') || val(color);
        if (/^[\da-f]{6}$/i.test(rgb)) colors[slot.localName] = rgb;
    }
    return { ...colors, tx1: colors.dk1, bg1: colors.lt1, tx2: colors.dk2, bg2: colors.lt2 };
}

/** 한글에 넣을 차트 XML. 원본 묶음 안의 다른 파일을 가리키는 것을 걷고, 테마 색 이름을 실제 색으로 바꾼다. */
export function cleanChartXml(xml, colors = {}) {
    const text = String(xml || '').replace(/^\uFEFF/, '');
    if (!/<(?:\w+:)?chartSpace[\s>]/.test(text) || /<!DOCTYPE|<!ENTITY/i.test(text)) return null;
    const clean = text
        .replace(/<c:(externalData|userShapes)\b(?:[^>]*\/>|[\s\S]*?<\/c:\1>)/g, '')
        .replace(/<a:(hlinkClick|hlinkHover|hlinkMouseOver)\b(?:[^>]*\/>|[\s\S]*?<\/a:\1>)/g, '')
        .replace(/<a:blipFill\b[\s\S]*?<\/a:blipFill>/g, '<a:solidFill><a:srgbClr val="808080"/></a:solidFill>')
        .replace(/<a:schemeClr val="(\w+)"(?:\s*\/>|>([\s\S]*?)<\/a:schemeClr>)/g, (token, name, inner = '') => (
            colors[name] ? `<a:srgbClr val="${colors[name]}">${inner}</a:srgbClr>` : token));
    // 남은 참조가 있으면 한글이 읽지 못하는 파일이 될 수 있다. 그때는 값 표만 쓴다.
    return /\sr:(?:id|embed|link|pict)="/.test(clean) ? null : clean;
}

/** 쪽보다 큰 차트는 잘린다. 비율을 지켜 줄인다. 폭은 렌더러가 본문에 맞춘다. */
export function chartBlock(xml, { widthHwp, heightHwp, colors } = {}) {
    const clean = cleanChartXml(xml, colors);
    if (!clean) return null;
    const width = widthHwp > 0 ? widthHwp : 42000;
    const height = heightHwp > 0 ? heightHwp : 21000;
    const scale = Math.min(1, 45000 / height);
    return { type: 'chart', xml: clean, widthHwp: Math.round(width * scale), heightHwp: Math.round(height * scale) };
}

/**
 * 차트 XML → 한글 차트, 제목 문단, 값 표. 항목이 같은 계열은 한 표로 묶는다.
 * 한글 차트를 보여 주지 못하는 프로그램에서도 숫자가 남도록 표를 함께 둔다.
 * @param {object|null} chart chartBlock()의 결과
 */
export function chartToBlocks(doc, chartObject = null) {
    const chart = kid(doc.documentElement, 'chart');
    const groups = new Map();
    for (const series of all(kid(chart, 'plotArea'), 'ser')) {
        const x = kid(series, 'cat') || kid(series, 'xVal');
        const names = readPoints(x);
        const values = readPoints(kid(series, 'val') || kid(series, 'yVal'));
        if (!values.length) continue;
        const labels = Array.from({ length: Math.max(names.length, values.length) }, (_, i) => names[i] || (names.length ? '' : String(i + 1)));
        const key = JSON.stringify(labels);
        if (!groups.has(key)) groups.set(key, { labels, series: [], head: kid(series, 'xVal') ? 'X 값' : '항목' });
        const seriesText = kid(series, 'tx');
        groups.get(key).series.push({ name: readPoints(seriesText)[0] || kid(seriesText, 'v')?.textContent || '', values });
        const sizes = kid(series, 'bubbleSize');
        if (sizes) groups.get(key).series.push({ name: '크기', values: readPoints(sizes) });
    }
    const tooLong = [...groups.values()].some(group => group.labels.length > MAX_ROWS);
    if (!groups.size || (tooLong && !chartObject)) return null;
    const title = kid(chart, 'title');
    const text = richText(title) || readPoints(kid(title, 'tx')).join(' ')
        // 제목 글이 비어 있으면 워드는 계열 이름을 제목으로 보여 준다. 계열이 하나일 때만이다.
        || (title && [...groups.values()][0].series.length === 1 ? [...groups.values()][0].series[0].name : '');
    const label = `[차트] ${text}`.trim();
    return [
        // 제목 줄은 표 바로 위에 둔다. 차트 위에 두면 쪽 끝에 제목만 남기 쉽다.
        ...(chartObject ? [chartObject] : []),
        { type: 'para', text: label, runs: [{ text: label, bold: true }] },
        ...(tooLong ? [] : [...groups.values()]).map(({ labels, series, head }) => ({
            type: 'table',
            header: [head, ...series.map((item, i) => item.name || `계열 ${i + 1}`)],
            rows: labels.map((name, i) => [name, ...series.map(item => item.values[i] ?? '')]),
        })),
    ];
}

/** 스마트아트 XML → 상하 관계를 살린 목록 */
export function diagramToBlocks(doc) {
    const points = new Map(all(doc, 'pt').map(point => [point.getAttribute('modelId'), {
        type: point.getAttribute('type') || 'node', text: richText(kid(point, 't')).replace(/\n/g, ' ').trim(),
    }]));
    const children = new Map();
    for (const link of all(doc, 'cxn')) {
        if ((link.getAttribute('type') || 'parOf') !== 'parOf') continue;
        const from = link.getAttribute('srcId');
        if (!children.has(from)) children.set(from, []);
        children.get(from).push({ id: link.getAttribute('destId'), order: Number(link.getAttribute('srcOrd')) || 0 });
    }
    const items = [];
    const seen = new Set();
    const walk = (id, level) => {
        if (seen.has(id)) return;
        seen.add(id);
        const point = points.get(id);
        const shown = point && ['node', 'asst'].includes(point.type) && point.text;
        if (shown) items.push({ text: point.text, runs: [{ text: point.text }], level: Math.min(level, 2), ordered: false, marker: null, task: false, checked: false, codeBlocks: [] });
        for (const child of (children.get(id) || []).sort((a, b) => a.order - b.order)) walk(child.id, shown ? level + 1 : level);
    };
    for (const [id, point] of points) if (point.type === 'doc') walk(id, 0);
    return items.length ? [{ type: 'list', items }] : null;
}
