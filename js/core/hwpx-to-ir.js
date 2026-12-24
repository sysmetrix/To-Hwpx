/* ===================================================================
 * [core/hwpx-to-ir.js] HWPX → 공통 IR (왕복 검증용 역파서)
 * ===================================================================
 * 목적은 **기능이 아니라 증명**이다.
 *
 * 지금까지 변환 품질은 "자기 픽스처를 자기 채점기로 잰 점수"였다. 그건
 * 회귀 감지에는 쓸모가 있지만, 제3자가 재현할 수 있는 주장은 아니다.
 * 이 모듈은 우리가 만든 HWPX를 **다시 읽어** IR로 되돌린다. 그러면
 *
 *     IR → HWPX → IR′
 *
 * 의 왕복에서 무엇이 살아남고 무엇이 사라지는지 기계적으로 잴 수 있다.
 * 살아남지 못한 것은 그 자체로 "이 형식으로는 표현되지 않았다"는 뜻이다.
 *
 * ⚠ 우리가 만든 HWPX는 렌더러의 paraPr/charPr id 규약을 되짚어 읽는다.
 *   규약을 바꾸면 여기도 함께 바꿔야 하고, 그 사실은 왕복 게이트로 드러난다.
 *   한글이 저장한 문서는 id 뜻이 문서마다 다르므로 header.xml의 정의(개요·글머리·
 *   정렬)로 판단하고, 읽지 못한 것은 notices로 알린다. 범용 리더는 아니다.
 *
 * ⚠ 생성 경로와 계통이 다르지 않다. 둘 다 한컴 공개 OWPML 기준이며
 *   rhwp(리버스 엔지니어링 산물)를 쓰지 않는다.
 * ===================================================================*/

'use strict';

import { requireZip, toZipInput, readZipText } from './runtime.js';
import { chartBlock, chartToBlocks } from '../docx-objects.js';

// ─────────────────────────────────────────────────────────────────────────
// [렌더러 규약] js/hwpx.js가 쓰는 id 의미. 두 파일은 함께 바뀐다.
// ─────────────────────────────────────────────────────────────────────────

/** paraPr id → 블록 의미 */
const PARA_ROLE = {
    0: { kind: 'para' },
    1: { kind: 'heading', level: 1 },
    2: { kind: 'heading', level: 2 },
    3: { kind: 'heading', level: 3 },
    4: { kind: 'heading', level: 4 },
    15: { kind: 'heading', level: 5 },
    16: { kind: 'heading', level: 6 },
    5: { kind: 'list', level: 0 },
    17: { kind: 'list', level: 1 },
    18: { kind: 'list', level: 2 },
    7: { kind: 'cell', align: 'center' },
    10: { kind: 'cell', align: 'left' },
    11: { kind: 'cell', align: 'right' },
    9: { kind: 'blank' },
    12: { kind: 'para', align: 'center' },
    13: { kind: 'para', align: 'right' },
    14: { kind: 'code' },
    19: { kind: 'quote' },
};

/**
 * 목록 마커 — 렌더러가 붙이는 문자열. 역파싱 때 떼어낸다.
 * 글머리는 js/hwpx.js의 bullets = ['· ', '◦ ', '▪ '], 태스크는 ▣/□,
 * 순서 목록은 "N. "이다. 렌더러의 마커를 바꾸면 여기도 함께 바꿔야 하고,
 * 놓치면 왕복 게이트가 텍스트 불일치로 잡는다.
 */
const LIST_MARKER = /^(?:[·•◦▪●○■◆◇▶➢✔❖※]\s|[▣□]\s|\d+[.)]\s)/;
/** 원본이 정한 번호("2.1", "가.", "(1)", "①"). 글 앞부분과 헷갈리므로 첫 run 전체가 번호일 때만 쓴다. */
const NUMBER_RUN = /^(?:\d{1,2}(?:\.\d{1,2})*|\(?(?:\d{1,2}(?:\.\d{1,2})*|[가-힣]|[A-Za-z]|[ivxlcdm]+|[IVXLCDM]+)[.)]|[①-⑳Ⓐ-ⓩ])\s$/;

const NS = {
    hp: 'http://www.hancom.co.kr/hwpml/2011/paragraph',
    hs: 'http://www.hancom.co.kr/hwpml/2011/section',
    hh: 'http://www.hancom.co.kr/hwpml/2011/head',
    hc: 'http://www.hancom.co.kr/hwpml/2011/core',
};

/** 우리 렌더러가 쓴 파일인지. 한글이 다시 저장하면 version.xml의 판 번호가 바뀐다. */
const isOwnVersion = xml => /major="5" minor="0" micro="5" buildNumber="0" os="1" application="Hancom Office Hangul"/.test(xml);

/** 한글이 저장한 문서의 문단 모양 → 의미. 정의에 적힌 것만 쓰고 추측하지 않는다. */
function readParaRoles(headerDoc) {
    const roles = {};
    for (const pr of headerDoc ? descendants(headerDoc, 'paraPr') : []) {
        const heading = childElements(pr, 'heading')[0];
        const type = heading?.getAttribute('type');
        const level = Number(heading?.getAttribute('level')) || 0;
        const align = { CENTER: 'center', RIGHT: 'right' }[childElements(pr, 'align')[0]?.getAttribute('horizontal')];
        roles[pr.getAttribute('id')] = type === 'OUTLINE' ? { kind: 'heading', level: Math.min(level + 1, 6) }
            : type === 'BULLET' || type === 'NUMBER' ? { kind: 'list', level: Math.min(level, 2), ordered: type === 'NUMBER' }
                : { kind: 'para', ...(align ? { align } : {}) };
    }
    return roles;
}

/**
 * 우리 파일의 문단 모양 → 의미. 정해 둔 id가 아닌 것은 원본의 들여쓰기·간격을 담은 모양이다.
 * 제목 수준과 맞춤은 정의에 있고, 목록은 렌더러가 글머리를 따로 떼어 쓴 첫 run으로 안다.
 */
function readOwnParaRoles(headerDoc) {
    const roles = readParaRoles(headerDoc);
    for (const pr of headerDoc ? descendants(headerDoc, 'paraPr') : []) {
        roles[pr.getAttribute('id')].left = Number(descendants(pr, 'left')[0]?.getAttribute('value')) || 0;
    }
    return { ...roles, ...PARA_ROLE };
}

/**
 * 이어진 목록에서 왼쪽 자리로 수준을 센다. open에는 지금 항목을 감싸는 자리만 남긴다.
 * 더 들어갔어도 번호가 바로 앞 항목에서 이어지면 같은 수준이다. 앱의 글머리는 모양이 곧 수준이다.
 */
function listLevelByLeft(open, left, marker) {
    const number = /^\d+[.)]?\s$/.test(marker) ? parseInt(marker, 10) : 0;
    while (open.length && open.at(-1).left >= left) open.pop();
    if (number > 1 && open.at(-1)?.number === number - 1) open.at(-1).number = number;
    else open.push({ left, number });
    const bullet = ['· ', '◦ ', '▪ '].indexOf(marker);
    return bullet >= 0 ? bullet : Math.min(open.length - 1, 2);
}

// ─────────────────────────────────────────────────────────────────────────
// [원본 보존 읽기] options.embedAssets — HWP·HWPX를 다시 변환할 때만 쓴다.
// 되읽기(read_hwpx)와 왕복 비교의 결과는 바꾸지 않는다.
// ─────────────────────────────────────────────────────────────────────────

/** 한글이 글머리표에 쓰는 Wingdings·Symbol 글자. 글꼴 없이도 보이는 글자로 바꾼다. */
const SYMBOL_BULLETS = {
    0xF06C: '●', 0xF06E: '■', 0xF06F: '□', 0xF075: '◆', 0xF076: '❖', 0xF0A7: '▪', 0xF0A8: '□',
    0xF0B7: '•', 0xF0D8: '➢', 0xF0FC: '✔', 0xF09F: '•', 0xF0E8: '➔',
};

