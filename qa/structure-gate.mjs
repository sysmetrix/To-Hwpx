/* ===================================================================
 * [qa/structure-gate.mjs] 한글이 알아보는 구조인가
 * ===================================================================
 * 실행: node qa/structure-gate.mjs
 *
 * 한글은 모르는 요소·네임스페이스를 **오류 없이 무시**한다. 그래서 문단 여백,
 * 각주, 머리말이 통째로 빠진 채 여러 버전이 나갔다. 이 게이트는 모든 기능을 쓴
 * 문서를 만들어 "부모>자식" 관계·속성·열거값이 실제 한글 문서에서 관찰된
 * 허용목록(qa/owpml-structure.json) 안에 있는지 본다.
 *
 * 통과해도 화면 확인을 대신하지 않는다 → npm run test:hancom
 * ===================================================================*/
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { irToHwpx } from '../js/core/index.js';
import { hwpxToIr } from '../js/core/hwpx-to-ir.js';
import { irToMarkdown, irToHtml } from '../js/core/ir-to-text.js';
import { fullFeatureIr, FULL_FEATURE_OPTIONS } from './full-feature-ir.mjs';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { DOMParser } = require('@xmldom/xmldom');

const allow = JSON.parse(fs.readFileSync(new URL('./owpml-structure.json', import.meta.url), 'utf8'));
const elements = new Set(allow.elements);
const attributes = new Set(allow.attributes);
const PREFIX = {
    'http://www.hancom.co.kr/hwpml/2011/head': 'hh',
    'http://www.hancom.co.kr/hwpml/2011/core': 'hc',
    'http://www.hancom.co.kr/hwpml/2011/paragraph': 'hp',
    'http://www.hancom.co.kr/hwpml/2011/section': 'hs',
};

