/* ===================================================================
 * [hwpx.js]  HWPX 빌더 + 검증기  v3
 * ===================================================================
 * v3 변경사항:
 *   ① 기본 글꼴 → 휴먼명조 (familyType FCAT_MYUNGJO)
 *   ② HEADER_XML 정적 상수 → buildHeaderXml(fontName, basePt) 동적 생성
 *      → 글꼴 크기(기본 12pt) 기반 H1~H4·코드 자동 비례 조정
 *   ③ paraPr id=7 추가 (표 셀 가운데 정렬)
 *   ④ 표 셀 내용 paraPrIDRef="7" 적용 (수평 CENTER 정렬)
 *   ⑤ 본문 글꼴에 없는 이모지는 이모지 글꼴 run으로 분리해 보존
 *   ⑥ secPr를 section 맨 앞으로 이동 (한컴 호환 방식)
 *   ⑦ secPr 단순화 — 호환성 최우선 구조
 *   ⑧ buildSection docType 분기 (titleblock=상단 제목 블록 / plain=없음)
 *   ⑨ 빈 블록(blank 타입) → 빈 단락으로 출력
 *   ⑩ buildHwpx 시그니처: (ir, fontName, fontSize, marginsMm, paperSize)
 *
 * HWPUNIT: 1pt = 100, 1mm ≈ 283
 * ===================================================================*/

'use strict';

// 호스트 기능 어댑터 — 이 렌더러를 브라우저와 Node에서 같은 코드로 돌리기 위한 층.
// 렌더러를 두 벌로 두면 웹앱과 CLI/MCP 산출물이 언젠가 갈라지므로 한 벌로 유지한다.
import { requireZip, zipOutputType, toZipInput, checkXmlWellFormed } from './core/runtime.js';
// 공문서 들여쓰기 값은 규정 해석과 함께 gov-doc.js에 둔다. 렌더러가 따로
// 계산하면 규칙이 두 군데로 갈라져 언젠가 어긋난다.
import { estimateEquationSize } from './equation.js';
import { sniffImage } from './image-info.js';
import { indentStepHwp as govIndentStepHwp, hangingIndentHwp as govHangingIndentHwp } from './gov-doc.js';

// ─────────────────────────────────────────────────────────────────────────
// [단위 상수]
// ─────────────────────────────────────────────────────────────────────────
const MM_TO_HWP = 283.465;
function mmToHwp(mm) { return Math.round(mm * MM_TO_HWP); }

const PAPER_SIZES = {
    'A4':     { w: 59528, h: 84188 },
    'A3':     { w: 84189, h: 119055 },   // 297 × 420 mm
    'B5':     { w: 51430, h: 72817 },
    // OOXML Letter 8.5 × 11in = 12240 × 15840 twip = 61200 × 79200 HWPUNIT.
    'Letter': { w: 61200, h: 79200 },
};

const DEFAULT_MARGINS_MM = {
    top: 10,
    bottom: 10,
    left: 20,
    right: 20,
    header: 10,
    footer: 10,
};

const DEFAULT_MARGINS_HWP = {
    left: mmToHwp(DEFAULT_MARGINS_MM.left),
    right: mmToHwp(DEFAULT_MARGINS_MM.right),
    top: mmToHwp(DEFAULT_MARGINS_MM.top),
    bottom: mmToHwp(DEFAULT_MARGINS_MM.bottom),
    header: mmToHwp(DEFAULT_MARGINS_MM.header),
    footer: mmToHwp(DEFAULT_MARGINS_MM.footer),
};

function normalizeMarginsMm(marginsMm = {}) {
    const source = marginsMm || {};
    return {
        top: Number.isFinite(Number(source.top)) ? Number(source.top) : DEFAULT_MARGINS_MM.top,
        bottom: Number.isFinite(Number(source.bottom)) ? Number(source.bottom) : DEFAULT_MARGINS_MM.bottom,
        left: Number.isFinite(Number(source.left)) ? Number(source.left) : DEFAULT_MARGINS_MM.left,
        right: Number.isFinite(Number(source.right)) ? Number(source.right) : DEFAULT_MARGINS_MM.right,
        header: Number.isFinite(Number(source.header)) ? Number(source.header) : DEFAULT_MARGINS_MM.header,
        footer: Number.isFinite(Number(source.footer)) ? Number(source.footer) : DEFAULT_MARGINS_MM.footer,
    };
}

function marginsMmToHwp(marginsMm = {}) {
    const m = normalizeMarginsMm(marginsMm);
    return {
        left: mmToHwp(m.left),
        right: mmToHwp(m.right),
        top: mmToHwp(m.top),
        bottom: mmToHwp(m.bottom),
        header: mmToHwp(m.header),
        footer: mmToHwp(m.footer),
    };
}

function normalizeLineSpacingPercent(value = 160) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 100 && n <= 300 ? Math.round(n) : 160;
}

function normalizeParagraphSpacingPreset(value = 'normal') {
    const preset = String(value || 'normal');
    // 한글 원본: 문단 사이 간격을 빈 줄로 넣어 두었으므로 더하지 않는다.
    if (preset === 'source') return { bodyPrev: 0, bodyNext: 0, headingPrev: 0, headingNext: 0, listNext: 0 };
    if (preset === 'compact') {
        return { bodyPrev: 0, bodyNext: 283, headingPrev: 567, headingNext: 283, listNext: 57 };
    }
    if (preset === 'relaxed') {
        return { bodyPrev: 0, bodyNext: 1134, headingPrev: 1134, headingNext: 850, listNext: 283 };
    }
    return { bodyPrev: 0, bodyNext: 850, headingPrev: 850, headingNext: 567, listNext: 100 };
}

function headingSizeMap(basePt, headingStyle = 'standard') {
    const bp = Math.max(6, Math.min(36, parseInt(basePt, 10) || 12));
    const style = String(headingStyle || 'standard');
    const add = style === 'compact'
        ? { h1: 4, h2: 3, h3: 1, h4: 0, h6: -1 }
        : style === 'prominent'
            ? { h1: 8, h2: 6, h3: 3, h4: 2, h6: -1 }
            : { h1: 6, h2: 4, h3: 2, h4: 1, h6: -1 };
    return {
        body:  bp * 100,
        h1:    (bp + add.h1) * 100,
        h2:    (bp + add.h2) * 100,
        h3:    (bp + add.h3) * 100,
        h4:    Math.max((bp + add.h4) * 100, 800),
        h5:    bp * 100,
        h6:    Math.max((bp + add.h6) * 100, 800),
        tblHd: bp * 100,
        code:  Math.max((bp - 1) * 100, 800),
    };
}

function normalizeTableStyle(value = 'standard') {
    return ['standard', 'plain', 'report'].includes(value) ? value : 'standard';
}

function normalizeLinkStyle(value = 'blue') {
    return ['blue', 'plain', 'url'].includes(value) ? value : 'blue';
}

function normalizeImageOptions(options = {}) {
    const pct = parseInt(options.imageMaxWidth, 10);
    return {
        maxWidth: [50, 75, 100].includes(pct) ? pct : 100,
        align: ['left', 'center', 'right'].includes(options.imageAlign) ? options.imageAlign : 'center',
    };
}


// ─────────────────────────────────────────────────────────────────────────
// [베이스 템플릿 상수]
// ─────────────────────────────────────────────────────────────────────────
const MIMETYPE    = 'application/hwp+zip';
const VERSION_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" tagetApplication="WORDPROCESSOR" major="5" minor="0" micro="5" buildNumber="0" os="1" application="Hancom Office Hangul"/>`;
const SETTINGS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<ha:HWPApplicationSetting xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app"/>`;
const CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<ocf:container xmlns:ocf="urn:oasis:names:tc:opendocument:xmlns:container">
  <ocf:rootfiles>
    <ocf:rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/>
  </ocf:rootfiles>
</ocf:container>`;
/** 구역 파일이 둘 이상이면 한글이 저장한 문서처럼 구역을 하나씩 등록한다. */
const containerRdf = sectionCount => {
    const pkg = 'http://www.hancom.co.kr/hwpml/2016/meta/pkg#';
    const parts = [['Contents/header.xml', 'HeaderFile'], ...Array.from({ length: sectionCount }, (_, i) => [`Contents/section${i}.xml`, 'SectionFile'])];
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
        parts.map(([name, type]) => `<rdf:Description rdf:about=""><ns0:hasPart xmlns:ns0="${pkg}" rdf:resource="${name}"/></rdf:Description>` +
            `<rdf:Description rdf:about="${name}"><rdf:type rdf:resource="${pkg}${type}"/></rdf:Description>`).join('') +
        `<rdf:Description rdf:about=""><rdf:type rdf:resource="${pkg}Document"/></rdf:Description></rdf:RDF>`;
};
const CONTAINER_RDF = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>`;
const MANIFEST_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" version="1.2">
  <odf:file-entry odf:full-path="/" odf:media-type="application/hwp+zip"/>
  <odf:file-entry odf:full-path="Contents/header.xml" odf:media-type="application/xml"/>
  <odf:file-entry odf:full-path="Contents/section0.xml" odf:media-type="application/xml"/>
</odf:manifest>`;
const MIN_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 탐색기·메신저 미리보기용 텍스트. 제목과 본문 앞부분만 담는다. */
function buildPreviewText(ir, limit = 1000) {
    const lines = ir.title ? [String(ir.title)] : [];
    let length = 0;
    for (const block of (ir.blocks || [])) {
        const text = block?.type === 'image' ? ''
            : (blockPlainText(block) || (block?.runs || []).map(run => run.text || '').join('')).trim();
        if (!text || text === ir.title) continue;
        lines.push(text);
        length += text.length;
        if (length >= limit) break;
    }
    return lines.join('\r\n').slice(0, limit + 200) || 'To HWPX 변환 문서';
}

/**
 * content.hpf 동적 생성 — 이미지가 있으면 opf:manifest에 BinData를 선언한다.
 * 그림(hc:img@binaryItemIDRef)이 참조하는 id = 여기 opf:item@id (binName에서 확장자 제외).
 * (한컴 호환 라이브러리 hwpxlib SimplePicture.hwpx 기준)
 */
function buildContentHpf(imageBlocks = [], { title = '', summary = '', keywords = '' } = {}, sectionCount = 1, chartCount = 0) {
    const sections = Array.from({ length: sectionCount }, (_, i) => `section${i}`);
    // 한글의 [문서 정보]에 보이는 값이다(한글 2024에서 Comments·Keywords로 읽히는 것을 확인). 본문에는 넣지 않는다.
    const info = [['description', summary], ['keyword', keywords]].filter(([, value]) => value)
        .map(([name, value]) => `<opf:meta name="${name}" content="text">${xmlEsc(value)}</opf:meta>`).join('');
    const items = imageBlocks.map(img => {
        const id  = String(img.binName).replace(/\.[^.]+$/, '');
        const ext = String(img.binName).split('.').pop().toLowerCase();
        const mt  = 'image/' + (ext === 'jpeg' ? 'jpg' : ext);
        return `    <opf:item id="${id}" href="BinData/${img.binName}" media-type="${mt}" isEmbeded="1"/>`;
    }).concat(Array.from({ length: chartCount }, (_, i) => `    <opf:item id="chart${i + 1}" href="Chart/chart${i + 1}.xml" media-type="application/xml"/>`)).join('\n');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf/" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph" xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core" xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf" version="" unique-identifier="" id="">
  <opf:metadata><opf:title>${xmlEsc(title)}</opf:title><opf:language>ko</opf:language>${info}</opf:metadata>
  <opf:manifest>
    <opf:item id="header" href="Contents/header.xml" media-type="application/xml"/>
${items ? items + '\n' : ''}${sections.map(id => `    <opf:item id="${id}" href="Contents/${id}.xml" media-type="application/xml"/>`).join('\n')}
  </opf:manifest>
  <opf:spine>${sections.map(id => `<opf:itemref idref="${id}" linear="yes"/>`).join('')}</opf:spine>
</opf:package>`;
}


// ─────────────────────────────────────────────────────────────────────────
// [XML 유틸리티]
// ─────────────────────────────────────────────────────────────────────────

/**
 * XML 1.0이 허용하지 않는 문자. 하나라도 남으면 한글이 파일 자체를 열지 못한다.
 * 제어문자(탭·줄바꿈 제외), 짝이 없는 서로게이트, U+FFFE/U+FFFF.
 */
