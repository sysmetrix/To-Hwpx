/* ===================================================================
 * [docx-objects.js] 워드 차트 → 값 표, 스마트아트 → 글 목록
 * ===================================================================
 * 모양은 옮기지 않는다. 차트는 파일에 저장된 값을, 스마트아트는 적힌 글과 상하 관계를 읽는다.
 * 읽을 수 없으면 null을 돌려준다. 부르는 쪽이 빠졌다고 알린다.
 * ===================================================================*/

'use strict';

const MAX_ROWS = 500;

const kids = (node, name) => Array.from(node?.childNodes || []).filter(child => child.nodeType === 1 && (!name || child.localName === name));
const kid = (node, ...path) => path.reduce((at, name) => kids(at, name)[0], node);
const all = (node, name) => Array.from(node?.getElementsByTagName('*') || []).filter(el => el.localName === name);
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

/** 차트 XML → 제목 문단과 값 표. 항목이 같은 계열은 한 표로 묶는다. */
export function chartToBlocks(doc) {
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
    if (!groups.size || [...groups.values()].some(group => group.labels.length > MAX_ROWS)) return null;
    const title = kid(chart, 'title');
    const text = richText(title) || readPoints(kid(title, 'tx')).join(' ')
        // 제목 글이 비어 있으면 워드는 계열 이름을 제목으로 보여 준다. 계열이 하나일 때만이다.
        || (title && [...groups.values()][0].series.length === 1 ? [...groups.values()][0].series[0].name : '');
    const label = `[차트] ${text}`.trim();
    return [
        { type: 'para', text: label, runs: [{ text: label, bold: true }] },
        ...[...groups.values()].map(({ labels, series, head }) => ({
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
