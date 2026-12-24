/* ===================================================================
 * [template.js]  기관 양식 HWPX — 본문 모양 읽기 · 누름틀 채우기
 * ===================================================================
 * 세 가지만 한다.
 *   ① readTemplateStyle  양식의 글꼴·크기·줄 간격·용지·여백·표 머리행 색을 읽는다.
 *   ② fillFields         누름틀 안의 글자만 바꾼다. 나머지 XML은 한 글자도 건드리지 않는다.
 *   ③ readRoster         명단의 열을 누름틀 이름과 짝짓고 알릴 점을 적는다. fillCopies는 여러 장을 한 문서로 잇는다.
 *
 * 양식의 모양을 통째로 복제하지 않는다. 읽지 못한 값은 null로 두고 지어내지 않는다.
 * XML을 다시 직렬화하면 한글이 쓴 속성 순서·공백이 바뀌므로 문자열로 다룬다.
 * ===================================================================*/

import { requireZip, toZipInput, readZipText } from './core/runtime.js';

const HWP_PER_MM = 283.465;
const PAPERS = { A4: [59528, 84188], A3: [84189, 119055], B5: [51430, 72817], Letter: [61200, 79200] };

const attr = (tag, name) => (new RegExp(`\\s${name}="([^"]*)"`).exec(tag || '') || [])[1];
const decode = text => text.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[\da-f]+);/gi, (_, e) => {
    if (e[0] !== '#') return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e.toLowerCase()];
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : '';
});
const encode = text => String(text)
    // XML 1.0에 넣을 수 없는 글자를 걷는다
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\r\n?|\n/g, '<hp:lineBreak/>');
const plainText = xml => decode(xml.replace(/<hp:lineBreak\s*\/>/g, '\n').replace(/<[^>]+>/g, ''));

async function openPackage(input) {
    let zip;
    try { zip = await requireZip().loadAsync(await toZipInput(input)); }
    catch { throw new Error('HWPX 파일로 읽을 수 없습니다. 한글에서 "HWPX 문서"로 저장한 파일인지 확인하세요.'); }
    const sections = Object.keys(zip.files).filter(name => /^Contents\/section\d+\.xml$/.test(name))
        .sort((a, b) => parseInt(a.replace(/\D/g, ''), 10) - parseInt(b.replace(/\D/g, ''), 10));
    if (!sections.length) throw new Error('HWPX 본문(section0.xml)이 없습니다. HWP 파일이라면 한글에서 HWPX로 다시 저장해 주세요.');
    return { zip, sections };
}

/** 가장 바깥 표를 걷어 낸다. 표가 본문보다 많은 양식에서도 본문 모양을 고르기 위해서다. */
function withoutTables(xml) {
    let depth = 0, last = 0, out = '';
    for (const m of xml.matchAll(/<(\/?)hp:tbl\b[^>]*>/g)) {
        if (!m[1] && depth++ === 0) out += xml.slice(last, m.index);
        else if (m[1] && --depth === 0) last = m.index + m[0].length;
    }
    return depth === 0 ? out + xml.slice(last) : xml;
}

/** 글자 수가 가장 많은 (글자 모양, 문단 모양). 스타일 이름보다 실제로 쓰인 값이 믿을 만하다. */
function dominantStyle(xml) {
    const chars = new Map(), paras = new Map();
    let para = '0', char = '0';
    for (const m of xml.matchAll(/<hp:p\s[^>]*>|<hp:run\s[^>]*>|<hp:t>([\s\S]*?)<\/hp:t>/g)) {
        if (m[0].startsWith('<hp:p ')) para = attr(m[0], 'paraPrIDRef') ?? '0';
        else if (m[0].startsWith('<hp:run')) char = attr(m[0], 'charPrIDRef') ?? '0';
        else {
            const size = plainText(m[1]).replace(/\s/g, '').length;
            chars.set(char, (chars.get(char) || 0) + size);
            paras.set(para, (paras.get(para) || 0) + size);
        }
    }
    const top = map => [...map].sort((a, b) => b[1] - a[1])[0] || ['0', 0];
    return { charId: top(chars)[0], paraId: top(paras)[0], size: [...chars.values()].reduce((a, b) => a + b, 0) };
}

