/* ===================================================================
 * [ocr.js] 스캔한 PDF 쪽 → 글자 조각 (브라우저 전용, 사용자가 고를 때만)
 * ===================================================================
 * Tesseract(한국어+영어)를 이 브라우저 안에서 돌린다. 쪽 그림은 밖으로
 * 보내지 않는다. 엔진과 글자 자료(약 9MB)는 처음 쓸 때 한 번만 받는다.
 *
 * 글자 인식은 **틀린다.** 특히 `1,250,000`을 `1.250,000`으로 읽는 식이라
 * 눈으로 보지 않으면 모른다. 그래서 엔진이 자신 없어 한 낱말을 붉은 글자로
 * 남긴다. 표시가 없다고 맞다는 뜻은 아니다.
 * ===================================================================*/

'use strict';

const DIR = new URL('./vendor/tesseract-7.0.0/', import.meta.url).href;

/** 이 값보다 신뢰도가 낮은 낱말을 표시한다. 시험 글 4쪽에서 틀린 낱말의 86%를 잡고 맞는 낱말 5%를 함께 표시했다. */
const SURE = 85;
const UNSURE_COLOR = '#C00000';
const DPI = 240;
const MAX_SIDE_PX = 5000;

/** 한 번에 인식할 쪽 수. 쪽마다 몇 초씩 걸려 더 길면 멈춘 것처럼 보인다. */
export const OCR_MAX_PAGES = 50;

async function startEngine(layout) {
    try {
        // 버전을 고정한 자체 파일이다(사용자 입력 아님).
        // eslint-disable-next-line no-unsanitized/method
        const mod = await import(/* webpackIgnore: true */ `${DIR}tesseract.esm.min.js`);
        const worker = await (mod.createWorker || mod.default.createWorker)('kor+eng', 1, {
            workerPath: `${DIR}worker.min.js`,
            workerBlobURL: false,           // CSP의 worker-src 'self'를 지킨다
            corePath: `${DIR}tesseract-core-simd-lstm.js`,
            langPath: DIR.replace(/\/$/, ''),
            gzip: false,
            cacheMethod: 'none',            // 보관은 서비스워커가 맡는다
        });
        await worker.setParameters({ tessedit_pageseg_mode: layout, user_defined_dpi: String(DPI) });
        return worker;
    } catch (err) {
        console.error('[글자 인식 엔진]', err);
        throw new Error('글자 인식 엔진을 불러오지 못했습니다(처음 한 번은 인터넷 연결이 필요합니다. 연결 후 다시 시도해 주세요).');
    }
}

/**
 * 금액의 쉼표를 마침표로 읽거나 빠뜨리는 일이 잦다(`1.250,000`, `1250,000`).
 * 엔진은 이런 때도 자신 있어 하므로 자릿수가 맞는지 따로 본다.
 */
const oddNumber = text => (text.match(/\d[\d.,]*,[\d.,]*\d/g) || []).some(number => !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(number));

/**
 * 한 줄을 띄어쓰기 단위로 나누고 자신 없는 낱말을 고른다.
 *
 * 엔진의 낱말 목록은 한글을 `문 서 는`처럼 쪼갠다. 띄어쓰기는 줄 전체 글이
 * 맞으므로 글은 거기서, 신뢰도와 위치는 낱말 목록에서 가져온다.
 */
export function readLine(line) {
    const text = String(line.text || '').replace(/\s+/g, ' ').trim();
    const tokens = [];
    let parts = [];
    let cursor = 0;
    const words = (line.words || []).filter(word => String(word.text || '').trim());
    for (const token of text.split(' ').filter(Boolean)) {
        let left = token.length;
        parts = [];
        while (left > 0 && cursor < words.length) {
            left -= words[cursor].text.replace(/\s/g, '').length;
            parts.push(words[cursor++]);
        }
        const box = parts.length ? parts : [line];
        tokens.push({
            text: token,
            x0: Math.min(...box.map(part => part.bbox.x0)),
            x1: Math.max(...box.map(part => part.bbox.x1)),
            sure: parts.length > 0 && parts.every(part => part.confidence >= SURE) && !oddNumber(token),
        });
    }
    return tokens;
}

/** 믿을 만하게 읽은 글자 수. 줄을 통째로 빠뜨린 결과를 가려낸다. */
const readable = blocks => blocks.flatMap(block => block.paragraphs).flatMap(paragraph => paragraph.lines).flatMap(line => line.words)
    .reduce((sum, word) => sum + (word.confidence >= 60 ? word.text.trim().length : 0), 0);

