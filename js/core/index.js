/* ===================================================================
 * [core/index.js] @tohwpx/core — Node 진입점
 * ===================================================================
 * 웹앱과 **같은 렌더러**(js/hwpx.js)를 Node에서 쓰기 위한 얇은 진입점이다.
 * 렌더러를 복제하지 않으므로 CLI·MCP·웹앱의 산출물이 갈라지지 않는다.
 *
 *   import { irToHwpx } from './js/core/index.js';
 *   const { bytes } = await irToHwpx(ir, { fontName: '함초롬바탕' });
 *
 * 이 파일이 하는 일은 두 가지뿐이다.
 *   ① 호스트 기능(JSZip, 출력 타입, XML 파서)을 런타임에 주입한다.
 *   ② 렌더러의 긴 위치 인자 시그니처를 이름 있는 옵션으로 감싼다.
 *
 * 변환 규칙은 한 줄도 여기에 두지 않는다.
 * ===================================================================*/

'use strict';

import { createRequire } from 'node:module';
import { configureRuntime } from './runtime.js';
import { parseXml } from './xml-lite.js';
import { buildHwpx, validateHwpx } from '../hwpx.js';
import { docxStructureNotices } from '../docx-audit.js';

const require = createRequire(import.meta.url);

let _configured = false;

/**
 * Node 호스트 기능을 렌더러에 주입한다(중복 호출 안전).
 * ZIP은 vendor 파일, XML은 xml-lite.js를 쓰므로 설치할 패키지가 없다.
 */
export function ensureNodeRuntime() {
    if (_configured) return;
    // 웹앱과 같은 vendor 파일을 쓴다. npm 설치 없이 저장소나 스킬 폴더만으로 돌아간다.
    const JSZip = require('../vendor/jszip-3.10.1.min.js');
    configureRuntime({ JSZip, outputType: 'uint8array', parseXml });
    _configured = true;
}

/** 렌더러 기본값 — 웹앱 기본 옵션과 같은 값을 유지한다. */
export const DEFAULT_RENDER_OPTIONS = Object.freeze({
    fontName: '휴먼명조',
    fontSize: 12,
    marginsMm: null,
    paperSize: 'A4',
    orientation: 'portrait',
    lineSpacingPercent: 160,
    onProgress: null,
    options: {},
});

/**
 * IR → HWPX 바이트.
 *
 * @param {object} ir  공통 IR {title, doc_type, blocks}
 * @param {object} [opts] DEFAULT_RENDER_OPTIONS 참조
 * @returns {Promise<{bytes:Uint8Array, validation:object, notices:object[]}>} 입력 IR은 바꾸지 않는다.
 */
export async function irToHwpx(ir, opts = {}) {
    ensureNodeRuntime();
    const o = { ...DEFAULT_RENDER_OPTIONS, ...opts };

    const bytes = await buildHwpx(
        ir,
        o.fontName,
        o.fontSize,
        o.marginsMm,
        o.paperSize,
        o.onProgress,
        o.orientation,
        o.lineSpacingPercent,
        o.options,
    );

    const sourceMargins = o.options?.preserveSourcePageSetup && ir.pageSetup?.marginsHwp;
    const validation = await validateHwpx(bytes, sourceMargins
        ? Object.fromEntries(Object.entries(sourceMargins).map(([key, value]) => [key, Number(value) / 283.465]))
        : o.marginsMm);
    // 웹앱 결과 카드와 같은 기준으로, 표 구조가 줄었으면 알린다.
    const notices = [...(ir.notices || []), ...docxStructureNotices(ir.audit, validation.metrics)];
    return { bytes, validation, notices };
}

/** 이미 만들어진 HWPX 바이트를 검증한다. */
export async function verifyHwpx(bytes, expectedMarginsMm = null) {
    ensureNodeRuntime();
    return await validateHwpx(bytes, expectedMarginsMm);
}

export { buildHwpx, validateHwpx, configureRuntime, parseXml };