function romanNumeral(value) {
    let n = value, out = '';
    for (const [unit, mark] of [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
        [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]) {
        while (n >= unit) { out += mark; n -= unit; }
    }
    return out;
}

/** 한글 번호 형식(numFormat) → 화면에 보이는 글자 */
function hangulNumberText(value, format) {
    const pick = letters => letters[(value - 1) % letters.length];
    const circled = (base, size) => (value <= size ? String.fromCodePoint(base + value - 1) : String(value));
    switch (format) {
        case 'CIRCLED_DIGIT': return circled(0x2460, 20);
        case 'ROMAN_CAPITAL': return romanNumeral(value);
        case 'ROMAN_SMALL': return romanNumeral(value).toLowerCase();
        case 'LATIN_CAPITAL': return pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
        case 'LATIN_SMALL': return pick('abcdefghijklmnopqrstuvwxyz');
        case 'CIRCLED_LATIN_CAPITAL': return circled(0x24B6, 26);
        case 'CIRCLED_LATIN_SMALL': return circled(0x24D0, 26);
        case 'HANGUL_SYLLABLE': {
            // 하 다음은 거·너·더 순서로 이어진다.
            const vowel = [0, 4, 8, 13, 18, 20][Math.floor((value - 1) / 14) % 6];
            const initial = [0, 2, 3, 5, 6, 7, 9, 11, 12, 14, 15, 16, 17, 18][(value - 1) % 14];
            return String.fromCodePoint(0xAC00 + (initial * 21 + vowel) * 28);
        }
        case 'CIRCLED_HANGUL_SYLLABLE': return circled(0x326E, 14);
        case 'HANGUL_JAMO': return pick('ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ');
        case 'CIRCLED_HANGUL_JAMO': return circled(0x3260, 14);
        case 'HANGUL_PHONETIC': return pick('일이삼사오육칠팔구십');
        case 'IDEOGRAPH': return pick('一二三四五六七八九十');
        case 'CIRCLED_IDEOGRAPH': return circled(0x3280, 10);
        default: return String(value);
    }
}

/**
 * 원본 보존 읽기에 필요한 정의를 header.xml에서 모은다.
 * 번호는 문서에 나온 순서대로 세므로 이 객체는 문서 하나에 한 번만 쓴다.
 */
function createSourceReader(headerDoc) {
    const byId = name => new Map((headerDoc ? descendants(headerDoc, name) : []).map(el => [el.getAttribute('id'), el]));
    const fills = new Map();
    const borders = new Map();
    for (const [id, el] of byId('borderFill')) {
        const color = descendants(el, 'winBrush')[0]?.getAttribute('faceColor')
            || descendants(descendants(el, 'gradation')[0], 'color')[0]?.getAttribute('value') || '';
        const hex = /^#([0-9A-F]{6})$/i.exec(color)?.[1].toUpperCase();
        if (hex && hex !== 'FFFFFF') fills.set(id, hex);
        borders.set(id, Object.fromEntries(['left', 'right', 'top', 'bottom'].map(side => {
            const line = childElements(el, `${side}Border`)[0];
            return [side, { type: line?.getAttribute('type') || 'NONE', width: line?.getAttribute('width') || '0.1 mm', color: line?.getAttribute('color') || '#000000' }];
        })));
    }
    const numberings = new Map();
    for (const [id, el] of byId('numbering')) {
        numberings.set(id, new Map(childElements(el, 'paraHead').map(head => [Number(head.getAttribute('level')), {
            start: Number(head.getAttribute('start')) || 1, format: head.getAttribute('numFormat'), pattern: head.textContent || '',
        }])));
    }
    const bullets = new Map();
    for (const [id, el] of byId('bullet')) {
        const code = (el.getAttribute('char') || '').codePointAt(0) || 0;
        bullets.set(id, SYMBOL_BULLETS[code] || (!code || (code >= 0xE000 && code <= 0xF8FF) ? '•' : String.fromCodePoint(code)));
    }
    const heads = new Map();
    const aligns = new Map();
    const tabs = new Map();
    for (const [id, el] of byId('tabPr')) {
        // 여백과 같이 두 벌로 적는다. 앞의 것(HwpUnitChar)만 읽는다.
        const items = childElements(el).map(node => (localName(node) === 'switch' ? descendants(node, 'tabItem')[0] : node))
            .filter(node => node && localName(node) === 'tabItem')
            .map(node => ({ posHwp: Number(node.getAttribute('pos')) || 0, type: node.getAttribute('type') || 'LEFT', leader: node.getAttribute('leader') || 'NONE' }));
        const autoRight = el.getAttribute('autoTabRight') === '1';
        if (items.length || autoRight) tabs.set(id, { items, ...(autoRight ? { autoRight } : {}) });
    }
    const shapes = new Map();
    const spacings = new Map();
    for (const [id, el] of byId('paraPr')) {
        const heading = childElements(el, 'heading')[0];
        heads.set(id, { type: heading?.getAttribute('type'), ref: heading?.getAttribute('idRef'), level: (Number(heading?.getAttribute('level')) || 0) + 1 });
        const align = { CENTER: 'center', RIGHT: 'right' }[childElements(el, 'align')[0]?.getAttribute('horizontal')];
        if (align) aligns.set(id, align);
        const spacing = descendants(el, 'lineSpacing')[0];
        if (spacing?.getAttribute('type') === 'PERCENT') spacings.set(id, Number(spacing.getAttribute('value')) || 0);
        // 한글은 같은 값을 두 벌 적는다. 앞의 것(HwpUnitChar)이 실제 크기이고 뒤의 것은 두 배 값이다.
        const margin = descendants(el, 'margin')[0];
        const value = name => Number(childElements(margin, name)[0]?.getAttribute('value')) || 0;
        shapes.set(id, {
            align: childElements(el, 'align')[0]?.getAttribute('horizontal') || 'JUSTIFY',
            leftHwp: value('left'), rightHwp: value('right'), intentHwp: value('intent'), prevHwp: value('prev'), nextHwp: value('next'),
            spacingType: spacing?.getAttribute('type') || 'PERCENT', spacing: Number(spacing?.getAttribute('value')) || 0,
            // 줄을 나누는 방식. 기본값(낱말 단위, 빈칸 줄이지 않음)과 다를 때만 적는다.
            ...(childElements(el, 'breakSetting')[0]?.getAttribute('breakNonLatinWord') === 'BREAK_WORD' ? { breakWord: true } : {}),
            ...(Number(el.getAttribute('condense')) ? { condense: Number(el.getAttribute('condense')) } : {}),
            ...(tabs.has(el.getAttribute('tabPrIDRef')) ? { tabs: tabs.get(el.getAttribute('tabPrIDRef')) } : {}),
        });
    }
    // 글꼴 목록은 글자 종류(한글·영문·한자…)마다 따로 있다.
    const fonts = new Map((headerDoc ? descendants(headerDoc, 'fontface') : []).map(group => [
        (group.getAttribute('lang') || '').toLowerCase(),
        new Map(childElements(group, 'font').map(font => [font.getAttribute('id'), font.getAttribute('face') || ''])),
    ]));
    const typefaces = [];
    const typefaceIndex = new Map();
    const counters = {};
    const sizeUse = new Map();
    const faceUse = new Map();
    const spacingUse = new Map();
    const count = (map, key, amount) => { if (key) map.set(key, (map.get(key) || 0) + amount); };
    const most = map => [...map].sort((a, b) => b[1] - a[1])[0]?.[0];
    return {
        images: [], outlineRef: null, typefaces,
        /** 글자 모양의 글꼴·장평·자간 → typefaces 번호. 같은 것은 한 번만 담는다. */
        typeface(charPr) {
            const values = (name, fallback) => {
                const el = childElements(charPr, name)[0];
                return FONT_LANGS.map(lang => Number(el?.getAttribute(lang) ?? fallback));
            };
            const refs = childElements(charPr, 'fontRef')[0];
            const faces = FONT_LANGS.map(lang => fonts.get(lang)?.get(refs?.getAttribute(lang)) || '');
            // 우리 파일의 이모지 글꼴은 렌더러가 다시 고른다.
            if (!faces[0] || faces[0] === 'Segoe UI Emoji') return null;
            const face = { fonts: faces.map(name => name || faces[0]), ratio: values('ratio', 100), spacing: values('spacing', 0), relSz: values('relSz', 100), offset: values('offset', 0) };
            const key = JSON.stringify(face);
            if (!typefaceIndex.has(key)) typefaceIndex.set(key, typefaces.push(face) - 1);
            return typefaceIndex.get(key);
        },
        fill: id => fills.get(id) || null,
        borders: id => borders.get(id) || null,
        align: p => aligns.get(p.getAttribute('paraPrIDRef')) || null,
        /** 문단 모양. 번호를 글로 바꾼 문단은 `hang`에 그 번호를 남겨 내어쓰기 폭을 잰다. */
        shape(p, marker = '') {
            const shape = shapes.get(p.getAttribute('paraPrIDRef'));
            return shape ? { paraShape: marker ? { ...shape, hang: marker } : shape } : {};
        },
        /** 빈 줄. 높이는 글자 크기로 정해진다. */
        blank(p, charMap) {
            const size = charMap.get(childElements(p, 'run')[0]?.getAttribute('charPrIDRef'))?.sizePt;
            return { type: 'blank', ...(size ? { sizePt: size } : {}), ...this.shape(p) };
        },
        /** 문단 앞에 한글이 자동으로 그리는 글자. 없으면 빈 문자열. */
        marker(p) {
            const head = heads.get(p.getAttribute('paraPrIDRef'));
            if (head?.type === 'BULLET') return bullets.get(head.ref) || '•';
            if (head?.type !== 'NUMBER' && head?.type !== 'OUTLINE') return '';
            const ref = head.type === 'OUTLINE' && (!head.ref || head.ref === '0') ? this.outlineRef : head.ref;
            const levels = numberings.get(ref);
            const own = levels?.get(head.level);
            if (!own) return '';
            const counter = counters[ref] = counters[ref] || {};
            counter[head.level] = (counter[head.level] ?? own.start - 1) + 1;
            for (const level of Object.keys(counter)) if (Number(level) > head.level) delete counter[level];
            return own.pattern.replace(/\^(\d+)/g, (_, digits) => {
                const level = Number(digits);
                return hangulNumberText(counter[level] ?? levels.get(level)?.start ?? 1, levels.get(level)?.format);
            }).trim();
        },
        measure(p, runs, isBody) {
            const length = runsToText(runs).trim().length;
            // 표 안은 줄 간격을 좁혀 쓰는 문서가 많아 본문 문단에서만 센다.
            if (length && isBody) count(spacingUse, spacings.get(p.getAttribute('paraPrIDRef')), length);
            for (const run of runs) {
                if (run.sizePt) count(sizeUse, run.sizePt, run.text.trim().length);
                if (run.typeface != null) count(faceUse, typefaces[run.typeface].fonts[0], run.text.trim().length);
            }
        },
        typography: () => ({
            ...(most(sizeUse) ? { baseFontSizePt: most(sizeUse) } : {}),
            ...(most(faceUse) ? { baseFontName: most(faceUse) } : {}),
            ...(most(spacingUse) ? { lineSpacingPercent: most(spacingUse) } : {}),
        }),
    };
}

/** XML 파서 — 호스트마다 다르므로 주입받거나 전역에서 찾는다. */
function getParser(explicit) {
    if (explicit) return explicit;
    if (typeof globalThis !== 'undefined' && globalThis.DOMParser) {
        const DP = globalThis.DOMParser;
        return (xml) => new DP().parseFromString(xml, 'application/xml');
    }
    return null;
}

function localName(node) {
    return (node && (node.localName || node.nodeName || '')).replace(/^.*:/, '');
}

function childElements(node, name = null) {
    const out = [];
    for (const c of Array.from(node?.childNodes || [])) {
        if (c.nodeType !== 1) continue;
        if (name && localName(c) !== name) continue;
        out.push(c);
    }
    return out;
}

function descendants(node, name) {
    const out = [];
    (function walk(n) {
        for (const c of Array.from(n?.childNodes || [])) {
            if (c.nodeType !== 1) continue;
            if (localName(c) === name) out.push(c);
            walk(c);
        }
    })(node);
    return out;
}

/** 직계 자손 중 특정 이름 — 중첩 표가 외부 표로 새는 것을 막는다. */
function nearestAncestor(node, name) {
    let p = node?.parentNode;
    while (p && p.nodeType === 1) {
        if (localName(p) === name) return p;
        p = p.parentNode;
    }
    return null;
}

// ─────────────────────────────────────────────────────────────────────────
// [run 복원]
// ─────────────────────────────────────────────────────────────────────────

/** OWPML이 글꼴을 따로 두는 글자 종류 */
const FONT_LANGS = ['hangul', 'latin', 'hanja', 'japanese', 'other', 'symbol', 'user'];

/**
 * charPr 정의를 읽어 id → 서식으로 만든다.
 * 서식은 header.xml에만 있으므로 section만 보고는 굵게/색을 알 수 없다.
 */
function readCharProperties(headerDoc, own = false, source = null) {
    const map = new Map();
    if (!headerDoc) return map;
    for (const cp of descendants(headerDoc, 'charPr')) {
        const id = cp.getAttribute('id');
        if (id == null) continue;
        const color = (cp.getAttribute('textColor') || '').toUpperCase();
        // 우리 파일의 문장 안 코드. v4.22.5까지는 코드 상자와 같은 6번(흰 글자)이었다.
        if (own && (id === '6' || (id === '13' && cp.getAttribute('shadeColor') === '#EEF1F4'))) {
            map.set(id, { code: true });
            continue;
        }
        map.set(String(id), {
            bold: childElements(cp, 'bold').length > 0,
            italic: childElements(cp, 'italic').length > 0,
            // 한글은 쓰지 않는 밑줄·취소선도 NONE으로 적어 둔다. 취소선은 3D로 적는 판도 있다.
            underline: childElements(cp, 'underline').some(el => el.getAttribute('type') !== 'NONE'),
            strike: childElements(cp, 'strikeout').some(el => !['NONE', '3D'].includes(el.getAttribute('shape'))),
            script: childElements(cp, 'supscript').length ? 'super' : childElements(cp, 'subscript').length ? 'sub' : null,
            color: color && color !== '#000000' ? color : null,
            heightHwp: Number(cp.getAttribute('height')) || null,
            ...(source ? {
                typeface: source.typeface(cp),
                sizePt: (Number(cp.getAttribute('height')) || 0) / 100 || null,
                highlight: /^#(?!FFFFFF)[0-9A-F]{6}$/i.test(cp.getAttribute('shadeColor') || '') ? cp.getAttribute('shadeColor').toUpperCase() : null,
            } : {}),
            // 굵게를 별도 Bold 폰트 face로 표현하는 경로도 있다(getBoldFontName).
            fontFace: childElements(cp, 'fontRef')[0]?.getAttribute('hangul') ?? null,
        });
    }
    return map;
}

/** 각주·머리말·꼬리말 안의 문단들을 평문으로 읽는다. */
function readNoteText(noteEl) {
    return childElements(childElements(noteEl, 'subList')[0], 'p')
        .map(p => childElements(p, 'run').flatMap(run => childElements(run, 't')).map(readTextNode).join(''))
        .join('\n').trim();
}

/** 우리가 첫 쪽 전용 머리말·꼬리말 자리에 놓은 글상자인가. 렌더러가 설명 글을 적어 둔다. */
const FIRST_PAGE_BOXES = { '첫 쪽 머리말': 'header', '첫 쪽 꼬리말': 'footer' };
const firstPageBox = drawText => FIRST_PAGE_BOXES[(childElements(drawText.parentNode, 'shapeComment')[0]?.textContent || '').trim()];

/** 머리말·꼬리말 안의 글. 홀·짝이나 첫 쪽 전용이면 쪽 번호도 읽고, 번호와 장식(- 1 -)만 있는 문단은 글에서 뺀다. */
function readArea(el, alignOf) {
    const pageNumbers = p => descendants(p, 'autoNum').filter(num => num.getAttribute('numType') === 'PAGE');
    // '- 1 -' 꼴로 적은 번호만 쪽 번호로 읽는다. 다른 꼴은 글을 그대로 둔다.
    const decorated = p => /-\s*-/.test(childElements(p, 'run').flatMap(run => childElements(run, 't')).map(readTextNode).join(''));
    if (el.getAttribute('applyPageType') === 'BOTH' && !descendants(el, 'p').some(p => pageNumbers(p).length && decorated(p))) return { text: readNoteText(el), number: 'none' };
    const lines = [];
    let number = 'none';
    for (const p of childElements(childElements(el, 'subList')[0], 'p')) {
        const [num] = pageNumbers(p);
        const numbered = !!num;
        let line = childElements(p, 'run').flatMap(run => childElements(run, 't')).map(readTextNode).join('');
        if (numbered) {
            // 탭으로 나눈 글이면 번호 앞의 탭 수가 자리다.
            const before = childElements(p, 'run').slice(0, childElements(p, 'run').findIndex(run => descendants(run, 'autoNum').includes(num)) + 1);
            const tabs = before.reduce((sum, run) => sum + descendants(run, 'tab').length, 0);
            number = alignOf(p) || ['left', 'center', 'right'][Math.min(tabs, 2)];
            line = line.replace(/ ?- {1,2}-/, '');
        }
        if (!numbered || /[^\s\d/|·•\-–—]/.test(line)) lines.push(line);
    }
    return { text: lines.join('\n').trim(), number };
}

/** 수식. 우리가 만든 문서는 설명에 LaTeX 원문이 있고, 다른 문서는 한글 수식 스크립트만 있다. */
function readEquation(eqEl) {
    const equation = (childElements(eqEl, 'script')[0]?.textContent || '').trim();
    if (!equation) return null;
    const latex = /^수식: ([\s\S]+)$/.exec((childElements(eqEl, 'shapeComment')[0]?.textContent || '').trim());
    return { text: latex ? latex[1] : equation, equation };
}

/** 문단 안의 run들을 {text, bold, ...} 배열로 되돌린다. 하이퍼링크 구간도 복원한다. */
function readRuns(paraEl, charMap, boldFaceIds, source = null) {
    const runs = [];
    let activeHref = null;
    // 하이퍼링크 필드는 fieldBegin ... fieldEnd로 감싸인다. 나온 순서대로 켜고 끈다.
    const readField = el => {
        const name = localName(el);
        if (name === 'fieldBegin' && (el.getAttribute('type') || '').toUpperCase() === 'HYPERLINK') activeHref = readHyperlinkTarget(el);
        else if (name === 'fieldEnd') activeHref = null;
    };

    for (const child of childElements(paraEl)) {
        const name = localName(child);

        if (name === 'ctrl') {
            childElements(child).forEach(readField);
            continue;
        }

        if (name !== 'run') continue;

        const charId = String(child.getAttribute('charPrIDRef') ?? '0');
        const fmt = charMap.get(charId) || {};
        let text = '';
        const flushText = () => {
            if (!text) return;
            const run = { text };
            if (fmt.bold || (fmt.fontFace && boldFaceIds.has(String(fmt.fontFace)))) run.bold = true;
            if (fmt.italic) run.italic = true;
            if (fmt.underline) run.underline = true;
            if (fmt.strike) run.strike = true;
            if (fmt.script) run.script = fmt.script;
            // 바탕색이 없는 곳의 흰 글자는 옮기면 보이지 않는다(바탕은 글상자·문단 배경에 있었다).
            if (fmt.color && !(source && !source.filled && !fmt.highlight && fmt.color === '#FFFFFF')) run.color = fmt.color;
            if (fmt.code) run.code = true;
            if (fmt.sizePt) run.sizePt = fmt.sizePt;
            if (fmt.typeface != null) run.typeface = fmt.typeface;
            if (fmt.highlight) run.highlight = fmt.highlight;
            if (activeHref) run.href = activeHref;
            runs.push(run);
            text = '';
        };
        // 한 run 안에 글자와 각주가 섞일 수 있으므로 순서대로 읽는다.
        for (const part of childElements(child)) {
            if (localName(part) === 't') text += readTextNode(part);
            else if (localName(part) === 'equation') {
                flushText();
                const run = readEquation(part);
                if (run) runs.push(run);
            }
            else if (localName(part) === 'ctrl') {
                for (const el of childElements(part)) {
                    const kind = localName(el);
                    if (kind === 'footNote' || kind === 'endNote') {
                        flushText();
                        runs.push({ text: '', footnote: readNoteText(el) });
                    } else if (kind === 'fieldBegin' || kind === 'fieldEnd') {
                        flushText();
                        readField(el);
                    } else if (source && kind === 'autoNum' && el.getAttribute('numType') !== 'PAGE') {
                        text += el.getAttribute('num') || '';      // 표·그림 캡션의 번호
                    }
                }
            }
        }
        flushText();
    }

    return runs;
}

/**
 * hp:parameters에서 URL을 꺼낸다.
 *
 * Path에는 원본 URL이 그대로, Command에는 `\` 이스케이프와 `;1;0;1;` 꼬리가
 * 붙은 형태가 들어간다(js/hwpx.js hyperlinkCommand). **Path를 먼저 본다** —
 * XML 순서상 Command가 앞에 있어 단순 순회로 집으면 `https\://...`를 얻는다.
 */
function readHyperlinkTarget(fieldBeginEl) {
    const params = descendants(fieldBeginEl, 'stringParam');

    for (const p of params) {
        if ((p.getAttribute('name') || '').toLowerCase() !== 'path') continue;
        const v = (p.textContent || '').trim();
        if (v) return v;
    }

    // Path가 없을 때만 Command에서 되살린다(이스케이프와 꼬리를 벗긴다).
    for (const p of params) {
        if ((p.getAttribute('name') || '').toLowerCase() !== 'command') continue;
        const v = (p.textContent || '').trim();
        if (v) return v.split(';')[0].replace(/\\([\\:?])/g, '$1').trim() || null;
    }

    // 일부 경로는 파라미터를 단순 텍스트로 둔다.
    const m = /(https?:\/\/[^\s;]+|mailto:[^\s;]+)/i.exec((fieldBeginEl.textContent || '').trim());
    return m ? m[1] : null;
}

/**
 * `hp:t`의 내용을 순서대로 읽는다.
 *
 * 수동 줄바꿈과 탭은 `hp:t`의 **자식**으로 들어간다 — `hp:run`의 형제가 아니다.
 *
 *   <hp:t>첫 줄<hp:lineBreak/><hp:lineBreak/>둘째 줄</hp:t>
 *
 * 따라서 `textContent`만 읽으면 "첫 줄둘째 줄"이 되어 줄바꿈이 소리 없이
 * 사라지고, `hp:run`에서 lineBreak를 찾으면 하나도 발견하지 못한다
 * (실제로 그렇게 틀렸고 왕복 게이트가 잡아냈다).
 * 자식 노드를 순서대로 훑어 위치까지 보존한다.
 */
function readTextNode(tEl) {
    let out = '';
    for (const n of Array.from(tEl?.childNodes || [])) {
        if (n.nodeType === 3 || n.nodeType === 4) {          // text / CDATA
            out += n.nodeValue ?? '';
        } else if (n.nodeType === 1) {
            const ln = localName(n);
            if (ln === 'lineBreak') out += '\n';
            else if (ln === 'tab') out += '\t';
            else if (ln === 'nbSpace' || ln === 'fwSpace') out += ' ';     // 묶음 빈칸·고정폭 빈칸
            else out += n.textContent ?? '';
        }
    }
    return out;
}

/** 한글은 같은 서식의 글도 여러 run으로 쪼개 저장한다. 이어 붙여야 강조 표시가 끊기지 않는다. */
function joinSameRuns(runs) {
    const format = ({ text: _text, ...rest }) => JSON.stringify(rest);
    const out = [];
    for (const run of runs) {
        const last = out[out.length - 1];
        if (last && !run.footnote && !run.equation && !last.footnote && !last.equation && format(last) === format(run)) last.text += run.text;
        else out.push({ ...run });
    }
    return out;
}

function runsToText(runs) {
    return runs.map(r => r.text).join('');
}

/**
 * 목록 마커를 runs에서 떼어낸다.
 * 렌더러가 마커를 앞선 별도 run으로 넣으므로 보통 첫 run 전체가 마커다.
 * 마커와 본문이 한 run에 섞인 경우에도 앞부분만 잘라낸다.
 */
function stripMarkerFromRuns(runs) {
    if (!runs.length) return runs;
    const first = runs[0];
    const stripped = first.text.replace(LIST_MARKER, '');
    if (stripped === first.text) return runs;          // 마커 없음
    if (!stripped) return runs.slice(1);               // 마커 전용 run
    return [{ ...first, text: stripped }, ...runs.slice(1)];
}

/**
 * 마커가 무엇을 뜻하는지 읽는다.
 *
 * 마커는 단순 장식이 아니라 정보다 — "1. "은 순서 목록, "▣/□"는 태스크와
 * 그 상태를 뜻한다. 떼어내기만 하고 버리면 HWPX를 Markdown으로 되돌릴 때
 * 순서 목록이 글머리 목록이 되고 체크박스가 사라진다.
 */
function readMarkerMeta(text) {
    const m = LIST_MARKER.exec(text || '');
    if (!m) return {};
    const marker = m[0];
    if (/^\d+[.)]/.test(marker)) {
        return { ordered: true, marker: parseInt(marker, 10) };
    }
    if (marker.startsWith('▣')) return { task: true, checked: true };
    if (marker.startsWith('□')) return { task: true, checked: false };
    return {};
}

