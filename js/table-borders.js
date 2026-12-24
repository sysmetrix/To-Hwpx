/* ===================================================================
 * [table-borders.js] 워드·ODT 표의 테두리와 워드 표 스타일 → 칸마다의 모양
 * ===================================================================
 * 한글은 칸마다 네 변을 따로 적는다. 워드는 표 스타일 → 표 → 행 → 칸 순서로 덮어쓰고
 * 맞닿은 두 칸의 선이 다르면 굵은 쪽을 그린다. 그 셈을 여기서 끝내고 결과만 `cell.borders`에 적는다.
 * =================================================================== */

'use strict';

import { mergeParaProps, readWordProps } from './para-shape.js';

const SIDES = ['top', 'left', 'bottom', 'right'];
const EDGES = [...SIDES, 'insideH', 'insideV'];
const ALIASES = { left: 'start', right: 'end' };
const WIDTHS = ['0.1', '0.12', '0.15', '0.2', '0.25', '0.3', '0.4', '0.5', '0.6', '0.7', '1.0', '1.5', '2.0', '3.0', '4.0', '5.0'];
const NO_LINE = { type: 'NONE', width: '0.1', color: '#000000' };

const WORD_LINES = {
    double: 'DOUBLE_SLIM', dotted: 'DOT', dashed: 'DASH', dashSmallGap: 'DASH', dotDash: 'DASH_DOT', dashDotStroked: 'DASH_DOT', dotDotDash: 'DASH_DOT_DOT',
    triple: 'SLIM_THICK_SLIM', thinThickThinSmallGap: 'SLIM_THICK_SLIM', thinThickThinMediumGap: 'SLIM_THICK_SLIM', thinThickThinLargeGap: 'SLIM_THICK_SLIM',
    thinThickSmallGap: 'SLIM_THICK', thinThickMediumGap: 'SLIM_THICK', thinThickLargeGap: 'SLIM_THICK',
    thickThinSmallGap: 'THICK_SLIM', thickThinMediumGap: 'THICK_SLIM', thickThinLargeGap: 'THICK_SLIM', doubleWave: 'DOUBLE_SLIM',
};
const CSS_LINES = { double: 'DOUBLE_SLIM', dotted: 'DOT', dashed: 'DASH', 'dot-dash': 'DASH_DOT', 'dot-dot-dash': 'DASH_DOT_DOT' };

const children = (el, name) => Array.from(el?.childNodes || []).filter(node => node.nodeType === 1 && (!name || node.localName === name));
const child = (el, name) => children(el, name)[0];
const attr = (el, name) => Array.from(el?.attributes || []).find(item => item.localName === name)?.value || '';
const isOn = el => !!el && !/^(?:0|false|off)$/i.test(attr(el, 'val') || '1');

const line = (type, mm, color) => ({
    type, width: WIDTHS.reduce((best, value) => (Math.abs(value - mm) < Math.abs(best - mm) ? value : best)),
    color: /^[0-9a-f]{6}$/i.test(color) ? `#${color.toUpperCase()}` : '#000000',
});

/** w:top 같은 테두리 요소 하나. 적지 않았으면 undefined(물려받음), 없음이라고 적었으면 NO_LINE. */
function wordLine(el) {
    if (!el) return undefined;
    const value = attr(el, 'val');
    if (!value || value === 'nil' || value === 'none') return NO_LINE;
    const type = WORD_LINES[value] || 'SOLID';
    // w:sz는 1/8pt이고 겹선에서는 선 하나의 굵기다. 한글은 겹선 전체의 굵기를 적는다.
    return line(type, (Number(attr(el, 'sz')) || 4) / 8 * 25.4 / 72 * (type === 'DOUBLE_SLIM' ? 3 : 1), attr(el, 'color'));
}

/** w:tblBorders·w:tcBorders → {top, left, …}. start·end는 left·right의 다른 이름이다. */
function wordBorders(el) {
    const out = {};
    for (const side of EDGES) {
        const found = wordLine(child(el, side) || (ALIASES[side] && child(el, ALIASES[side])));
        if (found) out[side] = found;
    }
    return out;
}

