/* 구역·다단·쪽 나눔을 담은 DOCX를 만든다. 실제 문서를 저장소에 넣지 않으려고 코드로 만든다. */
import { createRequire } from 'node:module';
const JSZip = createRequire(import.meta.url)('jszip');

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const t = text => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const br = type => `<w:r><w:br w:type="${type}"/></w:r>`;
const p = (body, pPr = '') => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${body}</w:p>`;
const sect = ({ type = '', land = false, cols = '', refs = '', start = '' } = {}) => `<w:sectPr>${refs}${type ? `<w:type w:val="${type}"/>` : ''}`
    + (land ? '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>' : '<w:pgSz w:w="11906" w:h="16838"/>')
    + `<w:pgMar w:top="1440" w:right="1134" w:bottom="1440" w:left="1134" w:header="720" w:footer="720" w:gutter="0"/>${start}${cols}</w:sectPr>`;
const refs = (h, f) => `<w:headerReference w:type="default" r:id="${h}"/><w:footerReference w:type="default" r:id="${f}"/>`;
const cell = text => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p(t(text))}</w:tc>`;
const table = rows => `<w:tbl><w:tblGrid>${rows[0].map(() => '<w:gridCol w:w="2000"/>').join('')}</w:tblGrid>${rows.map(r => `<w:tr>${r.map(cell).join('')}</w:tr>`).join('')}</w:tbl>`;

export async function makeSectionDocx() {
    const long = n => t(`${n} 두 단으로 나눈 글이다. 왼쪽 단을 채운 다음 오른쪽 단으로 이어진다. `.repeat(3));
    const body = [
        p(t('첫 구역 한 단 본문')),
        p(t('첫 구역 마지막'), sect({ refs: refs('rId1', 'rId2') })),
        ...['가', '나', '다', '라'].map(n => p(long(n))),
        p(t('두 단 마지막'), sect({ type: 'continuous', cols: '<w:cols w:num="2" w:space="720" w:sep="1"/>' })),
        p(t('다시 한 단')),
        p(br('page')),
        p(t('쪽 나눔 다음 글')),
        p(t('세로 구역 끝'), sect({ type: 'continuous' })),
        p(t('가로 구역 본문')),
        table([['넓은 표', '둘', '셋', '넷'], ['1', '2', '3', '4']]),
        p(t('가로 구역 끝'), sect({ land: true, refs: refs('rId3', 'rId4'), start: '<w:pgNumType w:start="7"/>' })),
        p(t('왼쪽 좁은 단')),
        p(br('column') + t('오른쪽 넓은 단')),
        sect({ refs: refs('rId5', 'rId5'), cols: '<w:cols w:num="2" w:equalWidth="0"><w:col w:w="2800" w:space="500"/><w:col w:w="6338"/></w:cols>' }),
    ].join('');
    const zip = new JSZip();
    zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${[1, 2, 5].map(n => `<Override PartName="/word/header${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>`).join('')}${[1, 2].map(n => `<Override PartName="/word/footer${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`).join('')}</Types>`);
    const rel = (id, type, target) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`;
    const relFile = items => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
    zip.file('_rels/.rels', relFile([rel('rId1', 'officeDocument', 'word/document.xml')]));
    zip.file('word/_rels/document.xml.rels', relFile([rel('rId1', 'header', 'header1.xml'), rel('rId2', 'footer', 'footer1.xml'),
        rel('rId3', 'header', 'header2.xml'), rel('rId4', 'footer', 'footer2.xml'), rel('rId5', 'header', 'header5.xml')]));
    zip.file('word/document.xml', `${HEAD}<w:document ${W}><w:body>${body}</w:body></w:document>`);
    zip.file('word/header1.xml', `${HEAD}<w:hdr ${W}>${p(t('첫머리말'))}</w:hdr>`);
    zip.file('word/header2.xml', `${HEAD}<w:hdr ${W}>${p(t('둘째머리말'))}</w:hdr>`);
    zip.file('word/header5.xml', `${HEAD}<w:hdr ${W}>${p('')}</w:hdr>`);
    zip.file('word/footer1.xml', `${HEAD}<w:ftr ${W}>${p(t('첫꼬리말'))}</w:ftr>`);
    zip.file('word/footer2.xml', `${HEAD}<w:ftr ${W}>${p(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`)}</w:ftr>`);
    return zip.generateAsync({ type: 'nodebuffer' });
}

const PAGE = (before = '', jc = '', cached = '9') => p(`${before ? t(before) : ''}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE  \\* MERGEFORMAT </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${t(cached)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`, jc && `<w:jc w:val="${jc}"/>`);

/**
 * 첫 쪽·짝수 쪽 머리글이 다른 DOCX.
 * @param {{refs?:object, titlePg?:string, land?:boolean, type?:string, pages:string[]}[]} sections refs는 'header.first' 같은 이름 → 글 또는 {page:[앞글, 정렬]}
 */
export async function makeHeaderDocx(sections, { evenAndOdd = false } = {}) {
    const zip = new JSZip();
    const parts = [];
    const body = sections.map(({ refs: used = {}, titlePg = '', land = false, type = '', pages }, i) => {
        const links = Object.entries(used).map(([key, value]) => {
            const [kind, which] = key.split('.');
            const id = `rId${parts.push({ kind, value })}`;
            return `<w:${kind}Reference w:type="${which}" r:id="${id}"/>`;
        }).join('');
        const setup = sect({ refs: links, land, type }).replace('</w:sectPr>', `${titlePg}</w:sectPr>`);
        const last = i === sections.length - 1;
        return pages.map((text, n) => p((n ? br('page') : '') + t(text), !last && n === pages.length - 1 ? setup : '')).join('') + (last ? setup : '');
    }).join('');
    const rel = (id, type, target) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`;
    const relFile = items => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
    const type = name => `application/vnd.openxmlformats-officedocument.wordprocessingml.${name}+xml`;
    zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${type('document.main')}"/><Override PartName="/word/settings.xml" ContentType="${type('settings')}"/>${parts.map(({ kind }, i) => `<Override PartName="/word/part${i + 1}.xml" ContentType="${type(kind)}"/>`).join('')}</Types>`);
    zip.file('_rels/.rels', relFile([rel('rId1', 'officeDocument', 'word/document.xml')]));
    zip.file('word/_rels/document.xml.rels', relFile([...parts.map(({ kind }, i) => rel(`rId${i + 1}`, kind, `part${i + 1}.xml`)), rel('rIdS', 'settings', 'settings.xml')]));
    zip.file('word/settings.xml', `${HEAD}<w:settings ${W}>${evenAndOdd ? '<w:evenAndOddHeaders/>' : ''}</w:settings>`);
    zip.file('word/document.xml', `${HEAD}<w:document ${W}><w:body>${body}</w:body></w:document>`);
    parts.forEach(({ kind, value }, i) => {
        const tag = kind === 'header' ? 'w:hdr' : 'w:ftr';
        zip.file(`word/part${i + 1}.xml`, `${HEAD}<${tag} ${W}>${typeof value === 'string' ? p(value && t(value)) : PAGE(...value.page)}</${tag}>`);
    });
    return zip.generateAsync({ type: 'nodebuffer' });
}