/** 같은 단에 놓인 덩어리들의 왼쪽 끝. 들여쓰기는 쪽이 아니라 제 단을 기준으로 잰다. */
function columnLeft(block, blocks) {
    const width = block.bbox.x1 - block.bbox.x0;
    return Math.min(...blocks.map(({ bbox }) => {
        const shared = Math.min(bbox.x1, block.bbox.x1) - Math.max(bbox.x0, block.bbox.x0);
        return shared > width * 0.5 && bbox.x1 - bbox.x0 <= width * 1.3 ? bbox.x0 : block.bbox.x0;
    }));
}

/** 인식한 줄 → pdf-parser의 글자 조각. 넓게 떨어진 낱말은 다른 칸으로 본다. */
function lineToItems(line, scale, height) {
    // 엔진이 주는 줄 높이(rowHeight)는 같은 글씨도 41~72로 흔들린다. 낱말 높이의
    // 가운데값은 34~36이라 이것으로 재고, 한글 글자 높이를 글꼴 크기로 바꾼다.
    const heights = (line.words || []).map(word => word.bbox.y1 - word.bbox.y0).sort((a, b) => a - b);
    const size = Math.min(line.bbox.y1 - line.bbox.y0, heights[heights.length >> 1] || Infinity) * 1.07;
    const groups = [];
    let last = null;
    for (const token of readLine(line)) {
        if (last && token.x0 - last.x1 < size * 1.5) groups.at(-1).push(token);
        else groups.push([token]);
        last = token;
    }
    return groups.map(group => {
        const runs = [];
        group.forEach((token, i) => {
            if (i) runs.push({ text: ' ', bold: false, italic: false, color: '#000000' });
            runs.push({ text: token.text, bold: false, italic: false, color: token.sure ? '#000000' : UNSURE_COLOR });
        });
        return {
            s: group.map(token => token.text).join(' '),
            x: group[0].x0 / scale,
            y: height - (line.baseline ? (line.baseline.y0 + line.baseline.y1) / 2 : line.bbox.y1) / scale,
            h: size / scale,
            w: (group.at(-1).x1 - group[0].x0) / scale,
            font: '',
            runs,
            words: group.length,
            unsure: group.filter(token => !token.sure).length,
        };
    });
}

/**
 * 글자 크기를 고르게 맞춘다. 인식한 줄 높이는 같은 글씨라도 조금씩 달라서
 * 그대로 두면 본문 몇 줄이 제목이 된다.
 */
export function levelHeights(pages) {
    const all = pages.flat().flatMap(line => line.items).map(item => item.h).sort((a, b) => a - b);
    if (!all.length) return;
    const body = Math.round(all[Math.floor(all.length / 2)] * 2) / 2;
    for (const line of pages.flat()) {
        for (const item of line.items) item.h = item.h < body * 1.25 ? body : Math.round(item.h / 2) * 2;
        line.h = Math.max(...line.items.map(item => item.h));
    }
}

/** 쪽 그림을 읽는 도구를 만든다. 다 쓰면 close()를 부른다. */
export async function openOcr() {
    // 쪽을 나누는 방식 둘로 모두 읽는다. 3은 2단을 잘 나누지만 글이 적은 쪽에서
    // 줄을 통째로 빠뜨리고, 4는 빠뜨리지 않지만 2단을 섞는다.
    const engines = await Promise.all(['3', '4'].map(startEngine));
    return {
        async readPage(page) {
            const base = page.getViewport({ scale: 1 });
            const scale = Math.min(DPI / 72, MAX_SIDE_PX / Math.max(base.width, base.height));
            const viewport = page.getViewport({ scale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            try {
                await page.render({ canvas, viewport, background: '#ffffff' }).promise;
                const png = await new Promise(resolve => canvas.toBlob(resolve));
                const [columns, single] = await Promise.all(engines.map(async engine => (await engine.recognize(png, {}, { blocks: true, text: false })).data.blocks || []));
                const blocks = readable(single) > readable(columns) * 1.02 ? single : columns;
                return blocks.flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines).map(line => {
                    const items = lineToItems(line, scale, base.height);
                    return { items, y: items[0]?.y, h: 0, colLeft: columnLeft(block, blocks) / scale };
                })).filter(line => line.items.length);
            } finally {
                canvas.width = canvas.height = 0;   // 휴대폰에서 메모리를 바로 돌려준다
            }
        },
        close: () => Promise.all(engines.map(engine => engine.terminate())),
    };
}
