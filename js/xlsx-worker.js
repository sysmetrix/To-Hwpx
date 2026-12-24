'use strict';

// 신뢰하지 않는 XLS/XLSX 파싱을 메인 UI 스레드와 격리한다.
importScripts('vendor/xlsx-0.20.3.full.min.js');

const MAX_ROWS = 20000;
const MAX_COLUMNS = 256;
const MAX_CELLS = 2000000;
const MAX_LOOK_BYTES = 100 * 1024 * 1024;   // 이보다 큰 시트는 글자 서식을 빼고 표만 옮긴다

// 엑셀의 기본 색 번호 8~63. 0~7은 8~15와 같다.
const INDEXED = ('000000FFFFFFFF000000FF000000FFFFFF00FF00FF00FFFF800000008000000080808000800080008080C0C0C0808080'
    + '9999FF993366FFFFCCCCFFFF660066FF80800066CCCCCCFF000080FF00FFFFFF0000FFFF8000808000000080800000FF'
    + '00CCFFCCFFFFCCFFCCFFFF9999CCFFFF99CCCC99FFFFCC993366FF33CCCC99CC00FFCC00FF9900FF6600666699969696'
    + '003366339966003300333300993300993366333399333333').match(/.{6}/g);

/** 테마 색의 농도(tint). HSL의 밝기만 바꾼다. */
function tinted(hex, tint) {
    if (!tint) return hex;
    const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
    const max = Math.max(...rgb), min = Math.min(...rgb), light = (max + min) / 2;
    const next = tint < 0 ? light * (1 + tint) : light + (1 - light) * tint;
    // 색조와 채도를 그대로 두면 각 값은 밝기에서 떨어진 만큼만 비례해 움직인다.
    const reach = value => 1 - Math.abs(2 * value - 1);
    const scale = reach(light) ? reach(next) / reach(light) : 0;
    return rgb.map(value => Math.round(Math.min(1, Math.max(0, next + (value - light) * scale)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** 서식의 색 → '#RRGGBB'. 자동 색과 검정은 문서의 기본 글자 색이므로 비운다. */
function lookColor({ rgb, theme, tint, index } = {}, scheme) {
    const hex = theme != null ? scheme[theme]?.rgb : index != null ? INDEXED[index < 8 ? index : index - 8] : rgb;
    if (!/^(?:[\dA-F]{2})?[\dA-F]{6}$/i.test(hex || '')) return null;
    const color = tinted(hex.slice(-6).toUpperCase(), Math.min(1, Math.max(-1, Number(tint) || 0)));
    return color === '000000' ? null : `#${color}`;
}

const SCRIPTS = { superscript: 'super', subscript: 'sub' };

const lookOf = (font, scheme) => {
    const color = lookColor(font.color, scheme);
    return {
        ...(font.bold ? { bold: true } : {}), ...(font.italic ? { italic: true } : {}),
        ...(font.underline ? { underline: true } : {}), ...(font.strike ? { strike: true } : {}),
        ...(SCRIPTS[font.vertAlign] ? { script: SCRIPTS[font.vertAlign] } : {}), ...(color ? { color } : {}),
    };
};

const xmlText = text => text.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, dec, name) => (name
    ? { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()] : String.fromCodePoint(Math.min(0x10FFFF, parseInt(hex || dec, hex ? 16 : 10)))))
    .replace(/_x([\da-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\r\n/g, '\n');

/** 한 칸 안의 부분 서식 → [{text, look}]. 서식을 따로 적지 않은 조각은 look이 없고 칸의 서식을 따른다. */
function richRuns(xml, scheme) {
    return [...xml.matchAll(/<r(?:\s[^>]*)?>([\s\S]*?)<\/r>/g)].map(([, body]) => {
        const text = xmlText([...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(match => match[1]).join(''));
        const format = /<rPr>([\s\S]*?)<\/rPr>/.exec(body)?.[1];
        if (format === undefined) return { text };
        const attrs = name => new RegExp(`<${name}(\\s[^>]*)?/?>`).exec(format)?.[1] ?? (new RegExp(`<${name}/?>`).test(format) ? '' : null);
        const on = name => { const found = attrs(name); return found !== null && !/\sval="(?:0|false|none)"/.test(found); };
        const color = attrs('color') || '';
        const value = name => new RegExp(`\\s${name}="([^"]*)"`).exec(color)?.[1];
        return { text, look: lookOf({
            bold: on('b'), italic: on('i'), underline: on('u'), strike: on('strike'),
            vertAlign: /\sval="([^"]*)"/.exec(attrs('vertAlign') || '')?.[1],
            color: { rgb: value('rgb'), theme: value('theme'), tint: value('tint'), index: value('indexed') },
        }, scheme) };
    });
}

/**
 * 통합 문서의 글자 서식을 읽는 도구. 구형 XLS처럼 서식을 알 수 없으면 null.
 * SheetJS는 서식 표(Styles)는 주지만 칸의 서식 번호는 버린다. 번호만 시트 XML에서 다시 훑는다.
 */
function lookReader(workbook) {
    const { Styles: styles, files } = workbook;
    if (workbook.bookType !== 'xlsx' || !styles?.CellXf?.length || !files) return null;
    const scheme = workbook.Themes?.themeElements?.clrScheme || [];
    const looks = styles.CellXf.map(({ fontId, alignment }) => ({
        ...lookOf(styles.Fonts?.[fontId] || {}, scheme),
        ...(/^(?:left|center|right)$/.test(alignment?.horizontal || '') ? { align: alignment.horizontal } : {}),
    }));
    const styled = looks.map(look => Object.keys(look).length > 0);
    const read = part => {
        const content = files[part]?.content;
        return content && new TextDecoder().decode(content instanceof Uint8Array ? content : Uint8Array.from(content));
    };
    const book = (workbook.Directory?.workbooks?.[0] || '/xl/workbook.xml').slice(1);
    const parts = {};
    for (const [tag] of (read(book.replace(/([^/]+)$/, '_rels/$1.rels')) || '').matchAll(/<(?:\w+:)?Relationship\s[^>]*>/g)) {
        const value = name => new RegExp(`\\s${name}=["']([^"']*)["']`).exec(tag)?.[1] || '';
        parts[value('Id')] = decodeURIComponent(new URL(xmlText(value('Target')), `file:///${book}`).pathname.slice(1));
    }
    /** 칸마다 looks의 번호 + 1. 0은 기본 서식이다. */
    const marksOf = (sheetIndex, range) => {
        const part = parts[workbook.Workbook?.Sheets?.[sheetIndex]?.id];
        if (!/\.xml$/i.test(part || '') || !(files[part]?.size <= MAX_LOOK_BYTES)) return null;
        const columnCount = range.e.c - range.s.c + 1;
        const marks = new Uint16Array((range.e.r - range.s.r + 1) * columnCount);
        if (!styled.includes(true)) return marks;
        const tags = /<(?:\w+:)?(c|row)(\s[^>]*)?>/g;
        const xml = read(part);
        let row = -1, col = -1, seen = false;
        for (let tag; (tag = tags.exec(xml));) {
            const attrs = tag[2] || '';
            if (tag[1] === 'row') {
                const at = /\sr=["'](\d+)/.exec(attrs);
                row = at ? at[1] - 1 : row + 1;
                col = -1;
                continue;
            }
            seen = true;
            const at = /\sr=["']([A-Z]+)(\d+)/.exec(attrs);
            if (at) {
                row = at[2] - 1;
                col = -1;
                for (let i = 0; i < at[1].length; i++) col = (col + 1) * 26 + at[1].charCodeAt(i) - 65;
            } else col++;
            const style = /\ss=["'](\d+)/.exec(attrs);
            if (!style || !styled[style[1]] || row < range.s.r || row > range.e.r || col < range.s.c || col > range.e.c) continue;
            marks[(row - range.s.r) * columnCount + col - range.s.c] = Number(style[1]) + 1;
        }
        return seen ? marks : null;
    };
    const cache = new Map();
    const rich = xml => {
        if (!cache.has(xml)) cache.set(xml, richRuns(xml, scheme));
        return cache.get(xml);
    };
    return { looks, marksOf, rich };
}

self.addEventListener('message', event => {
    try {
        const workbook = XLSX.read(event.data.buffer, {
            type: 'array',
            dense: true,
            cellFormula: true,
            sheetStubs: true,   // 값 없이 저장된 수식 칸도 읽어야 비어 있음을 알릴 수 있다
            // 날짜 기본 서식(m/d/yy)은 한국식으로 읽으면 뜻이 바뀐다.
            dateNF: 'yyyy-mm-dd',
            cellHTML: false,
            cellNF: false,
            cellStyles: true,   // 칸 바탕색과 열 너비, 서식 표. 무료판은 칸의 테두리·글자 서식을 주지 않는다
            bookFiles: true,    // 칸의 서식 번호를 시트 XML에서 읽는다
            WTF: false,
        });
        // 숨긴 시트를 문서로 만들면 의도하지 않은 내용이 나간다. 보이는 시트만 순서대로 옮긴다.
        const visible = workbook.SheetNames.filter((_, index) => !workbook.Workbook?.Sheets?.[index]?.Hidden);
        const sheets = [];
        const skippedSheets = [];
        let emptyFormulas = 0;
        // 서식을 읽다가 실패해도 표는 옮긴다.
        const attempt = read => { try { return read(); } catch (_) { return null; } };
        const reader = attempt(() => lookReader(workbook));
        let cells = 0;
        for (const name of visible) {
            const sheet = workbook.Sheets[name];
            const range = sheet?.['!ref'] ? XLSX.utils.decode_range(sheet['!ref']) : null;
            if (!sheet || sheet['!type'] === 'chart') { skippedSheets.push(name); continue; }
            if (!range) continue;   // 빈 시트
            const rowCount = range.e.r - range.s.r + 1;
            const columnCount = range.e.c - range.s.c + 1;
            cells += rowCount * columnCount;
            if (rowCount > MAX_ROWS || columnCount > MAX_COLUMNS || cells > MAX_CELLS) {
                throw new Error(`시트 '${name}'에서 처리 한도를 초과했습니다(시트마다 최대 ${MAX_ROWS}행·${MAX_COLUMNS}열, 모두 합쳐 ${MAX_CELLS}셀). 필요 없는 시트를 숨기면 건너뜁니다.`);
            }
            const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: true, dateNF: 'yyyy-mm-dd' });
            const merges = (sheet['!merges'] || []).map(({ s, e }) => ({
                row: s.r - range.s.r, col: s.c - range.s.c, rowSpan: e.r - s.r + 1, colSpan: e.c - s.c + 1,
            }));
            // 칸 바탕색: [행, 열, 색]. 흰 바탕은 색이 없는 것과 같다.
            const fills = [];
            (sheet['!data'] || []).forEach((row, r) => (row || []).forEach((cell, c) => {
                const color = cell?.s?.patternType === 'solid' && /[\dA-F]{6}$/i.exec(cell.s.fgColor?.rgb || '')?.[0].toUpperCase();
                if (color && color !== 'FFFFFF') fills.push([r - range.s.r, c - range.s.c, color]);
            }));
            // 열 너비(글자 수). 하나도 정하지 않은 시트는 비워 두어 글 길이로 나눈다.
            const widths = sheet['!cols']?.some(column => column?.width)
                ? Array.from({ length: columnCount }, (_, c) => sheet['!cols'][c + range.s.c]?.width || 8.43) : null;
            const marks = reader && attempt(() => reader.marksOf(workbook.SheetNames.indexOf(name), range));
            // 부분 서식과 링크: [행, 열, 값]
            const rich = [];
            const links = [];
            if (marks) attempt(() => (sheet['!data'] || []).forEach((row, r) => (row || []).forEach((cell, c) => {
                if (cell?.r && /<rPr>/.test(cell.r)) {
                    const runs = reader.rich(cell.r);
                    // 표시 형식이 글을 바꾼 칸은 조각을 이어도 보이는 글이 되지 않는다.
                    if (runs.map(run => run.text).join('') === String(rows[r - range.s.r]?.[c - range.s.c] ?? '').replace(/\r\n/g, '\n')) rich.push([r - range.s.r, c - range.s.c, runs]);
                }
                const href = cell?.l?.Target || /^HYPERLINK\("([^"]+)"/i.exec(cell?.f || '')?.[1];
                if (/^(?:https?:|mailto:)/i.test(href || '')) links.push([r - range.s.r, c - range.s.c, href]);
            })));
            for (const row of (sheet['!data'] || [])) {
                for (const cell of (row || [])) if (cell?.f && (cell.t === 'z' || cell.v === undefined || cell.v === '')) emptyFormulas++;
            }
            sheets.push({ name, rows, merges, fills, widths, marks, rich, links });
        }
        if (!visible.length) throw new Error('보이는 시트를 찾을 수 없습니다.');
        self.postMessage({ ok: true, sheets, looks: reader?.looks || [], emptyFormulas, skippedSheets });
    } catch (error) {
        self.postMessage({ ok: false, error: error?.message || 'XLSX 파싱 실패' });
    }
});