// ─────────────────────────────────────────────────────────────────────────
// [블록 복원]
// ─────────────────────────────────────────────────────────────────────────

/** 칸을 runs로 돌려줄 만한 서식 */
const RUN_MARKS = ['bold', 'italic', 'underline', 'strike', 'script', 'code', 'color', 'href', 'footnote', 'equation'];

/**
 * 표를 되돌린다.
 *
 * 머리행 표시는 **행이 아니라 셀**(`hp:tc@header`)에 있다. 행에서 찾으면
 * 항상 머리행이 없다고 판정한다(실제로 처음에 그렇게 틀렸다).
 *
 * 코드 블록은 렌더러가 표로 표현한다(AGENTS.md 참조). 따라서 구조만으로는
 * 표와 구분되지 않는다. 셀 문단의 paraPr가 코드 전용 id(14)인지로 가른다.
 */
function readTable(tblEl, charMap, boldFaceIds, own = true, stats = {}, source = null) {
    const rows = [];
    const inMargin = childElements(tblEl, 'inMargin')[0];
    let codeParaCount = 0;
    let totalParaCount = 0;

    for (const tr of descendants(tblEl, 'tr')) {
        // 중첩 표의 행이 외부 표로 새지 않게 가장 가까운 tbl 조상을 확인한다.
        if (nearestAncestor(tr, 'tbl') !== tblEl) continue;
        const cells = [];
        const boxes = [];
        let rowIsHeader = false;
        const tcs = descendants(tr, 'tc').filter(tc => nearestAncestor(tc, 'tr') === tr);

        for (const tc of tcs) {
            if (tc.getAttribute('header') === '1') rowIsHeader = true;

            const span = childElements(tc, 'cellSpan')[0];
            const colSpan = Number(span?.getAttribute('colSpan')) || 1;
            const rowSpan = Number(span?.getAttribute('rowSpan')) || 1;

            const paras = [];
            const cellRuns = [];
            const cellBlocks = [];
            const fill = source?.fill(tc.getAttribute('borderFillIDRef'));
            if (fill) source.filled++;
            for (const sub of childElements(tc, 'subList')) {
                for (const p of childElements(sub, 'p')) {
                    totalParaCount++;
                    if (own && Number(p.getAttribute('paraPrIDRef')) === 14) codeParaCount++;
                    const runs = source ? readSourceRuns(p, charMap, boldFaceIds, source) : readRuns(p, charMap, boldFaceIds);
                    if (cellRuns.length) cellRuns.push({ text: '\n' });
                    cellRuns.push(...runs);
                    paras.push(runsToText(runs));
                    if (source) {
                        const objects = readObjects(p, tblEl, charMap, boldFaceIds, own, stats, source);
                        const align = source.align(p);
                        if (runsToText(runs).trim() || runs.some(run => run.footnote)) cellBlocks.push({ type: 'para', text: runsToText(runs), runs, ...(align ? { align } : {}), ...source.shape(p) });
                        else if (!objects.length) cellBlocks.push(source.blank(p, charMap));
                        cellBlocks.push(...objects);
                        paras.push(...objects.flatMap(blockTexts));
                        continue;
                    }
                    // 표 안의 표와 그림은 IR 칸에 담을 자리가 없다. 글은 풀어 쓰고 개수를 알린다.
                    for (const inner of descendants(p, 'tbl').filter(t => nearestAncestor(t, 'tbl') === tblEl)) {
                        const nested = readTable(inner, charMap, boldFaceIds, own, stats);
                        stats.nestedTables = (stats.nestedTables || 0) + 1;
                        if (nested.type === 'code') { paras.push(nested.text); continue; }
                        for (const row of [nested.header || [], ...nested.rows]) if (row.length) paras.push(row.map(c => c.text).join('\t'));
                    }
                    stats.cellImages = (stats.cellImages || 0) + descendants(p, 'pic').filter(pic => nearestAncestor(pic, 'tbl') === tblEl).length;
                }
            }
            const cell = { text: paras.join('\n').trim() };
            // 머리행의 굵게는 렌더러가 붙인 것이다. 표 안의 표를 풀어 쓴 칸은 text가 더 온전하다.
            const plain = tc.getAttribute('header') === '1' ? cellRuns.map(run => ({ ...run, bold: false })) : cellRuns;
            if (runsToText(plain).trim() === cell.text && plain.some(run => RUN_MARKS.some(mark => run[mark]))) cell.runs = plain;
            if (colSpan > 1) cell.colSpan = colSpan;
            if (rowSpan > 1) cell.rowSpan = rowSpan;
            if (source) {
                if (fill) { cell.bg = fill; source.filled--; }
                cell.blocks = cellBlocks;
                const borders = source.borders(tc.getAttribute('borderFillIDRef'));
                if (borders) cell.borders = borders;
                const vertAlign = childElements(tc, 'subList')[0]?.getAttribute('vertAlign');
                if (vertAlign && vertAlign !== 'CENTER') cell.vertAlign = vertAlign.toLowerCase();
                if (tc.getAttribute('hasMargin') === '1') cell.marginsHwp = readMargins(childElements(tc, 'cellMargin')[0]);
                const size = childElements(tc, 'cellSz')[0];
                boxes.push({
                    col: Number(childElements(tc, 'cellAddr')[0]?.getAttribute('colAddr')) || 0, colSpan, rowSpan,
                    width: Number(size?.getAttribute('width')) || 0, height: Number(size?.getAttribute('height')) || 0,
                });
            }
            cells.push(cell);
        }
        if (cells.length) rows.push({ cells, boxes, header: rowIsHeader });
        // 모든 칸이 위 행에서 내려온 병합이면 남길 칸이 없다. 행을 빼는 만큼 병합도 줄여야 격자가 맞는다.
        else rows.forEach((row, index) => row.cells.forEach(cell => { if (index + (cell.rowSpan || 1) > rows.length) cell.rowSpan--; }));
    }

    // 셀 문단이 전부 코드 문단이면 코드 블록이다(단일 셀 표로 렌더된다).
    if (totalParaCount > 0 && codeParaCount === totalParaCount) {
        const text = rows.map(r => r.cells.map(c => c.text).join('\t')).join('\n');
        return { type: 'code', text };
    }

    const layout = source ? readTableLayout(tblEl, rows, readMargins(inMargin)) : {};
    const headerRow = rows.length && rows[0].header ? rows.shift() : null;
    return {
        type: 'table',
        ...layout,
        ...(headerRow ? { header: headerRow.cells } : {}),
        rows: rows.map(r => r.cells),
    };
}

