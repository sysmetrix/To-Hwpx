'use strict';

// 신뢰하지 않는 XLS/XLSX 파싱을 메인 UI 스레드와 격리한다.
importScripts('vendor/xlsx-0.20.3.full.min.js');

const MAX_ROWS = 20000;
const MAX_COLUMNS = 256;
const MAX_CELLS = 2000000;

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
            cellStyles: true,   // 칸 바탕색과 열 너비. 무료판은 테두리·글자 색을 주지 않는다
            WTF: false,
        });
        // 숨긴 시트를 문서로 만들면 의도하지 않은 내용이 나간다. 보이는 시트만 순서대로 옮긴다.
        const visible = workbook.SheetNames.filter((_, index) => !workbook.Workbook?.Sheets?.[index]?.Hidden);
        const sheets = [];
        const skippedSheets = [];
        let emptyFormulas = 0;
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
            for (const row of (sheet['!data'] || [])) {
                for (const cell of (row || [])) if (cell?.f && (cell.t === 'z' || cell.v === undefined || cell.v === '')) emptyFormulas++;
            }
            sheets.push({ name, rows, merges, fills, widths });
        }
        if (!visible.length) throw new Error('보이는 시트를 찾을 수 없습니다.');
        self.postMessage({ ok: true, sheets, emptyFormulas, skippedSheets });
    } catch (error) {
        self.postMessage({ ok: false, error: error?.message || 'XLSX 파싱 실패' });
    }
});