let failed = 0;
function check(label, ok, detail = '') {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? ` — ${detail}` : ''}`);
    if (!ok) failed++;
}

const nameOf = node => `${PREFIX[node.namespaceURI] || '?'}:${node.localName}`;

/** 허용목록에 없는 요소 관계·속성·열거값을 모은다. */
function unknownStructure(xml) {
    const unknown = new Set();
    const walk = (node, parent) => {
        const name = nameOf(node);
        if (!elements.has(`${parent}>${name}`)) unknown.add(`${parent}>${name}`);
        for (const attr of Array.from(node.attributes)) {
            if (attr.name.startsWith('xml')) continue;
            const key = `${name}@${attr.localName}`;
            if (!attributes.has(key)) unknown.add(key);
            else if (allow.enums[key] && !allow.enums[key].includes(attr.value)) unknown.add(`${key}=${attr.value}`);
        }
        for (const child of Array.from(node.childNodes)) if (child.nodeType === 1) walk(child, name);
    };
    walk(new DOMParser().parseFromString(xml, 'text/xml').documentElement, '-');
    return [...unknown];
}

async function render(ir, options) {
    const { bytes, validation } = await irToHwpx(ir, options);
    const zip = await JSZip.loadAsync(bytes);
    const read = name => zip.file(name).async('string');
    return {
        bytes, validation,
        header: await read('Contents/header.xml'),
        section: await read('Contents/section0.xml'),
        package: await read('Contents/content.hpf'),
        preview: await read('Preview/PrvText.txt'),
    };
}

const doc = await render(fullFeatureIr(), FULL_FEATURE_OPTIONS);
check('패키지 검증 통과', doc.validation.pass, (doc.validation.issues || []).join('; '));
for (const part of ['header', 'section']) {
    const unknown = unknownStructure(doc[part]);
    check(`${part}: 한글이 아는 요소·속성만 사용`, unknown.length === 0, unknown.join(', '));
}

const paged = await render({ ...fullFeatureIr(), pageNumber: 'right', firstPage: { header: '첫 쪽 글', pageNumber: 'none' }, evenPage: { header: '짝수 글', pageNumber: 'left' } }, {});
check('첫 쪽·짝수 쪽 머리말: 한글이 아는 요소·속성만 사용', paged.validation.pass && unknownStructure(paged.section).length === 0
    && ['applyPageType="EVEN"', 'applyPageType="ODD"', '<hp:pageHiding ', '<hp:shapeComment>첫 쪽 머리말<'].every(part => paged.section.includes(part)), unknownStructure(paged.section).join(', '));

// 게이트가 실제로 잡는지: 예전에 틀렸던 구조를 되돌려 넣으면 실패해야 한다.
check('자체 검증: 잘못된 여백 네임스페이스를 잡음',
    unknownStructure(doc.header.replace(/hc:left /g, 'hh:left ')).includes('hh:margin>hh:left'));
check('자체 검증: 없는 열거값을 잡음',
    unknownStructure(doc.section.replace('pageBreak="CELL"', 'pageBreak="ROW"')).includes('hp:tbl@pageBreak=ROW'));

const s = doc.section;
check('각주가 표시 자리에 있음', /각주 앞<\/hp:t><\/hp:run><hp:run[^>]*><hp:ctrl><hp:footNote /.test(s));
check('각주 문단에 자동 번호', (s.match(/<hp:footNote /g) || []).length === (s.match(/numType="FOOTNOTE"/g) || []).length);
check('머리말·꼬리말·쪽 번호', /<hp:header [\s\S]*머리말 글[\s\S]*<hp:footer [\s\S]*꼬리말 글[\s\S]*<hp:pageNum pos="BOTTOM_CENTER"/.test(s));
check('기호와 이모지 보존', ['★', '☎', '✓', '🚀', '𠮷'].every(ch => s.includes(ch)));
const emojiFont = (/<hh:font id="(\d+)"[^>]*face="Segoe UI Emoji"/.exec(doc.header) || [])[1];
const runOf = ch => (new RegExp(`<hp:run charPrIDRef="(\\d+)"><hp:t>${ch}</hp:t>`, 'u').exec(s) || [])[1];
const fontOf = id => (new RegExp(`<hh:charPr id="${id}"[\\s\\S]*?<hh:fontRef hangul="(\\d+)"`).exec(doc.header) || [])[1];
check('이모지는 이모지 글꼴을 참조', emojiFont !== undefined && fontOf(runOf('🚀')) === emojiFont);
check('한글 글꼴에 있는 기호는 본문 글꼴 유지', s.includes('기호 ★ ☎'));
// 글자가 있어도 흰 종이에 흰 글자면 한글에서 빈칸이다. 표 칸은 바탕색이 따로 있어 제외한다.
const invisibleRuns = ({ header, section }) => {
    const pale = new Set([...header.matchAll(/<hh:charPr id="(\d+)"[^>]*textColor="#([0-9A-F]{6})" shadeColor="none"/g)]
        .filter(([, , hex]) => [0, 2, 4].every(i => parseInt(hex.slice(i, i + 2), 16) > 200)).map(m => m[1]));
    let text = section;
    while (/<hp:tbl\b/.test(text)) text = text.replace(/<hp:tbl\b(?:(?!<hp:tbl\b)[\s\S])*?<\/hp:tbl>/g, '');
    return [...text.matchAll(/<hp:run charPrIDRef="(\d+)"[^>]*><hp:t[^>]*>([^<]*\S[^<]*)/g)].filter(m => pale.has(m[1])).map(m => m[2]);
};
check('흰 종이에서 보이지 않는 글자가 없음', invisibleRuns(doc).length === 0, invisibleRuns(doc).join(', '));
check('자체 검증: 흰 글자로 바뀐 문장 안 코드를 잡음', s.includes('charPrIDRef="13"')
    && invisibleRuns({ ...doc, section: s.replace('charPrIDRef="13"', 'charPrIDRef="6"') }).length === 1);
check('XML 금지 문자 제거', s.includes('제어문자제거'));
check('문서 제목과 그림 설명', doc.package.includes('<opf:title>기능 전체 &amp; 확인</opf:title>')
    && s.includes('<hp:shapeComment>그림 설명</hp:shapeComment>'));
check('미리보기 텍스트에 본문 포함', doc.preview.includes('각주 앞'));

const { ir: back } = await hwpxToIr(doc.bytes, { parseXml: xml => new DOMParser().parseFromString(xml, 'text/xml') });
check('되읽기: 제목·머리말·꼬리말', back.title === '기능 전체 & 확인' && back.header === '머리말 글' && back.footer === '꼬리말 글',
    JSON.stringify([back.title, back.header, back.footer]));
check('되읽기: 문장 안 코드', back.blocks.some(b => b.runs?.some(run => run.code && run.text.includes('코드') && !run.color)));
check('되읽기: 그림 설명', back.blocks.some(b => b.type === 'image' && b.alt === '그림 설명'));
const md = irToMarkdown(back);
check('되읽기: Markdown 각주', md.includes('각주 앞[^1]') && md.includes('[^1]: 첫 각주'), md.slice(0, 400));
check('되읽기: HTML 각주', irToHtml(back).includes('<li id="fn1">첫 각주'));

console.log(failed ? `\nSTRUCTURE GATE: FAIL — ${failed}건` : '\nSTRUCTURE GATE: PASS');
process.exit(failed ? 1 : 0);