function readMargins(el) {
    return el ? Object.fromEntries(['left', 'right', 'top', 'bottom'].map(side => [side, Number(el.getAttribute(side)) || 0])) : undefined;
}

/** 표의 폭·열 너비·행 높이·제목 줄 반복. 열 너비는 병합하지 않은 칸에서 먼저 읽고 나머지를 나눠 채운다. */
function readTableLayout(tblEl, rows, cellMarginsHwp) {
    const boxes = rows.flatMap(row => row.boxes);
    const nCols = Math.max(Number(tblEl.getAttribute('colCnt')) || 0, ...boxes.map(box => box.col + box.colSpan));
    const widths = new Array(nCols).fill(0);
    for (const box of [...boxes].sort((a, b) => a.colSpan - b.colSpan)) {
        const slots = widths.map((_, col) => col).slice(box.col, box.col + box.colSpan);
        const empty = slots.filter(col => !widths[col]);
        const rest = box.width - slots.reduce((sum, col) => sum + widths[col], 0);
        if (rest > 0) for (const col of empty) widths[col] = Math.round(rest / empty.length);
    }
    const repeatHeader = tblEl.getAttribute('repeatHeader') === '1';
    return {
        ...(widths.every(width => width > 0) ? { columnWidthsHwp: widths, widthHwp: widths.reduce((sum, width) => sum + width, 0) } : {}),
        rowMeta: rows.map((row, index) => ({
            heightHwp: Math.max(0, ...row.boxes.filter(box => box.rowSpan === 1).map(box => box.height)),
            ...(index === 0 && repeatHeader ? { repeatHeader: true } : {}),
        })),
        ...(cellMarginsHwp ? { cellMarginsHwp } : {}),
    };
}

