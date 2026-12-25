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

/** 스타일에 걸린 번호: 글머리·번호·제목 번호, 번호를 뺀 문단, 고친 내용 추적의 옛 번호, 목록 스타일을 거친 번호, 글자 없는 수준 */
function makeListStyleDocx() {
  const style = (id, name, pPr = '', rPr = '', base = '') => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${base && `<w:basedOn w:val="${base}"/>`}<w:pPr>${pPr}</w:pPr><w:rPr>${rPr}</w:rPr></w:style>`;
  const num = (id, level) => `<w:numPr>${level === undefined ? '' : `<w:ilvl w:val="${level}"/>`}${id === '' ? '' : `<w:numId w:val="${id}"/>`}</w:numPr>`;
  const lvl = (level, fmt, text, ind, linked = '') => `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/>${linked && `<w:pStyle w:val="${linked}"/>`}<w:lvlText w:val="${text}"/><w:pPr><w:ind w:left="${ind}" w:hanging="400"/></w:pPr></w:lvl>`;
  const p = (text, id, more = '', rPr = '') => para(run(text, rPr), `<w:pStyle w:val="${id}"/>${more}`);
  return packDocx({
    body: [
      p('배경', 'H1'), p('세부', 'H2'), p('점 하나', 'LB'), p('점 둘', 'LB2'), p('들여 쓴 점', 'LBI'), p('네모', 'SQ'),
      p('번호 하나', 'LN'), p('번호 둘', 'LN'), p('번호 뺌', 'LN', num('0', 0)),
      p('옛 번호', 'Plain', `<w:pPrChange w:id="1" w:author="a"><w:pPr>${num('2')}</w:pPr></w:pPrChange>`),
      p('링크 목록', 'Plain', num('6')), p('글자 없는 수준', 'Plain', num('5', 0)), p('부제', 'Sub'),
      p('내용', 'H1'), p('흰 제목', 'H2', '', '<w:color w:val="FFFFFF"/>'), p('직접 번호 제목', 'H3', num('4', 0)), p('끝', 'Plain'),
    ].join(''),
    parts: {
      styles: `<w:styles><w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>${style('Plain', 'Plain')}`
        + style('H1', 'heading 1', num('1'), '<w:sz w:val="32"/>') + style('H2', 'heading 2', num('1', 1), '<w:b/><w:sz w:val="28"/>') + style('H3', 'heading 3', '', '<w:sz w:val="24"/>')
        + style('LB', 'List Bullet', num('2')) + style('LB2', 'List Bullet 2', num('2')) + style('LBI', 'My Bullet', '<w:ind w:left="1400" w:hanging="400"/>', '', 'LB') + style('SQ', 'Square', num('3'))
        + style('LN', 'List Number', num('4')) + style('Sub', 'Lead', num('', 1))
        + '<w:style w:type="numbering" w:styleId="NumStyle"><w:name w:val="NumStyle"/><w:pPr><w:numPr><w:numId w:val="7"/></w:numPr></w:pPr></w:style></w:styles>',
      numbering: `<w:numbering><w:abstractNum w:abstractNumId="0">${lvl(0, 'decimal', '제%1장', 400, 'H1')}${lvl(1, 'decimal', '%1.%2', 800, 'H2')}</w:abstractNum>`
        + `<w:abstractNum w:abstractNumId="1">${lvl(0, 'bullet', '\uF06C', 600)}</w:abstractNum><w:abstractNum w:abstractNumId="2">${lvl(0, 'bullet', '□', 600)}</w:abstractNum><w:abstractNum w:abstractNumId="3">${lvl(0, 'decimal', '%1.', 600)}</w:abstractNum>`
        + `<w:abstractNum w:abstractNumId="4">${lvl(0, 'none', '', 600)}</w:abstractNum><w:abstractNum w:abstractNumId="5"><w:numStyleLink w:val="NumStyle"/></w:abstractNum><w:abstractNum w:abstractNumId="6"><w:styleLink w:val="NumStyle"/>${lvl(0, 'ganada', '%1)', 600)}</w:abstractNum>`
        + `${[0, 1, 2, 3, 4, 5, 6].map(id => `<w:num w:numId="${id + 1}"><w:abstractNumId w:val="${id}"/></w:num>`).join('')}</w:numbering>`,
    },
  });
}

/** 문단 모양: 들여쓰기·내어쓰기·간격(큰 쪽만·같은 스타일 사이 없음)·줄 간격 네 종류·탭·번호·빈 문단·표 스타일의 간격 */
function makeSpacingDocx() {
  const LONG = '여러 줄로 이어지는 긴 글입니다. 둘째 줄이 어디에서 시작하는지 보려고 일부러 길게 적었습니다. 한 번 더 이어 적어 석 줄이 되게 합니다. 이만하면 충분히 깁니다.';
  const spacing = values => `<w:spacing ${Object.entries(values).map(([key, value]) => `w:${key}="${value}"`).join(' ')}/>`;
  const item = (text, level = 0) => para(run(text), `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr>`);
  const cell = inner => `<w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>${inner}</w:tc>`;
  return packDocx({
    body: [
      para(run('큰 제목'), '<w:pStyle w:val="Heading1"/>'),
      para(run('기본 문단 하나. ' + LONG)),
      para(run('첫 줄 들여쓰기. ' + LONG), '<w:wordWrap w:val="0"/><w:ind w:firstLine="400"/>'),
      para(run('내어쓰기. ' + LONG), '<w:ind w:left="1000" w:right="600" w:hanging="600"/>'),
      para(run('양쪽 맞춤. ' + LONG), `${spacing({ before: 480, after: 0 })}<w:jc w:val="both"/>`),
      '<w:p/>',
      para(run('고정 줄 간격 25pt. ' + LONG), spacing({ line: 500, lineRule: 'exact' })),
      para(run('두 줄 간격. ' + LONG), spacing({ line: 480, lineRule: 'auto' })),
      para(run('최소 30pt. ' + LONG), spacing({ line: 600, lineRule: 'atLeast' })),
      item('번호 항목. ' + LONG), item('둘째 항목'), item('아래 수준 항목. ' + LONG, 1), item('셋째 항목'),
      para(run('목차 줄') + '<w:r><w:tab/></w:r>' + run('12'), '<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9000"/></w:tabs>'),
      `<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/><w:tblW w:w="9000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>
        <w:tr>${cell(para(run('표 안의 글')))}${cell(para(run('가운데'), '<w:jc w:val="center"/>'))}</w:tr>
        <w:tr>${cell(para(run('첫 문단')) + para(run('둘째 문단'), spacing({ before: 120 })))}${cell('<w:p/>')}</w:tr></w:tbl>`,
      para(run('표 다음 문단')),
      '<w:p/>',
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>',
    ].join(''),
    parts: {
      styles: '<w:styles><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕" w:hAnsi="맑은 고딕"/><w:sz w:val="20"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
        + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
        + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="280" w:after="80"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:sz w:val="32"/></w:rPr></w:style>'
        + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>'
        + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
        + `<w:style w:type="table" w:styleId="Grid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:tblPr>${borders('tblBorders', { top: 'single', left: 'single', bottom: 'single', right: 'single', insideH: 'single', insideV: 'single' })}</w:tblPr></w:style></w:styles>`,
      numbering: '<w:numbering><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="800" w:hanging="400"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="ganada"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1200" w:hanging="400"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
    },
  });
}

module.exports = { packDocx, para, run, makeHiddenDocx, makeListStyleDocx, makeBorderDocx, makeSpacingDocx };
