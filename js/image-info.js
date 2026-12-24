/* 그림 바이트의 머리글에서 형식과 크기를 읽는다. 입력을 읽는 쪽과 HWPX를 만드는 쪽이 함께 쓴다. */

export function sniffRasterImage(bytes, declaredMime = '') {
    const b = bytes || new Uint8Array();
    if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) {
        const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
        return { ext: 'png', mimeType: 'image/png', width: view.getUint32(16), height: view.getUint32(20) };
    }
    if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
        const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
        return { ext: 'gif', mimeType: 'image/gif', width: view.getUint16(6, true), height: view.getUint16(8, true) };
    }
    if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4D) {
        const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
        return {
            ext: 'bmp', mimeType: 'image/bmp',
            width: Math.abs(view.getInt32(18, true)),
            height: Math.abs(view.getInt32(22, true)),
        };
    }
    if (b.length >= 4 && b[0] === 0xFF && b[1] === 0xD8) {
        let offset = 2;
        while (offset + 9 < b.length) {
            if (b[offset] !== 0xFF) { offset++; continue; }
            const marker = b[offset + 1];
            if (marker === 0xD8 || marker === 0xD9) { offset += 2; continue; }
            const len = (b[offset + 2] << 8) | b[offset + 3];
            if (len < 2 || offset + len + 2 > b.length) break;
            if ([0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF].includes(marker)) {
                return {
                    ext: 'jpg', mimeType: 'image/jpeg',
                    height: (b[offset + 5] << 8) | b[offset + 6],
                    width: (b[offset + 7] << 8) | b[offset + 8],
                };
            }
            offset += len + 2;
        }
    }
    throw new Error(`지원하지 않는 이미지 형식입니다${declaredMime ? ` (${declaredMime})` : ''}.`);
}

/**
 * EMF·WMF 머리글을 읽는다. 기록이 끝까지 이어지지 않으면(잘린 파일) null이다. 그림을 그리거나 실행하지 않는다.
 * 크기는 96dpi 픽셀로 돌려주며, 본문을 넘지 않게 비율대로 줄인다. naturalWidth·naturalHeight는
 * 한글이 자르기 영역의 기준으로 삼는 원래 크기다. EMF는 frame이 아니라 bounds다(한글 2024 저장본으로 확인).
 * @returns {{ext:string, mimeType:string, width:number, height:number, naturalWidth:number, naturalHeight:number}|null}
 */
export function sniffMetafile(bytes) {
    const b = bytes || new Uint8Array();
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const result = (ext, width, height, natural = [0, 0]) => {
        const [w, h] = width > 0 && height > 0 ? [width, height] : [400, 300];
        const fit = Math.min(1, 533 / w, 800 / h);
        return { ext, mimeType: `image/${ext}`, width: w * fit, height: h * fit, naturalWidth: natural[0] > 0 && natural[1] > 0 ? natural[0] : w, naturalHeight: natural[0] > 0 && natural[1] > 0 ? natural[1] : h };
    };
    if (b.length >= 88 && view.getUint32(0, true) === 1 && view.getUint32(40, true) === 0x464D4520) { // ' EMF'
        const end = view.getUint32(48, true);
        if (end > b.length) return null;
        let type = 0;
        for (let at = 0; type !== 14;) { // 14 = EMR_EOF
            if (at + 8 > end) return null;
            type = view.getUint32(at, true);
            const size = view.getUint32(at + 4, true);
            if (size < 8 || size % 4 || at + size > end) return null;
            at += size;
        }
        const span = at => [view.getInt32(at + 8, true) - view.getInt32(at, true), view.getInt32(at + 12, true) - view.getInt32(at + 4, true)];
        const [frameW, frameH] = span(24).map(value => value * 96 / 2540); // frame은 0.01mm 단위
        return frameW > 0 && frameH > 0 ? result('emf', frameW, frameH, span(8)) : result('emf', ...span(8));
    }
    const placeable = b.length >= 40 && view.getUint32(0, true) === 0x9AC6CDD7;
    const start = placeable ? 22 : 0;
    if (b.length < start + 18 || ![1, 2].includes(view.getUint16(start, true)) || view.getUint16(start + 2, true) !== 9
        || ![0x100, 0x300].includes(view.getUint16(start + 4, true))) return null;
    let window = [0, 0];
    for (let at = start + 18; ;) {
        if (at + 6 > b.length) return null;
        const size = view.getUint32(at, true) * 2;
        const type = view.getUint16(at + 4, true);
        if (size < 6 || at + size > b.length) return null;
        if (type === 0) break;
        // META_SETWINDOWEXT: 배치형 머리글이 없을 때 가로세로 비율을 알 수 있는 곳
        if (type === 0x020C && size >= 10 && !window[0]) window = [Math.abs(view.getInt16(at + 8, true)), Math.abs(view.getInt16(at + 6, true))];
        at += size;
    }
    if (!placeable) return result('wmf', ...window);
    const perInch = view.getUint16(14, true) || 96;
    return result('wmf', Math.abs(view.getInt16(10, true) - view.getInt16(6, true)) * 96 / perInch, Math.abs(view.getInt16(12, true) - view.getInt16(8, true)) * 96 / perInch);
}

/** 한글이 그대로 보여 주는 그림인지 바이트로 확인한다. 아니면 오류를 낸다. */
export function sniffImage(bytes, declaredMime = '') {
    return sniffMetafile(bytes) || sniffRasterImage(bytes, declaredMime);
}
