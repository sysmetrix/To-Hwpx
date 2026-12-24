/* ===================================================================
 * [epub.js] 전자책(EPUB 2·3) → IR
 * ===================================================================
 * 책의 차례(spine)대로 XHTML을 읽어 HTML 해석기(parsers.js)에 넘긴다.
 * 여기서는 책의 짜임만 다룬다: 파일 찾기, 그림 경로, 각주, 암호화, 빠진 장.
 * 웹앱과 Node(core/node-dom.js)가 함께 쓰므로 그 DOM에 있는 기능만 부른다.
 * ===================================================================*/

import { addNotice, decodeTextBuffer, htmlDocumentToIr } from './parsers.js';

const MAX_FILES = 20000;
const MAX_TEXT_BYTES = 64 * 1024 * 1024;    // 책 전체의 글
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;    // 그림 하나(resolveMarkdownAssets와 같은 한도)
const MAX_IMAGES_BYTES = 64 * 1024 * 1024;  // 읽어 들이는 그림 전체

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const SVG_DRAWING = /<(?:[\w-]+:)?(?:path|rect|circle|ellipse|line|polyline|polygon|text|use|foreignObject)[\s/>]/i;
const NOTE_TYPES = ['footnote', 'endnote', 'rearnote', 'doc-footnote', 'doc-endnote'];
const NOTE_LIST_TYPES = ['footnotes', 'endnotes', 'rearnotes', 'doc-endnotes'];
const INLINE_TAGS = new Set(['a', 'span', 'sup', 'sub', 'b', 'strong', 'i', 'em', 'small', 'u', 's', 'font', 'cite', 'q', 'abbr', 'mark', 'code']);

const escapeHtml = text => text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const squash = text => String(text || '').replace(/\s+/g, ' ').trim();

/** at의 태그가 끝나는 '>' 위치. 따옴표 안의 '>'는 건너뛴다. 다음 태그가 먼저 나오면 -1, 문서가 끝나면 -2. */
function tagEnd(source, at) {
    for (let i = at + 1; i < source.length; i++) {
        const c = source[i];
        if (c === '>') return i;
        if (c === '<') return -1;
        if (c === '"' || c === "'") {
            i = source.indexOf(c, i + 1);
            if (i < 0) return -2;
        }
    }
    return -2;
}

/**
 * XHTML을 HTML 해석기가 같은 뜻으로 읽는 글로 바꾼다. <title/>·<a id="x"/>처럼 스스로 닫힌 태그를
 * HTML로 읽으면 뒤의 내용이 그 안으로 들어가거나 사라진다. XML로 읽지 않는 까닭은 짝이 조금 어긋난 책도 읽기 위해서다.
 * @param {{media:number, math:number}} skipped 옮기지 못한 것을 센다
 * @param {boolean} isToc 목차 문서이면 <nav>를 그대로 두어 HTML 해석기가 건너뛰게 한다
 */
