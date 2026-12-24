/* ===================================================================
 * [core/prepare-ir.js] CLI·MCP 입력 다듬기
 * ===================================================================
 * 웹앱에서는 app.js가 하는 일 가운데 화면 없이도 필요한 것만 한다.
 *   ① IR 모양 검사 — 렌더러는 모르는 블록을 조용히 건너뛰므로 먼저 거절한다.
 *   ② 그림 확보 — data URL과 문서 폴더 안의 파일만 읽는다. 인터넷에는 접속하지 않는다.
 *   ③ 제목 정하기 — "제목 없음"을 문서에 찍지 않는다.
 *   ④ 빠진 것을 한 목록으로 모으기.
 * ===================================================================*/

import fs from 'node:fs';
import path from 'node:path';
import { chartBlock } from '../docx-objects.js';
import { promoteHeading, resolveMarkdownAssets, sniffImage, imageSizeHwp } from '../parsers.js';

export const LIMITS = Object.freeze({ textBytes: 20 * 1024 * 1024, fileBytes: 100 * 1024 * 1024, blocks: 50000 });

const BLOCK_TYPES = ['heading', 'para', 'list', 'table', 'code', 'quote', 'image', 'image-source', 'chart', 'hr', 'blank', 'section'];
const GENERIC_TITLES = new Set(['제목 없음', '텍스트 문서', '스프레드시트', 'JSON 문서']);

/** @returns {string[]} 사람이 고칠 수 있게 위치를 적은 오류 목록. 비어 있으면 정상. */
export function checkIr(ir) {
    const errors = [];
    const fail = (at, message) => { if (errors.length < 20) errors.push(`${at}: ${message}`); };
    if (!ir || typeof ir !== 'object' || !Array.isArray(ir.blocks)) return ['blocks 배열이 없습니다.'];
    let count = 0;

    const runs = (value, at) => {
        if (value === undefined) return;
        if (!Array.isArray(value)) return fail(at, '배열이어야 합니다.');
        value.forEach((run, i) => {
            if (!run || typeof run !== 'object' || typeof (run.text ?? '') !== 'string') fail(`${at}[${i}]`, '{text: "글"} 모양이어야 합니다.');
            else if (run.script != null && !['super', 'sub'].includes(run.script)) fail(`${at}[${i}].script`, '"super"(위 첨자)이나 "sub"(아래 첨자)여야 합니다.');
        });
    };
    const areas = (page, at) => {
        for (const name of ['header', 'footer']) {
            const key = `${name}Blocks`;
            if (page[key] === undefined) continue;
            if (!Array.isArray(page[key])) { fail(at + key, '배열이어야 합니다.'); continue; }
            page[key].forEach((block, i) => {
                const here = `${at}${key}[${i}]`;
                if (!['para', 'image'].includes(block?.type)) return fail(here, 'para나 image 블록이어야 합니다.');
                if (block.type === 'para' && typeof (block.text ?? '') !== 'string') fail(`${here}.text`, '글자여야 합니다.');
                if (block.type === 'image' && !block.data) fail(`${here}.data`, '그림 데이터(base64)가 없습니다.');
                if (block.place !== undefined && !(Number.isFinite(block.place?.xHwp) && Number.isFinite(block.place?.yHwp))) fail(`${here}.place`, '{xHwp, yHwp} 숫자여야 합니다.');
            });
        }
    };
    const pages = (section, at) => {
        areas(section, at);
        for (const key of ['firstPage', 'evenPage']) {
            const page = section[key];
            if (page === undefined) continue;
            if (!page || typeof page !== 'object' || Array.isArray(page)) { fail(at + key, '{header, footer, pageNumber} 객체여야 합니다.'); continue; }
            for (const name of ['header', 'footer']) if (typeof (page[name] ?? '') !== 'string') fail(`${at}${key}.${name}`, '글자여야 합니다.');
            areas(page, `${at}${key}.`);
            if (!['none', 'left', 'center', 'right'].includes(page.pageNumber ?? 'none')) fail(`${at}${key}.pageNumber`, 'none·left·center·right 가운데 하나여야 합니다.');
        }
    };
    const cell = (value, at) => {
        if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return;
        if (typeof value !== 'object' || Array.isArray(value)) return fail(at, '칸은 글자이거나 {text} 객체여야 합니다.');
        for (const key of ['colSpan', 'rowSpan']) {
            if (value[key] !== undefined && !(Number.isInteger(value[key]) && value[key] >= 1)) fail(`${at}.${key}`, '1 이상의 정수여야 합니다.');
        }
        runs(value.runs, `${at}.runs`);
        if (value.blocks !== undefined) blocks(value.blocks, `${at}.blocks`);
    };
    const blocks = (list, at) => {
        if (!Array.isArray(list)) return fail(at, '배열이어야 합니다.');
        list.forEach((block, i) => {
            const here = `${at}[${i}]`;
            if (++count > LIMITS.blocks) { if (count === LIMITS.blocks + 1) fail(here, `블록은 ${LIMITS.blocks.toLocaleString()}개까지 받습니다.`); return; }
            if (!block || typeof block !== 'object') return fail(here, '블록 객체가 아닙니다.');
            if (!BLOCK_TYPES.includes(block.type)) return fail(`${here}.type`, `"${block.type}"은 모르는 블록입니다. 쓸 수 있는 값: ${BLOCK_TYPES.filter(t => t !== 'image-source').join(', ')}`);
            runs(block.runs, `${here}.runs`);
            if (block.type === 'heading' && !(Number.isInteger(block.level ?? 1) && (block.level ?? 1) >= 1 && (block.level ?? 1) <= 6)) fail(`${here}.level`, '1~6이어야 합니다.');
            if (block.type === 'list') {
                if (!Array.isArray(block.items)) return fail(`${here}.items`, '배열이어야 합니다.');
                block.items.forEach((item, n) => {
                    if (typeof item !== 'string' && (!item || typeof item !== 'object')) fail(`${here}.items[${n}]`, '글자이거나 {text} 객체여야 합니다.');
                    else runs(item.runs, `${here}.items[${n}].runs`);
                });
            }
            if (block.type === 'table') {
                if (block.header !== undefined && !Array.isArray(block.header)) fail(`${here}.header`, '배열이어야 합니다.');
                else (block.header || []).forEach((value, c) => cell(value, `${here}.header[${c}]`));
                if (!Array.isArray(block.rows ?? [])) return fail(`${here}.rows`, '배열이어야 합니다.');
                (block.rows || []).forEach((row, r) => {
                    if (!Array.isArray(row)) return fail(`${here}.rows[${r}]`, '칸 배열이어야 합니다.');
                    row.forEach((value, c) => cell(value, `${here}.rows[${r}][${c}]`));
                });
                if (!(block.header || []).length && !(block.rows || []).length) fail(here, '행이 없는 표입니다.');
            }
            if (block.type === 'quote' && block.blocks !== undefined) blocks(block.blocks, `${here}.blocks`);
            if (block.type === 'image' && !block.data) fail(`${here}.data`, '그림 데이터(base64)가 없습니다.');
            if (block.type === 'chart' && !chartBlock(block.xml)) fail(`${here}.xml`, '오피스 차트 XML(c:chartSpace)이 아니거나 바깥 파일을 가리킵니다.');
        });
    };
    blocks(ir.blocks, 'blocks');
    pages(ir, '');
    ir.blocks.forEach((block, i) => { if (block?.type === 'section') pages(block, `blocks[${i}].`); });
    return errors;
}