/** 원본 보존 읽기의 문단 글. 한글이 그려 주던 번호·글머리표는 `marker`에 따로 담는다. */
function readSourceRuns(p, charMap, boldFaceIds, source, markerApart = false) {
    const runs = joinSameRuns(readRuns(p, charMap, boldFaceIds, source));
    source.measure(p, runs, markerApart);
    const marker = source.own ? '' : source.marker(p);
    if (markerApart) return { runs, marker };
    return marker && runsToText(runs).trim() ? [{ ...runs[0], text: `${marker} `, script: undefined, footnote: undefined, equation: undefined }, ...runs] : runs;
}

/** 블록에 든 글을 줄 단위로 편다. 칸의 `text`는 미리보기와 비교에 쓴다. */
function blockTexts(block) {
    if (block.type !== 'table') return block.text ? [block.text] : [];
    return [block.header || [], ...block.rows].filter(row => row.length).map(row => row.map(cell => cell.text).join('\t'));
}

/** 문단에 붙은 표·그림·글상자를 문서 순서대로 블록으로 만든다. scope는 바깥 표(없으면 null). */
/**
 * 왼쪽에 놓인 개체가 문단 왼쪽 끝에서 얼마나 떨어져 있는지. 앞에 글이 있으면 자리를 알 수 없어 0이다.
 * 글자처럼 놓은 표는 문단 여백·앞 빈칸·바깥 여백만큼 밀리고, 떠 있는 표는 적힌 거리만큼 밀린다.
 */
function objectOffset(el, p, inline, charMap, source) {
    const outer = Number(childElements(el, 'outMargin')[0]?.getAttribute('left')) || 0;
    if (!inline) return outer + Math.max(0, Number(childElements(el, 'pos')[0]?.getAttribute('horzOffset')) || 0);
    let spaces = 0;
    for (const run of childElements(p, 'run')) {
        const format = charMap.get(run.getAttribute('charPrIDRef'));
        const face = source.typefaces[format?.typeface];
        const width = (format?.sizePt || 10) * ((face?.ratio[0] ?? 100) / 2 + (face?.spacing[0] ?? 0));   // 빈칸은 반 글자
        for (const node of childElements(run)) {
            if (node === el) {
                const { leftHwp = 0, intentHwp = 0 } = source.shape(p).paraShape || {};
                return Math.max(0, Math.round(outer + leftHwp + Math.max(0, intentHwp) + spaces));
            }
            if (localName(node) !== 't') continue;
            const text = readTextNode(node);
            if (text.trim() || /[\n\t]/.test(text)) return 0;
            spaces += text.length * width;
        }
    }
    return 0;
}