export function xhtmlToHtml(source, skipped = { media: 0, math: 0 }, isToc = false) {
    const out = ['<!DOCTYPE html>'];
    const unclosed = new Set();
    let svgUntil = 0;
    let at = 0;
    /** 이 요소의 닫는 태그. 없으면 null */
    const closing = (name, from) => {
        if (unclosed.has(name)) return null;
        const pattern = new RegExp(`</(?:[\\w-]+:)?${name}\\s*>`, 'gi');
        pattern.lastIndex = from;
        const match = pattern.exec(source);
        if (!match) unclosed.add(name);
        return match && { start: match.index, end: pattern.lastIndex };
    };
    while (at < source.length) {
        const lt = source.indexOf('<', at);
        if (lt < 0) { out.push(source.slice(at)); break; }
        out.push(source.slice(at, lt));
        const special = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>'], ['<!', '>']].find(([open]) => source.startsWith(open, lt));
        if (special) {
            const [open, close] = special;
            const from = lt + open.length;
            let end = source.indexOf(close, from);
            // <!DOCTYPE html [ <!ENTITY …> ]>
            if (open === '<!' && end >= 0 && source.slice(from, end).includes('[')) {
                const subset = source.indexOf(']', from);
                end = subset < 0 ? end : source.indexOf('>', subset);
            }
            if (open === '<![CDATA[') out.push(escapeHtml(source.slice(from, end < 0 ? source.length : end)));
            if (end >= 0) at = end + close.length;
            else at = open === '<![CDATA[' ? source.length : from;   // 닫지 않은 주석은 여는 표시만 뺀다
            continue;
        }
        const end = tagEnd(source, lt);
        if (end === -2) { out.push(source.slice(lt)); break; }
        const tag = end > 0 ? /^(\/?)([a-z_][^\s/]*)([\s\S]*?)(\/?)$/i.exec(source.slice(lt + 1, end)) : null;
        if (!tag) { out.push('&lt;'); at = lt + 1; continue; }
        at = end + 1;
        const [, slash, fullName, attrs, selfClosed] = tag;
        const inEpub = /^epub:/i.test(fullName);
        let name = fullName.replace(/^.*:/, '').toLowerCase();
        const skipContent = () => { const close = !selfClosed && closing(name, at); if (close) at = close.end; };

        if (inEpub) {
            // <epub:switch>는 같은 내용을 두 가지로 담는다. 모든 기기가 읽는 epub:default만 쓴다.
            if (name === 'case' && !slash) skipContent();
            continue;
        }
        if (slash) {
            if (name === 'aside' || name === 'footer' || (name === 'nav' && !isToc)) name = 'div';
            if (!VOID_TAGS.has(name)) out.push(`</${name}>`);
            continue;
        }
        if (name === 'script' || name === 'style') { skipContent(); continue; }
        if (name === 'audio' || name === 'video') { skipped.media++; skipContent(); continue; }
        if (name === 'math') skipped.math++;
        if (name === 'svg' && !selfClosed && lt >= svgUntil) {
            // 표지를 화면에 맞추려고 그림을 <svg><image>로 감싼 책이 많다.
            const close = closing('svg', at);
            const body = close ? source.slice(at, close.start) : '';
            const title = squash((/<(?:[\w-]+:)?title[^>]*>([^<]*)</i.exec(body)?.[1] || '')).replace(/"/g, '&quot;');
            const images = [...body.matchAll(/<(?:[\w-]+:)?image\s[^>]*?(?:xlink:)?href\s*=\s*("[^"]*"|'[^']*')/gi)];
            for (const [, href] of images) out.push(`<img src=${href} alt="${title}">`);
            if (images.length && !SVG_DRAWING.test(body)) { at = close.end; continue; }
            svgUntil = close?.end || 0;
        }
        // HTML 해석기는 웹의 곁가지(aside·footer·nav)를 버린다. 책에서는 본문이다.
        if (name === 'aside' || name === 'footer' || (name === 'nav' && !isToc)) name = 'div';
        out.push(`<${name}${attrs}>`);
        if (selfClosed && !VOID_TAGS.has(name)) out.push(`</${name}>`);
    }
    return out.join('');
}

/** 책 안의 주소를 압축 파일 안의 경로로 바꾼다. 책 밖으로 나가거나 인터넷 주소이면 null */
export function resolveBookPath(baseFile, href) {
    let target = String(href || '').trim().replace(/[?#][\s\S]*$/, '');
    if (!target) return baseFile;
    try { target = decodeURIComponent(target); } catch { /* 원문 이름 그대로 */ }
    target = target.replace(/\\/g, '/');
    if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith('//')) return null;
    const parts = target.startsWith('/') ? [] : baseFile.split('/').slice(0, -1);
    for (const part of target.split('/')) {
        if (part === '..') { if (!parts.length) return null; parts.pop(); }
        else if (part && part !== '.') parts.push(part);
    }
    return parts.join('/');
}

/** 압축을 풀면서 크기를 잰다. 적힌 크기를 속인 압축 폭탄도 한도에서 멈춘다. 넘으면 null */
function inflate(entry, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        const stream = entry.internalStream('uint8array');
        stream.on('data', chunk => {
            size += chunk.length;
            if (size > limit) { stream.pause(); chunks.length = 0; resolve(null); }
            else chunks.push(chunk);
        });
        stream.on('error', reject);
        stream.on('end', () => {
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
            resolve(bytes);
        });
        stream.resume();
    });
}

function parsePackageXml(text, label) {
    const doc = new DOMParser().parseFromString(text.replace(/<!DOCTYPE[^>[]*(?:\[[^\]]*\]\s*)?>/i, '').trim(), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error(`EPUB 파싱 오류: ${label}을 읽지 못했습니다. 파일이 손상되었을 수 있습니다.`);
    return doc;
}

const named = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));
const typesOf = el => `${el.getAttribute('epub:type') || ''} ${el.getAttribute('role') || ''}`.toLowerCase().split(/\s+/);
const hasType = (el, types) => typesOf(el).some(type => types.includes(type));
const tagOf = el => (el.tagName || '').toLowerCase();

function setAttribute(el, name, value) {
    const attr = Array.from(el.attributes).find(item => item.name === name);
    if (attr) attr.value = value;
}

/** 각주 본문의 글. 문단은 줄바꿈으로 잇고, 본문으로 돌아가는 링크는 뺀다. 그림·표가 있으면 null(각주로 옮기지 않는다). */
function noteText(el, label) {
    if (['img', 'table', 'svg', 'pre'].some(tag => el.querySelector(tag))) return null;
    let text = '';
    const bare = value => squash(value).replace(/[[\]().]/g, '');
    const mark = bare(label);
    const walk = node => {
        for (const child of node.childNodes) {
            if (child.nodeType === 3) { text += child.nodeValue.replace(/\s+/g, ' '); continue; }
            if (child.nodeType !== 1) continue;
            const tag = tagOf(child);
            if (tag === 'br') { text += '\n'; continue; }
            if (tag === 'rp') continue;
            if (tag === 'rt') { text += `(${squash(child.textContent)})`; continue; }
            const isBack = tag === 'a' && (hasType(child, ['backlink', 'doc-backlink', 'referrer'])
                || (!/^[a-z]+:/i.test(child.getAttribute('href') || 'x:') && (bare(child.textContent) === mark || /^[\s^←↑↩↵⏎\uFE0E\uFE0F]*$/.test(child.textContent))));
            const isMark = mark && !text.trim() && INLINE_TAGS.has(tag) && bare(child.textContent) === mark;
            if (isBack || isMark) continue;
            const isBlock = !INLINE_TAGS.has(tag);
            if (isBlock) text += '\n';
            walk(child);
            if (isBlock) text += '\n';
        }
    };
    walk(el);
    const clean = text.split('\n').map(squash).filter(Boolean).join('\n');
    // 한글이 각주 번호를 다시 매기므로 글에 적힌 같은 번호는 뺀다.
    const head = /^[[(]?([^\s[\]().:]{1,4})[\]).:]+\s*/.exec(clean);
    return (mark && head?.[1] === mark ? clean.slice(head[0].length) : clean) || null;
}

/** 각주 링크를 각주 번호로 바꾸고, 옮긴 각주는 원래 자리에서 뺀다. @returns {string[]} 각주 글 */
function collectNotes(chapters) {
    const byPath = new Map(chapters.map(chapter => [chapter.path, chapter]));
    const findId = (chapter, id) => {
        if (!chapter.ids) {
            chapter.ids = new Map();
            for (const el of chapter.doc.getElementsByTagName('*')) {
                const key = el.getAttribute('id');
                if (key && !chapter.ids.has(key)) chapter.ids.set(key, el);
            }
        }
        return chapter.ids.get(id);
    };
    /** 표시가 붙은 각주 요소, 없으면 앵커를 담은 문단이나 항목 */
    const noteElement = el => {
        for (let node = el; node?.nodeType === 1 && tagOf(node) !== 'body'; node = node.parentNode) if (hasType(node, NOTE_TYPES)) return node;
        let node = el;
        while (node?.nodeType === 1 && INLINE_TAGS.has(tagOf(node))) node = node.parentNode;
        return node?.nodeType === 1 && ['li', 'p', 'div', 'dd', 'section'].includes(tagOf(node)) ? node : null;
    };
    const inside = (node, test) => { for (let n = node; n; n = n.parentNode) if (test(n)) return true; return false; };

    const refs = [];
    const idsOf = new Map();
    for (const chapter of chapters) {
        for (const link of Array.from(chapter.doc.querySelectorAll('a'))) {
            const href = link.getAttribute('href') || '';
            const hash = href.indexOf('#');
            if (hash < 0 || link.closest('pre, nav, svg, noscript, template, rt')) continue;
            const target = byPath.get(resolveBookPath(chapter.path, href));
            if (!target) continue;
            let id = href.slice(hash + 1);
            try { id = decodeURIComponent(id); } catch { /* 원문 그대로 */ }
            const anchor = id && findId(target, id);
            const note = anchor && noteElement(anchor);
            if (!note || !(hasType(link, ['noteref', 'doc-noteref']) || hasType(note, NOTE_TYPES))) continue;
            // 문단에 각주 번호만 있으면 각주를 달 글이 없다.
            let block = link;
            while (INLINE_TAGS.has(tagOf(block))) block = block.parentNode;
            if (squash(block.textContent) === squash(link.textContent)) continue;
            refs.push({ link, note });
            if (!idsOf.has(note)) idsOf.set(note, new Set());
            idsOf.get(note).add(id);
        }
    }
    // 각주 안의 각주 번호와, 한 문단에 여러 각주가 든 경우는 글로 남긴다.
    let usable = refs.filter(({ link, note }) => idsOf.get(note).size === 1 && !inside(link, node => idsOf.has(node)));
    const texts = new Map();
    for (const { link, note } of usable) if (!texts.has(note)) texts.set(note, noteText(note, link.textContent));
    // 번호 목록에서 몇 개만 빼면 남은 항목의 번호가 바뀐다. 모두 옮길 수 있을 때만 옮긴다.
    const movable = note => !!texts.get(note) && (tagOf(note) !== 'li'
        || Array.from(note.parentNode.children).every(item => texts.get(item)));
    usable = usable.filter(({ note }) => movable(note));

    const notes = [];
    const moved = new Map();
    for (const { link, note } of usable) {
        if (!moved.has(note)) { moved.set(note, notes.length); notes.push(texts.get(note)); }
        setAttribute(link, 'href', `tohwpx-note:${moved.get(note)}`);
    }
    for (const note of moved.keys()) {
        let parent = note.parentNode;
        note.remove();
        // 각주만 있던 목록과 '주석' 구역은 제목까지 비운다.
        while (parent?.nodeType === 1 && parent.parentNode && !['body', 'html'].includes(tagOf(parent))) {
            const headings = parent.querySelectorAll('h1,h2,h3,h4,h5,h6');
            const headingText = Array.from(headings).map(el => el.textContent).join('');
            if (squash(parent.textContent).length > squash(headingText).length || parent.querySelector('img')) break;
            if (headings.length && !hasType(parent, NOTE_LIST_TYPES)) break;
            const next = parent.parentNode;
            parent.remove();
            parent = next;
        }
    }
    return notes;
}

/** 전자책(ArrayBuffer) → IR */
export async function parseEpub(buffer, docType = 'plain') {
    if (typeof JSZip === 'undefined') throw new Error('JSZip 미로드: 인터넷 연결을 확인하세요.');
    let zip;
    try { zip = await JSZip.loadAsync(buffer); }
    catch { throw new Error('EPUB ZIP 열기 실패: 파일이 손상되었거나 EPUB이 아닙니다.'); }
    const entries = Object.values(zip.files).filter(entry => !entry.dir);
    if (entries.length > MAX_FILES) throw new Error(`EPUB 안의 파일이 너무 많습니다(${MAX_FILES.toLocaleString()}개까지).`);

    // 이름은 그대로 찾고, 없으면 대소문자와 한글 자모 결합(NFC/NFD) 차이를 무시하고 찾는다.
    const loose = name => name.normalize('NFC').toLowerCase();
    const looseNames = new Map(entries.map(entry => [loose(entry.name), entry]));
    const findEntry = path => (path && (zip.file(path) || looseNames.get(loose(path)))) || null;

    let textLeft = MAX_TEXT_BYTES;
    const readText = async entry => {
        const bytes = await inflate(entry, textLeft);
        if (!bytes) throw Object.assign(new Error('EPUB 압축 해제 크기 초과 (글 64MB): 처리 거부'), { tooBig: true });
        textLeft -= bytes.length;
        return decodeTextBuffer(bytes);
    };

    const containerEntry = findEntry('META-INF/container.xml');
    let opfPath = '';
    if (containerEntry) {
        const rootfiles = named(parsePackageXml(await readText(containerEntry), 'container.xml'), 'rootfile');
        const opf = rootfiles.find(el => el.getAttribute('media-type') === 'application/oebps-package+xml') || rootfiles[0];
        opfPath = resolveBookPath('', opf?.getAttribute('full-path') || '') || '';
    }
    const opfEntry = findEntry(opfPath) || entries.find(entry => /\.opf$/i.test(entry.name));
    if (!opfEntry) throw new Error('EPUB 파싱 오류: 책 정보(OPF)가 없습니다. EPUB 파일이 맞는지 확인해 주세요.');
    opfPath = opfEntry.name;
    const opf = parsePackageXml(await readText(opfEntry), '책 정보(OPF)');

    const encrypted = new Set();
    const encryptionEntry = findEntry('META-INF/encryption.xml');
    if (encryptionEntry) {
        for (const el of named(parsePackageXml(await readText(encryptionEntry), '암호화 정보(encryption.xml)'), 'CipherReference')) {
            const path = resolveBookPath('', el.getAttribute('URI'));
            if (path) encrypted.add(loose(path));
        }
    }

    const items = new Map();
    for (const el of named(opf, 'item')) {
        items.set(el.getAttribute('id'), {
            path: el.getAttribute('href') ? resolveBookPath(opfPath, el.getAttribute('href')) : null,
            type: (el.getAttribute('media-type') || '').toLowerCase(),
            isToc: (el.getAttribute('properties') || '').split(/\s+/).includes('nav'),
            fallback: el.getAttribute('fallback'),
        });
    }
    /** 읽을 수 있는 형식이 나올 때까지 대체 항목(fallback)을 따라간다. */
    const readable = item => {
        for (const seen = new Set(); item && !seen.has(item); item = items.get(item.fallback)) {
            seen.add(item);
            if (/html|oeb1-document|dtbook|^image\/|^$/.test(item.type) || /\.x?html?$/i.test(item.path || '')) return item;
        }
        return null;
    };

    const main = [], extra = [];
    const unread = [];
    const seen = new Set();
    named(opf, 'itemref').forEach((ref, index) => {
        const listed = items.get(ref.getAttribute('idref'));
        const item = readable(listed);
        if (!item) { unread.push(listed?.path || ref.getAttribute('idref') || '?'); return; }
        if (seen.has(item.path)) return;
        seen.add(item.path);
        // 순서 밖(linear="no")의 글은 책을 넘겨서는 나오지 않는다. 버리지 않고 문서 끝에 둔다. 맨 앞의 것은 표지다.
        (ref.getAttribute('linear') === 'no' && index > 0 && !item.isToc ? extra : main).push(item);
    });
    if (!main.length && !extra.length && !unread.length) throw new Error('EPUB 파싱 오류: 책의 차례(spine)가 비어 있습니다.');
    if ([...main, ...extra, { path: opfPath }].some(item => item.path && encrypted.has(loose(item.path)))) {
        throw new Error('본문이 암호화된 전자책(DRM)이라 변환할 수 없습니다. 잠금이 없는 EPUB만 변환합니다.');
    }

    let lastYield = Date.now();
    const breathe = async () => {
        if (Date.now() - lastYield < 40) return;
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = Date.now();
    };
    const chapters = [];
    const skipped = { media: 0, math: 0 };
    for (const item of [...main, ...extra]) {
        const entry = findEntry(item.path);
        try {
            if (!entry) throw new Error('파일 없음');
            const isPicture = /^image\//.test(item.type) && item.type !== 'image/svg+xml';
            const html = isPicture ? `<!DOCTYPE html><img src="${encodeURIComponent(item.path.split('/').pop())}">`
                : xhtmlToHtml(await readText(entry), skipped, item.isToc);
            chapters.push({ path: item.path, isToc: item.isToc, isExtra: extra.includes(item), doc: new DOMParser().parseFromString(html, 'text/html') });
        } catch (error) {
            if (error.tooBig) throw error;
            unread.push(item.path || '?');
        }
        await breathe();
    }

    const title = squash(named(opf, 'metadata').flatMap(el => named(el, 'title'))[0]?.textContent);
    const ir = { title: '', doc_type: docType, blocks: [] };
    const notes = collectNotes(chapters);
    const pictures = new Map();
    let picturesLeft = MAX_IMAGES_BYTES;
    /** 책 안의 그림을 꺼내 블록에 단다. 인터넷 그림과 data URL은 HTML과 같은 길로 간다. */
    const loadPicture = async (block, chapterPath) => {
        if (!block.src || /^(data|https?):/i.test(block.src)) return;
        const path = resolveBookPath(chapterPath, block.src);
        if (!pictures.has(path)) {
            const entry = findEntry(path);
            let result;
            if (path === null) result = { missing: '책 밖을 가리키는 주소는 읽지 않습니다.' };
            else if (!entry) result = { missing: '책 안에 그림 파일이 없습니다.' };
            else if (encrypted.has(loose(path))) result = { missing: '암호화된 그림입니다.' };
            else if (/\.svgz?$/i.test(path)) result = { missing: 'SVG 그림은 넣지 못합니다.' };
            else {
                const data = await inflate(entry, Math.min(MAX_IMAGE_BYTES, picturesLeft)).catch(() => undefined);
                if (data) picturesLeft -= data.length;
                result = data ? { data } : { missing: data === null ? '이미지 용량이 한도(하나에 8MB)를 초과합니다.' : '그림 파일이 손상되었습니다.' };
            }
            pictures.set(path, result);
        }
        Object.assign(block, pictures.get(path));
    };
    const loadPictures = async (blocks, chapterPath) => {
        for (const block of blocks) {
            if (block.type === 'image-source') await loadPicture(block, chapterPath);
            else if (block.type === 'quote') await loadPictures(block.blocks || [], chapterPath);
            else if (block.type === 'table') {
                for (const cell of [block.header || [], ...(block.rows || [])].flat()) if (cell?.blocks) await loadPictures(cell.blocks, chapterPath);
            }
        }
    };

    let moved = 0;
    for (const chapter of chapters) {
        for (const link of Array.from(chapter.doc.querySelectorAll('a'))) {
            if ((link.getAttribute('href') || '').startsWith('#')) setAttribute(link, 'href', '');   // 책 안 링크는 글만 남긴다
        }
        // HTML 해석기는 표 제목(caption)을 읽지 않는다. 표 앞의 문단으로 옮긴다.
        for (const caption of Array.from(chapter.doc.querySelectorAll('caption'))) {
            const table = caption.closest('table');
            if (table) table.parentNode.insertBefore(caption, table);
        }
        let part;
        try { part = htmlDocumentToIr(chapter.doc, docType, { promoteTitle: false, notes }); }
        catch { unread.push(chapter.path); continue; }
        chapter.doc = chapter.ids = null;
        const isEmpty = part.blocks.every(block => block.type === 'blank' || (chapter.isToc && block.type === 'heading'));
        if (isEmpty && chapter.isToc) addNotice(ir, 'EPUB_TOC_SKIPPED', '전자책의 목차 쪽은 옮기지 않았습니다. 필요하면 한글의 [도구 → 차례/색인 → 차례 만들기]로 만드세요.');
        for (const { code, message, count } of part.notices || []) addNotice(ir, code, message, count);
        if (isEmpty) continue;
        await loadPictures(part.blocks, chapter.path);
        // 전자책은 파일마다 새 화면에서 시작한다.
        if (ir.blocks.length) part.blocks[0].breakBefore = 'page';
        if (chapter.isExtra) moved++;
        for (const block of part.blocks) ir.blocks.push(block);
        await breathe();
    }
    if (!ir.blocks.length) throw new Error('EPUB에서 옮길 내용을 찾지 못했습니다. 장 파일이 없거나 손상되었습니다.');

    const list = unread.slice(0, 5).map(path => path.split('/').pop()).join(', ') + (unread.length > 5 ? ' 등' : '');
    addNotice(ir, 'EPUB_CHAPTER_SKIPPED', `책의 차례에는 있지만 파일이 없거나 읽지 못한 장이 있습니다: ${list}`, unread.length);
    addNotice(ir, 'EPUB_EXTRA_MOVED', '차례 밖의 글(부록·해답 등)을 문서 끝에 두었습니다.', moved);
    addNotice(ir, 'EPUB_MATH_FLATTENED', '수식(MathML)은 글자만 남겼습니다. 필요한 수식은 한글에서 다시 넣어 주세요.', skipped.math);
    addNotice(ir, 'EPUB_MEDIA_SKIPPED', '소리와 동영상은 옮기지 않았습니다.', skipped.media);
    // 제목이 본문에도 있으면 렌더러가 두 번 찍지 않는다.
    ir.title = title || ir.blocks.find(block => block.type === 'heading')?.text || '제목 없음';
    return ir;
}