/** JSON으로 받은 그림(base64)을 바이트로 바꾸고 빠진 이름·크기를 채운다. */
function reviveImages(ir) {
    const used = new Set();
    let n = 0;
    const visit = (list, at) => (list || []).forEach((block, i) => {
        if (block.type === 'quote') visit(block.blocks, `${at}[${i}].blocks`);
        if (block.type === 'table') [block.header, ...(block.rows || [])].forEach(row => (row || []).forEach(value => visit(value?.blocks, `${at}[${i}] 칸의 blocks`)));
        if (block.type === 'chart') return void Object.assign(block, chartBlock(block.xml, block));
        if (block.type !== 'image') return;
        // 파서가 꺼낸 그림은 이미 확인했고 이름도 겹치지 않는다.
        if (block.data instanceof Uint8Array && block.binName) return void used.add(block.binName);
        if (typeof block.data === 'string') block.data = new Uint8Array(Buffer.from(block.data.replace(/^data:[^,]*,/, ''), 'base64'));
        let meta;
        try { meta = sniffImage(block.data); }
        catch { throw new Error(`${at}[${i}].data: PNG·JPG·GIF·BMP·EMF·WMF 그림이 아닙니다.`); }
        block.mimeType = meta.mimeType;
        if (!(block.widthHwp > 0 && block.heightHwp > 0)) Object.assign(block, imageSizeHwp(meta));
        // 파일 이름은 ZIP 경로가 되므로 안전한 글자만 쓰고, 겹치면 새로 붙인다.
        const stem = String(block.binName || '').replace(/\.[^.]*$/, '').replace(/[^\w-]/g, '');
        let name = `${stem || `image${++n}`}.${meta.ext}`;
        while (used.has(name)) name = `image${++n}-ir.${meta.ext}`;
        used.add(name);
        block.binName = name;
    });
    visit(ir.blocks, 'blocks');
    [ir, ...ir.blocks.filter(block => block.type === 'section')].forEach(section => [section, section.firstPage, section.evenPage].forEach(page => {
        if (page) for (const key of ['headerBlocks', 'footerBlocks']) visit(page[key], key);
    }));
}

