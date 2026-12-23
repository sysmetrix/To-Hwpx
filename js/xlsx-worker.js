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
            cellStyles: false,
            WTF: false,
        });
        // 숨긴 시트를 문서로 만들면 의도하지 않은 내용이 나간다. 보이는 첫 시트를 쓴다.
        const visible = workbook.SheetNames.filter((_, index) => !workbook.Workbook?.Sheets?.[index]?.Hidden);
        const sheetName = visible[0];
        const sheet = sheetName && workbook.Sheets[sheetName];
        if (!sheetName || !sheet) throw new Error('보이는 시트를 찾을 수 없습니다.');

        const range = sheet['!ref'] ? XLSX.utils.decode_range(sheet['!ref']) : null;
        const rows = range ? range.e.r - range.s.r + 1 : 0;
        const columns = range ? range.e.c - range.s.c + 1 : 0;
        if (rows > MAX_ROWS || columns > MAX_COLUMNS || rows * columns > MAX_CELLS) {
            throw new Error(`시트가 처리 한도를 초과합니다(최대 ${MAX_ROWS}행, ${MAX_COLUMNS}열, ${MAX_CELLS}셀).`);
        }

        const csvText = XLSX.utils.sheet_to_csv(sheet, { blankrows: true, dateNF: 'yyyy-mm-dd' });
        let emptyFormulas = 0;
        for (const row of (sheet['!data'] || [])) {
            for (const cell of (row || [])) if (cell?.f && (cell.t === 'z' || cell.v === undefined || cell.v === '')) emptyFormulas++;
        }
        self.postMessage({ ok: true, sheetName, csvText, emptyFormulas, skippedSheets: visible.slice(1) });
    } catch (error) {
        self.postMessage({ ok: false, error: error?.message || 'XLSX 파싱 실패' });
    }
});
