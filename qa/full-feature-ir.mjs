/* 렌더러가 낼 수 있는 구조를 한 문서에 모은 IR. 구조 게이트와 한글 렌더 게이트가 함께 쓴다. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** 한 쪽보다 긴 칸. 뒷부분이 잘리면 마지막 줄 표식이 사라진다. */
export const LONG_CELL_LINES = 90;

export function fullFeatureIr() {
    return {
        title: '기능 전체 & 확인',
        doc_type: 'titleblock',
        header: '머리말 글',
        footer: '꼬리말 글',
        blocks: [
            { type: 'heading', level: 1, text: '큰 제목' },
            { type: 'heading', level: 2, text: '작은 제목 ✓' },
            { type: 'para', text: '', runs: [
                { text: '각주 앞' }, { text: '', footnote: '첫 각주 🚀' }, { text: ' 각주 뒤' },
                { text: ' 굵게', bold: true }, { text: ' 기울임', italic: true }, { text: ' 밑줄', underline: true },
                { text: ' 취소', strike: true }, { text: ' 색', color: '#C00000' }, { text: ' 코드', code: true },
                { text: ' m' }, { text: '2', script: 'super' }, { text: ' CO' }, { text: '2', script: 'sub', bold: true, color: '#C00000' }, { text: ' 링크', href: 'https://example.com/a' }, { text: '', footnote: '둘째 각주' },
            ] },
            { type: 'para', text: '기호 ★ ☎ 이모지 🚀 한자 𠮷 제어\u0001문자\uD800제거' },
            { type: 'list', ordered: false, items: [
                { text: '목록 하나', level: 0 }, { text: '목록 둘', level: 1 }, { text: '목록 셋', level: 2 },
                { text: '할 일', level: 0, task: true, checked: true },
            ] },
            { type: 'list', ordered: true, items: [{ text: '차례 하나', level: 0 }, { text: '차례 둘', level: 0 }] },
            { type: 'list', ordered: false, items: [{ text: `둘째줄확인시작 ${'가나다라마바사 '.repeat(4)}\n이어지는줄표식`, level: 0 }] },
            { type: 'para', text: '1. 첫째 항목\n가. 둘째 항목\n1) 셋째 항목' },
            { type: 'para', align: 'center', runs: [{ text: '\\frac{QA}{QB}', equation: '{{QA} over {QB}}' }] },
            { type: 'quote', text: '인용문' },
            { type: 'code', text: 'const a = 1;\n\nconst b = 2;' },
            { type: 'hr' },
            { type: 'image', alt: '그림 설명', widthHwp: 6000, heightHwp: 6000, binName: 'image1.png', mimeType: 'image/png', data: new Uint8Array(PNG) },
            { type: 'table', header: [{ text: '병합 머리', colSpan: 2 }], rows: [['가 ☎', '나'], [{ text: '다', rowSpan: 2 }, '라'], ['마']] },
            { type: 'table', header: ['긴 칸'], rows: [[Array.from({ length: LONG_CELL_LINES }, (_, i) => `긴칸${i + 1}줄`).join('\n')]] },
            { type: 'para', text: '문서 끝' },
        ],
    };
}

export const FULL_FEATURE_OPTIONS = { options: { showHorizontalRules: true, pageNumber: 'center' } };
