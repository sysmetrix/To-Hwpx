/* ===================================================================
 * [doc-check.js]  읽기 쉬운 문서 점검
 * ===================================================================
 * 사람과 AI가 문서를 제대로 읽는 데 걸림돌이 되는 구조를 찾아 알려 준다.
 * 내용을 고치거나 변환을 막지 않는다. 원본을 어떻게 손볼지는 작성자가 정한다.
 * 점수를 매기지 않는다 — 세어 본 것만 말한다.
 * ===================================================================*/

const CAPTION = /^(?:[<〈[(【]\s*(?:표|table)|(?:표|table)\s*\d)/i;

function plain(block) {
    return (Array.isArray(block?.runs) ? block.runs.map(run => run.text || '').join('') : String(block?.text || '')).trim();
}

/** 표 바로 위가 제목이거나, 위아래에 "표 1 …" 같은 짧은 줄이 있으면 제목이 있는 표다. */
function hasCaption(blocks, index) {
    const near = step => {
        let i = index + step;
        while (blocks[i]?.type === 'blank') i += step;
        return blocks[i];
    };
    const before = near(-1);
    if (before?.type === 'heading') return true;
    return [before, near(1)].some(block => block?.type === 'para' && plain(block).length <= 80 && CAPTION.test(plain(block)));
}

/**
 * @param {{blocks:object[]}} ir
 * @returns {{code:string, count:number, message:string}[]} 고치면 좋은 점. 없으면 빈 배열.
 */
export function checkDocument(ir) {
    const found = { merged: 0, nested: 0, caption: 0, header: 0, alt: 0, skipped: 0 };
    let lastLevel = 1;   // 문서 제목이 1단계다

    const visitCell = cell => {
        if (!cell || typeof cell !== 'object') return;
        if ((cell.colSpan || 1) > 1 || (cell.rowSpan || 1) > 1) found.merged++;
        visit(cell.blocks, true);
    };
    const visit = (blocks, inTable = false) => {
        if (!Array.isArray(blocks)) return;
        blocks.forEach((block, index) => {
            if (block?.type === 'table') {
                if (inTable) found.nested++;
                else if (!hasCaption(blocks, index)) found.caption++;
                const rows = block.rows || [];
                if (!block.header?.length && rows.length > 1) found.header++;
                [block.header || [], ...rows].forEach(row => (row || []).forEach(visitCell));
            } else if (block?.type === 'image' || block?.type === 'image-source') {
                if (!String(block.alt || '').trim()) found.alt++;
            } else if (block?.type === 'heading' && !inTable) {
                const level = block.level || 1;
                if (level > lastLevel + 1) found.skipped++;
                lastLevel = level;
            } else if (block?.type === 'quote') {
                visit(block.blocks, inTable);
            }
        });
    };
    visit(ir?.blocks);

    return [
        ['MERGED_CELLS', found.merged, `합친 칸이 ${found.merged}개 있습니다. 칸을 나누고 값을 되풀이해 적으면 표를 잘못 읽지 않습니다.`],
        ['NESTED_TABLE', found.nested, `표 안의 표가 ${found.nested}개 있습니다. 따로 떼어 놓는 편이 읽기 쉽습니다.`],
        ['TABLE_WITHOUT_CAPTION', found.caption, `제목이 없는 표가 ${found.caption}개 있습니다. 표 위에 "표 1 예산 현황"처럼 번호와 제목을 적어 주세요.`],
        ['TABLE_WITHOUT_HEADER', found.header, `머리행이 없는 표가 ${found.header}개 있습니다. 첫 줄에 항목 이름을 적어 주세요.`],
        ['IMAGE_WITHOUT_ALT', found.alt, `설명이 없는 그림이 ${found.alt}개 있습니다. 그림이 무엇을 보여 주는지 한 줄로 적어 주세요.`],
        ['HEADING_LEVEL_SKIPPED', found.skipped, `제목 단계를 건너뛴 곳이 ${found.skipped}곳 있습니다. 큰 제목 다음에는 바로 아래 단계를 쓰세요.`],
    ].filter(([, count]) => count > 0).map(([code, count, message]) => ({ code, count, message }));
}