/** 칸·표의 바탕색. 적지 않았으면 undefined, 비우라고 적었으면 ''. */
function wordFill(props) {
    const shd = child(props, 'shd');
    if (!shd) return undefined;
    const fill = attr(shd, 'fill').replace(/^#/, '').toUpperCase();
    return /^[0-9A-F]{6}$/.test(fill) && fill !== 'FFFFFF' ? fill : '';
}

/** 'fo:border' 값 하나("0.5pt solid #000000") → 선. */
export function cssLine(value) {
    const width = /([\d.]+)\s*(pt|in|cm|mm|px)/.exec(value || '');
    const kind = /\b(none|hidden|solid|double|dotted|dashed|dot-dash|dot-dot-dash|fine-dashed|groove|ridge|inset|outset)\b/.exec(value || '')?.[1];
    if (!width || !kind || kind === 'none' || kind === 'hidden' || !(Number(width[1]) > 0)) return NO_LINE;
    const mm = Number(width[1]) * { pt: 25.4 / 72, in: 25.4, cm: 10, mm: 1, px: 25.4 / 96 }[width[2]];
    return line(CSS_LINES[kind] || (kind === 'fine-dashed' ? 'DASH' : 'SOLID'), mm, /#([0-9a-f]{6})/i.exec(value)?.[1] || '');
}

const weight = item => (!item || item.type === 'NONE' ? 0 : Number(item.width) + (item.type === 'SOLID' ? 0 : 0.001));

/**
 * 맞닿은 칸끼리 선을 맞춰 `cell.borders`를 채운다.
 * @param {{cell:object, row:number, col:number, rowSpan:number, colSpan:number, edges:object}[]} placed
 */
export function settleBorders(placed) {
    const seams = new Map();
    // 칸의 한 변을 격자 한 칸 길이로 나눈 이름들
    const seamsOf = ({ row, col, rowSpan, colSpan }, side) => {
        const across = side === 'top' || side === 'bottom';
        const at = side === 'top' ? row : side === 'bottom' ? row + rowSpan : side === 'left' ? col : col + colSpan;
        return Array.from({ length: across ? colSpan : rowSpan }, (_, i) => (across ? `h${at},${col + i}` : `v${at},${row + i}`));
    };
    for (const item of placed) for (const side of SIDES) {
        const own = item.edges[side] || NO_LINE;
        for (const seam of seamsOf(item, side)) if (!seams.has(seam) || weight(own) > weight(seams.get(seam))) seams.set(seam, own);
    }
    for (const item of placed) {
        // 여러 칸과 맞닿은 변은 한 가지 선만 가질 수 있다. 가장 가는 선을 쓰면 더 굵은 토막은 이웃 칸이 그린다.
        item.cell.borders = Object.fromEntries(SIDES.map(side => [side,
            seamsOf(item, side).map(seam => seams.get(seam)).reduce((a, b) => (weight(b) < weight(a) ? b : a))]));
    }
}

// 뒤로 갈수록 우선한다. 규격(ECMA-376 17.7.6)은 첫 열이 머리행보다 뒤지만 워드는 머리행을 위에 그린다.
const PARTS = ['wholeTable', 'band1Vert', 'band2Vert', 'band1Horz', 'band2Horz', 'firstCol', 'lastCol', 'firstRow', 'lastRow', 'neCell', 'nwCell', 'seCell', 'swCell'];

/** 칸 안쪽 여백(w:tblCellMar) → HWPUNIT */
function marginsOf(el) {
    const out = {};
    for (const side of SIDES) {
        const found = child(el, side) || (ALIASES[side] && child(el, ALIASES[side]));
        const value = parseFloat(attr(found, 'w'));
        if (value >= 0) out[side] = Math.round(value * 5);
    }
    return out;
}

/** styles.xml의 표 스타일 → Map(이름표 → {rowBand, colBand, parts}). 부모 스타일을 먼저 깔고 덮어쓴다. */
export function readTableStyles(stylesDoc) {
    const nodes = new Map(Array.from(stylesDoc.getElementsByTagName('*')).filter(el => el.localName === 'style' && attr(el, 'type') === 'table').map(el => [attr(el, 'styleId'), el]));
    const styles = new Map();
    const part = (el) => {
        const [tblPr, tcPr, rPr] = ['tblPr', 'tcPr', 'rPr'].map(name => child(el, name));
        const color = attr(child(rPr, 'color'), 'val');
        const fill = wordFill(tcPr) ?? wordFill(tblPr);
        return {
            borders: { ...wordBorders(child(tblPr, 'tblBorders')), ...wordBorders(child(tcPr, 'tcBorders')) },
            ...(fill !== undefined ? { fill } : {}),
            ...(/^[0-9a-f]{6}$/i.test(color) ? { color: `#${color.toUpperCase()}` } : {}),
            ...(attr(child(child(el, 'pPr'), 'jc'), 'val') ? { align: { center: 'center', right: 'right', end: 'right' }[attr(child(child(el, 'pPr'), 'jc'), 'val')] || 'left' } : {}),
            ...(child(rPr, 'b') ? { bold: isOn(child(rPr, 'b')) } : {}),
        };
    };
    const resolve = (id, seen = new Set()) => {
        if (styles.has(id)) return styles.get(id);
        const node = nodes.get(id);
        if (!node || seen.has(id)) return null;
        seen.add(id);
        const parent = resolve(attr(child(node, 'basedOn'), 'val'), seen) || { rowBand: 1, colBand: 1, parts: {} };
        const parts = { ...parent.parts };
        const paraProps = mergeParaProps(parent.paraProps, readWordProps(child(node, 'pPr')));
        const cellMargins = { ...parent.cellMargins, ...marginsOf(child(child(node, 'tblPr'), 'tblCellMar')) };
        const add = (name, el) => {
            const own = part(el);
            parts[name] = { ...parts[name], ...own, borders: { ...parts[name]?.borders, ...own.borders } };
        };
        add('wholeTable', node);
        for (const el of children(node, 'tblStylePr')) if (PARTS.includes(attr(el, 'type'))) add(attr(el, 'type'), el);
        const tblPr = child(node, 'tblPr');
        const band = (name, fallback) => Number(attr(child(tblPr, name), 'val') || fallback) || 0;
        const style = { rowBand: band('tblStyleRowBandSize', parent.rowBand), colBand: band('tblStyleColBandSize', parent.colBand), parts, paraProps, cellMargins, isDefault: /^(?:1|true|on)$/i.test(attr(node, 'default')) };
        styles.set(id, style);
        return style;
    };
    for (const id of nodes.keys()) resolve(id);
    return styles;
}

/** 표에 적용된 표 스타일. 적지 않았으면 문서의 기본 표 스타일. 스타일이 없는 문서면 undefined */
export function tableStyleOf(tblNode, styles) {
    return styles?.get(attr(child(child(tblNode, 'tblPr'), 'tblStyle'), 'val')) || [...(styles?.values() || [])].find(style => style.isDefault);
}

/** w:tblLook — 표 스타일의 어느 부분을 켰는지. 옛 파일은 16진수 하나로만 적는다. */
function tableLook(tblPr) {
    const el = child(tblPr, 'tblLook');
    const bits = parseInt(attr(el, 'val') || '0', 16) || 0;
    const flag = (name, bit) => (attr(el, name) ? /^(?:1|true|on)$/i.test(attr(el, name)) : !!(bits & bit));
    return { firstRow: flag('firstRow', 0x20), lastRow: flag('lastRow', 0x40), firstCol: flag('firstColumn', 0x80), lastCol: flag('lastColumn', 0x100), rows: !flag('noHBand', 0x200), cols: !flag('noVBand', 0x400) };
}

/** 칸이 속한 표 스타일 부분들과 그 부분이 차지하는 범위[위, 왼쪽, 아래, 오른쪽] */
function partsAt({ row, col, colSpan }, nRows, nCols, look, style) {
    const right = col + colSpan;
    const [first, last] = [look.firstRow && row === 0, look.lastRow && row === nRows - 1 && nRows > 1];
    const [firstCol, lastCol] = [look.firstCol && col === 0, look.lastCol && right === nCols && nCols > 1];
    const found = { wholeTable: [0, 0, nRows, nCols] };
    const band = (at, from, size, limit) => {
        const index = Math.floor((at - from) / size);
        return [index % 2 ? 2 : 1, from + index * size, Math.min(limit, from + (index + 1) * size)];
    };
    if (look.cols && style.colBand > 0 && !firstCol && !lastCol) {
        const [n, from, to] = band(col, look.firstCol ? 1 : 0, style.colBand, nCols - (look.lastCol ? 1 : 0));
        found[`band${n}Vert`] = [0, from, nRows, to];
    }
    if (look.rows && style.rowBand > 0 && !first && !last) {
        const [n, from, to] = band(row, look.firstRow ? 1 : 0, style.rowBand, nRows - (look.lastRow ? 1 : 0));
        found[`band${n}Horz`] = [from, 0, to, nCols];
    }
    if (first) found.firstRow = [0, 0, 1, nCols];
    if (last) found.lastRow = [nRows - 1, 0, nRows, nCols];
    if (firstCol) found.firstCol = [0, 0, nRows, 1];
    if (lastCol) found.lastCol = [0, nCols - 1, nRows, nCols];
    const corner = first ? (firstCol ? 'nwCell' : lastCol ? 'neCell' : '') : last ? (firstCol ? 'swCell' : lastCol ? 'seCell' : '') : '';
    if (corner) found[corner] = [row, col, row + 1, right];
    return PARTS.filter(name => found[name] && style.parts[name]).map(name => [style.parts[name], found[name]]);
}

/** 범위의 바깥 변이면 top·left…, 안쪽이면 insideH·insideV를 물려준다. */
function overlay(edges, borders, { row, col, colSpan }, [top, left, bottom, right]) {
    const pick = { top: row === top ? 'top' : 'insideH', bottom: row + 1 === bottom ? 'bottom' : 'insideH', left: col === left ? 'left' : 'insideV', right: col + colSpan === right ? 'right' : 'insideV' };
    for (const side of SIDES) if (borders[pick[side]]) edges[side] = borders[pick[side]];
}

/**
 * 워드 표 하나의 칸마다 테두리와 표 스타일의 바탕색·글자색·굵기·맞춤을 구한다.
 * @param {Element} tblNode w:tbl
 * @param {{tr:Element, cells:{tcPr:Element, col:number, colSpan:number}[]}[]} rows
 * @param {Map} styles readTableStyles()의 결과
 * @returns {(row:number, index:number) => {edges:object, fill?:string, color?:string, bold?:boolean, align?:string}}
 */
export function tableLookup(tblNode, rows, styles) {
    const tblPr = child(tblNode, 'tblPr');
    const style = styles?.get(attr(child(tblPr, 'tblStyle'), 'val')) || { rowBand: 0, colBand: 0, parts: { wholeTable: { borders: {} } } };
    const look = tableLook(tblPr);
    const own = wordBorders(child(tblPr, 'tblBorders'));
    const ownFill = wordFill(tblPr);
    const nCols = Math.max(1, ...rows.map(({ cells }) => (cells.length ? cells.at(-1).col + cells.at(-1).colSpan : 0)));
    return (row, index) => {
        const { tr, cells } = rows[row];
        const { tcPr, col, colSpan } = cells[index];
        const place = { row, col, colSpan };
        const whole = [0, 0, rows.length, nCols];
        const out = { edges: {} };
        for (const [part, range] of partsAt(place, rows.length, nCols, look, style)) {
            const { borders, ...rest } = part;
            overlay(out.edges, borders, place, range);
            Object.assign(out, rest);
            // 표에 직접 준 테두리는 스타일의 표 전체 테두리보다 앞서고, 머리행 같은 부분 테두리보다는 뒤다.
            if (part === style.parts.wholeTable) overlay(out.edges, own, place, whole);
        }
        overlay(out.edges, wordBorders(child(child(tr, 'tblPrEx'), 'tblBorders')), place, whole);
        if (ownFill) out.fill = ownFill;
        const direct = wordBorders(child(tcPr, 'tcBorders'));
        for (const side of SIDES) if (direct[side]) out.edges[side] = direct[side];
        const fill = wordFill(tcPr);
        if (fill !== undefined) out.fill = fill;
        return out;
    };
}