const XML_ILLEGAL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** XML 특수문자 이스케이프. 파서를 거치지 않은 IR(MCP·JSON IR)도 여기서 안전해진다. */
function xmlEsc(s) {
    return String(s == null ? '' : s)
        .replace(XML_ILLEGAL_RE, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * 본문 글꼴에 글리프가 없는 글자 구간. 이 구간만 이모지 글꼴을 참조하는 별도 run으로 떼어내
 * 실제 글자를 보존한다. 예전에는 □로 바꿨는데 ★·☎처럼 공문서에 흔한 기호까지 훼손했다.
 *   - 보조 평면 문자. 단, 한자 확장(U+20000~U+3FFFF)은 이모지 글꼴에 없으므로 본문 글꼴에 맡긴다.
 *   - U+2600~U+2B55 기호 블록. 단, KS X 1001 기호(★☆☎ 등)는 한글 글꼴에 있으므로 제외한다.
 */
const EMOJI_SEGMENT_RE = /(?:[\uD800-\uD83F\uD8C0-\uDBFF][\uDC00-\uDFFF]|(?![★☆☎☏☜☞♀♂♠♡♣♤♥♧♨♩♪♬♭])[☀-⭕])[\uFE00-\uFE0F\u200D]*/g;

/** 이 문자열에 이모지 폰트로 돌려야 할 글자가 있는가 */
function hasEmoji(text) {
    EMOJI_SEGMENT_RE.lastIndex = 0;
    return EMOJI_SEGMENT_RE.test(String(text || ''));
}

/** Variation Selector와 ZWJ는 한글이 별도 글자로 그리므로 떼어낸다. */
function stripEmojiModifiers(s) {
    return String(s || '').replace(/[\uFE00-\uFE0F\u200D]/g, '');
}


// ─────────────────────────────────────────────────────────────────────────
// [이미지 단락 생성]
// ─────────────────────────────────────────────────────────────────────────

/**
 * 그림의 원래 크기(HWPUNIT). 한글은 자르기 영역을 원래 크기(픽셀당 75) 안에서 잡는다.
 * 여기에 놓인 크기를 적으면 HWP로 내보냈을 때 그림이 잘려 보인다. 크기를 읽지 못하면 놓인 크기를 쓴다.
 */
function originalImageSize(data, width, height) {
    try {
        const meta = sniffImage(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
        const [w, h] = [meta.naturalWidth || meta.width, meta.naturalHeight || meta.height].map(px => Math.round(px * 75));
        if (w > 0 && h > 0 && Math.max(w, h) < 2 ** 31) return [w, h];
    } catch (_) { /* 형식을 모르는 그림 */ }
    return [width, height];
}

/**
 * image IR 블록 → hp:p (인라인 그림 컨트롤) XML
 * @param {object} imgBlock        IR image 블록 ({widthHwp, heightHwp, binName, ...})
 * @param {number} imgIndex        imageBlocks 배열 내 0-기반 인덱스
 * @param {number} contentWidthHwp 본문 폭(HWPUNIT) — 초과 시 비율 유지 축소
 */
function buildImageRun(imgBlock, imgIndex, contentWidthHwp = 48000, options = {}) {
    const pid = nextParaId(options.renderContext);
    let w = imgBlock.widthHwp  || 40000;
    let h = imgBlock.heightHwp || 30000;
    const imageOptions = normalizeImageOptions(options);
    const maxWidthHwp = Math.max(1000, Math.round(contentWidthHwp * imageOptions.maxWidth / 100));
    // 본문 폭과 사용자가 고른 최대 폭보다 넓으면 비율 유지하면서 축소
    if (w > maxWidthHwp) {
        h = Math.round(h * maxWidthHwp / w);
        w = maxWidthHwp;
    }
    // 이미지 블록 자체가 정렬을 가지면(예: DOCX 가운데 정렬) 전역 옵션보다 우선한다.
    // 원본 우선 정책에서도 원본 위치가 보존되도록 한다.
    const align = ['left', 'center', 'right'].includes(imgBlock.align) ? imgBlock.align : imageOptions.align;
    const paraId = sourceParaId(imgBlock.paraGap ? { paraShape: imageParaShape(imgBlock, options) } : null, options.renderContext, align === 'center' ? '12' : align === 'right' ? '13' : '0');
    const horzAlign = align === 'right' ? 'RIGHT' : align === 'center' ? 'CENTER' : 'LEFT';
    // 그림 바이너리 참조 id = content.hpf manifest의 opf:item id = binName(확장자 제외)
    const imgId   = String(imgBlock.binName || `image${imgIndex + 1}`).replace(/\.[^.]+$/, '');
    const [originalW, originalH] = originalImageSize(imgBlock.data, w, h);
    const shapeId = 1500000000 + imgIndex;
    const instId  = 1600000000 + imgIndex;
    // OWPML 정식 그림 구조 (hwpxlib SimplePicture.hwpx 기준). hc: 요소는 section0 루트에 xmlns:hc 선언됨.
    return `<hp:p id="${pid}" paraPrIDRef="${paraId}" styleIDRef="${OUTLINE_LEVELS[paraId] || 0}" pageBreak="0" columnBreak="0" merged="0">` +
        `<hp:run charPrIDRef="0">` +
        `<hp:pic id="${shapeId}" zOrder="0" numberingType="PICTURE" textWrap="TOP_AND_BOTTOM" ` +
        `textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${instId}" reverse="0">` +
        `<hp:offset x="0" y="0"/>` +
        `<hp:orgSz width="${w}" height="${h}"/>` +
        `<hp:curSz width="${w}" height="${h}"/>` +
        `<hp:flip horizontal="0" vertical="0"/>` +
        `<hp:rotationInfo angle="0" centerX="${Math.round(w / 2)}" centerY="${Math.round(h / 2)}" rotateimage="1"/>` +
        `<hp:renderingInfo>` +
        `<hc:transMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>` +
        `<hc:scaMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>` +
        `<hc:rotMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>` +
        `</hp:renderingInfo>` +
        `<hp:imgRect><hc:pt0 x="0" y="0"/><hc:pt1 x="${w}" y="0"/><hc:pt2 x="${w}" y="${h}"/><hc:pt3 x="0" y="${h}"/></hp:imgRect>` +
        `<hp:imgClip left="0" right="${originalW}" top="0" bottom="${originalH}"/>` +
        `<hp:inMargin left="0" right="0" top="0" bottom="0"/>` +
        `<hp:imgDim dimwidth="${originalW}" dimheight="${originalH}"/>` +
        `<hc:img binaryItemIDRef="${imgId}" bright="0" contrast="0" effect="REAL_PIC" alpha="0"/>` +
        `<hp:sz width="${w}" widthRelTo="ABSOLUTE" height="${h}" heightRelTo="ABSOLUTE" protect="0"/>` +
        `<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" ` +
        `vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="${horzAlign}" vertOffset="0" horzOffset="0"/>` +
        `<hp:outMargin left="0" right="0" top="0" bottom="0"/>` +
        (String(imgBlock.alt || '').trim() ? `<hp:shapeComment>${xmlEsc(String(imgBlock.alt).trim())}</hp:shapeComment>` : '') +
        `</hp:pic>` +
        `</hp:run>` +
        `</hp:p>`;
}

/**
 * chart IR 블록 → 한글 차트 개체. 차트 XML은 Chart/chartN.xml에 두고 경로로 가리킨다.
 * 한글이 저장하는 모양대로 hp:switch로 감싼다. 차트를 모르는 옛 한글은 이 부분을 건너뛴다.
 */
function buildChartPara(block, contentWidthHwp, options) {
    const number = (options.renderContext.charts || []).indexOf(block) + 1;
    if (!number) return '';
    const scale = Math.min(1, contentWidthHwp / block.widthHwp);
    const w = Math.round(block.widthHwp * scale);
    const h = Math.round(block.heightHwp * scale);
    const paraId = block.align === 'center' ? '12' : block.align === 'right' ? '13' : '0';
    return `<hp:p id="${nextParaId(options.renderContext)}" paraPrIDRef="${paraId}" styleIDRef="${OUTLINE_LEVELS[paraId] || 0}" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">` +
        `<hp:switch><hp:case hp:required-namespace="http://www.hancom.co.kr/hwpml/2016/ooxmlchart">` +
        `<hp:chart id="${1700000000 + number}" zOrder="0" numberingType="PICTURE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" chartIDRef="Chart/chart${number}.xml">` +
        `<hp:sz width="${w}" widthRelTo="ABSOLUTE" height="${h}" heightRelTo="ABSOLUTE" protect="0"/>` +
        `<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>` +
        `<hp:outMargin left="0" right="0" top="0" bottom="0"/></hp:chart></hp:case></hp:switch></hp:run></hp:p>`;
}

/** 머리말·꼬리말의 문단과 그림(headerBlocks·footerBlocks). 첫 구역 것은 문서에, 나머지는 section 블록에 있다. */
function furnitureBlocks(ir) {
    return [ir, ...(ir.blocks || []).filter(block => block?.type === 'section')]
        .flatMap(source => [source, source.firstPage, source.evenPage]).filter(Boolean)
        .flatMap(source => [...(source.headerBlocks || []), ...(source.footerBlocks || [])]);
}

/** 본문·인용구·표 셀에 포함된 최종 image(또는 chart) IR을 문서 순서대로 수집한다. */
function collectImageBlocks(blocks, out = [], type = 'image') {
    for (const block of (blocks || [])) {
        if (block?.type === type) out.push(block);
        else if (block?.type === 'quote') collectImageBlocks(block.blocks || [], out, type);
        else if (block?.type === 'table') {
            const tableRows = (block.header?.length ? [block.header] : []).concat(block.rows || []);
            for (const row of tableRows) {
                for (const cell of (row || [])) collectImageBlocks(cellBlocks(cell), out, type);
            }
        } else if (block?.type === 'list') {
            for (const item of (block.items || [])) collectImageBlocks(item.codeBlocks || [], out, type);
        }
    }
    return out;
}


// ─────────────────────────────────────────────────────────────────────────
// [머리말/꼬리말/쪽 번호]
// ─────────────────────────────────────────────────────────────────────────

const PAGE_NUMBER_POSITIONS = Object.freeze({
    left: 'BOTTOM_LEFT',
    center: 'BOTTOM_CENTER',
    right: 'BOTTOM_RIGHT',
});

/**
 * 머리말·꼬리말·쪽 번호 컨트롤. 구역 첫 문단의 run 안에 넣어야 한글이 표시한다.
 * (예전에는 header.xml의 hh:masterPage에 넣어 어디에도 나오지 않았다.)
 */
function buildPageFurniture({ header, footer, pageNumber }, contentWidthHwp, marginsHwp, context, previous = null, options = {}, paper = null) {
    // 한글은 앞 구역의 머리말·꼬리말·쪽 번호를 이어 쓴다. 뒤 구역에서 없앴으면 빈 것으로 덮어야 사라진다.
    // 홀수·짝수 쪽 것은 따로 이어지므로, 하나만 달라져도 둘 다 다시 적는다.
    const bare = (key, value) => (key === 'data' ? undefined : value);
    const same = (a, b) => a.text === b.text && a.number === b.number && JSON.stringify(a.blocks, bare) === JSON.stringify(b.blocks, bare);
    const area = (tag, id, [odd, even], before, height, vertAlign, origin) => {
        const blank = { text: '', number: 'none' };
        if (same(odd, before?.[0] || blank) && same(even, before?.[1] || blank)) return '';
        return (same(odd, even) ? [['BOTH', odd]] : [['ODD', odd], ['EVEN', even]]).map(([type, content]) =>
            `<hp:ctrl><hp:${tag} id="${id}" applyPageType="${type}">` +
            buildSubList(buildAreaParas(content, context, contentWidthHwp, options, origin), { textWidth: contentWidthHwp, textHeight: height, vertAlign }) +
            `</hp:${tag}></hp:ctrl>`).join('');
    };
    const position = PAGE_NUMBER_POSITIONS[pageNumber];
    const wasNumbered = !!(previous && PAGE_NUMBER_POSITIONS[previous.pageNumber]);
    // 머리말·꼬리말 안의 그림은 종이 기준으로 놓아도 한글이 글이 시작하는 자리부터 잰다(한글 2024 PDF로 확인).
    // 꼬리말 글은 아래에 붙으므로 글의 높이만큼 위가 시작이다.
    return area('header', 1, header, previous?.header, marginsHwp.header, 'TOP', () => [marginsHwp.left, marginsHwp.top]) +
        area('footer', 2, footer, previous?.footer, marginsHwp.footer, 'BOTTOM', textHeight => [marginsHwp.left, (paper?.h || 0) - marginsHwp.bottom - textHeight]) +
        (!position && wasNumbered ? '<hp:ctrl><hp:pageNum pos="NONE" formatType="DIGIT" sideChar="-"/></hp:ctrl>' : '') +
        (position && !(previous && previous.pageNumber === pageNumber) ? `<hp:ctrl><hp:pageNum pos="${position}" formatType="DIGIT" sideChar="-"/></hp:ctrl>` : '');
}

/** 머리말·꼬리말 한 칸의 문단. 쪽 종류마다 자리가 다른 쪽 번호는 여기에 자동 번호로 넣는다. */
function buildAreaParas({ text, blocks = null, number = 'none' }, context, contentWidthHwp, options, origin = () => [0, 0]) {
    const pageNumber = `<hp:run charPrIDRef="0"><hp:t>- </hp:t><hp:ctrl><hp:autoNum num="1" numType="PAGE">` +
        `<hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar="" supscript="0"/></hp:autoNum></hp:ctrl><hp:t> -</hp:t></hp:run>`;
    // 같은 자리에 글이 있으면 그 글 뒤에 번호를 잇는다. 따로 두면 겹치거나 줄이 늘어난다.
    const own = areaLines({ text, blocks });
    const shared = own.find(block => areaSlots(block).includes(number));
    const para = (paraId, runs) => `<hp:p id="${nextParaId(context)}" paraPrIDRef="${paraId}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">${runs}</hp:p>`;
    const numberId = { left: '9', center: '12', right: '13' }[number];
    if (shared) return buildAreaBlocks(own, para, context, contentWidthHwp, options, origin, { block: shared, slot: number, run: pageNumber });
    return (blocks?.length ? buildAreaBlocks(blocks, para, context, contentWidthHwp, options, origin) : text || !numberId ? para('9', textRuns(text, '0', context)) : '') +
        (numberId ? para(numberId, pageNumber) : '');
}

/** 한글은 음수 위치를 부호 없는 32비트 수로 적는다. '-1'로 적으면 0으로 읽는다. */
const unsigned = value => Math.round(value) >>> 0;

/** 머리말 한 칸의 문단. 글만 있으면 왼쪽 글 한 줄이다. */
const areaLines = ({ text, blocks }) => (blocks?.length ? blocks : text ? [{ type: 'para', text, align: 'left' }] : []);
/** 쪽 번호를 이어 쓸 자리(left·center·right). 탭으로 나눈 글에는 빈자리에도 번호를 넣어 한 줄로 둔다. */
const areaSlots = block => (block.type === 'image' ? [] : block.paraShape?.tabs ? ['left', 'center', 'right'] : (block.text || '').trim() ? [block.align || 'left'] : []);

/**
 * 맞춤과 그림이 있는 머리말. 자리를 정해 놓은 그림(place)은 종이 기준으로 놓고 첫 문단에 매단다.
 * 문단을 따로 만들면 그만큼 글이 밀린다.
 */
function buildAreaBlocks(blocks, para, context, contentWidthHwp, options, origin, number = null) {
    const images = context.images || [];
    const lines = [];
    const placed = [];
    let textHeight = 0;
    const numbered = (block) => {
        const parts = block.paraShape?.tabs ? block.text.split('\t') : [block.text];
        const at = block.paraShape?.tabs ? ['left', 'center', 'right'].indexOf(number.slot) : 0;
        while (parts.length <= at) parts.push('');
        return textRuns(parts.slice(0, at + 1).join('\t') + (parts[at] ? ' ' : ''), '0', context) + number.run + (at + 1 < parts.length ? textRuns(`\t${parts.slice(at + 1).join('\t')}`, '0', context) : '');
    };
    for (const block of blocks) {
        if (block.type !== 'image') {
            lines.push([sourceParaId(block, context, { center: '12', right: '13' }[block.align] || '9'), number?.block === block ? numbered(block) : textRuns(block.text || '', '0', context)]);
            textHeight += context.lineHeight;
            continue;
        }
        const index = images.indexOf(block);
        if (index < 0) continue;
        const xml = buildImageRun(block, index, block.place ? block.widthHwp : contentWidthHwp, { ...options, imageMaxWidth: 100 });
        const run = xml.slice(xml.indexOf('<hp:run'), xml.lastIndexOf('</hp:p>'));
        if (!block.place) {
            lines.push([sourceParaId(block, context, { center: '12', right: '13' }[block.align] || '9'), run]);
            textHeight += block.heightHwp;
        } else placed.push(([x, y]) => run.replace(/textWrap="[^"]*"/, `textWrap="${block.place.behind ? 'BEHIND_TEXT' : 'IN_FRONT_OF_TEXT'}"`)
            .replace(/<hp:pos [^>]*\/>/, '<hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="0" allowOverlap="1" holdAnchorAndSO="0" ' +
                `vertRelTo="PAPER" horzRelTo="PAPER" vertAlign="TOP" horzAlign="LEFT" vertOffset="${unsigned(block.place.yHwp - y)}" horzOffset="${unsigned(block.place.xHwp - x)}"/>`));
    }
    if (placed.length && !lines.length) {
        lines.push(['9', textRuns('', '0', context)]);
        textHeight += context.lineHeight;
    }
    return lines.map(([id, runs], i) => para(id, (i ? '' : placed.map(build => build(origin(textHeight - context.lineHeight + context.textSize))).join('')) + runs)).join('');
}

/**
 * 구역 첫 쪽에서 머리말·꼬리말·쪽 번호를 감추고, 첫 쪽에만 나오는 글을 놓는다.
 * 한글에는 첫 쪽 전용 머리말이 없다. 감춘 자리에 테두리 없는 글상자를 종이 기준으로 놓고, 되읽을 때는 설명 글로 알아본다.
 * 구역 설정의 hideFirstPageNum은 HWP로 바꿀 때 사라져서 '쪽 감추기'를 쓴다.
 */
function buildFirstPage(first, paper, m, context, options = {}) {
    if (!first) return '';
    const { header, footer, pageNumber } = first;
    const width = paper.w - m.left - m.right;
    const hiding = `<hp:ctrl><hp:pageHiding hideHeader="${header ? 1 : 0}" hideFooter="${footer ? 1 : 0}" hideMasterPage="0" ` +
        `hideBorder="0" hideFill="0" hidePageNum="${pageNumber ? 1 : 0}"/></hp:ctrl>`;
    return hiding + [['첫 쪽 머리말', header, m.header, m.top, 'TOP'], ['첫 쪽 꼬리말', footer, m.footer, paper.h - m.bottom - m.footer, 'BOTTOM']].map(([name, content, areaHeight, y, vertAlign]) => {
        if (!content?.text && !content?.blocks?.length && (content?.number || 'none') === 'none') return '';
        const id = context.areaBoxId++;
        const height = Math.max(areaHeight, 1000);
        return `<hp:rect id="${id}" zOrder="0" numberingType="NONE" textWrap="IN_FRONT_OF_TEXT" textFlow="BOTH_SIDES" lock="0" ` +
            `dropcapstyle="None" href="" groupLevel="0" instid="${id + 100000000}" ratio="0">` +
            `<hp:offset x="0" y="0"/><hp:orgSz width="${width}" height="${height}"/><hp:curSz width="0" height="0"/><hp:flip horizontal="0" vertical="0"/>` +
            `<hp:rotationInfo angle="0" centerX="${Math.round(width / 2)}" centerY="${Math.round(height / 2)}" rotateimage="1"/>` +
            `<hp:renderingInfo><hc:transMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/><hc:scaMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/>` +
            `<hc:rotMatrix e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"/></hp:renderingInfo>` +
            `<hp:lineShape color="#000000" width="0" style="NONE" endCap="FLAT" headStyle="NORMAL" tailStyle="NORMAL" headfill="1" tailfill="1" ` +
            `headSz="MEDIUM_MEDIUM" tailSz="MEDIUM_MEDIUM" outlineStyle="NORMAL" alpha="0"/>` +
            `<hp:shadow type="NONE" color="#B2B2B2" offsetX="0" offsetY="0" alpha="0"/>` +
            `<hp:drawText lastWidth="${width}" name="" editable="0">${buildSubList(buildAreaParas(content, context, width, options), { vertAlign })}` +
            `<hp:textMargin left="0" right="0" top="0" bottom="0"/></hp:drawText>` +
            `<hc:pt0 x="0" y="0"/><hc:pt1 x="${width}" y="0"/><hc:pt2 x="${width}" y="${height}"/><hc:pt3 x="0" y="${height}"/>` +
            `<hp:sz width="${width}" widthRelTo="ABSOLUTE" height="${height}" heightRelTo="ABSOLUTE" protect="0"/>` +
            `<hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="0" allowOverlap="1" holdAnchorAndSO="0" ` +
            `vertRelTo="PAPER" horzRelTo="PAPER" vertAlign="TOP" horzAlign="LEFT" vertOffset="${y}" horzOffset="${m.left}"/>` +
            `<hp:outMargin left="0" right="0" top="0" bottom="0"/><hp:shapeComment>${name}</hp:shapeComment></hp:rect>`;
    }).join('');
}


// ─────────────────────────────────────────────────────────────────────────
// [HEADER_XML 동적 생성]
//   글꼴명·기본 크기에 따라 charPr 7종·paraPr 8종 자동 계산
// ─────────────────────────────────────────────────────────────────────────

/** OWPML이 글꼴을 따로 두는 글자 종류 */
const FONT_LANGS = ['hangul', 'latin', 'hanja', 'japanese', 'other', 'symbol', 'user'];

/**
 * 글꼴 패밀리 타입 감지
 * 명조 계열(바탕·명조): FCAT_MYUNGJO / 고딕 계열: FCAT_GOTHIC
 */
function getFontMeta(name) {
    const myeongjo = /명조|바탕|궁서|Times|Batang|Gungsuh/i.test(name);
    // 한글 기본 폰트들은 HWP에서 주로 HFT 타입으로 인식함
    const isHft = /^(바탕|돋움|굴림|궁서|바탕체|돋움체|굴림체|궁서체)$/.test(name);
    return {
        familyType: myeongjo ? 'FCAT_MYUNGJO' : 'FCAT_GOTHIC',
        weight: myeongjo ? 5 : 6,
        type: isHft ? 'HFT' : 'TTF'
    };
}

/**
 * Bold 전용 분리 폰트가 필요한 글꼴인지 확인
 * KoPubWorld Dotum Medium → Bold는 별도 폰트 파일이므로 <hh:bold/> 대신 폰트 face 전환 필요
 * @returns {string|null} bold 폰트명, 없으면 null
 */
function getBoldFontName(name) {
    if (/KoPub돋움체 Medium/i.test(name)) return 'KoPub돋움체 Bold';
    return null;
}

/** 문장 안 코드: 흰 종이에서도, 색이 있는 표 칸에서도 읽히도록 어두운 글자와 옅은 음영을 함께 쓴다. */
const INLINE_CODE_STYLE = Object.freeze({ color: '#1F2937', highlight: '#EEF1F4' });

/**
 * HEADER_XML 동적 생성
 * @param {string}   fontName         글꼴명 (기본: 휴먼명조)
 * @param {number}   basePt           기본 본문 글꼴 크기 pt (기본: 12)
 * @param {Map}      customBfMap      표 셀 배경색 → borderFill id 맵
 * @param {Array}    imageBlocks      IR image 블록 배열
 * @param {number}   lineSpacingPercent 본문 줄 간격 퍼센트
 *
 * [charPr ID]  0=본문, 1=H1, 2=H2, 3=H3, 4=H4, 5=표머리, 6=코드 상자(검은 바탕의 흰 글자), 7=본문bold, 8=본문italic
 * [paraPr ID]  0=본문, 1=H1, 2=H2, 3=H3, 4=H4, 5=목록, 6=코드블록, 7=표셀(CENTER), 19=인용
 * [borderFill] 1=테두리없음, 2=실선(표셀), 3=실선+회색음영(표머리)
 *              4~9=표 좌/우 바깥 테두리 제거 변형
 */
function buildHeaderXml(fontName, basePt, customBfMap = new Map(), imageBlocks = [], customCharMap = new Map(), lineSpacingPercent = 160, options = {}, customQuoteMap = new Map(), govParaMap = new Map(), paraShapes = new Map()) {
    const resolvedFontName = fontName || '휴먼명조';
    const fn = xmlEsc(resolvedFontName);
    const bp = Math.max(6, Math.min(36, parseInt(basePt, 10) || 12));
    const bodyLineSpacing = normalizeLineSpacingPercent(lineSpacingPercent);
    const tableLineSpacing = Math.min(150, bodyLineSpacing);
    const h1LineSpacing = Math.max(bodyLineSpacing, 180);
    const h2LineSpacing = Math.max(bodyLineSpacing, 170);
    const paragraphSpacing = normalizeParagraphSpacingPreset(options.paragraphSpacing);
    const { familyType, weight, type } = getFontMeta(resolvedFontName);
    // 현재 PC의 실제 등록명을 주 글꼴로 쓰고 반대 등록명을 OWPML 대체 글꼴로 둔다.
    const substFontName = resolvedFontName === 'Pretendard GOV Variable'
        ? 'Pretendard GOV'
        : (resolvedFontName === 'Pretendard GOV' ? 'Pretendard GOV Variable' : null);
    const substFontTag = substFontName
        ? `\n          <hh:substFont face="${xmlEsc(substFontName)}" type="TTF" isEmbedded="0"/>`
        : '';

    // KoPubWorld Dotum Medium처럼 Bold가 별도 폰트 파일인 경우
    const boldFontName = getBoldFontName(resolvedFontName);
    const boldFn = boldFontName ? xmlEsc(boldFontName) : null;
    // 이모지 전용 폰트. 본문 글꼴(함초롬/Pretendard 등)에는 이모지 글리프가 없어
    // 그대로 두면 두부(tofu)가 된다. 이모지 run만 이 face로 돌려 실제 글자를 살린다.
    const emojiFontId = boldFn ? 2 : 1;
    // 한글 원본에서 가져온 글꼴. 글자 종류마다 같은 번호를 쓰도록 한 목록으로 모은다.
    const typefaces = options.renderContext?.typefaces || [];
    const usedTypefaces = new Set([...customCharMap.keys()].map(key => key.split('|')[5]).filter(Boolean));
    const sourceFonts = [...new Set([...usedTypefaces].flatMap(index => typefaces[index].fonts))];
    const sourceFontId = new Map(sourceFonts.map((name, index) => [name, emojiFontId + 1 + index]));
    const totalFontCnt = (boldFn ? 2 : 1) + 1 + sourceFonts.length;

    // 글자 크기 HWPUNIT (1pt = 100)
    const sz = headingSizeMap(bp, options.headingStyle);

    const fontFaceBlock = (lang) => `
      <hh:fontface lang="${lang}" fontCnt="${totalFontCnt}">
        <hh:font id="0" face="${fn}" type="${type}" isEmbedded="0">${substFontTag}
          <hh:typeInfo familyType="${familyType}" weight="${weight}" proportion="4" contrast="0" strokeVariation="1" armStyle="1" letterform="1" midline="1" xHeight="1"/>
        </hh:font>${boldFn ? `
        <hh:font id="1" face="${boldFn}" type="TTF" isEmbedded="0">
          <hh:typeInfo familyType="FCAT_GOTHIC" weight="8" proportion="4" contrast="0" strokeVariation="1" armStyle="1" letterform="1" midline="1" xHeight="1"/>
        </hh:font>` : ''}
        <hh:font id="${emojiFontId}" face="Segoe UI Emoji" type="TTF" isEmbedded="0">
          <hh:substFont face="Segoe UI Symbol" type="TTF" isEmbedded="0"/>
          <hh:typeInfo familyType="FCAT_GOTHIC" weight="5" proportion="4" contrast="0" strokeVariation="1" armStyle="1" letterform="1" midline="1" xHeight="1"/>
        </hh:font>${sourceFonts.map(name => {
        const meta = getFontMeta(name);
        return `
        <hh:font id="${sourceFontId.get(name)}" face="${xmlEsc(name)}" type="${meta.type}" isEmbedded="0">
          <hh:typeInfo familyType="${meta.familyType}" weight="${meta.weight}" proportion="4" contrast="0" strokeVariation="1" armStyle="1" letterform="1" midline="1" xHeight="1"/>
        </hh:font>`;
    }).join('')}
      </hh:fontface>`;

    // bold=true 시: boldFn이 있으면 font face 1 참조(별도 Bold 폰트), 없으면 <hh:bold/> 태그
    const charBase = (id, height, bold = false, italic = false, fontId = null, opts = {}) => {
        const fi = fontId !== null ? String(fontId) : ((bold && boldFn) ? '1' : '0');
        const color = (opts.color && /^#[0-9A-Fa-f]{6}$/.test(opts.color)) ? opts.color.toUpperCase() : '#000000';
        const shadeColor = (opts.highlight && /^#[0-9A-Fa-f]{6}$/.test(opts.highlight))
            ? opts.highlight.toUpperCase()
            : 'none';
        const face = opts.typeface;
        const perLang = values => FONT_LANGS.map((lang, i) => `${lang}="${values[i]}"`).join(' ');
        const same = value => FONT_LANGS.map(() => value);
        const boldTag   = (bold   && (face || !boldFn)) ? '\n        <hh:bold/>'   : '';
        const italicTag = italic ? '\n        <hh:italic/>' : '';
        // OWPML CharShape 순서: ...offset → bold → italic → underline → strikeout → (outline → shadow) → supscript·subscript
        const underlineTag = opts.underline ? `\n        <hh:underline type="BOTTOM" shape="SOLID" color="${color}"/>` : '';
        const strikeTag    = opts.strike    ? `\n        <hh:strikeout shape="SOLID" color="${color}"/>` : '';
        const scriptTag    = opts.script    ? `\n        <hh:${opts.script === 'super' ? 'supscript' : 'subscript'}/>` : '';
        return `      <hh:charPr id="${id}" height="${height}" textColor="${color}" shadeColor="${shadeColor}" useFontSpace="0" useKerning="0" symMark="NONE" borderFillIDRef="1">
        <hh:fontRef ${perLang(face ? face.fonts.map(name => sourceFontId.get(name)) : same(fi))}/>
        <hh:ratio ${perLang(face?.ratio || same(100))}/>
        <hh:spacing ${perLang(face?.spacing || same(0))}/>
        <hh:relSz ${perLang(face?.relSz || same(100))}/>
        <hh:offset ${perLang(face?.offset || same(0))}/>${boldTag}${italicTag}${underlineTag}${strikeTag}${scriptTag}
      </hh:charPr>`;
    };

    // 0번은 탭 설정 없음. 한글 원본의 탭 자리와 채움 선(목차 점선)만 1번부터 더한다.
    const tabIds = new Map();
    for (const { shape } of paraShapes.values()) {
        const key = shape.tabs && JSON.stringify(shape.tabs);
        if (key && !tabIds.has(key)) tabIds.set(key, tabIds.size + 1);
    }

    // 글머리(·, 1. 등)와 뒤 공백이 글자 1.5개 폭이다. 그만큼 내어써야 둘째 줄이 내용 첫 글자에 맞는다.
    const listHanging = Math.round(basePt * 150);
    // 내어쓰기(음수 intent)일 때 left는 첫 줄 위치이고, 둘째 줄부터 |intent|만큼 안쪽에서 시작한다(한글 2024 실측).
    // 여백 값 요소(intent·left·right·prev·next)는 hc:다. hh:로 쓰면 한글이 오류 없이 무시한다.
    const paraBase = (id, align, spacing, prev, next, indentLeft = 0, borderRef = '1', intent = 0, { level = OUTLINE_LEVELS[id], right = 0, spacingType = 'PERCENT', breakWord = false, condense = 0, tabs = null } = {}) =>
        `      <hh:paraPr id="${id}" tabPrIDRef="${tabs ? tabIds.get(JSON.stringify(tabs)) : 0}" condense="${condense}" fontLineHeight="0" snapToGrid="1" suppressLineNumbers="0" checked="0">
        <hh:align horizontal="${align}" vertical="BASELINE"/>
        ${level ? `<hh:heading type="OUTLINE" idRef="0" level="${level - 1}"/>` : '<hh:heading type="NONE" idRef="0" level="0"/>'}
        <hh:breakSetting breakLatinWord="KEEP_WORD" breakNonLatinWord="${breakWord ? 'BREAK_WORD' : 'KEEP_WORD'}" widowOrphan="0" keepWithNext="0" keepLines="0" pageBreakBefore="0" lineWrap="BREAK"/>
        <hh:margin><hc:intent value="${intent}" unit="HWPUNIT"/><hc:left value="${indentLeft}" unit="HWPUNIT"/><hc:right value="${right}" unit="HWPUNIT"/><hc:prev value="${prev}" unit="HWPUNIT"/><hc:next value="${next}" unit="HWPUNIT"/></hh:margin>
        <hh:lineSpacing type="${spacingType}" value="${spacing}" unit="HWPUNIT"/>
        <hh:border borderFillIDRef="${borderRef}" offsetLeft="0" offsetRight="0" offsetTop="0" offsetBottom="0" connect="0" ignoreMargin="0"/>
      </hh:paraPr>`;

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hh:head xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core"${tabIds.size ? ' xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph"' : ''} version="1.4" secCnt="${options.sectionCount || 1}">
  <hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/>
  <hh:refList>
    <hh:fontfaces itemCnt="7">
${fontFaceBlock('HANGUL')}
${fontFaceBlock('LATIN')}
${fontFaceBlock('HANJA')}
${fontFaceBlock('JAPANESE')}
${fontFaceBlock('OTHER')}
${fontFaceBlock('SYMBOL')}
${fontFaceBlock('USER')}
    </hh:fontfaces>
    <hh:charProperties itemCnt="${14 + customCharMap.size}">
      <!-- 0=본문, 1=H1, 2=H2, 3=H3, 4=H4, 5=표머리, 6=코드 상자(검은 바탕의 흰 글자), 7=본문bold, 8=본문italic, 9=본문bold+italic,
           10=H5, 11=H6, 12=1pt(표지 색띠 높이 최소화), 13=문장 안 코드, 14~ = 동적 확장(밑줄/취소선/글자색) -->
${charBase(0, sz.body,  false, false)}
${charBase(1, sz.h1,   true,  false)}
${charBase(2, sz.h2,   true,  false)}
${charBase(3, sz.h3,   true,  false)}
${charBase(4, sz.h4,   true,  false)}
${charBase(5, sz.tblHd,true,  false)}
${charBase(6, sz.code, false, false).replace('"#000000"', '"#FFFFFF"')}
${charBase(7, sz.body, true,  false)}
${charBase(8, sz.body, false, true)}
${charBase(9, sz.body, true,  true)}
${charBase(10, sz.h5,  true,  false)}
${charBase(11, sz.h6,  true,  false)}
${charBase(12, 100,    false, false)}
${charBase(13, sz.code, false, false, null, INLINE_CODE_STYLE)}
${[...customCharMap.entries()].map(([key, cid]) => {
    const [flags, color, height, highlight, emoji, typeface] = String(key).split('|');
    return charBase(cid, height ? +height : sz.body, flags[0] === '1', flags[1] === '1',
        emoji === 'E' ? emojiFontId : null,
        { underline: flags[2] === '1', strike: flags[3] === '1', script: { 1: 'super', 2: 'sub' }[flags[4]], color, highlight, typeface: typeface ? typefaces[typeface] : null });
}).join('\n')}
    </hh:charProperties>
    <hh:tabProperties itemCnt="${1 + tabIds.size}"><hh:tabPr id="0" autoTabLeft="0" autoTabRight="0"/>${[...tabIds].map(([key, id]) => {
        const { items, autoRight } = JSON.parse(key);
        return `<hh:tabPr id="${id}" autoTabLeft="0" autoTabRight="${autoRight ? 1 : 0}">${items.map(item => {
            // 한글이 저장하는 모양. 앱의 HWP 저장 엔진은 default(두 배 값)를 읽으므로 하나만 적으면 HWP에서 탭 자리가 틀어진다.
            const tab = (pos, unit = '') => `<hh:tabItem pos="${pos}" type="${xmlEsc(item.type)}" leader="${xmlEsc(item.leader)}"${unit}/>`;
            return `<hp:switch><hp:case hp:required-namespace="http://www.hancom.co.kr/hwpml/2016/HwpUnitChar">${tab(item.posHwp, ' unit="HWPUNIT"')}</hp:case><hp:default>${tab(item.posHwp * 2)}</hp:default></hp:switch>`;
        }).join('')}</hh:tabPr>`;
    }).join('')}</hh:tabProperties>
    <!-- 개요 번호 모양: 글자를 비워 두면 번호 없이 개요 수준만 가진다(원문 번호와 겹치지 않게). -->
    <hh:numberings itemCnt="1"><hh:numbering id="1" start="0">${Array.from({ length: 7 }, (_, i) =>
        `<hh:paraHead start="1" level="${i + 1}" align="LEFT" useInstWidth="0" autoIndent="0" widthAdjust="0" textOffsetType="PERCENT" textOffset="0" numFormat="DIGIT" charPrIDRef="4294967295" checkable="0"/>`).join('')}</hh:numbering></hh:numberings>
    <hh:paraProperties itemCnt="${20 + customQuoteMap.size + govParaMap.size + paraShapes.size}">
      <!-- id  정렬    행간  전    후   들여  테두리참조 -->
${paraBase(0, 'JUSTIFY', bodyLineSpacing, paragraphSpacing.bodyPrev, paragraphSpacing.bodyNext,    0)}
${paraBase(1, 'LEFT',    h1LineSpacing, paragraphSpacing.headingPrev, paragraphSpacing.headingNext,    0)}
${paraBase(2, 'LEFT',    h2LineSpacing, Math.max(0, paragraphSpacing.headingPrev - 150), Math.max(0, paragraphSpacing.headingNext - 142),    0)}
${paraBase(3, 'LEFT',    bodyLineSpacing, Math.max(0, paragraphSpacing.headingPrev - 283), Math.max(0, paragraphSpacing.headingNext - 284),    0)}
${paraBase(4, 'LEFT',    bodyLineSpacing, Math.max(0, paragraphSpacing.headingPrev - 425), Math.max(0, paragraphSpacing.headingNext - 367),    0)}
${paraBase(5, 'LEFT',    bodyLineSpacing,   0,  paragraphSpacing.listNext,  600, '1', -listHanging)}
${paraBase(6, 'LEFT',    140, 200,  200,  400)}
      <!-- id=7  표 셀 가운데 정렬 -->
${paraBase(7, 'CENTER',  tableLineSpacing,   0,    0,    0)}
      <!-- id=8  구분선(HR): 위아래 여백을 넉넉히 둔 하단 테두리 -->
${paraBase(8, 'LEFT',    130, 850,  850,    0, '10')}
      <!-- id=9  빈 줄 간격 조절용: 추가 여백 없음 -->
${paraBase(9, 'LEFT',    100,   0,    0,    0)}
      <!-- id=10/11  표 일반 셀: 텍스트 왼쪽, 숫자 오른쪽 정렬 -->
${paraBase(10, 'LEFT',   tableLineSpacing,   0,    0,    0)}
${paraBase(11, 'RIGHT',  tableLineSpacing,   0,    0,    0)}
      <!-- id=12/13  DOCX 정렬 보존: 가운데/오른쪽 -->
${paraBase(12, 'CENTER', bodyLineSpacing,   0,  850,    0)}
${paraBase(13, 'RIGHT',  bodyLineSpacing,   0,  850,    0)}
      <!-- id=14  코드 라인: 사용자가 선택한 문서 글꼴 -->
${paraBase(14, 'LEFT',   120,   0,    0,    0)}
      <!-- id=15/16  H5/H6 제목 -->
${paraBase(15, 'LEFT',   bodyLineSpacing, Math.max(0, paragraphSpacing.headingPrev - 550), Math.max(0, paragraphSpacing.headingNext - 417),    0)}
${paraBase(16, 'LEFT',   bodyLineSpacing, Math.max(0, paragraphSpacing.headingPrev - 650), Math.max(0, paragraphSpacing.headingNext - 467),    0)}
      <!-- id=17/18  중첩 목록 들여쓰기 (레벨1/레벨2). 레벨0은 id=5 사용 -->
${paraBase(17, 'LEFT',   bodyLineSpacing,   0,  paragraphSpacing.listNext, 1200, '1', -listHanging)}
${paraBase(18, 'LEFT',   bodyLineSpacing,   0,  paragraphSpacing.listNext, 1800, '1', -listHanging)}
      <!-- id=19  인용구: 왼쪽 선+옅은 배경, 본문보다 조금 들여쓰기, 아래 3mm -->
${paraBase(19, 'LEFT',   bodyLineSpacing, 300,  850,  900, '19')}
${[...customQuoteMap.entries()].map(([bg, { paraId, bfId }]) =>
    `      <!-- id=${paraId} DOCX 문단 배경(콜아웃) #${bg} 인용구 -->\n${paraBase(paraId, 'LEFT', bodyLineSpacing, 300, 850, 900, bfId)}`
).join('\n')}
${[...govParaMap.entries()].map(([key, { paraId, leftHwp, hangingHwp }]) =>
    `      <!-- id=${paraId} 공문서 항목 ${key} — 규정 2타 들여쓰기 + 내용 첫 글자 정렬 -->\n`
    + paraBase(paraId, 'JUSTIFY', bodyLineSpacing, 0, 0, leftHwp, '1', -hangingHwp)
).join('\n')}
${[...paraShapes.values()].map(({ paraId, shape, level, intentHwp }) =>
    paraBase(paraId, shape.align, shape.spacing || bodyLineSpacing, shape.prevHwp, shape.nextHwp, shape.leftHwp, '1', intentHwp,
        { level, right: shape.rightHwp, spacingType: shape.spacing ? shape.spacingType : 'PERCENT', breakWord: shape.breakWord, condense: shape.condense, tabs: shape.tabs })
).join('\n')}
    </hh:paraProperties>
    <hh:borderFills itemCnt="${19 + customBfMap.size + customQuoteMap.size}">
      <!-- id=1 테두리 없음 -->
      <hh:borderFill id="1" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:bottomBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
      </hh:borderFill>
      <!-- id=2 실선 테두리 (표 일반 셀) -->
      <hh:borderFill id="2" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:rightBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
      </hh:borderFill>
      <!-- id=3 실선+회색 음영 (표 머리글 셀) -->
      <hh:borderFill id="3" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:rightBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#D9D9D9" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=4 일반 셀: 왼쪽 바깥 테두리 없음 -->
      <hh:borderFill id="4" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:rightBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
      </hh:borderFill>
      <!-- id=5 일반 셀: 오른쪽 바깥 테두리 없음 -->
      <hh:borderFill id="5" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
      </hh:borderFill>
      <!-- id=6 표 머리글: 왼쪽 바깥 테두리 없음 -->
      <hh:borderFill id="6" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:rightBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#D9D9D9" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=7 표 머리글: 오른쪽 바깥 테두리 없음 -->
      <hh:borderFill id="7" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#D9D9D9" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=8 일반 셀: 좌우 바깥 테두리 없음 (1열 표) -->
      <hh:borderFill id="8" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
      </hh:borderFill>
      <!-- id=9 표 머리글: 좌우 바깥 테두리 없음 (1열 표) -->
      <hh:borderFill id="9" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#D9D9D9" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=10 구분선(HR)용: 하단 테두리만 실선 0.4mm 회색 -->
      <hh:borderFill id="10" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.4 mm" color="#555555"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
      </hh:borderFill>
      <!-- id=11 코드 블록 셀용: 검정 배경 + 옅은 테두리 (글자색 흰색은 charPr 6) -->
      <hh:borderFill id="11" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="SOLID" width="0.12 mm" color="#444444"/>
        <hh:rightBorder type="SOLID" width="0.12 mm" color="#444444"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#444444"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#444444"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#000000" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- 표지 밴드용 borderFill (사용자 지정 색). 테두리 없음 -->
      <!-- id=12 단위형 상단: 단색 #0080C0 -->
      <hh:borderFill id="12" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:rightBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:bottomBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hc:fillBrush><hc:winBrush faceColor="#0080C0" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=13 단위형 하단: 원형(RADIAL) 그라데이션 #0080C0→#3CBFFF (중심0·기울임0·번짐50·번짐중심50) -->
      <hh:borderFill id="13" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:rightBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:bottomBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hc:fillBrush><hc:gradation type="RADIAL" angle="0" centerX="0" centerY="0" step="50" colorNum="2" stepCenter="50" alpha="0"><hc:color value="#0080C0"/><hc:color value="#3CBFFF"/></hc:gradation></hc:fillBrush>
      </hh:borderFill>
      <!-- id=14 연간형 상단: 단색 #126E3A -->
      <hh:borderFill id="14" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:rightBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:bottomBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hc:fillBrush><hc:winBrush faceColor="#126E3A" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=15 연간형 하단 좌(8): 단색 #724598 -->
      <hh:borderFill id="15" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:rightBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:bottomBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hc:fillBrush><hc:winBrush faceColor="#724598" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=16 연간형 하단 우(2): 단색 #FFD900 -->
      <hh:borderFill id="16" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:rightBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:bottomBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hc:fillBrush><hc:winBrush faceColor="#FFD900" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=17 표지 [팀명/이름] 칸: 흰 배경(투명), 하단만 점선 -->
      <hh:borderFill id="17" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:rightBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:bottomBorder type="DOT" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#FFFFFF"/>
      </hh:borderFill>
      <!-- id=18 기본형 표지 밴드: 회색 #808080 단색(위아래 동일), 테두리 없음 -->
      <hh:borderFill id="18" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:rightBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#FFFFFF"/><hh:bottomBorder type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#FFFFFF"/>
        <hc:fillBrush><hc:winBrush faceColor="#808080" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
      <!-- id=19 인용구: 왼쪽 강조선 + 옅은 배경 -->
      <hh:borderFill id="19" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="SOLID" width="0.5 mm" color="#64748B"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:bottomBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#F8FAFC" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>
${(() => {
    // customBfMap(표 셀 배경, 색상당 4변형)과 customQuoteMap(콜아웃 인용구, 색상당 1개)은
    // 둘 다 같은 nextBfId 카운터를 공유하지만 서로 다른 Map이라, 문서 안에서 어느 쪽이 먼저
    // 발견되느냐에 따라 번호가 서로 끼어들 수 있다(예: 표 20~31 → 인용구 32~33 → 표 34~41).
    // 두 Map을 따로따로 이어 붙이면 실제 id 오름차순과 다른 순서로 출력돼, id 속성이 아니라
    // 등장 위치로 borderFill을 찾는 것처럼 동작하는 한컴에서 엉뚱한 색이 적용된다(실제 확인:
    // 콜아웃 배경이 표 셀 배경 색으로 잘못 나옴). id 오름차순으로 정렬해 출력해 방지한다.
    const entries = [];
    for (const [key, bfId] of customBfMap.entries()) {
        if (key.startsWith('{')) { entries.push({ id: Number(bfId), xml: sourceBorderFillXml(bfId, JSON.parse(key)) }); continue; }
        const [color, variant = 'full'] = String(key).split(':');
        const noLeft = variant === 'left' || variant === 'both';
        const noRight = variant === 'right' || variant === 'both';
        entries.push({
            id: Number(bfId),
            xml: `      <!-- id=${bfId} DOCX 셀 배경색 #${color}${variant === 'full' ? '' : ` (${variant})`} -->
      <hh:borderFill id="${bfId}" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="${noLeft ? 'NONE' : 'SOLID'}" width="${noLeft ? '0.1' : '0.12'} mm" color="#000000"/>
        <hh:rightBorder type="${noRight ? 'NONE' : 'SOLID'}" width="${noRight ? '0.1' : '0.12'} mm" color="#000000"/>
        <hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/>
        <hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#${color}" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>`,
        });
    }
    for (const [bg, { bfId }] of customQuoteMap.entries()) {
        entries.push({
            id: Number(bfId),
            xml: `      <!-- id=${bfId} DOCX 문단 배경(콜아웃) 인용구: 왼쪽 강조선 + #${bg} 배경 -->
      <hh:borderFill id="${bfId}" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">
        <hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>
        <hh:leftBorder type="SOLID" width="0.5 mm" color="#64748B"/>
        <hh:rightBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:topBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:bottomBorder type="NONE" width="0.1 mm" color="#000000"/>
        <hh:diagonal type="NONE" width="0.1 mm" color="#000000"/>
        <hc:fillBrush><hc:winBrush faceColor="#${bg}" hatchColor="#000000" alpha="0"/></hc:fillBrush>
      </hh:borderFill>`,
        });
    }
    entries.sort((a, b) => a.id - b.id);
    return entries.map(e => e.xml).join('\n');
})()}
    </hh:borderFills>
    <hh:styles itemCnt="7">
      <hh:style id="0" type="PARA" name="바탕글" engName="Normal" paraPrIDRef="0" charPrIDRef="0" nextStyleIDRef="0" langID="1042" lockForm="0"/>
${Object.entries(OUTLINE_LEVELS).map(([paraId, level]) =>
        `      <hh:style id="${level}" type="PARA" name="개요 ${level}" engName="Outline ${level}" paraPrIDRef="${paraId}" charPrIDRef="${headingIds(level).charId}" nextStyleIDRef="0" langID="1042" lockForm="0"/>`).join('\n')}
    </hh:styles>
  </hh:refList>
</hh:head>`;
}


// ─────────────────────────────────────────────────────────────────────────
// [section0.xml 생성]
// ─────────────────────────────────────────────────────────────────────────

/**
 * 문서별 렌더 상태. buildSection()은 중간에 이벤트 루프를 양보하므로 이 값들을
 * 모듈 전역에 두면 동시에 시작한 다른 문서가 카운터와 글자 크기를 덮어쓴다.
 * rhwp 기준: <hp:p id>는 섹션 전체에서 0부터 순번 부여
 * (한컴 OWPML 스펙: PARA_HEADER instance_id 매핑)
 */
function createRenderContext(baseHeightHwp, lineSpacingPercent = 160) {
    return {
        paraId: 0,
        footnoteId: 1,
        hyperlinkId: 1700000000,
        areaBoxId: 1800000000,
        textSize: baseHeightHwp,
        lineHeight: Math.round(baseHeightHwp * lineSpacingPercent / 100),
        baseHeightHwp,
        headingOverrides: new WeakMap(),
        paraShapes: new Map(),
        outlineParas: new Map(),
    };
}

const PARA_ALIGNS = ['JUSTIFY', 'LEFT', 'RIGHT', 'CENTER', 'DISTRIBUTE', 'DISTRIBUTE_SPACE'];

/** 원본 문단 모양(IR `paraShape`)의 구분 키. 제목은 개요 수준이 다르면 다른 모양이다. */
function paraShapeKey(shape, level = 0) {
    return JSON.stringify([shape.align, shape.leftHwp, shape.rightHwp, shape.intentHwp, shape.prevHwp, shape.nextHwp, shape.spacingType, shape.spacing, shape.hang || '', level, !!shape.breakWord, shape.condense || 0, shape.tabs || null]);
}

/** 그림만 있던 원본 문단의 앞뒤 간격(IR `paraGap`). 그림의 자리는 그림에 적힌 맞춤이나 사용자가 고른 맞춤을 따른다. */
function imageParaShape(block, options) {
    const align = ['left', 'center', 'right'].includes(block.align) ? block.align : normalizeImageOptions(options).align;
    return { ...block.paraGap, align: align.toUpperCase(), leftHwp: 0, rightHwp: 0, intentHwp: 0, spacingType: 'PERCENT', spacing: 100 };
}

/** 원본 문단 모양이 있으면 그 paraPr id, 없으면 기본 id */
function sourceParaId(block, context, fallback, level = 0) {
    return (block?.paraShape && context.paraShapes.get(paraShapeKey(block.paraShape, level))?.paraId) || fallback;
}
/** 제목이 가리킬 '개요 N' 스타일. 원본 모양을 쓰는 제목은 paraPr id가 새로 붙으므로 따로 적어 둔 수준을 본다. */
function outlineStyleId(paraId, context) {
    return OUTLINE_LEVELS[paraId] || context.outlineParas.get(String(paraId)) || 0;
}
function nextParaId(context) { return context.paraId++; }
function nextFootnoteId(context) { return context.footnoteId++; }
function nextHyperlinkIds(context) {
    const id = String(context.hyperlinkId++);
    return { id, fieldId: String(context.hyperlinkId++) };
}
function headingOverride(block, context) {
    return context.headingOverrides.get(block) || null;
}

/**
 * 단락(hp:p) XML 생성
 * 이모지는 이모지 글꼴 run으로 나누고, 나머지는 XML 안전 처리한다.
 */
function textToHwpContent(value) {
    const text = String(value ?? '').replace(/\r\n?/g, '\n');
    return text.split(/([\n\t])/).map((part) => {
        if (part === '\n') return '<hp:lineBreak/>';
        if (part === '\t') return '<hp:tab width="8000" leader="0" type="LEFT"/>';
        return xmlEsc(stripEmojiModifiers(part));
    }).join('');
}

/** 이모지 구간만 emojiId charPr로 떼어내 run XML 나열을 만든다. */
function splitEmojiRuns(value, charId, emojiId) {
    const text = String(value ?? '');
    const parts = [];
    let last = 0, m;
    EMOJI_SEGMENT_RE.lastIndex = 0;
    while ((m = EMOJI_SEGMENT_RE.exec(text)) !== null) {
        if (m.index > last) parts.push([charId, text.slice(last, m.index)]);
        // Variation Selector/ZWJ는 한컴이 별도 글자로 그리므로 떼어낸다.
        parts.push([emojiId, stripEmojiModifiers(m[0])]);
        last = m.index + m[0].length;
    }
    if (last < text.length) parts.push([charId, text.slice(last)]);
    return parts
        .filter(([, t]) => t !== '')
        .map(([id, t]) => `<hp:run charPrIDRef="${id}"><hp:t>${id === emojiId ? xmlEsc(t) : textToHwpContent(t)}</hp:t></hp:run>`)
        .join('');
}

/** 글자 모양 하나로 된 문자열 → run 나열. 이모지가 있으면 그 구간만 이모지 글꼴로 나눈다. */
function textRuns(text, charId, context) {
    return hasEmoji(text)
        ? splitEmojiRuns(text, charId, context.emojiCharId(charId))
        : `<hp:run charPrIDRef="${charId}"><hp:t>${textToHwpContent(text)}</hp:t></hp:run>`;
}

function buildPara(text, charId = '0', paraId = '0', context) {
    const pid  = nextParaId(context);
    return `<hp:p id="${pid}" paraPrIDRef="${paraId}" styleIDRef="${outlineStyleId(paraId, context)}" pageBreak="0" columnBreak="0" merged="0">` +
        `${textRuns(text, charId, context)}</hp:p>`;
}

/**
 * run이 기본 charPr(0/6~9)로 표현 불가한 확장 서식(밑줄/취소선/유효한 글자색)을
 * 가지는지 판정. 동적 charPr(customCharMap) 대상 여부를 결정한다.
 */
/** run이 요구하는 글자 높이(HWPUNIT). 명시 height > DOCX w:sz(sizePt) > 본문 기준 */
function runHeightHwp(run) {
    if (run.height) return Number(run.height);
    if (run.sizePt) return Math.round(Number(run.sizePt) * 100);
    return 0;
}

/** 원본 글꼴을 쓰기로 했고, 이 run의 글꼴을 아는가 */
function hasTypeface(run, context) {
    return run.typeface != null && !!context.typefaces?.[run.typeface];
}

const SCRIPTS = ['super', 'sub'];
const hasScript = runs => Array.isArray(runs) && runs.some(run => run?.text && SCRIPTS.includes(run.script));

/** 문장 안 코드와 "글만 남긴" 링크는 고정 글자 모양을 쓴다. 첨자가 붙으면 같은 모양을 동적 글자 모양으로 만든다. */
function scriptedRun(run, context) {
    if (!SCRIPTS.includes(run.script)) return run;
    if (run.code) return { ...INLINE_CODE_STYLE, height: context.codeHeightHwp, script: run.script };
    if (run.href && context.plainLinks) return { bold: run.bold, italic: run.italic, script: run.script };
    return run;
}

/** 첨자가 있는 문서 제목의 runs. 제목을 다른 글로 바꿨으면 쓰지 않는다. */
export function titleScriptRuns(ir) {
    const flat = text => String(text || '').replace(/\s+/g, ' ').trim();
    const runs = ir?.titleRuns;
    return hasScript(runs) && flat(runs.map(run => run.text || '').join('')) === flat(ir.title) ? runs : null;
}

function runNeedsExtChar(source, context) {
    const run = scriptedRun(source, context);
    const color = run.href && !run.color ? '#0563C1' : run.color;
    const hasColor = color && /^#[0-9A-Fa-f]{6}$/.test(color) && color.toUpperCase() !== '#000000';
    const hasHighlight = run.highlight && /^#[0-9A-Fa-f]{6}$/.test(run.highlight);
    const h = runHeightHwp(run);
    const hasSize = h > 0 && h !== context.baseHeightHwp;
    return !!(run.emoji || SCRIPTS.includes(run.script) || run.href || run.underline || run.strike || hasColor || hasHighlight || hasSize || hasTypeface(run, context));
}

/** 확장 charPr 시그니처 키: "bold italic underline strike [첨자 1=위 2=아래] | #RRGGBB | height"
 *  height 비움 = 본문 크기. 제목 색 보존 시 제목 크기(HWPUNIT)를 함께 넣어 구분한다. */
function extCharKey(source, context) {
    const run = scriptedRun(source, context);
    const rawColor = run.href && !run.color ? '#0563C1' : run.color;
    const color = (rawColor && /^#[0-9A-Fa-f]{6}$/.test(rawColor)) ? rawColor.toUpperCase() : '#000000';
    const highlight = (run.highlight && /^#[0-9A-Fa-f]{6}$/.test(run.highlight))
        ? run.highlight.toUpperCase()
        : '';
    const underline = run.href || run.underline;
    const h = runHeightHwp(run);
    const height = h && h !== context.baseHeightHwp ? h : '';
    return `${run.bold ? 1 : 0}${run.italic ? 1 : 0}${underline ? 1 : 0}${run.strike ? 1 : 0}${{ super: 1, sub: 2 }[run.script] || ''}|${color}|${height}|${highlight}|${run.emoji ? 'E' : ''}${hasTypeface(run, context) ? `|${run.typeface}` : ''}`;
}

function normalizeSafeHyperlink(raw) {
    const src = String(raw || '').trim();
    if (!src) return '';
    try {
        const url = new URL(src);
        return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : '';
    } catch (_) {
        return '';
    }
}

function hyperlinkCommand(url) {
    return String(url).replace(/([\\:?])/g, '\\$1') + ';1;0;1;';
}

function buildHyperlinkBegin(url, ids) {
    return `<hp:run charPrIDRef="0"><hp:ctrl>` +
        `<hp:fieldBegin id="${ids.id}" type="HYPERLINK" name="" editable="0" dirty="0" zorder="-1" fieldid="${ids.fieldId}">` +
        `<hp:parameters cnt="6" name="">` +
        `<hp:integerParam name="Prop">0</hp:integerParam>` +
        `<hp:stringParam name="Command">${xmlEsc(hyperlinkCommand(url))}</hp:stringParam>` +
        `<hp:stringParam name="Path">${xmlEsc(url)}</hp:stringParam>` +
        `<hp:stringParam name="Category">HWPHYPERLINK_TYPE_URL</hp:stringParam>` +
        `<hp:stringParam name="TargetType">HWPHYPERLINK_TARGET_BOOKMARK</hp:stringParam>` +
        `<hp:stringParam name="DocOpenType">HWPHYPERLINK_JUMP_NEWTAB</hp:stringParam>` +
        `</hp:parameters></hp:fieldBegin></hp:ctrl></hp:run>`;
}

function buildHyperlinkEnd(ids) {
    return `<hp:run charPrIDRef="0"><hp:ctrl>` +
        `<hp:fieldEnd beginIDRef="${ids.id}" fieldid="${ids.fieldId}"/>` +
        `</hp:ctrl></hp:run>`;
}

/**
 * 인라인 runs 배열(bold/italic/code/underline/strike/color/script 플래그) → 단락 XML
 * parsers.js extractInlineRuns()가 생성한 runs 배열을 처리한다.
 * charPr ID: 0=본문, 6=코드, 7=본문bold, 8=본문italic, 9=본문bold+italic,
 *            10~ = 동적 확장(밑줄/취소선/글자색/첨자) — customCharMap 조회.
 * run.footnote 가 있으면 그 자리에 각주 컨트롤 run을 넣는다.
 */
/**
 * 한글 수식 개체. 원래 LaTeX는 개체 설명에 남겨 화면낭독기와 되읽기에서 쓴다.
 * @param {{equation:string, text?:string}} run equation은 한글 수식 스크립트
 */
function buildEquationRun(run, options = {}) {
    const basePt = Number(options.renderContext?.basePt) || 12;
    const size = estimateEquationSize(run.equation, basePt);
    const id = nextParaId(options.renderContext);
    return `<hp:run charPrIDRef="0"><hp:equation id="${id}" zOrder="0" numberingType="EQUATION" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" `
        + `version="Equation Version 60" baseLine="${size.baseLine}" textColor="#000000" baseUnit="${Math.round(basePt * 100)}" lineMode="CHAR" font="HYhwpEQ">`
        + `<hp:sz width="${size.width}" widthRelTo="ABSOLUTE" height="${size.height}" heightRelTo="ABSOLUTE" protect="0"/>`
        + '<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="PARA" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>'
        + '<hp:outMargin left="56" right="56" top="0" bottom="0"/>'
        + `<hp:shapeComment>${xmlEsc(`수식: ${run.text || run.equation}`)}</hp:shapeComment>`
        + `<hp:script>${xmlEsc(run.equation)}</hp:script></hp:equation><hp:t/></hp:run>`;
}

function buildParaRuns(runs, paraId = '0', customCharMap = new Map(), options = {}) {
    const context = options.renderContext;
    const pid = nextParaId(context);
    const linkStyle = normalizeLinkStyle(options.linkStyle);
    let runsXml = '';
    for (const [index, run] of (runs || []).entries()) {
        if (run.footnote) {
            // 각주 번호는 원문에서 표시가 있던 자리에 온다.
            runsXml += buildFootnoteRun(run.footnote, context);
            continue;
        }
        if (run.equation) {
            runsXml += buildEquationRun(run, options);
            continue;
        }
        if (!run.text) continue;
        const href = normalizeSafeHyperlink(run.href);
        const scripted = SCRIPTS.includes(run.script);
        const next = runs[index + 1];
        // 첨자 때문에 나뉜 링크는 주소를 마지막 조각 뒤에 한 번만 적는다.
        const continues = href && next?.text && next.href === run.href && (scripted || SCRIPTS.includes(next.script));
        const address = href && linkStyle === 'url' && !continues && !String(run.text).includes(href) ? ` (${href})` : '';
        const visibleText = scripted ? run.text : run.text + address;
        let cId = '0';
        if (run.code && !scripted) {
            cId = '13';   // 6은 검은 상자용 흰 글자라 본문에서 보이지 않는다
        } else if (href && linkStyle === 'plain' && !scripted) {
            if (run.bold && run.italic) cId = '9';
            else if (run.bold) cId = '7';
            else if (run.italic) cId = '8';
        } else if (runNeedsExtChar(run, context) && customCharMap.has(extCharKey(run, context))) {
            // 동적 확장 charPr (밑줄/취소선/색). 미스 시 아래 bold/italic 폴백으로 안전 처리
            cId = String(customCharMap.get(extCharKey(run, context)));
        } else if (run.bold && run.italic) {
            cId = '9';
        } else if (run.bold) {
            cId = '7';
        } else if (run.italic) {
            cId = '8';
        }
        const body = textRuns(visibleText, cId, context) + (scripted && address ? textRuns(address, '0', context) : '');
        if (href) {
            const ids = nextHyperlinkIds(context);
            runsXml += buildHyperlinkBegin(href, ids);
            runsXml += body;
            runsXml += buildHyperlinkEnd(ids);
        } else {
            runsXml += body;
        }
    }
    if (!runsXml) return buildBlankPara('0', context);
    return `<hp:p id="${pid}" paraPrIDRef="${paraId}" styleIDRef="${outlineStyleId(paraId, context)}" pageBreak="0" columnBreak="0" merged="0">${runsXml}</hp:p>`;
}

/**
 * 빈 단락 (빈 줄 간격 표현용) — paraPr id=9(여백 없음) 사용
 * 본문 paraPr(id=0)의 next=850 여백이 중복 적용되지 않도록 별도 스타일 사용
 */
function buildBlankPara(charId = '0', context, paraId = '9') {
    const pid = nextParaId(context);
    return `<hp:p id="${pid}" paraPrIDRef="${paraId}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">` +
        `<hp:run charPrIDRef="${charId}"><hp:t> </hp:t></hp:run></hp:p>`;
}

/** 빈 줄도 글자 크기만큼 자리를 차지한다. 원본의 크기를 쓴다. */
function blankCharId(block, customCharMap, context) {
    return String((block.sizePt && customCharMap.get(extCharKey({ sizePt: block.sizePt }, context))) ?? '0');
}

function buildCodePara(text, paraId = '14', charId = '6', context) {
    const pid = nextParaId(context);
    const raw = String(text ?? '');
    const safe = xmlEsc(raw === '' ? ' ' : raw);
    return `<hp:p id="${pid}" paraPrIDRef="${paraId}" styleIDRef="${OUTLINE_LEVELS[paraId] || 0}" pageBreak="0" columnBreak="0" merged="0">` +
        `<hp:run charPrIDRef="${charId}"><hp:t xml:space="preserve">${safe}</hp:t></hp:run></hp:p>`;
}

function buildCodeBlock(block, prefix = '', contentWidthHwp = 48000, context) {
    const text = String(block.text ?? '');
    const lines = text === '' ? [''] : text.split('\n');
    const tableWidth = Math.min(45000, Math.max(12000, contentWidthHwp));
    const rowHeight = Math.max(1500, 720 + (lines.length * 520));
    const pid = nextParaId(context);
    const codeParas = lines.map(line => buildCodePara(prefix + line, '14', '6', context)).join('');
    return `<hp:p id="${pid}" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">` +
        `<hp:tbl id="0" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" ` +
        `textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" ` +
        `repeatHeader="0" rowCnt="1" colCnt="1" cellSpacing="0" borderFillIDRef="11" noAdjust="0">` +
        `<hp:sz width="${tableWidth}" widthRelTo="ABSOLUTE" height="${rowHeight}" heightRelTo="ABSOLUTE" protect="0"/>` +
        `<hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" ` +
        `vertRelTo="PARA" horzRelTo="PARA" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>` +
        `<hp:outMargin left="0" right="0" top="0" bottom="${mmToHwp(3)}"/>` +
        `<hp:inMargin left="0" right="0" top="0" bottom="0"/>` +
        `<hp:cellzoneList><hp:cellzone startRowAddr="0" startColAddr="0" endRowAddr="0" endColAddr="0" borderFillIDRef="11"/></hp:cellzoneList>` +
        `<hp:tr><hp:tc name="" header="0" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="11">` +
        `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" ` +
        `linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">` +
        codeParas +
        `</hp:subList><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/>` +
        `<hp:cellSz width="${tableWidth}" height="${rowHeight}"/>` +
        `<hp:cellMargin left="420" right="420" top="300" bottom="300"/></hp:tc></hp:tr>` +
        `</hp:tbl><hp:t></hp:t></hp:run></hp:p>`;
}

function collectCodeAuditForHwpx(blocks) {
    const codeBlocks = [];
    function walk(list) {
        for (const block of (list || [])) {
            if (block.type === 'code') {
                const lines = String(block.text ?? '').split('\n');
                codeBlocks.push({
                    lineCount: lines.length,
                    firstLine: lines[0] ?? '',
                    lastLine: lines[lines.length - 1] ?? '',
                });
            } else if (block.type === 'quote') {
                walk(block.blocks);
            } else if (block.type === 'list') {
                for (const item of (block.items || [])) walk(item.codeBlocks);
            }
        }
    }
    walk(blocks);
    return {
        blockCount: codeBlocks.length,
        lineCount: codeBlocks.reduce((sum, b) => sum + b.lineCount, 0),
        blocks: codeBlocks,
    };
}

function validateCodeAudit(ir) {
    if (!ir || !ir.codeAudit) return;
    const expected = ir.codeAudit;
    const actual = collectCodeAuditForHwpx(ir.blocks || []);
    const sameEdgeLines = (expected.blocks || []).every((block, i) => {
        const other = actual.blocks[i] || {};
        return block.firstLine === other.firstLine && block.lastLine === other.lastLine;
    });
    if (expected.blockCount !== actual.blockCount
        || expected.lineCount !== actual.lineCount
        || !sameEdgeLines) {
        throw new Error('코드 블록 검증 실패: Markdown 코드 블록 수/줄 수가 변환 전후와 일치하지 않습니다.');
    }
}

/** 구분선(HR) — treatAsChar=1 표 객체로 생성해 한글에서 선택/삭제하기 쉽게 한다. */
function buildHrPara(contentWidthHwp = 48000, context) {
    const pid = nextParaId(context);
    const cellPara = buildBlankPara('0', context);
    return `<hp:p id="${pid}" paraPrIDRef="9" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">` +
        `<hp:tbl id="0" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" ` +
        `textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="NONE" ` +
        `repeatHeader="0" rowCnt="1" colCnt="1" cellSpacing="0" borderFillIDRef="1">` +
        `<hp:sz width="${Math.max(12000, contentWidthHwp)}" widthRelTo="ABSOLUTE" height="0" heightRelTo="ABSOLUTE" protect="0"/>` +
        `<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" ` +
        `vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>` +
        `<hp:outMargin left="0" right="0" top="${mmToHwp(3)}" bottom="${mmToHwp(3)}"/>` +
        `<hp:inMargin left="0" right="0" top="0" bottom="0"/>` +
        `<hp:tr><hp:tc name="" header="0" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="10">` +
        `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" ` +
        `linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">` +
        cellPara +
        `</hp:subList><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/>` +
        `<hp:cellSz width="${Math.max(12000, contentWidthHwp)}" height="120"/>` +
        `<hp:cellMargin left="0" right="0" top="0" bottom="0"/></hp:tc></hp:tr>` +
        `</hp:tbl><hp:t></hp:t></hp:run></hp:p>`;
}

/** 구분선 주변의 IR 빈 문단은 표 바깥 여백과 중복되므로 렌더링에서 제외한다. */
function removeHrSpacerBlanks(blocks) {
    const list = blocks || [];
    return list.filter((block, index) => {
        if (block.type !== 'blank') return true;
        let prev = index - 1;
        let next = index + 1;
        while (prev >= 0 && list[prev]?.type === 'blank') prev--;
        while (next < list.length && list[next]?.type === 'blank') next++;
        return list[prev]?.type !== 'hr' && list[next]?.type !== 'hr';
    });
}

/**
 * 표지 표 — 상단 색 띠 / 제목 흰칸 / 하단 색 띠 / (이름/소속) 흰칸을 한 표로 생성.
 * 제목은 중간 흰 칸에 들어간다. 색 띠 내용은 1pt(charPr 12)로 높이를 최소화.
 *   basic : 위아래 #808080 단색, 아래칸 = 소속/작성자(우측)              (1열)
 *   unit  : 상단 #0080C0 / 하단 #0080C0→#3CBFFF 그라데이션, 아래칸 [팀명/이름] (1열)
 *   annual: 상단 #126E3A / 하단 좌 #724598(129.93mm)·우 #FFD900(39.93mm)        (2열)
 * @param {string} style  'basic' | 'unit' | 'annual'
 */
function buildCoverTable(style, titleText, contentWidthHwp = 48000, context, titleParagraph = null) {
    const pid   = nextParaId(context);
    // 총높이 22.96mm 통일. 색띠 높이는 style별(단위 1.91 / 그 외 1.35), 이름칸 8.22mm,
    // 중간 제목칸은 나머지(= 22.96 - 색띠×2 - 8.22)로 역산.
    const bandMm = style === 'unit' ? 1.91 : 1.35;
    const nameMm = 8.22;
    const midMm  = 22.96 - bandMm * 2 - nameMm;
    const hThin = mmToHwp(bandMm);
    const hMid  = mmToHwp(midMm);
    const hName = mmToHwp(nameMm);

    const cell = (bf, w, h, colSpan, colAddr, rowAddr, contentXml) =>
        `<hp:tc name="" header="0" hasMargin="1" protect="0" editable="0" dirty="0" borderFillIDRef="${bf}">` +
        `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" ` +
        `linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">` +
        contentXml +
        `</hp:subList><hp:cellAddr colAddr="${colAddr}" rowAddr="${rowAddr}"/><hp:cellSpan colSpan="${colSpan}" rowSpan="1"/>` +
        `<hp:cellSz width="${w}" height="${h}"/><hp:cellMargin left="280" right="280" top="0" bottom="0"/></hp:tc>`;

    const band = () => buildBlankPara('12', context);                                       // 1pt 빈줄(띠 높이 최소화)
    const titlePara = titleText ? (titleParagraph?.('7') || buildPara(titleText, '1', '7', context)) : buildBlankPara('0', context);// H1 가운데
    const nameContent = buildPara('[팀명 / 이름]', '7', '13', context);                     // 모든 스타일 공통, 굵게 우측
    const nameBf = '17';                                                           // 하단 점선(0.12mm)

    let colCnt, W, rows;
    if (style === 'annual') {
        colCnt = 2;
        const wL = mmToHwp(129.93), wR = mmToHwp(39.93);
        W = wL + wR;
        rows =
            `<hp:tr>${cell(14, W, hThin, 2, 0, 0, band())}</hp:tr>` +
            `<hp:tr>${cell(1,  W, hMid,  2, 0, 1, titlePara)}</hp:tr>` +
            `<hp:tr>${cell(15, wL, hThin, 1, 0, 2, band())}${cell(16, wR, hThin, 1, 1, 2, band())}</hp:tr>` +
            `<hp:tr>${cell(nameBf, W, hName, 2, 0, 3, nameContent)}</hp:tr>`;
    } else {
        colCnt = 1;
        W = Math.min(Math.max(12000, contentWidthHwp), mmToHwp(169));
        const topBf = style === 'unit' ? 12 : 18;     // unit=#0080C0, basic=#808080
        const botBf = style === 'unit' ? 13 : 18;     // unit=원형 그라데이션, basic=#808080
        rows =
            `<hp:tr>${cell(topBf, W, hThin, 1, 0, 0, band())}</hp:tr>` +
            `<hp:tr>${cell(1,     W, hMid,  1, 0, 1, titlePara)}</hp:tr>` +
            `<hp:tr>${cell(botBf, W, hThin, 1, 0, 2, band())}</hp:tr>` +
            `<hp:tr>${cell(nameBf, W, hName, 1, 0, 3, nameContent)}</hp:tr>`;
    }
    const totalH = hThin + hMid + hThin + hName;
    return `<hp:p id="${pid}" paraPrIDRef="9" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">` +
        `<hp:tbl id="0" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" ` +
        `textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="NONE" ` +
        `repeatHeader="0" rowCnt="4" colCnt="${colCnt}" cellSpacing="0" borderFillIDRef="1">` +
        `<hp:sz width="${W}" widthRelTo="ABSOLUTE" height="${totalH}" heightRelTo="ABSOLUTE" protect="0"/>` +
        `<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" ` +
        `vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="CENTER" vertOffset="0" horzOffset="0"/>` +
        `<hp:outMargin left="0" right="0" top="0" bottom="${mmToHwp(3)}"/><hp:inMargin left="0" right="0" top="0" bottom="0"/>` +
        rows +
        `</hp:tbl><hp:t></hp:t></hp:run></hp:p>`;
}

/** 머리말·꼬리말·각주가 함께 쓰는 문단 목록 껍데기 */
function buildSubList(parasXml, { textWidth = 0, textHeight = 0, vertAlign = 'TOP' } = {}) {
    return `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="${vertAlign}" ` +
        `linkListIDRef="0" linkListNextIDRef="0" textWidth="${textWidth}" textHeight="${textHeight}" hasTextRef="0" hasNumRef="0">` +
        `${parasXml}</hp:subList>`;
}

/**
 * 각주 run 생성. 구조는 hp:run > hp:ctrl > hp:footNote > hp:subList > hp:p 이고,
 * 각주 문단 맨 앞의 hp:autoNum이 있어야 쪽 아래 각주에 번호가 보인다.
 * (예전의 hp:ctrl@type="FOOTNOTE" > hp:fnote는 OWPML에 없는 구조라 한글이 통째로 무시했다.)
 */
function buildFootnoteRun(footnoteText, context) {
    const num = nextFootnoteId(context);
    const pid = nextParaId(context);
    const para = `<hp:p id="${pid}" paraPrIDRef="9" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">` +
        `<hp:run charPrIDRef="0"><hp:ctrl><hp:autoNum num="${num}" numType="FOOTNOTE">` +
        `<hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/>` +
        `</hp:autoNum></hp:ctrl><hp:t> </hp:t></hp:run>${textRuns(footnoteText, '0', context)}</hp:p>`;
    return `<hp:run charPrIDRef="0"><hp:ctrl><hp:footNote number="${num}" suffixChar="41" instId="${1650000000 + num}">` +
        `${buildSubList(para)}</hp:footNote></hp:ctrl></hp:run>`;
}

/** 순서 목록 번호. 숫자는 "1.", 원본이 "가."·"(1)"·"①" 같은 글자를 주면 그대로 쓴다. */
function orderedMarker(marker) {
    return typeof marker === 'string' ? `${marker} ` : `${marker}. `;
}

/** 제목 문단모양 id → 개요 수준. 한글의 개요 보기·자동 목차가 이 수준을 읽는다. */
const OUTLINE_LEVELS = Object.freeze({ 1: 1, 2: 2, 3: 3, 4: 4, 15: 5, 16: 6 });

/** heading level → charId / paraId 매핑 (1~4→charPr/paraPr 1~4, 5→10/15, 6→11/16) */
function headingIds(level) {
    const lv = Math.max(1, Math.min(level || 1, 6));
    if (lv <= 4) return { charId: String(lv), paraId: String(lv) };
    if (lv === 5) return { charId: '10', paraId: '15' };
    return { charId: '11', paraId: '16' };
}

/**
 * 표 열 너비를 셀 내용 길이에 비례하여 계산
 * 한글 글자(2바이트)는 2배, 영문/숫자(1바이트)는 1로 환산
 * 최소 열 너비 3000 HWPUNIT(≈10.6mm) 보장, 최대 40자로 상한
 */
function blockPlainText(block) {
    if (!block || typeof block !== 'object') return '';
    if (block.type === 'table') {
        const tableRows = (block.header?.length ? [block.header] : []).concat(block.rows || []);
        return tableRows.map(row => (row || []).map(cellText).join('\t')).join('\n');
    }
    if (block.type === 'list') {
        return (block.items || []).map(item => typeof item === 'object' ? (item.text || '') : String(item || '')).join('\n');
    }
    return String(block.text ?? block.alt ?? '');
}

function cellBlocks(cell) {
    return typeof cell === 'object' && Array.isArray(cell?.blocks) ? cell.blocks : [];
}

function cellText(cell) {
    if (typeof cell !== 'object' || cell === null) return String(cell ?? '');
    if (cell.text !== undefined && cell.text !== null) return String(cell.text);
    return cellBlocks(cell).map(blockPlainText).filter(Boolean).join('\n');
}
function cellRuns(cell)    { return typeof cell === 'object' && Array.isArray(cell?.runs) ? cell.runs : null; }
function cellBg(cell)     { return typeof cell === 'object' ? (cell?.bg  || null) : null; }
function cellColor(cell)   { return typeof cell === 'object' ? (cell?.color || null) : null; }
const CELL_ALIGN_PARAS = Object.freeze({ left: '10', center: '7', right: '11' });
function cellColSpan(cell) { return typeof cell === 'object' ? (cell?.colSpan || 1) : 1; }
function cellRowSpan(cell) { return typeof cell === 'object' ? (cell?.rowSpan || 1) : 1; }
function cellVertAlign(cell) {
    const value = typeof cell === 'object' ? String(cell?.vertAlign || '').toUpperCase() : '';
    return ['TOP', 'CENTER', 'BOTTOM'].includes(value) ? value : 'CENTER';
}

function cellMargins(cell, tableMargins = null) {
    const source = (typeof cell === 'object' && cell?.marginsHwp) || tableMargins || {};
    const numberOr = (value, fallback) => Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : fallback;
    return {
        left: numberOr(source.left, 650),
        right: numberOr(source.right, 650),
        top: numberOr(source.top, 220),
        bottom: numberOr(source.bottom, 220),
    };
}

const BORDER_TYPES = ['NONE', 'SOLID', 'DASH', 'DOT', 'DASH_DOT', 'DASH_DOT_DOT', 'LONG_DASH', 'CIRCLE', 'DOUBLE_SLIM', 'SLIM_THICK', 'THICK_SLIM', 'SLIM_THICK_SLIM'];
const BORDER_WIDTHS = ['0.1', '0.12', '0.15', '0.2', '0.25', '0.3', '0.4', '0.5', '0.6', '0.7', '1.0', '1.5', '2.0', '3.0', '4.0', '5.0'];

/** 원본 칸의 네 변 테두리(IR `cell.borders`). 규격에 없는 값은 가는 실선으로 바꾼다. 없으면 null. */
function cellBorderKey(cell) {
    if (typeof cell !== 'object' || !cell?.borders) return null;
    const side = name => {
        const line = cell.borders[name] || {};
        const width = parseFloat(line.width);
        return [BORDER_TYPES.includes(line.type) ? line.type : 'SOLID', BORDER_WIDTHS.find(value => Number(value) === width) || '0.12',
            /^#[0-9A-F]{6}$/i.test(line.color || '') ? line.color.toUpperCase() : '#000000'];
    };
    return JSON.stringify({ left: side('left'), right: side('right'), top: side('top'), bottom: side('bottom'), bg: cellBg(cell) });
}

/** 원본의 칸 모양을 그대로 쓰는 칸. 첫 행이라도 굵게 하거나 가운데로 옮기지 않는다. */
const keepsSourceCell = (cell, tableStyle) => !!cell?.borders && normalizeTableStyle(tableStyle) === 'standard';

function sourceBorderFillXml(id, { bg, ...sides }) {
    const border = name => `<hh:${name}Border type="${sides[name][0]}" width="${sides[name][1]} mm" color="${sides[name][2]}"/>`;
    return `      <hh:borderFill id="${id}" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">` +
        '<hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>' +
        `${['left', 'right', 'top', 'bottom'].map(border).join('')}<hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>` +
        `${/^[0-9A-F]{6}$/i.test(bg || '') ? `<hc:fillBrush><hc:winBrush faceColor="#${bg}" hatchColor="#000000" alpha="0"/></hc:fillBrush>` : ''}</hh:borderFill>`;
}

function tableSideVariant(nCols, logicalC, colSpan) {
    if (nCols === 1) return 'both';
    if (logicalC === 0) return 'left';
    if (logicalC + colSpan >= nCols) return 'right';
    return 'full';
}

function bgBorderKey(color, variant = 'full') {
    return `${color}:${variant}`;
}

function addBgBorderFillVariants(customBfMap, color, nextId) {
    for (const variant of ['full', 'left', 'right', 'both']) {
        const key = bgBorderKey(color, variant);
        if (!customBfMap.has(key)) {
            customBfMap.set(key, String(nextId++));
        }
    }
    return nextId;
}

function getColumnWidths(allRows, nCols, tableWidth) {
    const MIN_COL = 3000;
    if (nCols <= 1) return [tableWidth];

    const maxLens = new Array(nCols).fill(1);
    for (const row of allRows) {
        for (let c = 0; c < nCols; c++) {
            const cellStr = cellText(row && row[c] !== undefined ? row[c] : '');
            const len = Math.min(
                Array.from(cellStr).reduce((s, ch) =>
                    s + (/[ᄀ-퟿가-힯　-〿]/.test(ch) ? 2 : 1), 0),
                40
            );
            maxLens[c] = Math.max(maxLens[c], len);
        }
    }

    const totalLen = maxLens.reduce((a, b) => a + b, 0);
    const usable = tableWidth - MIN_COL * nCols;
    if (usable <= 0) {
        const eq = Math.floor(tableWidth / nCols);
        return new Array(nCols).fill(eq);
    }

    const widths = maxLens.map(len => Math.round(MIN_COL + (len / totalLen) * usable));
    const diff = tableWidth - widths.reduce((a, b) => a + b, 0);
    widths[widths.length - 1] += diff;
    return widths;
}

/**
 * 표(hp:tbl) XML 생성
 * 헤더=가운데, 일반 텍스트=왼쪽, 숫자=오른쪽 정렬로 가독성을 높인다.
 */
export function isNumericCell(value) {
    const s = String(value || '').trim();
    if (!s) return false;
    return /^[-+]?[\d,]+(\.\d+)?%?$/.test(s)
        || /^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)
        || /^[₩$€¥]\s?[-+]?[\d,]+(\.\d+)?$/.test(s);
}

function resolvePaperSize(paperKey, pageSetup = null) {
    if (pageSetup && Number.isFinite(Number(pageSetup.widthHwp)) && Number.isFinite(Number(pageSetup.heightHwp))) {
        return {
            w: Math.round(Number(pageSetup.widthHwp)),
            h: Math.round(Number(pageSetup.heightHwp)),
        };
    }
    return PAPER_SIZES[paperKey] || PAPER_SIZES['A4'];
}

function getContentWidthHwp(marginsHwp, paperKey, landscape = false, pageSetup = null) {
    const paperBase = resolvePaperSize(paperKey, pageSetup);
    const paper = landscape ? { w: paperBase.h, h: paperBase.w } : paperBase;
    const m = Object.assign({}, DEFAULT_MARGINS_HWP, marginsHwp || {});
    return Math.max(12000, paper.w - m.left - m.right);
}

function scaleColumnWidths(sourceWidths, nCols, tableWidth) {
    if (!Array.isArray(sourceWidths) || sourceWidths.length !== nCols || sourceWidths.some(width => !(Number(width) > 0))) {
        return null;
    }
    const sourceTotal = sourceWidths.reduce((sum, width) => sum + Number(width), 0);
    if (!(sourceTotal > 0)) return null;
    const widths = sourceWidths.map(width => Math.max(1, Math.round(Number(width) * tableWidth / sourceTotal)));
    widths[widths.length - 1] += tableWidth - widths.reduce((sum, width) => sum + width, 0);
    return widths;
}

function buildCellBlockContent(blocks, fallback, context) {
    const { isHd, color, cId, paraId, cellContentWidth, customBfMap, customCharMap, options, imageBlocks } = context;
    const renderContext = options.renderContext;
    if (!blocks.length) {
        const inlineRuns = cellRuns(fallback);
        if (inlineRuns) {
            return buildParaRuns(inlineRuns.map(run => ({
                ...run,
                ...(isHd ? { bold: true } : {}),
                ...(color && !run.color ? { color } : {}),
            })), paraId, customCharMap, options);
        }
        return buildPara(cellText(fallback), cId, paraId, renderContext);
    }

    const parts = [];
    const appendBlocks = (sourceBlocks, quote = false) => {
        for (const block of (sourceBlocks || [])) {
            const type = block?.type;
            const blockParaId = quote ? '19'
                : sourceParaId(block, renderContext, block?.align === 'center' ? '7'
                    : block?.align === 'right' ? '11'
                        : paraId, type === 'heading' ? block.level : 0);
            if (type === 'para') {
                if (Array.isArray(block.runs) && block.runs.length) {
                    parts.push(buildParaRuns(block.runs.map(run => ({
                        ...run,
                        ...(isHd ? { bold: true } : {}),
                        ...(color && !run.color ? { color } : {}),
                    })), blockParaId, customCharMap, options));
                } else if (block.text) {
                    parts.push(buildPara(block.text, cId, blockParaId, renderContext));
                } else {
                    parts.push(buildBlankPara('0', renderContext));
                }
            } else if (type === 'heading') {
                const { charId } = headingIds(block.level);
                const override = headingOverride(block, renderContext);
                parts.push(override?.runs
                    ? buildParaRuns(override.runs, blockParaId, customCharMap, options)
                    : buildPara(block.text || '', override?.charId || charId, blockParaId, renderContext));
            } else if (type === 'blank') {
                parts.push(buildBlankPara(blankCharId(block, customCharMap, renderContext), renderContext, sourceParaId(block, renderContext, '9')));
            } else if (type === 'list') {
                let autoNum = 0;
                for (const rawItem of (block.items || [])) {
                    const item = typeof rawItem === 'object' ? rawItem : { text: rawItem };
                    const marker = item.task ? (item.checked ? '▣ ' : '□ ')
                        : (item.ordered ?? block.ordered) ? orderedMarker(item.marker ?? (++autoNum)) : `${item.bullet || '·'} `;
                    const itemParaId = quote ? blockParaId : sourceParaId(item, renderContext, blockParaId);
                    if (item.runs?.length) {
                        parts.push(buildParaRuns([{ text: marker }, ...item.runs], itemParaId, customCharMap, options));
                    } else {
                        parts.push(buildPara(marker + (item.text || ''), cId, itemParaId, renderContext));
                    }
                }
            } else if (type === 'code') {
                parts.push(buildCodeBlock(block, '', cellContentWidth, renderContext));
            } else if (type === 'table') {
                parts.push(buildTable(block.header, block.rows, cellContentWidth, customBfMap, customCharMap, {
                    ...options,
                    tableBlock: block,
                    imageBlocks,
                }));
            } else if (type === 'image') {
                const imageIndex = imageBlocks.indexOf(block);
                if (imageIndex >= 0) parts.push(buildImageRun(block, imageIndex, cellContentWidth, options));
            } else if (type === 'chart') {
                parts.push(buildChartPara(block, cellContentWidth, options));
            } else if (type === 'quote') {
                appendBlocks(block.blocks || [], true);
            } else if (type === 'hr') {
                parts.push(options.showHorizontalRules ? buildHrPara(cellContentWidth, renderContext) : buildBlankPara('0', renderContext));
            } else if (block?.text) {
                parts.push(buildPara(block.text, cId, blockParaId, renderContext));
            }
        }
    };
    appendBlocks(blocks);
    return parts.length ? parts.join('') : buildBlankPara('0', renderContext);
}

function buildTable(header, rows, contentWidthHwp = 48000, customBfMap = new Map(), customCharMap = new Map(), options = {}) {
    const context = options.renderContext;
    const allRows = (header && header.length ? [header] : []).concat(rows || []);
    if (!allRows.length) return buildBlankPara('0', context);
    const tableStyle = normalizeTableStyle(options.tableStyle);
    const tableBlock = options.tableBlock || {};

    const nRows = allRows.length;
    // 열 수: 각 행의 셀 수 + colSpan - 1 합산으로 실제 논리 열 수 계산
    const nCols = Math.max(Number(tableBlock.columnWidthsHwp?.length) || 0, ...allRows.map(r =>
        (r || []).reduce((sum, cell) => sum + (cellColSpan(cell) || 1), 0)
    ), 1);
    const minimumWidth = Math.min(12000, contentWidthHwp);
    const sourceGridTotal = Array.isArray(tableBlock.columnWidthsHwp)
        ? tableBlock.columnWidthsHwp.reduce((sum, width) => sum + (Number(width) || 0), 0)
        : 0;
    const requestedWidth = Number(tableBlock.widthHwp) > 0
        ? Number(tableBlock.widthHwp)
        : (sourceGridTotal > 0 ? sourceGridTotal : contentWidthHwp);
    const tableWidth = Math.max(minimumWidth, Math.min(contentWidthHwp, Math.round(requestedWidth)));
    const colWidths = scaleColumnWidths(tableBlock.columnWidthsHwp, nCols, tableWidth)
        || getColumnWidths(allRows, nCols, tableWidth);
    const pid = nextParaId(context);
    const imageBlocks = options.imageBlocks || [];
    const rowMeta = Array.isArray(tableBlock.rowMeta) ? tableBlock.rowMeta : [];
    const hasSourceRowMeta = rowMeta.length > 0;
    const repeatHeader = hasSourceRowMeta ? !!rowMeta[0]?.repeatHeader : true;
    const tableAlign = ['left', 'center', 'right'].includes(String(tableBlock.align || '').toLowerCase())
        ? String(tableBlock.align).toUpperCase()
        : 'RIGHT';
    const offsetHwp = tableAlign === 'LEFT' ? Math.max(0, Math.min(Number(tableBlock.offsetHwp) || 0, contentWidthHwp - tableWidth)) : 0;

    const outMargin = side => Math.max(0, Math.min(Number(tableBlock.outMarginHwp?.[side]) || 0, 5669));

    // 단일 셀(hp:tc) XML 생성 — 실제 셀과 격자 보충용 더미 셀이 공유
    // 자식 순서: subList → cellAddr → cellSpan → cellSz → cellMargin
    // (rhwp serializer/hwpx/table.rs 기준 OWPML 공식 순서)
    const renderCell = (r, c, cs, rs, cell, isHd) => {
        const val = cellText(cell);
        const bg = cellBg(cell);
        const color = cellColor(cell);
        const styledHeader = isHd && tableStyle !== 'plain' && !keepsSourceCell(cell, tableStyle);
        const effectiveBg = (!bg && isHd && tableStyle === 'report') ? 'EAF2FF' : bg;
        let cId      = styledHeader ? '5' : '0';                               // 표머리=5(bold), 일반=0
        // 셀 글자색(예: 흰 글자 머리행)이 있으면 동적 charPr 사용 (미스 시 기본값 유지)
        if (color && runNeedsExtChar({ color }, context)) {
            const key = extCharKey({ bold: isHd && !keepsSourceCell(cell, tableStyle), color }, context);
            if (customCharMap.has(key)) cId = String(customCharMap.get(key));
        }
        // 칸에 정렬(IR `cell.align`)이 적혀 있으면 그대로, 없으면 머리행 가운데·숫자 오른쪽·글 왼쪽
        const paraId = CELL_ALIGN_PARAS[cell?.align] || (isHd ? '7' : (isNumericCell(val) ? '11' : '10'));
        // 표 스타일을 따로 고르지 않았으면 원본의 선을 그대로 쓴다.
        let bfId = tableStyle === 'standard' ? customBfMap.get(cellBorderKey(cell)) : undefined;
        if (!bfId && effectiveBg) {
            const variant = tableSideVariant(nCols, c, cs);
            bfId = customBfMap.get(bgBorderKey(effectiveBg, variant))
                || customBfMap.get(bgBorderKey(effectiveBg, 'full'));
        }
        if (!bfId) {
            if (nCols === 1)          bfId = styledHeader ? '9' : '8';
            else if (c === 0)         bfId = styledHeader ? '6' : '4';
            else if (c + cs >= nCols) bfId = styledHeader ? '7' : '5';
            else                      bfId = styledHeader ? '3' : '2';
        }
        const cellWidth = colWidths.slice(c, c + cs).reduce((a, b) => a + b, 0);
        const margins = context.sourceSpacing && tableBlock.styleCellMarginsHwp
            ? cellMargins({ marginsHwp: { ...tableBlock.styleCellMarginsHwp, ...cell?.marginsHwp } })
            : cellMargins(cell, tableBlock.cellMarginsHwp);
        if (context.sourceSpacing && cell?.lastLineLeadHwp) {
            // 한글은 칸 끝에서 마지막 줄의 줄 간격과 문단 아래 간격을 버린다. 원본의 행 높이가 되도록 여백으로 돌려준다.
            margins.top += cell.lastLineLeadHwp.top;
            margins.bottom += cell.lastLineLeadHwp.bottom;
        }
        const cellContentWidth = Math.max(1000, cellWidth - margins.left - margins.right);
        const cellPara = buildCellBlockContent(cellBlocks(cell), cell, {
            isHd: styledHeader,
            color,
            cId,
            paraId,
            cellContentWidth,
            customBfMap,
            customCharMap,
            options,
            imageBlocks,
        });
        const sourceRowHeight = Number(rowMeta[r]?.heightHwp);
        const cellHeight = Number.isFinite(sourceRowHeight) && sourceRowHeight > 0
            ? Math.max(1200, Math.round(sourceRowHeight))
            : 1200;
        return `<hp:tc name="" header="${isHd ? '1' : '0'}" hasMargin="1" protect="0" editable="0" dirty="0" borderFillIDRef="${bfId}">` +
            `<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="${cellVertAlign(cell)}" ` +
                `linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">` +
            cellPara +
            `</hp:subList>` +
            `<hp:cellAddr colAddr="${c}" rowAddr="${r}"/>` +
            `<hp:cellSpan colSpan="${cs}" rowSpan="${rs}"/>` +
            `<hp:cellSz width="${cellWidth}" height="${cellHeight}"/>` +
            `<hp:cellMargin left="${margins.left}" right="${margins.right}" top="${margins.top}" bottom="${margins.bottom}"/>` +
            `</hp:tc>`;
    };

    // 점유 행렬: 모든 (행,열) 격자가 정확히 한 번 덮이도록 보장한다.
    // 들쭉날쭉한 행·세로병합·중첩표 잔재가 있어도 한글이 여는 표를 만든다.
    const occupied = Array.from({ length: nRows }, () => new Array(nCols).fill(false));
    let rowsXml = '';
    for (let r = 0; r < nRows; r++) {
        const row  = allRows[r] || [];
        const isHd = (header && header.length && r === 0);
        const rowCells = [];   // {c, xml}

        for (let ci = 0; ci < row.length; ci++) {
            const cell = (row[ci] !== undefined && row[ci] !== null) ? row[ci] : '';
            // 세로 병합 연속 셀(rowSpan=0)은 위 셀의 rowSpan 점유로 처리되므로 건너뜀
            if (cellRowSpan(cell) === 0) continue;

            // 이 행에서 비어 있는 첫 열 — 위 행 rowSpan이 점유한 열은 자동으로 건너뜀
            let c = 0;
            while (c < nCols && occupied[r][c]) c++;
            if (c >= nCols) break;   // 행 넘침 — 격자 유지를 위해 잉여 셀 폐기

            const cs = Math.min(Math.max(cellColSpan(cell) || 1, 1), nCols - c);
            const rs = Math.min(Math.max(cellRowSpan(cell) || 1, 1), nRows - r);
            for (let rr = r; rr < r + rs; rr++)
                for (let cc = c; cc < c + cs; cc++) occupied[rr][cc] = true;

            rowCells.push({ c, xml: renderCell(r, c, cs, rs, cell, isHd) });
        }

        // 남은 빈 열을 1×1 더미 셀로 채워 격자를 완성한다.
        for (let c = 0; c < nCols; c++) {
            if (occupied[r][c]) continue;
            occupied[r][c] = true;
            rowCells.push({ c, xml: renderCell(r, c, 1, 1, '', isHd) });
        }

        // <hp:tr>은 속성 없음 (rhwp 기준); header 마킹은 <hp:tc>에만 적용
        rowCells.sort((a, b) => a.c - b.c);
        rowsXml += `<hp:tr>${rowCells.map(x => x.xml).join('')}</hp:tr>`;
    }

    // 일반 데이터 표는 글자처럼 취급하지 않는 본문 개체로 배치한다.
    // pageBreak="CELL" → 여러 쪽 지원 '나눔'(칸 안에서도 나눔). TABLE은 줄 단위로만 넘겨 긴 칸의 뒷부분이 잘린다.
    // repeatHeader="1" + 첫 행 header="1" → 제목 줄 자동 반복.
    // 오른쪽 정렬은 단 전체 폭 표에서는 위치 변화가 없고, 표 폭이 작아질 경우 단 오른쪽을 기준으로 배치한다.
    // height="0" → HWP이 셀 내용 기준으로 자동 계산 (고정값 제거)
    return `<hp:p id="${pid}" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="0">` +
        `<hp:tbl id="0" zOrder="0" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" ` +
        `textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" ` +
        `repeatHeader="${repeatHeader ? '1' : '0'}" rowCnt="${nRows}" colCnt="${nCols}" cellSpacing="0" borderFillIDRef="1">` +
        `<hp:sz width="${tableWidth}" widthRelTo="ABSOLUTE" height="0" heightRelTo="ABSOLUTE" protect="0"/>` +
        `<hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" ` +
        `vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="${tableAlign}" vertOffset="0" horzOffset="${offsetHwp}"/>` +
        `<hp:outMargin left="0" right="0" top="${outMargin('top')}" bottom="${tableBlock.outMarginHwp ? outMargin('bottom') : mmToHwp(3)}"/>` +
        `<hp:inMargin left="650" right="650" top="220" bottom="220"/>` +
        `${rowsXml}` +
        `</hp:tbl><hp:t></hp:t></hp:run></hp:p>`;
}

/**
 * 페이지 설정(secPr) XML
 * HWPX 스키마 기준 secPr는 paragraph 네임스페이스이며 hp:run 내부에 위치한다.
 */
function buildSecPr(marginsHwp, paperKey, landscape = false, pageSetup = null, pageStart = 0) {
    const paperBase = resolvePaperSize(paperKey, pageSetup);
    // HWPX는 기본 용지 폭/높이를 유지하고 landscape enum으로 회전한다.
    // 가로에서 폭/높이까지 교환하면 한컴에서 이중 회전되어 페이지는 세로, 콘텐츠만 가로 폭이 된다.
    const paper = paperBase;
    const m = Object.assign({}, DEFAULT_MARGINS_HWP, marginsHwp || {});
    return `<hp:secPr id="" textDirection="HORIZONTAL" spaceColumns="1134" tabStop="8000" ` +
        `tabStopVal="4000" tabStopUnit="HWPUNIT" outlineShapeIDRef="1" memoShapeIDRef="0" ` +
        `textVerticalWidthHead="0" masterPageCnt="0">` +
        `<hp:grid lineGrid="0" charGrid="0" wonggojiFormat="0"/>` +
        `<hp:startNum pageStartsOn="BOTH" page="${pageStart}" pic="0" tbl="0" equation="0"/>` +
        `<hp:visibility hideFirstHeader="0" hideFirstFooter="0" hideFirstMasterPage="0" ` +
        `border="SHOW_ALL" fill="SHOW_ALL" hideFirstPageNum="0" hideFirstEmptyLine="0" showLineNumber="0"/>` +
        `<hp:lineNumberShape restartType="0" countBy="0" distance="0" startNumber="0"/>` +
        `<hp:pagePr landscape="${landscape ? 'NARROWLY' : 'WIDELY'}" width="${paper.w}" height="${paper.h}" gutterType="LEFT_ONLY">` +
        `<hp:margin header="${m.header}" footer="${m.footer}" gutter="0" ` +
        `left="${m.left}" right="${m.right}" top="${m.top}" bottom="${m.bottom}"/>` +
        `</hp:pagePr>` +
        `<hp:footNotePr><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/>` +
        `<hp:noteLine length="-1" type="SOLID" width="0.12 mm" color="#000000"/>` +
        `<hp:noteSpacing betweenNotes="283" belowLine="567" aboveLine="850"/>` +
        `<hp:numbering type="CONTINUOUS" newNum="1"/>` +
        `<hp:placement place="EACH_COLUMN" beneathText="0"/></hp:footNotePr>` +
        `<hp:endNotePr><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/>` +
        `<hp:noteLine length="-1" type="SOLID" width="0.12 mm" color="#000000"/>` +
        `<hp:noteSpacing betweenNotes="0" belowLine="567" aboveLine="850"/>` +
        `<hp:numbering type="CONTINUOUS" newNum="1"/>` +
        `<hp:placement place="END_OF_DOCUMENT" beneathText="0"/></hp:endNotePr>` +
        `<hp:pageBorderFill type="BOTH" borderFillIDRef="1" textBorder="PAPER" ` +
        `headerInside="0" footerInside="0" fillArea="PAPER">` +
        `<hp:offset left="1417" right="1417" top="1417" bottom="1417"/></hp:pageBorderFill>` +
        `</hp:secPr>`;
}

const COLUMN_RATIO_TOTAL = 32768;

/** IR의 단 설정을 쓸 수 있는 값으로 고른다. 1단이면 null. */
function normalizeColumns(columns, contentWidthHwp) {
    const count = Math.min(10, Math.floor(Number(columns?.count) || 1));
    if (count < 2) return null;
    const gap = Math.max(0, Math.round(Number(columns.gapHwp) || 0));
    const sizes = Array.isArray(columns.sizes) && columns.sizes.length === count && columns.sizes.every(size => size.width > 0)
        ? columns.sizes : null;
    const narrowest = sizes ? Math.min(...sizes.map(size => size.width)) : Math.floor((contentWidthHwp - gap * (count - 1)) / count);
    // 용지에 들어가지 않는 단은 만들지 않는다.
    if (narrowest < 2000) return null;
    return { count, gap, sizes, line: !!columns.line, balanced: !!columns.balanced, width: narrowest };
}

/** 단 정의. 너비가 다른 단은 hwpxlib MultiColumn.hwpx처럼 모든 너비와 간격의 합이 32768인 비율로 적는다. */
function buildColPr(columns) {
    if (!columns) return `<hp:ctrl><hp:colPr id="" type="NEWSPAPER" layout="LEFT" colCount="1" sameSz="1" sameGap="0"/></hp:ctrl>`;
    const { count, gap, sizes, line, balanced } = columns;
    const total = (sizes || []).reduce((sum, size) => sum + size.width + (size.gap || 0), 0);
    const ratio = value => Math.round((value || 0) * COLUMN_RATIO_TOTAL / total);
    const inner = (sizes ? sizes.map(size => `<hp:colSz width="${ratio(size.width)}" gap="${ratio(size.gap)}"/>`).join('') : '') +
        (line ? '<hp:colLine type="SOLID" width="0.12 mm" color="#000000"/>' : '');
    return `<hp:ctrl><hp:colPr id="" type="${balanced ? 'BALANCED_NEWSPAPER' : 'NEWSPAPER'}" layout="LEFT" colCount="${count}" ` +
        `sameSz="${sizes ? 0 : 1}" sameGap="${sizes ? 0 : gap}"${inner ? `>${inner}</hp:colPr>` : '/>'}</hp:ctrl>`;
}

function buildSectionBootstrap(secPrXml, contentWidthHwp, context, pageFurnitureXml = '', columns = null) {
    const pid = nextParaId(context);
    // 구역 설정을 담는 빈 문단. 원본 용지를 따를 때는 1pt로 줄여 본문이 한 줄 밀리지 않게 한다.
    const char = context.thinSectionStart ? '12' : '0';
    const [size, base, gap] = context.thinSectionStart ? [100, 85, 60] : [1000, 850, 600];
    return `<hp:p id="${pid}" paraPrIDRef="0" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0">` +
        `<hp:run charPrIDRef="${char}">${secPrXml}` +
        `${buildColPr(columns)}${pageFurnitureXml}` +
        `</hp:run><hp:run charPrIDRef="${char}"><hp:t></hp:t></hp:run>` +
        `<hp:linesegarray><hp:lineseg textpos="0" vertpos="0" vertsize="${size}" textheight="${size}" ` +
        `baseline="${base}" spacing="${gap}" horzpos="0" horzsize="${columns?.width || contentWidthHwp}" flags="393216"/></hp:linesegarray></hp:p>`;
}

/**
 * IR → section0.xml 전체 문자열
 * [v4] 참조 앱(md-to-hwpx)처럼 첫 bootstrap 문단에 secPr를 배치한다.
 *
 * `{type:'section'}` 블록은 그 자리부터 용지·단·머리말이 바뀐다는 뜻이다.
 * 새 쪽에서 시작하면 구역 파일을 나누고, 이어지면(continuous) 단 정의만 바꾼다.
 * @returns {Promise<string[]>} 구역 파일 순서대로의 XML
 */
async function buildSection(ir, marginsHwp, paperKey, landscape = false, customBfMap = new Map(), customCharMap = new Map(), options = {}, customQuoteMap = new Map(), govParaMap = new Map()) {
    const context = options.renderContext;
    // DOCX 문단 배경(예: "쉽게 말하면" 콜아웃 박스)이 있는 인용구는 색상별 동적 paraPr을 쓰고,
    // 배경이 없는 일반 인용구(Markdown/HTML blockquote 등)는 기존 고정 paraPr id=19를 그대로 쓴다.
    const quoteParaId = (bg) => (bg && customQuoteMap.has(bg) ? customQuoteMap.get(bg).paraId : '19');

    // 공문서 항목 문단 — 규정이 정한 2타 들여쓰기와 내어쓰기를 적용한다.
    // 기호 종류마다 내어쓰기 폭이 다르므로(깊이, 기호)를 키로 등록한다.
    const govDocParaId = (block) => {
        if (!Number.isInteger(block?.indentLevel) || !block.govMarker) return null;
        const key = `${block.indentLevel}|${block.govMarker}`;
        return govParaMap.has(key) ? govParaMap.get(key).paraId : null;
    };

    const NS_HS = 'http://www.hancom.co.kr/hwpml/2011/section';
    const NS_HP = 'http://www.hancom.co.kr/hwpml/2011/paragraph';
    const docType = ir.doc_type || 'plain';
    const showHorizontalRules = !!options.showHorizontalRules;

    // 이미지 블록 목록 (빈 배열이면 이미지 없음)
    const imageBlocks = context.images = [...collectImageBlocks(ir.blocks || []), ...collectImageBlocks(furnitureBlocks(ir))];

    const pageSetup = options.preserveSourcePageSetup ? ir.pageSetup : null;
    /** header·footer는 [홀수 쪽, 짝수 쪽], firstPage는 첫 쪽에서 감추고 따로 적을 것 */
    const furnitureOf = source => {
        // 사용자가 고르지 않았으면 원본 문서의 쪽 번호를 따른다.
        const picked = PAGE_NUMBER_POSITIONS[options.pageNumber] ? options.pageNumber : null;
        const numberOf = value => picked || (PAGE_NUMBER_POSITIONS[value] ? value : 'none');
        const textOf = value => String(value || '').trim();
        // 글과 그 모양(headerBlocks)은 함께 다닌다. 짝수 쪽·첫 쪽에 글만 적으면 보통 쪽의 모양은 쓰지 않는다.
        const areaOf = (kind, own = source) => {
            const from = own[kind] !== undefined || own[`${kind}Blocks`] ? own : source;
            return { text: textOf(from[kind]), ...(from[`${kind}Blocks`]?.length ? { blocks: from[`${kind}Blocks`] } : {}) };
        };
        const odd = { header: areaOf('header'), footer: areaOf('footer'), pageNumber: numberOf(source.pageNumber) };
        const evenPage = source.evenPage || {};
        const even = {
            header: areaOf('header', evenPage), footer: areaOf('footer', evenPage),
            pageNumber: numberOf(evenPage.pageNumber ?? source.pageNumber),
        };
        // 홀·짝의 번호 자리가 다르거나 그 자리에 꼬리말 글이 있으면 쪽 번호 매기기를 쓸 수 없어 꼬리말 안에 넣는다.
        const split = odd.pageNumber !== even.pageNumber
            || [odd, even].some(({ footer, pageNumber }) => areaLines(footer).some(block => areaSlots(block).includes(pageNumber)));
        const inFooter = ({ footer, pageNumber }) => ({ ...footer, number: split ? pageNumber : 'none' });
        const furniture = {
            header: [{ ...odd.header, number: 'none' }, { ...even.header, number: 'none' }],
            footer: [inFooter(odd), inFooter(even)], pageNumber: split ? 'none' : odd.pageNumber,
        };
        if (!source.firstPage) return furniture;
        const given = source.firstPage;
        const first = {};
        if (given.header !== undefined || given.headerBlocks) first.header = { ...areaOf('header', given), number: 'none' };
        const hidesNumber = given.pageNumber !== undefined && !(picked && given.pageNumber !== 'none');
        const ownNumber = hidesNumber && PAGE_NUMBER_POSITIONS[given.pageNumber];
        if (hidesNumber) first.pageNumber = true;
        if (given.footer !== undefined || given.footerBlocks || ownNumber || (split && hidesNumber)) first.footer = {
            ...areaOf('footer', given),
            number: ownNumber ? given.pageNumber : split && !hidesNumber ? odd.pageNumber : 'none',
        };
        return { ...furniture, firstPage: first };
    };
    const paperOf = (setup, isLandscape) => {
        const { w, h } = resolvePaperSize(paperKey, setup);
        return isLandscape ? { w: h, h: w } : { w, h };
    };
    const pageStartOf = source => Math.max(0, Math.min(9999, Math.floor(Number(source.pageStart) || 0)));
    // contentWidthHwp는 글이 들어가는 폭이다. 다단이면 한 단의 폭이라 표와 그림이 단을 넘지 않는다.
    let pageWidthHwp = getContentWidthHwp(marginsHwp, paperKey, landscape, pageSetup);
    let sectionMargins = Object.assign({}, DEFAULT_MARGINS_HWP, marginsHwp || {});
    let columns = normalizeColumns(ir.columns, pageWidthHwp);
    let contentWidthHwp = columns?.width || pageWidthHwp;
    let furniture = furnitureOf(ir);
    const parts = [];
    const sectionStarts = [0];
    parts.push(buildSectionBootstrap(buildSecPr(marginsHwp, paperKey, landscape, pageSetup, pageStartOf(ir)), pageWidthHwp, context,
        buildPageFurniture(furniture, pageWidthHwp, sectionMargins, context, null, options, paperOf(pageSetup, landscape)) +
        buildFirstPage(furniture.firstPage, paperOf(pageSetup, landscape), sectionMargins, context, options), columns));

    // 다음 문단에 붙일 컨트롤과 쪽·단 나눔. 빈 문단을 새로 만들면 없던 줄이 생긴다.
    let pendingCtrl = '';
    const startSection = (block) => {
        const setup = options.preserveSourcePageSetup ? block.pageSetup : null;
        const isLandscape = setup?.orientation ? setup.orientation === 'landscape' : landscape;
        const nextFurniture = furnitureOf(block);
        if (!block.continuous) {
            if (pendingCtrl) parts.push(buildBlankPara('0', context).replace(/<hp:p [^>]*>/, open => open + pendingCtrl));
            const nextMargins = setup?.marginsHwp ? Object.assign({}, sectionMargins, setup.marginsHwp) : marginsHwp;
            pageWidthHwp = getContentWidthHwp(nextMargins, paperKey, isLandscape, setup || pageSetup);
            sectionMargins = Object.assign({}, DEFAULT_MARGINS_HWP, nextMargins || {});
            columns = normalizeColumns(block.columns, pageWidthHwp);
            pendingCtrl = `<hp:run charPrIDRef="0">${buildSecPr(nextMargins, paperKey, isLandscape, setup || pageSetup, pageStartOf(block))}${buildColPr(columns)}`;
            sectionStarts.push(parts.length);
        } else {
            columns = normalizeColumns(block.columns, pageWidthHwp);
            pendingCtrl = `${pendingCtrl.replace(/<\/hp:run>$/, '') || '<hp:run charPrIDRef="0">'}${buildColPr(columns)}`;
        }
        pendingCtrl += buildPageFurniture(nextFurniture, pageWidthHwp, sectionMargins, context, furniture, options, paperOf(setup || pageSetup, isLandscape)) +
            (block.continuous ? '' : buildFirstPage(nextFurniture.firstPage, paperOf(setup || pageSetup, isLandscape), sectionMargins, context, options)) + '</hp:run>';
        furniture = nextFurniture;
        contentWidthHwp = columns?.width || pageWidthHwp;
    };
    /** parts[from]의 첫 문단에 밀린 컨트롤과 쪽·단 나눔을 붙인다. */
    const attach = (from, breakBefore) => {
        if (from >= parts.length || (!pendingCtrl && !breakBefore)) return;
        parts[from] = parts[from].replace(/^<hp:p [^>]*>/, (open) => {
            const marked = breakBefore === 'page' ? open.replace('pageBreak="0"', 'pageBreak="1"')
                : breakBefore === 'column' ? open.replace('columnBreak="0"', 'columnBreak="1"') : open;
            return marked + pendingCtrl;
        });
        pendingCtrl = '';
    };

    // ── 상단 제목 블록 / 표지 / 문서 제목 ─────────────────────────────────
    //   basic/unit/annual 은 모두 한 표(buildCoverTable)로: 상단 띠 / 제목 흰칸 /
    //   하단 띠 / (소속·작성자 또는 [팀명·이름]) 흰칸. 작성일은 표 밖 바로 아래 우측.
    //   그 외(없음)   : 제목만 H1
    const titleText = (ir.title && ir.title.trim()) ? ir.title.trim() : '';
    const titleAlreadyInBody = (ir.blocks || []).some((block) =>
        ['heading', 'para'].includes(block?.type) && String(block.text || '').trim() === titleText);
    const coverStyle = docType === 'titleblock' ? 'basic'
                     : docType === 'cover-unit' ? 'unit'
                     : docType === 'cover-annual' ? 'annual' : null;
    const titleParagraph = paraId => context.titleRuns && buildParaRuns(context.titleRuns, paraId, customCharMap, options);
    if (coverStyle) {
        parts.push(buildCoverTable(coverStyle, titleText, contentWidthHwp, context, titleParagraph));
        const today = new Date();
        const dateStr = `${today.getFullYear()}년 ${today.getMonth() + 1}월 ${today.getDate()}일`;
        parts.push(buildPara(dateStr, '0', '13', context));   // 작성일: 표 밖 바로 아래, 우측 정렬(paraPr 13)
        parts.push(buildBlankPara('0', context));
    } else if (titleText && options.renderDocumentTitle !== 'metadata' && (options.renderDocumentTitle !== false || !titleAlreadyInBody)) {
        parts.push(titleParagraph('12') || buildPara(titleText, '1', '12', context));   // 제목: H1 + 가운데 정렬(paraPr 12)
        parts.push(buildBlankPara('0', context));  // 제목 아래 빈 줄
    }

    const pushQuoteBlocks = (quoteBlocks, quotePid = '19') => {
        for (const quoteBlock of removeHrSpacerBlanks(quoteBlocks)) {
            const qType = quoteBlock.type;
            if (qType === 'para') {
                if (quoteBlock.runs && quoteBlock.runs.length > 0) {
                    const hasText = quoteBlock.runs.some(r => r.text && (r.text.trim() || /[\n\t]/.test(r.text)));
                    parts.push(hasText ? buildParaRuns(quoteBlock.runs, quotePid, customCharMap, options) : buildBlankPara('0', context));
                } else if (quoteBlock.text && quoteBlock.text.trim()) {
                    parts.push(buildPara(quoteBlock.text, '0', quotePid, context));
                } else {
                    parts.push(buildBlankPara('0', context));
                }
            } else if (qType === 'heading') {
                const { charId } = headingIds(quoteBlock.level);
                const override = headingOverride(quoteBlock, context);
                parts.push(override?.runs
                    ? buildParaRuns(override.runs, quotePid, customCharMap, options)
                    : buildPara(quoteBlock.text || '', override?.charId || charId, quotePid, context));
            } else if (qType === 'list') {
                const blockOrdered = !!quoteBlock.ordered;
                let autoNum = 0;
                (quoteBlock.items || []).forEach((rawItem) => {
                    const item = typeof rawItem === 'object' ? rawItem : { text: rawItem };
                    const level = Math.max(0, Math.min(item.level || 0, 2));
                    const ordered = item.ordered != null ? item.ordered : blockOrdered;
                    const bullets = ['· ', '◦ ', '▪ '];
                    let marker;
                    if (item.task) marker = item.checked ? '▣ ' : '□ ';
                    else if (ordered) marker = orderedMarker(item.marker != null ? item.marker : (++autoNum));
                    else marker = item.bullet ? `${item.bullet} ` : bullets[level];
                    if (item.runs && item.runs.length) {
                        parts.push(buildParaRuns([{ text: marker }, ...item.runs], quotePid, customCharMap, options));
                    } else if (item.text) {
                        parts.push(buildPara(marker + item.text, '0', quotePid, context));
                    }
                    for (const codeBlock of (item.codeBlocks || [])) {
                        parts.push(buildCodeBlock(codeBlock, '', contentWidthHwp, context));
                    }
                });
            } else if (qType === 'code') {
                parts.push(buildCodeBlock(quoteBlock, '', contentWidthHwp, context));
            } else if (qType === 'table') {
                parts.push(buildTable(quoteBlock.header, quoteBlock.rows, contentWidthHwp, customBfMap, customCharMap, {
                    ...options,
                    tableBlock: quoteBlock,
                    imageBlocks,
                }));
            } else if (qType === 'image') {
                const imgIndex = imageBlocks.indexOf(quoteBlock);
                if (imgIndex >= 0) parts.push(buildImageRun(quoteBlock, imgIndex, contentWidthHwp, options));
            } else if (qType === 'chart') {
                parts.push(buildChartPara(quoteBlock, contentWidthHwp, options));
            } else if (qType === 'hr') {
                parts.push(showHorizontalRules ? buildHrPara(contentWidthHwp, context) : buildBlankPara('0', context));
            } else if (qType === 'quote') {
                pushQuoteBlocks(quoteBlock.blocks || [], quoteParaId(quoteBlock.bg));
            } else if (quoteBlock.text) {
                parts.push(buildPara(quoteBlock.text, '0', quotePid, context));
            }
        }
    };

    // ── 본문 블록 ──────────────────────────────────────────────────────
    let _lastYield = Date.now();
    for (const block of removeHrSpacerBlanks(ir.blocks)) {
        // 부록처럼 표·문단이 수백~수천 개인 대형 문서에서 브라우저가 "응답 없음"을 띄우지
        // 않도록, 순수 문자열 조립 루프 중간중간 이벤트 루프에 제어권을 양보한다.
        // 블록 수가 아니라 시간으로 센다. 개수로 세면 가벼운 문단만 많은 문서가 대기 시간으로 느려지고,
        // 백그라운드 탭에서는 양보 한 번이 1초로 늘어난다.
        if (Date.now() - _lastYield > 40) {
            await new Promise(resolve => setTimeout(resolve, 0));
            _lastYield = Date.now();
        }
        const bt = block.type;
        if (bt === 'section') { startSection(block); continue; }
        const partStart = parts.length;

        if (bt === 'heading') {
            const { charId, paraId: headingParaId } = headingIds(block.level);
            const paraId = sourceParaId(block, context, headingParaId, block.level);
            const override = headingOverride(block, context);
            // 색 있는 제목은 사전 스캔이 만든 동적 charPr(제목 크기+색) 사용
            parts.push(override?.runs
                ? buildParaRuns(override.runs, paraId, customCharMap, options)
                : buildPara(block.text || '', override?.charId || charId, paraId, context));

        } else if (bt === 'para') {
            // 공문서 항목 들여쓰기가 지정된 문단은 전용 paraPr를 쓴다.
            // 정렬 지정보다 우선한다 — 항목 문단은 좌측 기본선 기준이다.
            const govParaId = govDocParaId(block);
            const alignParaId = govParaId
                || sourceParaId(block, context, block.align === 'center' ? '12' : block.align === 'right' ? '13' : '0');
            if (block.runs && block.runs.length > 0) {
                // 인라인 서식(bold/italic/code) 보존 경로
                const hasText = block.runs.some(r => r.text && (r.text.trim() || /[\n\t]/.test(r.text)));
                parts.push(hasText ? buildParaRuns(block.runs, alignParaId, customCharMap, options) : buildBlankPara('0', context));
            } else if (!block.text || !block.text.trim()) {
                parts.push(buildBlankPara('0', context));
            } else {
                parts.push(buildPara(block.text, '0', alignParaId, context));
            }

        } else if (bt === 'blank') {
            // 원본의 빈 문단은 원본의 문단 간격과 짝이다. 간격을 새로 정할 때 함께 두면 두 번 벌어진다.
            if (block.paraShape && !context.sourceSpacing) continue;
            parts.push(buildBlankPara(blankCharId(block, customCharMap, context), context, sourceParaId(block, context, '9')));

        } else if (bt === 'hr') {
            // 숨김은 시각 요소 대신 빈 줄로 대체해 본문 흐름만 유지한다.
            parts.push(showHorizontalRules ? buildHrPara(contentWidthHwp, context) : buildBlankPara('0', context));

        } else if (bt === 'list') {
            // 중첩 레벨(level)별 들여쓰기 paraPr: 0→5, 1→17, 2+→18
            // 항목은 문자열(레거시 HTML 경로) 또는 객체(MD: level/ordered/marker/task/checked)
            const blockOrdered = !!block.ordered;
            let autoNum = 0;
            (block.items || []).forEach((rawItem) => {
                const item = typeof rawItem === 'object' ? rawItem : { text: rawItem };
                const level = Math.max(0, Math.min(item.level || 0, 2));
                const listParaId = sourceParaId(item, context, level === 0 ? '5' : level === 1 ? '17' : '18');
                const ordered = item.ordered != null ? item.ordered : blockOrdered;
                const bullets = ['· ', '◦ ', '▪ '];
                let marker;
                // 체크박스: ☑/☐는 본문 글꼴에 없는 경우가 많아
                // 한글 글꼴에 있는 기하 도형으로 체크(▣)/미체크(□)를 구분 표기
                if (item.task) marker = item.checked ? '▣ ' : '□ ';
                else if (ordered) marker = orderedMarker(item.marker != null ? item.marker : (++autoNum));
                else marker = item.bullet ? `${item.bullet} ` : bullets[level];
                const itemStart = parts.length;
                if (item.runs && item.runs.length) {
                    parts.push(buildParaRuns([{ text: marker, ...(item.paraShape ? { sizePt: item.runs[0].sizePt, typeface: item.runs[0].typeface } : {}) }, ...item.runs], listParaId, customCharMap, options));
                } else if (item.text) {
                    parts.push(buildPara(marker + item.text, '0', listParaId, context));
                }
                if (item.breakBefore) attach(itemStart, item.breakBefore);
                for (const codeBlock of (item.codeBlocks || [])) {
                    parts.push(buildCodeBlock(codeBlock, '  ', contentWidthHwp, context));
                }
            });

        } else if (bt === 'table') {
            parts.push(buildTable(block.header, block.rows, contentWidthHwp, customBfMap, customCharMap, {
                ...options,
                tableBlock: block,
                imageBlocks,
            }));

        } else if (bt === 'code') {
            parts.push(buildCodeBlock(block, '', contentWidthHwp, context));

        } else if (bt === 'quote') {
            pushQuoteBlocks(block.blocks || [], quoteParaId(block.bg));

        } else if (bt === 'image') {
            const imgIndex = imageBlocks.indexOf(block);
            if (imgIndex >= 0) {
                parts.push(buildImageRun(block, imgIndex, contentWidthHwp, options));
            }

        } else if (bt === 'chart') {
            parts.push(buildChartPara(block, contentWidthHwp, options));

        } else if (block.text) {
            parts.push(buildPara(block.text, '0', '0', context));
        }
        attach(partStart, block.breakBefore);
    }
    if (pendingCtrl) { parts.push(buildBlankPara('0', context)); attach(parts.length - 1); }

    return sectionStarts.map((start, i) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<hs:sec xmlns:hs="${NS_HS}" xmlns:hp="${NS_HP}" xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core">` +
        parts.slice(start, sectionStarts[i + 1]).join('') +
        `</hs:sec>`);
}


// ─────────────────────────────────────────────────────────────────────────
// [HWPX 패키징]
// ─────────────────────────────────────────────────────────────────────────

/**
 * IR → HWPX Blob 생성
 * @param {object} ir            IR {title, doc_type, blocks}
 * @param {string} fontName      글꼴 (기본: 휴먼명조)
 * @param {number} fontSize      기본 글자 크기 pt (기본: 12)
 * @param {object|null} marginsMm 여백 mm {left,right,top,bottom,header,footer} — null=기본값
 * @param {string} paperSize     용지 "A4"|"B5"|"Letter"
 * @param {function} onProgress  진행률 콜백 함수 (0~100)
 * @param {string} orientation   용지 방향 "portrait"|"landscape"
 * @param {number} lineSpacingPercent 본문 줄 간격 퍼센트
 */
export async function buildHwpx(ir, fontName = '휴먼명조', fontSize = 12, marginsMm = null, paperSize = 'A4', onProgress = null, orientation = 'portrait', lineSpacingPercent = 160, options = {}) {
    const JSZipImpl = requireZip();

    validateCodeAudit(ir);
    const buildOptions = Object.assign({
        showHorizontalRules: false,
        paragraphSpacing: 'normal',
        headingStyle: 'standard',
        tableStyle: 'standard',
        linkStyle: 'blue',
        imageMaxWidth: 100,
        imageAlign: 'left',
        preserveSourcePageSetup: false,
        preserveSourceTypography: false,
        preserveSourceFonts: false,
        renderDocumentTitle: true,
        pageNumber: 'none',
    }, options || {});
    const sourceFontSize = Number(ir.typography?.baseFontSizePt);
    const effectiveFontSize = buildOptions.preserveSourceTypography
        && Number.isFinite(sourceFontSize) && sourceFontSize >= 6 && sourceFontSize <= 36
        ? sourceFontSize
        : fontSize;
    const sourceLineSpacing = Number(ir.typography?.lineSpacingPercent);
    const effectiveLineSpacing = buildOptions.preserveSourceTypography
        && Number.isFinite(sourceLineSpacing)
        ? sourceLineSpacing
        : lineSpacingPercent;
    const renderContext = createRenderContext(Math.round((Number(effectiveFontSize) || 12) * 100), Number(effectiveLineSpacing) || 160);
    renderContext.sourceSpacing = !!buildOptions.preserveSourceTypography && buildOptions.paragraphSpacing === 'source';
    renderContext.thinSectionStart = buildOptions.paragraphSpacing === 'source' || !!(buildOptions.preserveSourcePageSetup && ir.pageSetup);
    if (buildOptions.preserveSourceFonts && ir.typefaces?.length) {
        renderContext.typefaces = ir.typefaces;
        // 머리말·쪽 번호처럼 글꼴을 따로 적지 않은 글도 원본에서 가장 많이 쓴 글꼴로 쓴다.
        fontName = ir.typography?.baseFontName || fontName;
    }
    renderContext.basePt = Number(effectiveFontSize) || 12;
    buildOptions.renderContext = renderContext;

    const sourcePageSetup = buildOptions.preserveSourcePageSetup ? ir.pageSetup : null;
    const marginsHwp = sourcePageSetup?.marginsHwp
        ? Object.assign({}, marginsMmToHwp(marginsMm || DEFAULT_MARGINS_MM), sourcePageSetup.marginsHwp)
        : marginsMmToHwp(marginsMm || DEFAULT_MARGINS_MM);
    const landscape = sourcePageSetup?.orientation
        ? sourcePageSetup.orientation === 'landscape'
        : orientation === 'landscape';

    // 표 셀 배경색 수집 → 동적 borderFill 생성용
    const customBfMap = new Map();
    let nextBfId = 20;   // 1~11 기본 + 12~18 표지 밴드 + 19 인용구 이후부터 DOCX 셀 배경색
    if (normalizeTableStyle(buildOptions.tableStyle) === 'report') {
        nextBfId = addBgBorderFillVariants(customBfMap, 'EAF2FF', nextBfId);
    }
    const scanBorderFills = (blocks) => {
        for (const block of (blocks || [])) {
            if (block.type === 'table') {
                const allRows = (block.header && block.header.length ? [block.header] : []).concat(block.rows || []);
                for (const row of allRows) {
                    for (const cell of (row || [])) {
                        const bg = cellBg(cell);
                        const borderKey = cellBorderKey(cell);
                        if (borderKey && !customBfMap.has(borderKey)) customBfMap.set(borderKey, String(nextBfId++));
                        if (bg) {
                            nextBfId = addBgBorderFillVariants(customBfMap, bg, nextBfId);
                        }
                        scanBorderFills(cellBlocks(cell));
                    }
                }
            } else if (block.type === 'quote') {
                if (block.bg && !customQuoteMap.has(block.bg)) {
                    customQuoteMap.set(block.bg, { paraId: String(nextQuoteParaId++), bfId: String(nextBfId++) });
                }
                scanBorderFills(block.blocks || []);
            } else if (block.type === 'list') {
                for (const item of (block.items || [])) scanBorderFills(item.codeBlocks || []);
            }
        }
    };
    // DOCX 문단 배경(w:pPr/w:shd)이 있는 인용구(콜아웃 박스) 색상별 동적 paraPr/borderFill 수집
    const customQuoteMap = new Map();
    let nextQuoteParaId = 20;   // 0~19 기본 paraPr 이후부터
    scanBorderFills(ir.blocks || []);

    // 공문서 항목 문단 수집 → 규정 들여쓰기 paraPr 생성용.
    // 「행정업무의 운영 및 혁신에 관한 규정」이 정하는 바:
    //   둘째 항목부터 바로 위 항목에서 오른쪽으로 2타씩,
    //   두 줄 이상이면 둘째 줄부터 항목 내용 첫 글자에 맞춘다(내어쓰기).
    // gov-doc.js가 표시한 indentLevel/govMarker를 그대로 쓴다 —
    // 여기서 기호를 다시 해석하면 규칙이 두 군데로 갈라진다.
    const govParaMap = new Map();
    const scanGovParas = (blocks) => {
        for (const block of blocks || []) {
            if (!block) continue;
            if (block.type === 'para' && Number.isInteger(block.indentLevel) && block.govMarker) {
                const key = `${block.indentLevel}|${block.govMarker}`;
                if (!govParaMap.has(key)) {
                    // 한글에서 내어쓰기 문단의 left는 **첫 줄(기호)** 위치이고
                    // 둘째 줄부터 |intent|만큼 안쪽에서 시작한다. 그래서
                    //   left = 단계 × 2타, intent = -(기호 폭 + 1타)
                    // 이다(0단계는 기본선). left에 내어쓰기를 더하면 기호 폭이
                    // 다른 단계마다 간격이 들쭉날쭉해진다(한글 2024 PDF로 확인).
                    const hangingHwp = govHangingIndentHwp(block.govMarker, effectiveFontSize);
                    govParaMap.set(key, {
                        paraId: String(nextQuoteParaId++),
                        leftHwp: govIndentStepHwp(effectiveFontSize) * block.indentLevel,
                        hangingHwp,
                    });
                }
            }
            if (Array.isArray(block.blocks)) scanGovParas(block.blocks);
        }
    };
    scanGovParas(ir.blocks || []);

    // 한글 원본의 문단 모양 수집 → 들여쓰기·간격·정렬을 그대로 옮길 paraPr 생성용
    const scanParaShapes = (blocks) => {
        for (const block of blocks || []) {
            if (!block) continue;
            if (block.paraShape || block.paraGap) {
                const shape = block.paraShape || imageParaShape(block, buildOptions);
                const level = block.type === 'heading' ? block.level : 0;
                const key = paraShapeKey(shape, level);
                if (PARA_ALIGNS.includes(shape.align) && !renderContext.paraShapes.has(key)) {
                    // 한글이 그려 주던 번호는 글로 들어간다. 둘째 줄이 번호 뒤 첫 글자에 맞도록 내어쓴다.
                    const hang = shape.hang && shape.intentHwp >= 0 ? -govHangingIndentHwp(shape.hang, effectiveFontSize) : shape.intentHwp;
                    const paraId = String(nextQuoteParaId++);
                    renderContext.paraShapes.set(key, { paraId, shape, level, intentHwp: hang });
                    if (level >= 1 && level <= 6) renderContext.outlineParas.set(paraId, level);
                }
            }
            if (block.type === 'table') for (const cell of [block.header || [], ...(block.rows || [])].flat()) scanParaShapes(cellBlocks(cell));
            scanParaShapes(block.items);
            scanParaShapes(block.blocks);
        }
    };
    if (renderContext.sourceSpacing) scanParaShapes(ir.blocks || []);
    scanParaShapes(furnitureBlocks(ir));

    // 인라인 확장 서식(밑줄/취소선/글자색) 수집 → 동적 charPr 생성용
    // (header가 section보다 먼저 빌드되므로 customBfMap과 동일하게 사전 스캔)
    const customCharMap = new Map();
    let nextCharId = 14;   // 0~11 기본 + 12(1pt) + 13(문장 안 코드) 이후부터 동적 확장
    const addExtChar = (run) => {
        if (!runNeedsExtChar(run, renderContext)) return null;
        const key = extCharKey(run, renderContext);
        if (!customCharMap.has(key)) customCharMap.set(key, nextCharId++);
        return customCharMap.get(key);
    };
    // 제목 색 보존용 제목 크기(HWPUNIT) — buildHeaderXml sz와 동일 계산
    const _bp = Math.max(6, Math.min(36, Number(effectiveFontSize) || 12));
    // DOCX run이 자체 글자 크기(w:sz)를 가지면 본문 기준과 다를 때만 동적 charPr을 만든다.
    const _headingSizes = headingSizeMap(_bp, buildOptions.headingStyle);
    const headingHeightHwp = (lvl) => ({
        1: _headingSizes.h1, 2: _headingSizes.h2, 3: _headingSizes.h3,
        4: _headingSizes.h4, 5: _headingSizes.h5, 6: _headingSizes.h6,
    }[lvl] || _headingSizes.body);
    renderContext.codeHeightHwp = _headingSizes.code;
    renderContext.plainLinks = normalizeLinkStyle(buildOptions.linkStyle) === 'plain';
    const titleRuns = titleScriptRuns(ir);
    if (titleRuns) {
        renderContext.titleRuns = titleRuns.map(({ text, script }) => ({ text, script, bold: true, height: _headingSizes.h1 }));
        renderContext.titleRuns.forEach(addExtChar);
    }
    const scanCellCharProps = (blocks, isHeader, fallbackColor) => {
        for (const block of (blocks || [])) {
            if (block.type === 'para') {
                for (const run of (block.runs || [])) {
                    if (run.text) addExtChar({ ...run, bold: isHeader || run.bold, color: run.color || fallbackColor });
                }
            } else if (block.type === 'list') {
                for (const item of (block.items || [])) {
                    for (const run of (item.runs || [])) {
                        if (run.text) addExtChar({ ...run, bold: isHeader || run.bold, color: run.color || fallbackColor });
                    }
                    // 칸 안의 목록은 머리행의 굵기와 칸 색을 받지 않고 그려진다.
                    if (hasScript(item.runs)) item.runs.filter(run => run.text).forEach(addExtChar);
                }
            } else if (block.type === 'heading') {
                if (hasScript(block.runs) || block.sourceRuns) scanCharProps([block]);
            } else if (block.type === 'blank') {
                if (block.sizePt) addExtChar({ sizePt: block.sizePt });
            } else if (block.type === 'quote') {
                scanCellCharProps(block.blocks || [], isHeader, fallbackColor);
            } else if (block.type === 'table') {
                scanCharProps([block]);
            }
        }
    };
    const scanCharProps = (blocks) => {
        for (const block of (blocks || [])) {
            if (block.type === 'para' && Array.isArray(block.runs)) {
                for (const run of block.runs) if (run.text) addExtChar(run);
            } else if (block.type === 'heading') {
                // 제목 안에 인라인 배지(배경색 run)나 첨자가 있으면 run별 서식을 보존해야 한다.
                // 배지 없이 한 가지 색이면 기존처럼 문단 전체를 charPr 하나로 낸다.
                const badgeRuns = (block.runs || []).filter(r => r.text);
                if (block.sourceRuns && buildOptions.preserveSourceTypography && buildOptions.headingStyle === 'source') {
                    renderContext.headingOverrides.set(block, { runs: block.sourceRuns });
                    for (const run of block.sourceRuns) if (run.text) addExtChar(run);
                } else if (block.keepRunFormat && buildOptions.preserveSourceTypography) {
                    // 원본 제목의 글자 크기·굵기를 그대로 쓴다. 한글의 개요 문단은 본문과 같은 크기인 경우가 많다.
                    renderContext.headingOverrides.set(block, { runs: badgeRuns });
                    for (const run of badgeRuns) addExtChar(run);
                } else if (badgeRuns.some(r => r.highlight) || hasScript(badgeRuns)) {
                    const height = headingHeightHwp(block.level || 1);
                    const runs = badgeRuns.map(r => ({
                        ...r, bold: true, color: r.color || block.color || null, height,
                    }));
                    renderContext.headingOverrides.set(block, { runs });
                    for (const run of runs) addExtChar(run);
                } else if (block.color) {
                    // 색 있는 제목: 제목 크기 + bold + 색으로 동적 charPr 생성 후 문서별 컨텍스트에 보관
                    const cid = addExtChar({ bold: true, color: block.color, height: headingHeightHwp(block.level || 1) });
                    if (cid != null) renderContext.headingOverrides.set(block, { charId: String(cid) });
                }
            } else if (block.type === 'table') {
                // 표 셀 글자색(예: 흰 글자 머리행)도 동적 charPr 대상 — 머리행은 bold
                (block.header || []).forEach(c => {
                    const col = cellColor(c);
                    const bold = !keepsSourceCell(c, buildOptions.tableStyle);
                    if (col) addExtChar({ color: col, bold });
                    for (const run of (cellRuns(c) || [])) if (run.text) addExtChar({ ...run, bold: bold || run.bold, color: run.color || col });
                    scanCellCharProps(cellBlocks(c), bold, col);
                });
                (block.rows || []).forEach(row => (row || []).forEach(c => {
                    const col = cellColor(c);
                    if (col) addExtChar({ color: col, bold: false });
                    for (const run of (cellRuns(c) || [])) if (run.text) addExtChar({ ...run, color: run.color || col });
                    scanCellCharProps(cellBlocks(c), false, col);
                }));
            } else if (block.type === 'quote') {
                scanCharProps(block.blocks || []);
            } else if (block.type === 'blank') {
                if (block.sizePt) addExtChar({ sizePt: block.sizePt });
            } else if (block.type === 'list') {
                for (const item of (block.items || [])) {
                    if (item.paraShape && item.runs?.[0]) addExtChar({ sizePt: item.runs[0].sizePt, typeface: item.runs[0].typeface });
                    for (const run of (item.runs || [])) if (run.text) addExtChar(run);
                    scanCharProps(item.codeBlocks || []);
                }
            }
        }
    };
    scanCharProps(ir.blocks || []);

    // 이미지·차트 블록 수집
    const imageBlocks = [...collectImageBlocks(ir.blocks || []), ...collectImageBlocks(furnitureBlocks(ir))];
    const charts = collectImageBlocks(ir.blocks || [], [], 'chart');
    renderContext.charts = charts;

    // 본문을 조립하다 이모지를 만나면 "같은 서식 + 이모지 글꼴" charPr을 그때 등록한다.
    // 그래서 본문을 먼저 만들고, 글자 모양 목록이 확정된 뒤 header.xml을 만든다.
    const fixedCharKeys = {
        0: '0000|#000000||', 1: `1000|#000000|${_headingSizes.h1}|`, 2: `1000|#000000|${_headingSizes.h2}|`,
        3: `1000|#000000|${_headingSizes.h3}|`, 4: `1000|#000000|${_headingSizes.h4}|`, 5: '1000|#000000||',
        6: `0000|#FFFFFF|${_headingSizes.code}|`, 7: '1000|#000000||', 8: '0100|#000000||', 9: '1100|#000000||',
        10: `1000|#000000|${_headingSizes.h5}|`, 11: `1000|#000000|${_headingSizes.h6}|`,
        13: `0000|${INLINE_CODE_STYLE.color}|${_headingSizes.code}|${INLINE_CODE_STYLE.highlight}`,
    };
    renderContext.emojiCharId = (charId) => {
        const base = fixedCharKeys[charId]
            || [...customCharMap].find(([, id]) => String(id) === String(charId))?.[0]
            || fixedCharKeys[0];
        const key = `${base.split('|').slice(0, 4).join('|')}|E`;
        if (!customCharMap.has(key)) customCharMap.set(key, nextCharId++);
        return String(customCharMap.get(key));
    };

    const sectionXmls = await buildSection(ir, marginsHwp, paperSize, landscape, customBfMap, customCharMap, buildOptions, customQuoteMap, govParaMap);
    buildOptions.sectionCount = sectionXmls.length;
    const headerXml   = buildHeaderXml(fontName, effectiveFontSize, customBfMap, imageBlocks, customCharMap, effectiveLineSpacing, buildOptions, customQuoteMap, govParaMap, renderContext.paraShapes);

    // 같은 그림을 여러 곳에 쓰면(binName이 같다) 파일과 선언은 하나만 둔다.
    const imageFiles = [...new Map(imageBlocks.map(img => [img.binName, img])).values()];

    // 이미지가 있을 때 manifest를 동적으로 생성하여 BinData 파일 선언
    const manifestXml = imageBlocks.length || charts.length || sectionXmls.length > 1
        ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" version="1.2">
  <odf:file-entry odf:full-path="/" odf:media-type="application/hwp+zip"/>
  <odf:file-entry odf:full-path="Contents/header.xml" odf:media-type="application/xml"/>
${sectionXmls.map((_, i) => `  <odf:file-entry odf:full-path="Contents/section${i}.xml" odf:media-type="application/xml"/>`).join('\n')}
${imageFiles.map(img => `  <odf:file-entry odf:full-path="BinData/${img.binName}" odf:media-type="${img.mimeType}"/>`).concat(charts.map((_, i) => `  <odf:file-entry odf:full-path="Chart/chart${i + 1}.xml" odf:media-type="application/xml"/>`)).join('\n')}
</odf:manifest>`
        : MANIFEST_XML;

    const zip = new JSZipImpl();
    zip.file('mimetype',              MIMETYPE,      { compression: 'STORE' });
    zip.file('version.xml',           VERSION_XML);
    zip.file('settings.xml',          SETTINGS_XML);
    zip.file('META-INF/container.xml', CONTAINER_XML);
    zip.file('META-INF/container.rdf', sectionXmls.length > 1 ? containerRdf(sectionXmls.length) : CONTAINER_RDF);
    zip.file('META-INF/manifest.xml',  manifestXml);
    zip.file('Contents/header.xml',    headerXml);
    sectionXmls.forEach((xml, i) => zip.file(`Contents/section${i}.xml`, xml));
    zip.file('Contents/content.hpf',   buildContentHpf(imageFiles, ir, sectionXmls.length, charts.length));
    charts.forEach((chart, i) => zip.file(`Chart/chart${i + 1}.xml`, chart.xml));
    zip.file('Preview/PrvText.txt',    buildPreviewText(ir));
    zip.file('Preview/PrvImage.png',   MIN_PNG_B64, { base64: true });

    // 이미지 바이너리를 BinData/ 폴더에 추가
    imageFiles.forEach(img => {
        zip.file(`BinData/${img.binName}`, img.data);
    });

    // 브라우저는 Blob(다운로드에 바로 사용), Node는 Uint8Array(파일로 바로 기록).
    // ZIP 내용 자체는 같다 — 담는 그릇만 호스트에 맞춘다.
    return zip.generateAsync(
        { type: zipOutputType(), mimeType: MIMETYPE, compression: 'DEFLATE', compressionOptions: { level: 6 } },
        function updateCallback(metadata) {
            if (onProgress) {
                onProgress(metadata.percent);
            }
        }
    );
}


// ─────────────────────────────────────────────────────────────────────────
// [검증기]
// ─────────────────────────────────────────────────────────────────────────

/**
 * HWPX 패키지 구조 검증.
 * @param {Blob|ArrayBuffer|Uint8Array} input 브라우저는 Blob, Node는 바이트를 넘긴다.
 */
export async function validateHwpx(input, expectedMarginsMm = null) {
    const issues = [];
    const metrics = {};
    let zip;
    try {
        zip = await requireZip().loadAsync(await toZipInput(input));
    } catch (e) {
        return { pass: false, issues: ['ZIP 로드 실패: ' + e.message] };
    }

    const files = zip.files;
    const names = Object.keys(files);

    if (!names.length || names[0] !== 'mimetype') issues.push('mimetype이 ZIP 첫 항목이 아님');
    if (files['mimetype']) {
        const mime = await files['mimetype'].async('string');
        if (mime.trim() !== 'application/hwp+zip') issues.push('mimetype 내용 불일치: ' + mime.trim());
    } else {
        issues.push('mimetype 파일 없음');
    }
    for (const req of ['META-INF/container.xml', 'META-INF/container.rdf', 'META-INF/manifest.xml']) {
        if (!files[req]) issues.push('필수 메타파일 누락: ' + req);
    }
    for (const req of ['Contents/header.xml', 'Contents/section0.xml', 'Preview/PrvText.txt']) {
        if (!files[req]) issues.push('필수 파일 누락: ' + req);
    }

    const sectionNames = Object.keys(files).filter(name => /^Contents\/section\d+\.xml$/.test(name))
        .sort((x, y) => Number(x.match(/\d+/)[0]) - Number(y.match(/\d+/)[0]));
    if (files['Contents/section0.xml']) {
        const xml = await files['Contents/section0.xml'].async('string');
        // 대형 문서(수 MB의 section0.xml)는 아래 정규식 스캔·DOMParser 파싱이 전부 동기라
        // 브라우저가 "응답 없음"을 띄울 수 있으므로, 그 앞에서 이벤트 루프에 한 번 양보한다.
        await new Promise(resolve => setTimeout(resolve, 0));
        // 뒤 구역은 용지와 단이 저마다 달라 여백은 비교하지 않고, 구조와 개수만 함께 본다.
        const rest = await Promise.all(sectionNames.slice(1).map(name => files[name].async('string')));
        const countAll = re => [xml, ...rest].reduce((sum, part) => sum + (part.match(re) || []).length, 0);
        metrics.sections = 1 + rest.length;
        rest.forEach((part, i) => {
            const name = sectionNames[i + 1].slice('Contents/'.length);
            if (!/^[^]{0,1200}?<hs:sec\b[^>]*><hp:p [^>]*><hp:run [^>]*><hp:secPr\b/.test(part)) issues.push(`${name}: 첫 문단에 구역 설정 없음`);
            const parsed = checkXmlWellFormed(part);
            if (parsed && !parsed.wellFormed) issues.push(`${name} XML 파싱 오류`);
        });
        metrics.paragraphs = countAll(/<hp:p\b/g);
        metrics.tables = countAll(/<hp:tbl\b/g);
        metrics.rows = countAll(/<hp:tr>/g);
        metrics.cells = countAll(/<hp:tc\b/g);
        metrics.lineBreaks = countAll(/<hp:lineBreak\/>/g);
        if (!xml.includes('hancom.co.kr/hwpml/2011/section'))   issues.push('section0.xml: section 네임스페이스 없음');
        if (!xml.includes('hancom.co.kr/hwpml/2011/paragraph')) issues.push('section0.xml: paragraph 네임스페이스 없음');
        // DOMParser의 전체 문서 파싱이 대형 XML에서 가장 무거운 단일 동기 작업이므로 직전에 한 번 더 양보한다.
        await new Promise(resolve => setTimeout(resolve, 0));
        // XML 파서가 없는 호스트에서는 이 검사를 건너뛴다. 파서가 없다는 이유로
        // "통과"라고 말하지 않는다(checkXmlWellFormed는 그럴 때 null을 준다).
        try {
            const xmlCheck = checkXmlWellFormed(xml);
            if (xmlCheck && !xmlCheck.wellFormed) {
                issues.push('section0.xml XML 파싱 오류');
            }
        } catch (e) {
            issues.push('section0.xml XML 파싱 예외: ' + e.message);
        }

        const expected = marginsMmToHwp(expectedMarginsMm || DEFAULT_MARGINS_MM);
        if (/<hs:secPr\b|<hs:page\b|<hs:margin\b/.test(xml)) {
            issues.push('section0.xml: 섹션 설정 네임스페이스 오류(hs:* 대신 hp:* 필요)');
        }
        // [주의] 여기서 예전에 /<hp:p\b[\s\S]*<hp:run\b[\s\S]*<hp:secPr\b/ 처럼 탐욕적(greedy)
        // [\s\S]*를 두 번 연달아 쓰면, 문단이 수천 개인 대형 문서에서 각 <hp:p 위치마다 역추적을
        // 시도해 파국적 역추적(catastrophic backtracking)이 일어난다 — 실측 문서(문단 4522개, 4.3MB)
        // 에서 이 정규식 하나가 83초를 잡아먹어 "응답 없음"의 진짜 원인이었다(v4.16.6까지는 몰랐음).
        // hp:secPr는 문서 전체에서 한 번만 나오므로, 그 위치에서 lastIndexOf로 거슬러 올라가는
        // 선형 탐색(O(n))으로 바꾼다 — 역추적이 아예 없다.
        const secPrIdx = xml.indexOf('<hp:secPr');
        const runBeforeSecPrIdx = secPrIdx === -1 ? -1 : xml.lastIndexOf('<hp:run', secPrIdx);
        const pBeforeRunIdx = runBeforeSecPrIdx === -1 ? -1 : xml.lastIndexOf('<hp:p', runBeforeSecPrIdx);
        if (secPrIdx === -1 || runBeforeSecPrIdx === -1 || pBeforeRunIdx === -1) {
            issues.push('section0.xml: hp:secPr가 hp:run 내부에 없음');
        }
        const pTagEnd = pBeforeRunIdx === -1 ? -1 : xml.indexOf('>', pBeforeRunIdx);
        const pTagAttrs = pBeforeRunIdx !== -1 && pTagEnd !== -1 ? xml.slice(pBeforeRunIdx, pTagEnd) : '';
        if (!pTagAttrs || !/\bid="/.test(pTagAttrs)) {
            issues.push('section0.xml: hp:secPr를 담은 첫 문단에 id가 없음');
        }

        const marginMatch = xml.match(/<hp:margin\s+([^>]+?)\/>/);
        let marginAttrs = null;
        if (!marginMatch) {
            issues.push('section0.xml: hp:margin 없음');
        } else {
            const attrs = {};
            marginMatch[1].replace(/(\w+)="([^"]+)"/g, (_, key, value) => {
                attrs[key] = Number(value);
                return '';
            });
            marginAttrs = attrs;
            for (const key of ['left', 'right', 'top', 'bottom', 'header', 'footer']) {
                if (attrs[key] !== expected[key]) {
                    issues.push(`section0.xml: ${key} 여백 불일치 (${attrs[key]} ≠ ${expected[key]})`);
                }
            }
        }

        const pagePrMatch = xml.match(/<hp:pagePr\s+([^>]+?)>/);
        if (pagePrMatch && marginAttrs) {
            const pageAttrs = {};
            pagePrMatch[1].replace(/(\w+)="([^"]+)"/g, (_, key, value) => {
                pageAttrs[key] = Number(value);
                return '';
            });
            const pageDirection = (pagePrMatch[1].match(/\blandscape="([^"]+)"/) || [])[1] || 'WIDELY';
            const effectivePageWidth = pageDirection === 'NARROWLY' ? pageAttrs.height : pageAttrs.width;
            const bodyWidth = effectivePageWidth - marginAttrs.left - marginAttrs.right;
            const colTag = /<hp:colPr\b[^>]*>(?:<hp:colSz\b[^>]*>)*/.exec(xml.slice(Math.max(0, secPrIdx)))?.[0] || '';
            const colAttr = name => Number((new RegExp(`\\b${name}="(\\d+)"`).exec(colTag) || [])[1] || 0);
            const colSizes = [...colTag.matchAll(/<hp:colSz width="(\d+)"/g)].map(m => Number(m[1]));
            // 너비가 다른 단은 비율만 적혀 있어 반올림 오차 없이 되돌릴 수 없다. 그때는 적힌 값을 받아들인다.
            const expectedContentWidth = colAttr('colCount') < 2 ? bodyWidth
                : colSizes.length ? null
                    : Math.floor((bodyWidth - colAttr('sameGap') * (colAttr('colCount') - 1)) / colAttr('colCount'));
            // secPrIdx부터만 잘라서 찾는다 — 대형 문서에서 문서 처음부터 통째로 훑지 않게 함.
            const lineSegMatch = secPrIdx === -1 ? null
                : xml.slice(secPrIdx).match(/^<hp:secPr\b[\s\S]*?<hp:lineseg\b([^>]+?)\/>/);
            if (!lineSegMatch) {
                issues.push('section0.xml: hp:secPr 문단에 linesegarray가 없음');
            } else {
                const lineAttrs = {};
                lineSegMatch[1].replace(/(\w+)="([^"]+)"/g, (_, key, value) => {
                    lineAttrs[key] = Number(value);
                    return '';
                });
                if (expectedContentWidth !== null && lineAttrs.horzsize !== expectedContentWidth) {
                    issues.push(`section0.xml: 본문 폭 불일치 (${lineAttrs.horzsize} ≠ ${expectedContentWidth})`);
                }
            }
        }
    }

    if (files['Contents/header.xml'] && files['Contents/section0.xml']) {
        const header  = await files['Contents/header.xml'].async('string');
        const section = (await Promise.all(sectionNames.map(name => files[name].async('string')))).join('');
        // IDRef 교차 검증(matchAll 여러 번)도 대형 문서에서는 무거우므로 한 번 더 양보한다.
        await new Promise(resolve => setTimeout(resolve, 0));
        const defChar  = new Set([...header.matchAll(/charPr\s+id="(\d+)"/g)].map(m => m[1]));
        const usedChar = new Set([...section.matchAll(/charPrIDRef="(\d+)"/g)].map(m => m[1]));
        for (const id of usedChar) if (!defChar.has(id)) issues.push(`charPrIDRef="${id}" 미정의`);
        const defPara  = new Set([...header.matchAll(/paraPr\s+id="(\d+)"/g)].map(m => m[1]));
        const usedPara = new Set([...section.matchAll(/paraPrIDRef="(\d+)"/g)].map(m => m[1]));
        for (const id of usedPara) if (!defPara.has(id)) issues.push(`paraPrIDRef="${id}" 미정의`);
        const defBorder = new Set([...header.matchAll(/borderFill\s+id="(\d+)"/g)].map(m => m[1]));
        const usedBorder = new Set([
            ...header.matchAll(/borderFillIDRef="(\d+)"/g),
            ...section.matchAll(/borderFillIDRef="(\d+)"/g),
        ].map(m => m[1]));
        for (const id of usedBorder) if (!defBorder.has(id)) issues.push(`borderFillIDRef="${id}" 미정의`);
    }

    return { pass: issues.length === 0, issues, metrics };
}

// golden test의 window 직접 호출 패턴 지원(과도기 — 모듈 완전 전환 후 제거 예정)
if (typeof window !== 'undefined') {
    window.validateHwpx = validateHwpx;
    window.buildHwpx = buildHwpx;
}