/** hp:chart → {el, blocks}. 읽을 수 없는 차트는 null. keepTable이면 값 표도 함께 만든다. */
function readChart(el, charts, withTable) {
    const part = charts.get((el.getAttribute('chartIDRef') || '').replace(/^\//, ''));
    if (!part) return null;
    const sz = childElements(el, 'sz')[0];
    const block = chartBlock(part.xml, { widthHwp: Number(sz?.getAttribute('width')), heightHwp: Number(sz?.getAttribute('height')) });
    if (!block) return null;
    return withTable ? chartToBlocks(part.doc, block) : [block];
}

/** 옮기지 못하는 개체 수. 한글은 차트마다 옛 버전용 OLE 사본을 hp:switch에 함께 둔다. 둘을 하나로 센다. */
function countLostObjects(p, charts, names) {
    return names.flatMap(name => descendants(p, name)).filter(el => {
        const branch = nearestAncestor(el, 'switch');
        if (localName(el) !== 'chart' && branch && descendants(branch, 'chart').length) return false;
        return localName(el) !== 'chart' || !readChart(el, charts, false);
    }).length;
}

function readObjects(p, scope, charMap, boldFaceIds, own, stats, source) {
    const out = [];
    const kinds = ['tbl', 'pic', 'drawText', 'textart', 'chart'];
    const found = [];
    (function walk(node) {
        for (const child of childElements(node)) {
            const name = localName(child);
            if (name === 'drawText' && firstPageBox(child)) continue;
            if (kinds.includes(name)) found.push(child);
            // 표·글상자 안의 것은 그 안을 읽을 때, 머리말·각주 안의 것은 그쪽에서 다룬다.
            else if (!['header', 'footer', 'footNote', 'endNote', 'caption'].includes(name)) walk(child);
        }
    })(p);
    const paraAlign = source.align(p) || 'left';
    for (const el of found) {
        const name = localName(el);
        if (name === 'textart') {
            // 글맵시는 모양을 버리고 글만 옮긴다.
            const text = (el.getAttribute('text') || '').trim();
            stats.textBoxes = (stats.textBoxes || 0) + 1;
            if (text) out.push({ type: 'para', text, runs: [{ text }], align: paraAlign, ...source.shape(p) });
            continue;
        }
        if (name === 'chart') {
            const charts = readChart(el, source.charts, false) || [];
            for (const block of charts) block.align = paraAlign;
            out.push(...charts);
            continue;
        }
        if (name === 'drawText') {
            stats.textBoxes = (stats.textBoxes || 0) + 1;
            for (const inner of childElements(childElements(el, 'subList')[0], 'p')) {
                const runs = readSourceRuns(inner, charMap, boldFaceIds, source);
                const align = source.align(inner);
                if (runsToText(runs).trim()) out.push({ type: 'para', text: runsToText(runs), runs, ...(align ? { align } : {}), ...source.shape(inner) });
                out.push(...readObjects(inner, scope, charMap, boldFaceIds, own, stats, source));
            }
            continue;
        }
        const pos = childElements(el, 'pos')[0];
        const align = pos?.getAttribute('treatAsChar') === '1' ? paraAlign
            : { LEFT: 'left', CENTER: 'center', RIGHT: 'right' }[pos?.getAttribute('horzAlign')] || 'left';
        const block = name === 'tbl' ? readTable(el, charMap, boldFaceIds, own, stats, source) : readImage(el);
        const caption = childElements(el, 'caption')[0];
        const captions = [];
        for (const line of childElements(childElements(caption, 'subList')[0], 'p')) {
            const runs = readSourceRuns(line, charMap, boldFaceIds, source);
            const lineAlign = source.align(line);
            if (runsToText(runs).trim()) captions.push({ type: 'para', text: runsToText(runs), runs, ...(lineAlign ? { align: lineAlign } : {}), ...source.shape(line) });
        }
        if (caption?.getAttribute('side') === 'TOP') out.push(...captions);
        if (block) {
            if (block.type !== 'code') block.align = align;
            const offsetHwp = block.type === 'table' && align === 'left' ? objectOffset(el, p, pos?.getAttribute('treatAsChar') === '1', charMap, source) : 0;
            if (offsetHwp) block.offsetHwp = offsetHwp;
            // 표가 쪽을 넘으면 쪽마다 아래 여백만큼 자리가 준다. 원본 값을 써야 쪽 나눔이 맞는다.
            const outer = block.type === 'table' && !own && childElements(el, 'outMargin')[0];
            if (outer) block.outMarginHwp = { top: Number(outer.getAttribute('top')) || 0, bottom: Number(outer.getAttribute('bottom')) || 0 };
            if (block.type === 'image') { source.images.push(block); stats.images = (stats.images || 0) + 1; }
            out.push(block);
        }
        if (caption?.getAttribute('side') !== 'TOP') out.push(...captions);
    }
    return out;
}

function readImage(picEl) {
    const img = descendants(picEl, 'img')[0];
    if (!img) return null;
    const sz = descendants(picEl, 'sz')[0] || descendants(picEl, 'curSz')[0];
    return {
        type: 'image',
        binName: img.getAttribute('binaryItemIDRef') || null,
        widthHwp: Number(sz?.getAttribute('width')) || null,
        heightHwp: Number(sz?.getAttribute('height')) || null,
        // 한글이 자동으로 넣는 설명(파일 이름·크기)은 그림 설명이 아니다.
        alt: (childElements(picEl, 'shapeComment')[0]?.textContent || '').trim().replace(/^그림입니다\.[\s\S]*$/, ''),
    };
}

// ─────────────────────────────────────────────────────────────────────────
// [진입점]
// ─────────────────────────────────────────────────────────────────────────

/**
 * HWPX 바이트를 공통 IR로 되돌린다.
 *
 * @param {Blob|ArrayBuffer|Uint8Array} input
 * @param {{parseXml?:(xml:string)=>any, embedAssets?:boolean}} [options]
 *   embedAssets=true면 다시 변환할 때 쓸 IR을 만든다. 그림 데이터, 칸 바탕색·열 너비, 표 안의 표·그림,
 *   글자 크기, 자동 번호 글자까지 담는다.
 * @returns {Promise<{ir:object, stats:object, notices:{code:string,count:number,message:string}[]}>}
 */
export async function hwpxToIr(input, options = {}) {
    const parseXml = getParser(options.parseXml);
    if (!parseXml) {
        throw new Error('XML 파서를 찾지 못했습니다. options.parseXml을 주입하세요.');
    }

    const zip = await requireZip().loadAsync(await toZipInput(input));
    const sectionNames = Object.keys(zip.files).filter(name => /^Contents\/section\d+\.xml$/.test(name))
        .sort((x, y) => parseInt(x.replace(/\D/g, ''), 10) - parseInt(y.replace(/\D/g, ''), 10));
    if (!sectionNames.length) throw new Error('Contents/section0.xml이 없습니다.');

    const sectionDocs = [];
    for (const name of sectionNames) sectionDocs.push(parseXml(await readZipText(zip, name)));
    const headerXml = await readZipText(zip, 'Contents/header.xml');
    const headerDoc = headerXml ? parseXml(headerXml) : null;
    const own = isOwnVersion(await readZipText(zip, 'version.xml'));
    const roles = own ? readOwnParaRoles(headerDoc) : readParaRoles(headerDoc);

    const source = options.embedAssets ? Object.assign(createSourceReader(headerDoc), { own, filled: 0 }) : null;
    const charts = new Map();
    for (const name of Object.keys(zip.files).filter(file => /^Chart\/[^/]+\.xml$/.test(file))) {
        const xml = await readZipText(zip, name);
        try { charts.set(name, { xml, doc: parseXml(xml) }); } catch { /* 읽지 못한 차트는 빠진 개체로 센다 */ }
    }
    if (source) source.charts = charts;
    const charMap = readCharProperties(headerDoc, own, source);

    // 굵게를 별도 Bold 폰트 face로 표현하는 경로 — face id 1이 그 자리다.
    const boldFaceIds = new Set(own ? ['1'] : []);

    // 제목은 문서 정보(content.hpf)에 있다. 미리보기 텍스트에는 본문도 들어가므로 첫 줄만 쓴다.
    const packageXml = await readZipText(zip, 'Contents/content.hpf');
    const packageDoc = packageXml ? parseXml(packageXml) : null;
    const previewText = await readZipText(zip, 'Preview/PrvText.txt');
    const title = (packageDoc && descendants(packageDoc, 'title')[0]?.textContent.trim())
        || previewText.trim().split(/\r?\n/)[0];

    const paragraphs = sectionDocs.flatMap(doc => childElements(descendants(doc, 'sec')[0] || doc.documentElement, 'p'));
    const alignOf = source ? source.align : p => roles[Number(p.getAttribute('paraPrIDRef') ?? 0)]?.align || null;
    const layout = readSectionLayout(sectionDocs, paragraphs, !!source, own, alignOf);
    const blocks = [];
    const stats = { paragraphs: 0, tables: 0, images: 0, links: 0, lineBreaks: 0 };

    const pendingBreaks = [];
    const openItems = [];
    let textBoxes = 0, objects = 0;
    for (const p of paragraphs) {
        stats.paragraphs++;
        if (layout.has(p)) blocks.push(layout.get(p));
        const blockStart = blocks.length;
        const breakBefore = p.getAttribute('pageBreak') === '1' ? 'page' : p.getAttribute('columnBreak') === '1' ? 'column' : null;
        // 이 문단에서 나온 첫 블록이 정해진 뒤에 붙인다.
        if (breakBefore) pendingBreaks.push([blockStart, breakBefore]);
        const paraId = Number(p.getAttribute('paraPrIDRef') ?? 0);
        let role = roles[paraId] || { kind: 'para' };

        // 표는 문단 안의 ctrl로 들어간다.
        // 한글 문서는 한 문단에 글과 표·그림이 함께 있을 수 있어 글을 먼저 읽는다.
        const outside = el => nearestAncestor(el, 'tbl') === null;
        const tbls = descendants(p, 'tbl').filter(outside);
        const pics = descendants(p, 'pic').filter(outside);
        const boxes = descendants(p, 'drawText').filter(el => outside(el) && !firstPageBox(el));
        const outline = source && descendants(p, 'secPr')[0]?.getAttribute('outlineShapeIDRef');
        if (outline) source.outlineRef = outline;
        const read = source ? readSourceRuns(p, charMap, boldFaceIds, source, true) : null;
        const runs = read ? read.runs : own ? readRuns(p, charMap, boldFaceIds) : joinSameRuns(readRuns(p, charMap, boldFaceIds));
        const text = runsToText(runs);
        const markerRun = own && runs.length > 1 ? runs[0].text : '';
        const numberRun = !LIST_MARKER.test(markerRun) && NUMBER_RUN.test(markerRun);
        if (!source && role.kind === 'para' && role.left !== undefined && (numberRun || markerRun.length === LIST_MARKER.exec(markerRun)?.[0].length)) {
            role = { kind: 'list', level: listLevelByLeft(openItems, role.left, markerRun), ordered: numberRun || /^\d/.test(markerRun) };
        } else {
            openItems.length = 0;
        }
        const pushObjects = () => {
            if (source) {
                const found = readObjects(p, null, charMap, boldFaceIds, own, stats, source);
                stats.tables += found.filter(block => block.type === 'table').length;
                blocks.push(...found);
                objects += countLostObjects(p, charts, ['ole', 'chart', 'video']);
                return;
            }
            for (const t of tbls) {
                blocks.push(readTable(t, charMap, boldFaceIds, own, stats));
                stats.tables++;
            }
            for (const pic of pics) {
                const img = readImage(pic);
                if (img) { blocks.push(img); stats.images++; }
            }
            for (const box of boxes) {
                textBoxes++;
                for (const inner of descendants(box, 'p').filter(outside)) {
                    const innerRuns = readRuns(inner, charMap, boldFaceIds);
                    if (runsToText(innerRuns).trim()) blocks.push({ type: 'para', text: runsToText(innerRuns), runs: innerRuns });
                }
            }
            // 이 앱이 만든 문서에는 차트 아래에 값 표가 이미 있다.
            for (const el of descendants(p, 'chart').filter(outside)) blocks.push(...(readChart(el, charts, !own) || []));
            objects += countLostObjects(p, charts, ['ole', 'chart', 'video', 'textart']);
        };
        const hasObjects = tbls.length || pics.length || boxes.length || descendants(p, 'chart').some(outside)
            || (source && ['textart', 'ole', 'chart', 'video'].some(name => descendants(p, name).length));
        if (hasObjects && !text.trim()) { pushObjects(); continue; }
        stats.links += runs.filter(r => r.href).length;
        stats.lineBreaks += (text.match(/\n/g) || []).length;

        const shape = source ? source.shape(p, read.marker) : {};
        if (!text.trim() && !runs.some(r => r.footnote)) {
            blocks.push(source ? source.blank(p, charMap) : { type: 'blank' });
            continue;
        }

        if (read?.marker && role.kind !== 'list') {
            const prefix = `${read.marker} `;
            blocks.push({ type: role.kind === 'heading' ? 'heading' : 'para', ...(role.kind === 'heading' ? { level: role.level, keepRunFormat: true } : {}), ...shape,
                text: prefix + text, runs: [{ ...runs[0], text: prefix, script: undefined, footnote: undefined, equation: undefined }, ...runs] });
            if (hasObjects) pushObjects();
            continue;
        }

        switch (role.kind) {
            case 'heading':
                blocks.push({ type: 'heading', level: role.level, text, runs, ...shape, ...(source ? { keepRunFormat: true } : {}) });
                break;
            case 'list': {
                // 마커는 렌더러가 **별도 run**으로 앞에 붙인다. text에서만 떼면
                // runs에는 그대로 남아, runs를 우선하는 소비자가 마커를 다시 본다.
                // 둘이 어긋나지 않도록 같은 규칙으로 함께 떼어낸다.
                blocks.push({
                    type: 'list-item',
                    level: role.level,
                    ...shape,
                    text: numberRun ? text.slice(markerRun.length) : own ? text.replace(LIST_MARKER, '') : text,
                    runs: numberRun ? runs.slice(1) : own ? stripMarkerFromRuns(runs) : runs,
                    ...(numberRun ? { ordered: true, marker: markerRun.trim() } : own ? { ...(role.ordered === false ? { ordered: false } : {}), ...readMarkerMeta(text) } : { ordered: role.ordered }),
                    ...(read?.marker ? (role.ordered ? { marker: read.marker } : { bullet: read.marker }) : {}),
                });
                break;
            }
            case 'code':
                blocks.push({ type: 'code-line', text });
                break;
            case 'quote':
                blocks.push({ type: 'quote', text, runs });
                break;
            case 'blank':
                blocks.push(source ? source.blank(p, charMap) : { type: 'blank' });
                break;
            default:
                blocks.push({ type: 'para', text, runs, ...(role.align ? { align: role.align } : {}), ...shape });
        }
        if (hasObjects) pushObjects();
    }

    for (const [index, kind] of pendingBreaks) if (blocks[index]) blocks[index].breakBefore = kind;

    // 렌더러는 문서 제목을 가운데 굵은 문단으로 찍는다. 되읽을 때는 제목으로 돌려놓는다.
    const first = blocks.find(block => block.type !== 'blank');
    if (own && first?.type === 'para' && first.align === 'center' && first.text.trim() === title && first.runs.every(run => run.bold)) {
        delete first.align;
        Object.assign(first, { type: 'heading', level: 1 });
    }

    // 머리말·꼬리말은 구역 문단 안의 컨트롤이다. 첫 번째 것만 문서 전체 값으로 쓴다.
    const furniture = {};
    for (const area of ['header', 'footer']) {
        const inFirst = descendants(sectionDocs[0], area);
        const all = inFirst.length || layout.size ? inFirst : sectionDocs.flatMap(doc => descendants(doc, area));
        const textOf = el => {
            const { text, number } = el ? readArea(el, alignOf) : { text: '', number: 'none' };
            return text || (el && source && number === 'none' ? readDeepText(el) : '');
        };
        const pageType = el => el.getAttribute('applyPageType');
        const el = all.find(item => pageType(item) !== 'EVEN');
        const text = textOf(el);
        if (text) furniture[area] = text;
        const even = all.find(item => pageType(item) === 'EVEN') || (el && pageType(el) === 'ODD' ? null : el);
        if (textOf(even) !== text) furniture.evenPage = { ...furniture.evenPage, [area]: textOf(even) };
    }
    if (layout.evenNumber) furniture.evenPage = { ...furniture.evenPage, pageNumber: layout.evenNumber };

    const typography = source?.typography();
    if (source) {
        await attachImageData(zip, packageDoc, source.images);
        dropSize(blocks, typography.baseFontSizePt);
    }

    return {
        ir: {
            title, doc_type: 'plain', ...furniture, ...layout.first, blocks,
            ...(source ? { typography, typefaces: source.typefaces } : {}),
        },
        stats,
        ownDocument: own,
        notices: [
            [source ? 0 : stats.nestedTables, 'NESTED_TABLE_FLATTENED', '표 안의 표는 글자로 풀어 읽었습니다.'],
            [source ? 0 : stats.cellImages, 'CELL_IMAGE_SKIPPED', '표 안의 그림은 읽지 않았습니다.'],
            [source ? stats.textBoxes : textBoxes, 'TEXT_BOX_MOVED', source ? '글상자·글맵시의 글은 본문 문단으로 옮겼습니다. 순서와 모양이 원본과 다를 수 있습니다.' : '글상자의 글은 본문 문단으로 옮겨 읽었습니다. 순서가 원본과 다를 수 있습니다.'],
            [objects, 'OBJECT_SKIPPED', source ? '동영상이나 옛 형식 차트 같은 개체는 옮기지 못했습니다. 원본에서 복사해 넣어 주세요.' : '동영상이나 옛 형식 차트 같은 개체는 읽지 않았습니다.'],
            [own || source ? 0 : 1, 'EXTERNAL_DOCUMENT', '한글에서 저장한 문서입니다. 자동 번호의 글자와 복잡한 개체는 빠질 수 있으니 원본과 대조하세요.'],
        ].filter(([count]) => count > 0).map(([count, code, message]) => ({ code, count, message })),
    };
}

/** 표로 만든 머리말·꼬리말의 글. 칸 사이는 빈칸으로 잇는다. */
function readDeepText(el) {
    return descendants(el, 'p').map(p => childElements(p, 'run').flatMap(run => childElements(run, 't')).map(readTextNode).join('').trim())
        .filter(Boolean).join('  ');
}

/** 그림 블록에 원본 바이트를 붙인다. 형식 검사는 부르는 쪽에서 한다. */
async function attachImageData(zip, packageDoc, images) {
    const hrefs = new Map((packageDoc ? descendants(packageDoc, 'item') : []).map(el => [el.getAttribute('id'), el.getAttribute('href')]));
    for (const block of images) {
        const href = hrefs.get(block.binName);
        const file = href && (zip.file(href) || zip.file(`Contents/${href}`));
        block.data = file ? await file.async('uint8array') : null;
    }
}

/** 본문 크기와 같은 글자 크기는 지운다. 남은 것만 렌더러가 따로 만든다. */
function dropSize(blocks, base) {
    for (const block of blocks) {
        if (block.sizePt === base) delete block.sizePt;
        for (const run of [...(block.runs || []), ...(block.items || []).flatMap(item => item.runs || [])]) if (run.sizePt === base) delete run.sizePt;
        for (const cell of block.type === 'table' ? [block.header || [], ...block.rows].flat() : []) dropSize([{ runs: cell.runs }, ...(cell.blocks || [])], base);
    }
}

/** 단 정의 → IR columns. 한 단이면 null. */
function readColumns(root, bodyWidth) {
    const el = descendants(root, 'colPr')[0];
    const count = Number(el?.getAttribute('colCount')) || 1;
    if (count < 2) return null;
    const sizes = childElements(el, 'colSz').map(size => ({
        width: Math.round(Number(size.getAttribute('width')) * bodyWidth / 32768),
        gap: Math.round(Number(size.getAttribute('gap')) * bodyWidth / 32768),
    }));
    return {
        count, gapHwp: Number(el.getAttribute('sameGap')) || 0,
        ...(sizes.length === count ? { sizes } : {}),
        ...(childElements(el, 'colLine').length ? { line: true } : {}),
        ...(el.getAttribute('type') === 'BALANCED_NEWSPAPER' ? { balanced: true } : {}),
    };
}

/**
 * 구역 첫 쪽에서 감춘 것과 그 자리에 놓은 글상자 → IR firstPage. 없으면 null.
 * 표지에는 '쪽 감추기'를 쓴 문서가 많다. 첫 쪽이 확실한 문단(첫 쪽 나눔 앞, 나눔이 없으면 첫 문단)의 것만 본다.
 */
function readFirstPage(secPr, paragraphs, alignOf) {
    const secondPage = paragraphs.findIndex((p, i) => i && p.getAttribute('pageBreak') === '1');
    const inFirst = paragraphs.slice(0, secondPage < 0 ? 1 : secondPage);
    const visibility = childElements(secPr, 'visibility')[0];
    const hidings = inFirst.flatMap(p => childElements(p, 'run')).flatMap(run => childElements(run, 'ctrl')).flatMap(ctrl => childElements(ctrl, 'pageHiding'));
    const first = {};
    for (const [key, name] of [['header', 'Header'], ['footer', 'Footer'], ['pageNumber', 'PageNum']]) {
        if (visibility?.getAttribute(`hideFirst${name}`) === '1' || hidings.some(el => el.getAttribute(`hide${name}`) === '1')) first[key] = key === 'pageNumber' ? 'none' : '';
    }
    for (const box of inFirst.flatMap(p => descendants(p, 'drawText'))) {
        const kind = firstPageBox(box);
        if (!kind) continue;
        const { text, number } = readArea(box, alignOf);
        first[kind] = text;
        if (number !== 'none') first.pageNumber = number;
    }
    return Object.keys(first).length ? first : null;
}

/**
 * 둘째 구역부터의 용지·단·머리말과 구역 안의 단 변경을 `section` 블록으로 만든다.
 * 구역이 하나이고 한 단이면 비어 있어, 보통 문서의 IR은 달라지지 않는다.
 * @returns {Map<object, object> & {first?:object}} 문단 → 그 앞에 넣을 블록
 */
function readSectionLayout(sectionDocs, paragraphs, always, own, alignOf) {
    const layout = new Map();
    const topLevel = new Set(paragraphs);
    // 한글은 뒤 구역에서 바꾸기 전까지 이어 쓴다. 머리말·꼬리말은 홀수 쪽과 짝수 쪽이 따로 이어진다.
    const empty = { text: '', number: 'none' };
    const state = { header: { odd: empty, even: empty }, footer: { odd: empty, even: empty }, pageNumber: '' };
    let bodyWidth = 0;
    const POSITIONS = { BOTTOM_CENTER: 'center', BOTTOM_RIGHT: 'right', ...(own ? { BOTTOM_LEFT: 'left' } : {}) };
    /** 지금 홀수·짝수 쪽에 나오는 것 → IR 값. 자동 번호는 홀·짝이 나뉜 꼬리말에서만 읽는다. */
    const furnitureNow = () => {
        const view = side => ({ header: state.header[side].text, footer: state.footer[side].text,
            pageNumber: state.pageNumber || [state.footer, state.header].map(area => area[side].number).find(number => number !== 'none') || '' });
        const [odd, even] = [view('odd'), view('even')];
        const evenPage = Object.fromEntries(Object.entries(even).filter(([key, value]) => value !== odd[key])
            .map(([key, value]) => [key, key === 'pageNumber' ? value || 'none' : value]));
        return { ...Object.fromEntries(Object.entries(odd).filter(([, value]) => value)), ...(Object.keys(evenPage).length ? { evenPage } : {}) };
    };
    for (const [index, doc] of sectionDocs.entries()) {
        const inSection = childElements(descendants(doc, 'sec')[0] || doc.documentElement, 'p');
        for (const p of inSection) {
            if (!topLevel.has(p)) continue;
            const ctrls = childElements(p, 'run').flatMap(run => childElements(run, 'ctrl'));
            const secPr = childElements(p, 'run').flatMap(run => childElements(run, 'secPr'))[0];
            const direct = name => ctrls.flatMap(ctrl => childElements(ctrl, name))[0];
            for (const ctrl of ctrls) for (const el of [...childElements(ctrl, 'header'), ...childElements(ctrl, 'footer')]) {
                const type = el.getAttribute('applyPageType');
                const area = readArea(el, alignOf);
                if (type !== 'EVEN') state[localName(el)].odd = area;
                if (type !== 'ODD') state[localName(el)].even = area;
            }
            if (direct('pageNum')) state.pageNumber = POSITIONS[direct('pageNum').getAttribute('pos')] || '';
            const furniture = furnitureNow();

            let pageSetup;
            if (secPr) {
                const page = descendants(secPr, 'pagePr')[0];
                const margin = page && childElements(page, 'margin')[0];
                if (page && margin) {
                    const marginsHwp = Object.fromEntries(['left', 'right', 'top', 'bottom', 'header', 'footer'].map(side => [side, Number(margin.getAttribute(side)) || 0]));
                    const landscape = page.getAttribute('landscape') === 'NARROWLY';
                    pageSetup = { widthHwp: Number(page.getAttribute('width')), heightHwp: Number(page.getAttribute('height')), orientation: landscape ? 'landscape' : 'portrait', marginsHwp };
                    bodyWidth = (landscape ? pageSetup.heightHwp : pageSetup.widthHwp) - marginsHwp.left - marginsHwp.right;
                }
            }
            const colPr = ctrls.find(ctrl => childElements(ctrl, 'colPr').length);
            const columns = colPr ? readColumns(colPr, bodyWidth) : null;
            const pageStart = secPr ? Number(descendants(secPr, 'startNum')[0]?.getAttribute('page')) || 0 : 0;
            const firstPage = secPr ? readFirstPage(secPr, inSection, alignOf) : null;
            const extra = { ...(columns ? { columns } : {}), ...(pageStart ? { pageStart } : {}), ...(firstPage ? { firstPage } : {}) };
            if (secPr && index === 0) {
                const { pageNumber, evenPage } = furniture;
                layout.first = { ...extra, ...(sectionDocs.length > 1 || always || evenPage || firstPage ? { pageSetup, ...(pageNumber ? { pageNumber } : {}) } : {}) };
                if (evenPage?.pageNumber) layout.evenNumber = evenPage.pageNumber;
            }
            // 쪽 번호를 첫 문단이 아닌 곳에 넣은 문서도 많다. 한글은 그 쪽부터 매긴다.
            else if (index === 0 && always && state.pageNumber && layout.first && !layout.first.pageNumber) layout.first.pageNumber = state.pageNumber;
            if (secPr && index === 0) continue;
            if (secPr) layout.set(p, { type: 'section', pageSetup, ...furniture, ...extra });
            else if (colPr) layout.set(p, { type: 'section', continuous: true, ...furniture, ...extra });
        }
    }
    return layout;
}

/**
 * 연속한 list-item / code-line을 원래 블록 모양(list, code)으로 다시 묶는다.
 * 왕복 비교에서 "구조"를 보려면 이 단계가 필요하다.
 */
export function coalesceBlocks(blocks) {
    const out = [];
    for (const b of blocks) {
        const last = out[out.length - 1];
        if (b.type === 'list-item') {
            const item = { text: b.text, level: b.level, runs: b.runs, ...(b.breakBefore ? { breakBefore: b.breakBefore } : {}) };
            if (b.task) { item.task = true; item.checked = !!b.checked; }
            if (b.marker != null) item.marker = b.marker;
            if (b.bullet) item.bullet = b.bullet;
            if (b.paraShape) item.paraShape = b.paraShape;
            item.ordered = !!b.ordered;

            // 맨 바깥 단계에서 순서 목록과 글머리 목록이 붙어 있으면 다른 목록이다.
            // 하위 단계는 종류가 달라도 같은 목록에 속한다. 나누면 뒤 항목의 번호가 1로 돌아간다.
            const sameKind = last && last.type === 'list' && (b.level > 0 || !!last.ordered === !!b.ordered);
            if (sameKind) {
                last.items.push(item);
            } else {
                out.push({ type: 'list', ...(b.ordered ? { ordered: true } : {}), items: [item] });
            }
            continue;
        }
        if (b.type === 'code-line') {
            if (last && last.type === 'code') {
                last.text += '\n' + b.text;
            } else {
                out.push({ type: 'code', text: b.text });
            }
            continue;
        }
        out.push(b);
    }
    return out;
}