/** 문서 폴더 안의 그림만 읽는다. 링크로 폴더 밖을 가리키는 경우도 막는다. */
function localImageReader(baseDir) {
    if (!baseDir) return null;
    const root = fs.realpathSync(baseDir);
    return src => {
        let name = src;
        try { name = decodeURIComponent(src); } catch { /* 원문 이름 그대로 */ }
        if (/^[a-z][a-z\d+.-]*:/i.test(name) || path.isAbsolute(name)) throw new Error('문서 폴더 안의 상대 경로만 읽습니다.');
        const target = path.resolve(root, name.replace(/[?#].*$/, ''));
        if (!fs.existsSync(target)) throw new Error('그림 파일이 없습니다.');
        const real = fs.realpathSync(target);
        if (!real.startsWith(root + path.sep)) throw new Error('문서 폴더 밖의 파일은 읽지 않습니다.');
        if (fs.statSync(real).size > 8 * 1024 * 1024) throw new Error('이미지 용량이 8MB를 초과합니다.');
        return { bytes: new Uint8Array(fs.readFileSync(real)), mimeType: '' };
    };
}

/**
 * 렌더러에 넘기기 직전의 IR을 만든다.
 * @param {{baseDir?:string, title?:string, fallbackTitle?:string}} [options]
 */
export async function prepareIr(ir, { baseDir = '', title = '', fallbackTitle = '' } = {}) {
    const errors = checkIr(ir);
    if (errors.length) throw new Error(`IR을 읽을 수 없습니다.\n${errors.map(e => `  - ${e}`).join('\n')}`);
    reviveImages(ir);
    await resolveMarkdownAssets(ir, 'md', { allowRemote: false, readLocal: localImageReader(baseDir) });

    if (title) ir.title = title;
    else if (!ir.title || GENERIC_TITLES.has(ir.title)) {
        const at = ir.blocks.findIndex(block => block.type === 'heading');
        const heading = at >= 0 ? (ir.blocks[at].text || (ir.blocks[at].runs || []).map(run => run.text).join('')).trim() : '';
        if (ir.title && heading) { promoteHeading(ir, { text: heading, runs: ir.blocks.splice(at, 1)[0].runs }); }
        else if (ir.title) ir.title = fallbackTitle;
    }

    // 되읽은 IR을 다시 쓰면 제목이 title과 첫 블록에 함께 있다. 두 번 찍지 않는다.
    const first = ir.blocks.findIndex(block => block.type !== 'blank');
    if (ir.title && ir.blocks[first]?.type === 'heading' && String(ir.blocks[first].text || '').trim() === ir.title.trim()) promoteHeading(ir, { text: ir.title, runs: ir.blocks.splice(first, 1)[0].runs });

    const lost = (ir.assetWarnings || []).length;
    if (lost) {
        const reasons = [...new Set(ir.assetWarnings.map(item => item.reason))].join(' / ');
        ir.notices = [...(ir.notices || []), { code: 'IMAGE_NOT_EMBEDDED', count: lost, message: `그림을 넣지 못해 설명 글로 대신했습니다: ${reasons}` }];
    }
    return ir;
}

/** 크기 한도를 넘으면 읽기 전에 거절한다. */
export function readInputFile(file, limit = LIMITS.fileBytes) {
    if (!fs.existsSync(file)) throw new Error(`파일이 없습니다: ${file}`);
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`파일이 아닙니다: ${file}`);
    if (stat.size > limit) throw new Error(`파일이 너무 큽니다(${Math.round(stat.size / 1048576)}MB, 한도 ${Math.round(limit / 1048576)}MB): ${file}`);
    return fs.readFileSync(file);
}

/** 이미 있는 파일은 덮어쓰지 않는다. 확인과 쓰기 사이에 끼어드는 경우까지 막으려고 wx로 연다. */
export function writeOutput(file, data, overwrite = false, how = '--force') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    try { fs.writeFileSync(file, data, { flag: overwrite ? 'w' : 'wx' }); }
    catch (error) {
        if (error.code === 'EEXIST') throw new Error(`이미 있는 파일이라 쓰지 않았습니다: ${file} (덮어쓰려면 ${how})`);
        throw error;
    }
}
