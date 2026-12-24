/* 검사에 쓰는 DOCX 표본. 파일로 두지 않고 그때그때 만든다. */
'use strict';

const JSZip = require('jszip');

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const run = (text, rPr = '') => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const para = (body, pPr = '') => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${body}</w:p>`;

/** 본문과 부속 파일(styles·numbering·footnotes·comments·header1)로 DOCX 한 벌을 만든다. */
async function packDocx({ body, parts = {} }) {
  const kinds = { styles: 'styles', numbering: 'numbering', footnotes: 'footnotes', comments: 'comments', header1: 'header' };
  const names = Object.keys(parts);
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${names
    .map(name => `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kinds[name]}+xml"/>`).join('')}</Types>`);
  const rels = items => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
  zip.file('_rels/.rels', rels([['rId1', 'officeDocument', 'word/document.xml']]));
  zip.file('word/_rels/document.xml.rels', rels(names.map(name => [name, kinds[name], `${name}.xml`])));
  zip.file('word/document.xml', `${HEAD}<w:document ${NS}><w:body>${body}</w:body></w:document>`);
  for (const [name, xml] of Object.entries(parts)) zip.file(`word/${name}.xml`, `${HEAD}${xml.replace(/^<w:(\w+)/, `<w:$1 ${NS}`)}`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** 숨긴 글이 들어갈 수 있는 자리마다 '비밀'을 넣은 문서. 결과에 '비밀'이 한 글자도 나오면 안 된다. */
function makeHiddenDocx() {
  const HIDE = '<w:vanish/>';
  const gone = para(run('비밀 문단', HIDE), `<w:rPr>${HIDE}</w:rPr>`);
  const cell = (inner, tcPr = '') => `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/>${tcPr}</w:tcPr>${inner}</w:tc>`;
  const item = (body, rPr = '') => para(body, `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>${rPr}`);
  const field = kind => `<w:r><w:rPr>${HIDE}</w:rPr><w:fldChar w:fldCharType="${kind}"/></w:r>`;
  return packDocx({
    body: [
      para(run('제목') + run(' 비밀', HIDE), '<w:pStyle w:val="Heading1"/>'),
      para(run('앞 ') + run('비밀 하나 ', HIDE) + run('비밀 둘 ', '<w:rStyle w:val="Secret"/>') + run('보이는 표시 ', '<w:rStyle w:val="Secret"/><w:vanish w:val="0"/>') + run('목차 글 ', '<w:webHidden/>') + run('뒤')
        + '<w:r><w:rPr><w:vanish/></w:rPr><w:br/><w:footnoteReference w:id="3"/></w:r>'),
      gone,
      para(run('비밀 스타일'), '<w:pStyle w:val="SecretPara"/>'),
      para(run('스타일을 푼 글', '<w:vanish w:val="false"/>'), '<w:pStyle w:val="SecretPara"/>'),
      item(run('첫째')), item(run('비밀 항목', HIDE), `<w:rPr>${HIDE}</w:rPr>`), item(run('둘째')),
      para(run('각주가 있는 글') + '<w:r><w:footnoteReference w:id="2"/></w:r><w:r><w:commentReference w:id="1"/></w:r>'),
      para(field('begin') + '<w:r><w:instrText> PAGE </w:instrText></w:r>' + field('separate') + run('필드 결과') + field('end')),
      `<w:tbl><w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid>
        <w:tr>${cell(para(run('칸 ', '') + run('비밀', HIDE + '<w:color w:val="FF0000"/>')))}${cell(gone + para(run('보이는 둘째 문단')))}</w:tr>
        <w:tr><w:trPr><w:hidden/></w:trPr>${cell(gone)}${cell(gone)}</w:tr>
        <w:tr>${cell(gone)}${cell(para(run('끝 칸')))}</w:tr></w:tbl>`,
      `<w:sectPr><w:headerReference w:type="default" r:id="header1"/></w:sectPr>`,
    ].join(''),
    parts: {
      styles: `<w:styles><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="character" w:styleId="Secret"><w:name w:val="Secret"/><w:rPr>${HIDE}</w:rPr></w:style>`
        + `<w:style w:type="paragraph" w:styleId="Base"><w:name w:val="Base"/><w:rPr>${HIDE}</w:rPr></w:style><w:style w:type="paragraph" w:styleId="SecretPara"><w:name w:val="SecretPara"/><w:basedOn w:val="Base"/></w:style></w:styles>`,
      numbering: '<w:numbering><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
      footnotes: `<w:footnotes><w:footnote w:id="2">${para(run('각주 ') + run('비밀', HIDE) + run('내용'))}</w:footnote><w:footnote w:id="3">${para(run('비밀 각주'))}</w:footnote></w:footnotes>`,
      comments: `<w:comments><w:comment w:id="1" w:author="검토자">${para(run('메모') + run('비밀', HIDE))}</w:comment></w:comments>`,
      header1: `<w:hdr>${para(run('머리글') + run(' 비밀', HIDE))}</w:hdr>`,
    },
  });
}

const line = (name, value) => { const [kind, size = 4, color = 'auto'] = value.split(':'); return `<w:${name} w:val="${kind}" w:sz="${size}" w:space="0" w:color="${color}"/>`; };
const borders = (tag, sides) => `<w:${tag}>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].filter(name => sides[name]).map(name => line(name, sides[name])).join('')}</w:${tag}>`;

/** 표 셋: 표 스타일(머리행·첫 열·줄무늬), 맞닿은 칸의 선이 다른 표, 테두리 없는 표 */
function makeBorderDocx() {
  const all = value => Object.fromEntries(['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(name => [name, value]));
  const cell = (text, sides, more = '', rPr = '') => `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/>${more}${sides ? borders('tcBorders', sides) : ''}</w:tcPr>${para(run(text, rPr))}</w:tc>`;
  const table = (tblPr, rows) => `<w:tbl><w:tblPr>${tblPr}</w:tblPr><w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid>${rows.map(cells => `<w:tr>${cells.join('')}</w:tr>`).join('')}</w:tbl>`;
  const part = (type, tcPr, rPr = '') => `<w:tblStylePr w:type="${type}">${rPr && `<w:rPr>${rPr}</w:rPr>`}<w:tcPr>${tcPr}</w:tcPr></w:tblStylePr>`;
  return packDocx({
    body: [
      table('<w:tblStyle w:val="Child"/><w:tblLook w:val="04A0"/>', [
        [cell('머리 1'), cell('머리 2'), cell('머리 3')],
        [cell('굵은 첫 열'), cell('줄무늬', null, '', '<w:color w:val="FF0000"/>'), cell('파랑', null, '<w:shd w:val="clear" w:color="auto" w:fill="1F3864"/>')],
        [cell('얇은 첫 열', null, '', '<w:b w:val="0"/>'), cell('흰 줄'), cell('끝')],
      ]),
      para(run('사이')),
      table(borders('tblBorders', all('single:4')), [
        [cell('위', { bottom: 'single:12:FF0000' }), cell('나', { bottom: 'nil' }), cell('다')],
        [cell('아래', { top: 'single:24:0000FF' }), cell('없음', { top: 'nil', left: 'nil', right: 'nil', bottom: 'nil' }), cell('세로', { bottom: 'nil' }, '<w:vMerge w:val="restart"/>')],
        [cell('라'), cell('마'), cell('', { bottom: 'double:4:00B050' }, '<w:vMerge/>')],
      ]),
      para(run('사이')),
      table('', [[cell('가'), cell('나', { top: 'dashed:8', left: 'dotted:8' }), cell('다')]]),
    ].join(''),
    parts: {
      styles: `<w:styles><w:style w:type="table" w:styleId="Parent"><w:name w:val="Parent"/><w:tblPr>${borders('tblBorders', all('single:4:45B0E1'))}</w:tblPr>${part('firstRow', '<w:shd w:val="clear" w:color="auto" w:fill="00B050"/>')}</w:style>`
        + `<w:style w:type="table" w:styleId="Child"><w:name w:val="Child"/><w:basedOn w:val="Parent"/><w:tblPr><w:tblStyleRowBandSize w:val="1"/></w:tblPr>${part('firstRow', borders('tcBorders', { bottom: 'single:12:156082', insideV: 'nil' }) + '<w:shd w:val="clear" w:color="auto" w:fill="156082"/>', '<w:b/><w:color w:val="FFFFFF"/>')}`
        + `${part('firstCol', '<w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/>', '<w:b/>')}${part('lastRow', '<w:shd w:val="clear" w:color="auto" w:fill="FF00FF"/>')}${part('band1Horz', '<w:shd w:val="clear" w:color="auto" w:fill="C1E4F5"/>')}</w:style></w:styles>`,
    },
  });
}

module.exports = { packDocx, para, run, makeHiddenDocx, makeBorderDocx };