/**
 * 양식의 본문 모양을 읽는다. 알 수 없는 값은 null이다.
 * @returns {Promise<{fontName:string|null, fontSize:number|null, lineSpacing:number|null, paperSize:string|null,
 *   orientation:string|null, marginsMm:object|null, tableHeaderBg:string|null}>}
 */
export async function readTemplateStyle(input) {
    const { zip, sections } = await openPackage(input);
    const header = await readZipText(zip, 'Contents/header.xml');
    const section = await readZipText(zip, sections[0]);

    const body = dominantStyle(withoutTables(section));
    const style = body.size >= 20 ? body : dominantStyle(section);
    const element = (name, id) => (new RegExp(`<hh:${name}\\s[^>]*\\bid="${id}"[^>]*>[\\s\\S]*?</hh:${name}>`).exec(header) || [''])[0];

    const charPr = element('charPr', style.charId);
    const height = Number(attr(/^<[^>]*>/.exec(charPr)?.[0], 'height'));
    const fontId = attr(/<hh:fontRef\b[^>]*>/.exec(charPr)?.[0], 'hangul');
    const faces = (/<hh:fontface\s[^>]*lang="HANGUL"[^>]*>[\s\S]*?<\/hh:fontface>/.exec(header) || [''])[0];
    const font = [...faces.matchAll(/<hh:font\s[^>]*>/g)].map(m => m[0]).find(tag => attr(tag, 'id') === fontId);
    const spacing = /<hh:lineSpacing\b[^>]*>/.exec(element('paraPr', style.paraId))?.[0];

    const pagePr = /<hp:pagePr\b[^>]*>/.exec(section)?.[0];
    const margin = pagePr && /<hp:margin\b[^>]*>/.exec(section.slice(section.indexOf(pagePr)))?.[0];
    const size = pagePr ? [Number(attr(pagePr, 'width')), Number(attr(pagePr, 'height'))].sort((a, b) => a - b) : null;
    const paper = size && Object.entries(PAPERS).find(([, [w, h]]) => Math.abs(size[0] - w) < 600 && Math.abs(size[1] - h) < 600);
    const mm = name => Math.round(Number(attr(margin, name)) / HWP_PER_MM);
    // 여백 칸은 0~60mm(머리말·꼬리말은 30mm)만 받는다. 벗어난 양식은 여백을 옮기지 않는다.
    const margins = margin ? { top: mm('top'), bottom: mm('bottom'), left: mm('left'), right: mm('right'), header: mm('header'), footer: mm('footer') } : null;
    const marginsOk = margins && Object.entries(margins).every(([key, value]) => value >= 0 && value <= (/er$/.test(key) ? 30 : 60));

    let tableHeaderBg = null;
    for (const cell of section.matchAll(/<hp:tc\s[^>]*\bheader="1"[^>]*>/g)) {
        const color = attr(/<hc:winBrush\b[^>]*>/.exec(element('borderFill', attr(cell[0], 'borderFillIDRef')))?.[0], 'faceColor');
        if (/^#[\dA-F]{6}$/i.test(color || '') && !/^#FFFFFF$/i.test(color)) { tableHeaderBg = color.slice(1).toUpperCase(); break; }
    }

    const points = height / 100;
    const percent = attr(spacing, 'type') === 'PERCENT' ? Number(attr(spacing, 'value')) : NaN;
    return {
        fontName: font ? decode(attr(font, 'face') || '') || null : null,
        fontSize: points >= 6 && points <= 36 ? points : null,
        lineSpacing: percent >= 50 && percent <= 500 ? percent : null,
        paperSize: paper ? paper[0] : null,
        orientation: pagePr ? (attr(pagePr, 'landscape') === 'NARROWLY' ? 'landscape' : 'portrait') : null,
        marginsMm: marginsOk ? margins : null,
        tableHeaderBg,
    };
}

/** 양식의 표 머리행 색을 IR 표에 입힌다. 원본이 정한 색은 그대로 둔다. */
export function applyTableHeaderBg(ir, color) {
    if (!color) return ir;
    for (const block of ir.blocks || []) {
        if (block?.type !== 'table' || !block.header?.length) continue;
        block.header = block.header.map(cell => (typeof cell === 'object' && cell
            ? { ...cell, bg: cell.bg || color } : { text: String(cell ?? ''), bg: color }));
    }
    return ir;
}

/** 누름틀 하나하나의 위치. 여러 문단에 걸치거나 안에 표·그림이 있으면 채울 수 없다고 적는다. */
function scanFields(xml) {
    const fields = [];
    for (const m of xml.matchAll(/<hp:fieldBegin\s[^>]*\btype="CLICK_HERE"[^>]*>/g)) {
        const id = attr(m[0], 'id');
        const beginEnd = /\/>$/.test(m[0]) ? m.index + m[0].length : xml.indexOf('</hp:fieldBegin>', m.index) + '</hp:fieldBegin>'.length;
        const start = xml.indexOf('</hp:ctrl>', beginEnd) + '</hp:ctrl>'.length;
        const endTag = new RegExp(`<hp:ctrl>\\s*<hp:fieldEnd\\s[^>]*beginIDRef="${id}"`).exec(xml.slice(start));
        const end = endTag ? start + endTag.index : -1;
        const head = xml.slice(m.index, beginEnd);
        const guide = decode((/<hp:stringParam name="Direction"[^>]*>([\s\S]*?)<\/hp:stringParam>/.exec(head)
            || /Direction:wstring:\d+:([\s\S]*?) HelpState:/.exec(head) || [])[1] || '');
        const inner = end < 0 ? '' : xml.slice(start, end);
        const onlyText = end >= 0 && !/<(?!\/?hp:(?:run|t|lineBreak|tab|markpenBegin|markpenEnd|nbSpace|fwSpace)\b)/.test(inner);
        const value = plainText(inner);
        fields.push({
            name: decode(attr(m[0], 'name') || '') || guide, guide, value: value === guide ? '' : value,
            fillable: onlyText, begin: m.index, start, end,
        });
    }
    return fields;
}

/** 양식의 누름틀 목록. 이름이 같은 누름틀은 하나로 묶고 개수를 센다. */
export async function listFields(input) {
    const { zip, sections } = await openPackage(input);
    const out = new Map();
    for (const name of sections) {
        for (const field of scanFields(await readZipText(zip, name))) {
            const known = out.get(field.name);
            if (known) { known.count++; known.fillable = known.fillable && field.fillable; }
            else out.set(field.name, { name: field.name, guide: field.guide, value: field.value, count: 1, fillable: field.fillable });
        }
    }
    return [...out.values()];
}

/**
 * 줄 배치 기록을 지운다. 예전 글자 기준이라 겹쳐 보일 수 있고, 없으면 한글이 열 때 다시 계산한다.
 * 구역 설정(secPr)이 있는 문단은 기록이 있어야 하므로 첫 줄 것만 남긴다.
 */
function dropLineLayout(xml) {
    const stack = [];
    return xml.replace(/<hp:p\s[^>]*?(\/?)>|<\/hp:p>|<hp:secPr\b|<hp:linesegarray>[\s\S]*?<\/hp:linesegarray>/g, (token, selfClosed) => {
        if (token.startsWith('</hp:p')) stack.pop();
        else if (token.startsWith('<hp:p ')) { if (!selfClosed) stack.push(false); }
        else if (token.startsWith('<hp:secPr')) stack[stack.length - 1] = true;
        else return stack[stack.length - 1] ? `<hp:linesegarray>${(/<hp:lineseg\b[^>]*\/>/.exec(token) || [''])[0]}</hp:linesegarray>` : '';
        return token;
    });
}

function fillSection(xml, values, filled, skipped) {
    // 뒤에서부터 바꿔야 앞쪽 위치가 밀리지 않는다.
    for (const field of scanFields(xml).reverse()) {
        if (!Object.hasOwn(values, field.name)) continue;
        if (!field.fillable) { skipped.add(field.name); continue; }
        const runTag = xml.slice(xml.lastIndexOf('<hp:run ', field.begin), field.begin);
        const charId = attr(/^<hp:run\s[^>]*>/.exec(runTag)?.[0], 'charPrIDRef') ?? '0';
        // 안내문은 별도 글자 모양(빨간 기울임 등)을 쓰므로 누름틀이 놓인 자리의 글자 모양으로 되돌린다.
        const text = `</hp:run><hp:run charPrIDRef="${charId}"><hp:t>${encode(values[field.name])}</hp:t></hp:run><hp:run charPrIDRef="${charId}">`;
        const begin = xml.slice(field.begin, field.start).replace(/(<hp:fieldBegin\s[^>]*\bdirty=")0"/, '$11"');
        xml = xml.slice(0, field.begin) + begin + text + xml.slice(field.end);
        filled.set(field.name, (filled.get(field.name) || 0) + 1);
    }
    return xml;
}

/**
 * 명단의 열을 누름틀 이름과 짝짓는다. 이름은 띄어쓰기와 대소문자만 무시하고 같아야 한다.
 * 제목 줄이 위에 있는 명단이 많으므로, 앞 20줄에서 누름틀 이름이 가장 많이 나오는 줄을 열 이름으로 본다.
 * @param {{name:string, rows:string[][]}[]} sheets
 * @param {string[]} names 채울 수 있는 누름틀 이름
 * @returns {{sheet:string, headers:string[], columns:Map<string,number>, unused:string[], repeated:string[], entries:string[][]}|null}
 *   columns = 누름틀 이름 → 열 번호, unused = 짝이 없는 열, repeated = 이름이 겹쳐 첫 열만 쓴 열
 */
export function matchRoster(sheets, names) {
    const key = text => String(text ?? '').normalize('NFC').replace(/\s+/g, '').toLowerCase();
    let best = null;
    for (const sheet of sheets) {
        sheet.rows.slice(0, 20).forEach((row, index) => {
            const keys = row.map(key);
            const columns = new Map(names.map(name => [name, key(name) ? keys.indexOf(key(name)) : -1]).filter(([, column]) => column >= 0));
            if (columns.size > (best?.columns.size || 0)) best = { sheet, index, keys, columns };
        });
    }
    if (!best) return null;
    const used = new Set(best.columns.values());
    const headers = best.sheet.rows[best.index].map(text => String(text).replace(/\s+/g, ' ').trim());
    const usedKeys = new Set([...used].map(column => best.keys[column]));
    return {
        sheet: best.sheet.name,
        headers,
        columns: best.columns,
        unused: headers.filter((text, column) => text && !usedKeys.has(best.keys[column])),
        repeated: [...used].filter(column => best.keys.lastIndexOf(best.keys[column]) !== column).map(column => headers[column]),
        entries: best.sheet.rows.slice(best.index + 1)
            .map(row => headers.map((_, column) => String(row[column] ?? '').trim()))
            .filter(row => [...used].some(column => row[column])),
    };
}

const MAX_COPIES = 500;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;

/**
 * 명단을 짝짓고 만들기 전에 알릴 것을 함께 돌려준다. 만들 수 없는 명단이면 이유를 던진다.
 * @param {object} info emptyFormulas = 계산값이 없는 수식 칸 수, formSize = 양식 바이트 수, given = 명단 말고 따로 채우는 칸
 * @returns matchRoster의 결과에 nameColumn(파일 이름에 쓸 열)과 notes(알릴 글)를 더한 것
 */
export function readRoster(sheets, names, { emptyFormulas = 0, formSize = 0, given = [] } = {}) {
    const found = matchRoster(sheets, names);
    if (!found) throw new Error(`칸 이름과 같은 열이 없습니다. 열 이름을 이렇게 적어 주세요: ${names.join(', ')}`);
    const { entries, columns, headers } = found;
    if (!entries.length) throw new Error('열 이름 아래에 채울 줄이 없습니다.');
    if (entries.length > MAX_COPIES) throw new Error(`한 번에 ${MAX_COPIES}장까지 만들 수 있습니다. 명단이 ${entries.length}줄이니 나누어 넣어 주세요.`);
    if (entries.length * formSize > MAX_TOTAL_BYTES) throw new Error(`양식이 커서 한 번에 ${Math.floor(MAX_TOTAL_BYTES / formSize)}장까지 만들 수 있습니다. 명단을 나누어 넣어 주세요.`);
    const used = [...columns.values()];
    const values = entries.flatMap(row => used.map(column => row[column]));
    const blanks = values.filter(value => !value).length;
    const broken = values.filter(value => /^-?\d(\.\d+)?E\+\d+$|^#+$|^#(REF|N\/A|VALUE|DIV\/0|NAME|NULL|NUM)[!?]?$/i.test(value));
    const rest = names.filter(name => !columns.has(name) && !given.includes(name));
    const notes = [
        `명단에서 채우는 칸: ${[...columns.keys()].join(', ')}`,
        rest.length && `명단에 없는 칸: ${rest.join(', ')}`,
        found.unused.length && `쓰지 않는 열: ${found.unused.join(', ')}`,
        found.repeated.length && `이름이 같은 열이 여럿이라 첫 열만 씁니다: ${found.repeated.join(', ')}`,
        blanks && `명단의 빈칸 ${blanks}개는 빈칸으로 둡니다.`,
        broken.length && `엑셀에서 숫자가 줄었거나 오류인 칸이 ${broken.length}개 있습니다(예: ${broken[0]}). 엑셀에서 글자로 바꾼 뒤 다시 넣어 주세요.`,
        emptyFormulas && `계산값이 없는 수식 칸이 ${emptyFormulas}개 있습니다. 엑셀에서 열어 저장한 뒤 다시 넣어 주세요.`,
    ].filter(Boolean);
    return { ...found, notes, nameColumn: used.find(column => /이름|성명|성함/.test(headers[column])) ?? used[0] };
}

/** 장마다 만드는 파일의 이름: 01_홍길동.hwpx */
export function copyFileName(label, index, total) {
    const safe = label.replace(/\s+/g, ' ').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 60);
    return `${String(index + 1).padStart(Math.max(2, String(total).length), '0')}${safe ? `_${safe}` : ''}.hwpx`;
}

/**
 * 같은 양식을 여러 벌 채워 한 문서로 잇는다. 장마다 새 구역이라 새 쪽에서 시작하고 쪽 번호도 1부터다.
 * 글자·문단 모양과 그림은 한 벌을 같이 쓴다.
 * @param {Record<string,string>[]} list 장마다 누름틀 이름 → 넣을 글
 * @returns {Promise<{bytes:Uint8Array}>}
 */
export async function fillCopies(input, list) {
    const { zip, sections } = await openPackage(input);
    const sources = await Promise.all(sections.map(name => readZipText(zip, name)));
    const copies = list.flatMap((values, copy) => sources.map((source, part) => {
        const filled = fillSection(source, values, new Map(), new Set());
        let xml = filled === source ? source : dropLineLayout(filled);
        if (part === 0) xml = xml.replace(/(<hp:startNum\s[^>]*\bpage=")0"/, '$11"');
        // 누름틀·링크의 시작과 끝은 번호로 이어진다. 장마다 달라야 남의 끝을 가리키지 않는다.
        const ids = new Map([...xml.matchAll(/<hp:fieldBegin\s[^>]*?\bid="([^"]*)"/g)].map((match, index) => [match[1], String((copy + 1) * 100000 + part * 10000 + index)]));
        return xml.replace(/(<hp:fieldBegin\s[^>]*?\bid="|<hp:fieldEnd\s[^>]*?\bbeginIDRef=")([^"]*)"/g, (token, head, id) => (ids.has(id) ? `${head}${ids.get(id)}"` : token));
    }));
    copies.forEach((xml, index) => zip.file(`Contents/section${index}.xml`, xml));

    // 첫 구역을 적은 줄 뒤에 늘어난 구역을 같은 모양으로 적는다. 하나라도 빠지면 한글이 그 장을 읽지 않는다.
    const last = sections.length - 1;
    const more = copies.map((_, index) => index).slice(sections.length);
    let hpf = await readZipText(zip, 'Contents/content.hpf');
    for (const pattern of [`<opf:item\\s[^>]*id="section${last}"[^>]*/>`, `<opf:itemref\\s[^>]*idref="section${last}"[^>]*/>`]) {
        const line = new RegExp(pattern).exec(hpf)?.[0];
        if (!line) throw new Error('양식의 구역 목록을 읽지 못했습니다. 장마다 파일로 받아 주세요.');
        hpf = hpf.replace(line, () => line + more.map(index => line.replaceAll(`section${last}`, `section${index}`)).join(''));
    }
    zip.file('Contents/content.hpf', hpf);
    const pkg = 'http://www.hancom.co.kr/hwpml/2016/meta/pkg#';
    const rdf = zip.file('META-INF/container.rdf') ? await readZipText(zip, 'META-INF/container.rdf') : '';
    if (rdf) {
        const lines = copies.map((_, index) => `Contents/section${index}.xml`).filter(name => !rdf.includes(`"${name}"`))
            .map(name => `<rdf:Description rdf:about=""><ns0:hasPart xmlns:ns0="${pkg}" rdf:resource="${name}"/></rdf:Description><rdf:Description rdf:about="${name}"><rdf:type rdf:resource="${pkg}SectionFile"/></rdf:Description>`);
        zip.file('META-INF/container.rdf', rdf.replace('</rdf:RDF>', () => `${lines.join('')}</rdf:RDF>`));
    }
    zip.file('Contents/header.xml', (await readZipText(zip, 'Contents/header.xml')).replace(/(<hh:head\s[^>]*\bsecCnt=")\d+"/, `$1${copies.length}"`));
    return { bytes: await packForm(zip) };
}

async function packForm(zip) {
    const mimetype = await zip.file('mimetype')?.async('string');
    if (mimetype) zip.file('mimetype', mimetype, { compression: 'STORE' });
    return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/**
 * 누름틀을 채운 새 HWPX를 만든다. 원본은 바꾸지 않는다.
 * @param {Record<string,string|number>} values 누름틀 이름 → 넣을 글
 * @returns {Promise<{bytes:Uint8Array, filled:string[], skipped:string[], missing:string[], empty:string[]}>}
 *   skipped = 표·여러 문단이 들어 있어 건드리지 않은 누름틀, missing = 양식에 없는 이름, empty = 값을 주지 않은 누름틀
 */
export async function fillFields(input, values) {
    const { zip, sections } = await openPackage(input);
    const filled = new Map(), skipped = new Set(), names = new Set();
    for (const name of sections) {
        const xml = await readZipText(zip, name);
        for (const field of scanFields(xml)) names.add(field.name);
        const next = fillSection(xml, values, filled, skipped);
        if (next !== xml) zip.file(name, dropLineLayout(next));
    }
    return {
        bytes: await packForm(zip),
        filled: [...filled.keys()].reverse(),
        skipped: [...skipped],
        missing: Object.keys(values).filter(name => !names.has(name)),
        empty: [...names].filter(name => !Object.hasOwn(values, name)),
    };
}
