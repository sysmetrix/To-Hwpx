'use strict';

/**
 * [ODT 표본] LibreOffice가 쓰는 구조를 본떠 만든 ODT.
 * LibreOffice로 저장한 파일이 아니다. 이름 규칙(P1·T1·Text_20_body), 다음 쪽 마스터, 개요 번호,
 * 이어지는 목록, SVG와 PNG를 함께 넣는 그림, 그림 설명 상자 같은 습관만 옮겼다.
 */
const JSZip = require('jszip');
const { makeEmf } = require('./metafile-samples');

const NAMES = {
  office: 'office', style: 'style', text: 'text', table: 'table', draw: 'drawing', svg: 'svg-compatible', fo: 'xsl-fo-compatible', meta: 'meta', number: 'datastyle',
};
const XMLNS = Object.entries(NAMES).map(([prefix, name]) => `xmlns:${prefix}="urn:oasis:names:tc:opendocument:xmlns:${name}:1.0"`).join(' ')
  + ' xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"';
const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const style = (name, family, inner = '', more = '') => `<style:style style:name="${name}" style:family="${family}" ${more}>${inner}</style:style>`;
const textProps = attrs => `<style:text-properties ${attrs}/>`;
const paraProps = attrs => `<style:paragraph-properties ${attrs}/>`;
const p = (body, name = 'Text_20_body') => `<text:p text:style-name="${name}">${body}</text:p>`;
const h = (body, level, name = `Heading_20_${level}`) => `<text:h text:style-name="${name}" text:outline-level="${level}">${body}</text:h>`;
const t = (body, name) => `<text:span text:style-name="${name}">${body}</text:span>`;

/** 압축 파일로 묶는다. files에 null을 주면 그 부분을 뺀다. */
async function packOdt({ content, styles = '', files = {}, mimetype = 'application/vnd.oasis.opendocument.text' }) {
  const zip = new JSZip();
  const parts = {
    mimetype,
    'content.xml': content,
    'styles.xml': styles || null,
    'META-INF/manifest.xml': `${HEAD}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="${mimetype}"/></manifest:manifest>`,
    ...files,
  };
  for (const [name, data] of Object.entries(parts)) if (data !== null) zip.file(name, data, { date: new Date(0) });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const contentXml = (body, automatic = '') => `${HEAD}<office:document-content ${XMLNS} office:version="1.3"><office:automatic-styles>${automatic}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body></office:document-content>`;

function stylesXml() {
  const layout = (name, size, margins, header) => `<style:page-layout style:name="${name}"><style:page-layout-properties ${size} ${margins}/>`
    + `<style:header-style>${header ? '<style:header-footer-properties fo:min-height="0cm" fo:margin-bottom="0.499cm"/>' : ''}</style:header-style>`
    + `<style:footer-style>${header ? '<style:header-footer-properties fo:min-height="0cm" fo:margin-top="0.499cm"/>' : ''}</style:footer-style></style:page-layout>`;
  return `${HEAD}<office:document-styles ${XMLNS} office:version="1.3"><office:styles>
<style:default-style style:family="paragraph">${paraProps('fo:text-align="start"')}${textProps('fo:color="#000000" fo:font-size="12pt" style:font-size-asian="10.5pt" style:use-window-font-color="true"')}</style:default-style>
${style('Standard', 'paragraph', '', 'style:class="text"')}
${style('Text_20_body', 'paragraph', paraProps('fo:margin-bottom="0.247cm" fo:line-height="115%"'), 'style:display-name="Text body" style:parent-style-name="Standard"')}
${style('Heading', 'paragraph', textProps('fo:font-size="14pt" style:font-size-asian="14pt"'), 'style:parent-style-name="Standard"')}
${style('Title', 'paragraph', `${paraProps('fo:text-align="center"')}${textProps('fo:font-size="28pt" fo:font-weight="bold" style:font-weight-asian="bold"')}`, 'style:parent-style-name="Heading"')}
${style('Heading_20_1', 'paragraph', textProps('fo:font-size="130%" style:font-size-asian="130%" fo:font-weight="bold" style:font-weight-asian="bold" fo:color="#1f4e79"'), 'style:display-name="Heading 1" style:parent-style-name="Heading" style:default-outline-level="1"')}
${style('Heading_20_2', 'paragraph', textProps('fo:font-size="115%" fo:font-weight="bold" style:font-weight-asian="bold"'), 'style:display-name="Heading 2" style:parent-style-name="Heading" style:default-outline-level="2"')}
${style('Horizontal_20_Line', 'paragraph', paraProps('fo:border="none" fo:border-bottom="0.06pt solid #808080"'), 'style:parent-style-name="Standard"')}
${style('Caption', 'paragraph', textProps('fo:font-style="italic" style:font-style-asian="italic"'), 'style:parent-style-name="Standard"')}
${style('Strong_20_Emphasis', 'text', textProps('fo:font-weight="bold" style:font-weight-asian="bold"'))}
${style('Internet_20_link', 'text', textProps('fo:color="#000080" style:text-underline-style="solid"'))}
<text:outline-style style:name="Outline"><text:outline-level-style text:level="1" style:num-format="1" style:num-suffix="."/><text:outline-level-style text:level="2" style:num-format="1" text:display-levels="2"/></text:outline-style>
</office:styles><office:automatic-styles>
${layout('Mpm1', 'fo:page-width="21.001cm" fo:page-height="29.7cm" style:print-orientation="portrait"', 'fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2.5cm" fo:margin-right="2cm"', true)}
${layout('Mpm2', 'fo:page-width="29.7cm" fo:page-height="21.001cm" style:print-orientation="landscape"', 'fo:margin="1.5cm"', false)}
${style('MP1', 'paragraph', paraProps('fo:text-align="end"'), 'style:parent-style-name="Standard"')}
${style('P1', 'paragraph', paraProps('fo:text-align="center"'), 'style:parent-style-name="Standard"')}
</office:automatic-styles><office:master-styles>
<style:master-page style:name="Standard" style:page-layout-name="Mpm1"><style:header>${p('둘째 쪽부터의 머리글', 'P1')}</style:header><style:footer>${p('쪽 <text:page-number text:select-page="current">2</text:page-number> / <text:page-count>4</text:page-count>', 'MP1')}</style:footer></style:master-page>
<style:master-page style:name="First_20_Page" style:page-layout-name="Mpm1" style:next-style-name="Standard"><style:header>${p('표지 머리글', 'P1')}</style:header></style:master-page>
<style:master-page style:name="Landscape" style:page-layout-name="Mpm2"/>
</office:master-styles></office:document-styles>`;
}

const AUTOMATIC = [
  style('P1', 'paragraph', '', 'style:parent-style-name="Title" style:master-page-name="First_20_Page"'),
  style('P2', 'paragraph', paraProps('fo:break-before="page"'), 'style:parent-style-name="Text_20_body"'),
  style('P3', 'paragraph', paraProps('fo:text-align="end"'), 'style:parent-style-name="Text_20_body"'),
  style('P4', 'paragraph', '', 'style:parent-style-name="Text_20_body" style:master-page-name="Landscape"'),
  style('P5', 'paragraph', paraProps('fo:background-color="#fff2cc"'), 'style:parent-style-name="Text_20_body"'),
  style('P6', 'paragraph', `${paraProps('fo:text-align="center"')}${textProps('fo:color="#ffffff" fo:font-weight="bold" style:font-weight-asian="bold"')}`, 'style:parent-style-name="Standard"'),
  style('P7', 'paragraph', paraProps('fo:text-align="center"'), 'style:parent-style-name="Standard"'),
  style('T1', 'text', textProps('style:font-weight-asian="bold"')),
  style('T2', 'text', textProps('fo:font-style="italic" style:font-style-asian="italic" style:text-underline-style="solid"')),
  style('T3', 'text', textProps('style:text-line-through-style="solid" fo:color="#c00000"')),
  style('T4', 'text', textProps('fo:background-color="#ffff00"')),
  style('T5', 'text', textProps('style:text-position="super 58%"')),
  style('T6', 'text', textProps('style:text-position="sub 58%"')),
  style('T7', 'text', textProps('text:display="none"')),
  style('T8', 'text', textProps('fo:font-size="150%"')),
  style('fr1', 'graphic', '<style:graphic-properties style:horizontal-pos="center"/>'),
  style('fr2', 'graphic', '<style:graphic-properties style:horizontal-pos="from-left"/>'),
  style('Sect1', 'section', '<style:section-properties><style:columns fo:column-count="2" fo:column-gap="1cm"><style:column-sep style:width="0.009cm"/></style:columns></style:section-properties>'),
  style('Table1', 'table', '<style:table-properties style:width="16cm" table:align="center"/>'),
  style('Table1.A', 'table-column', '<style:table-column-properties style:column-width="4cm" style:rel-column-width="16384*"/>'),
  style('Table1.C', 'table-column', '<style:table-column-properties style:column-width="8cm" style:rel-column-width="32767*"/>'),
  style('Table1.1', 'table-row', '<style:table-row-properties style:min-row-height="1cm" fo:background-color="#1f4e79"/>'),
  style('Table1.A1', 'table-cell', '<style:table-cell-properties style:vertical-align="middle" fo:padding="0.097cm" fo:border="0.5pt solid #000000"/>'),
  style('Table1.B2', 'table-cell', '<style:table-cell-properties fo:background-color="#e2efda" fo:padding="0.097cm"/>'),
  `<text:list-style style:name="L1">${[['1', '', '.'], ['a', '', ')'], ['가', '(', ')']].map(([format, before, after], i) => `<text:list-level-style-number text:level="${i + 1}" style:num-format="${format}" style:num-prefix="${before}" style:num-suffix="${after}" loext:num-list-format="${before}%${i + 1}%${after}"/>`).join('')}</text:list-style>`,
  '<text:list-style style:name="L2"><text:list-level-style-bullet text:level="1" text:bullet-char="※"/><text:list-level-style-bullet text:level="2" text:bullet-char="\uE00A"/></text:list-style>',
].join('');

const PICTURE = '<draw:image xlink:href="Pictures/a.svg" xlink:type="simple" loext:mime-type="image/svg+xml"/><draw:image xlink:href="Pictures/a.png" xlink:type="simple"/>';

function richBody() {
  const cell = (body, attrs = 'table:style-name="Table1.A1"') => `<table:table-cell ${attrs} office:value-type="string">${body}</table:table-cell>`;
  const item = (body, attrs = '') => `<text:list-item ${attrs}>${body}</text:list-item>`;
  return [
    '<office:forms/><text:tracked-changes><text:changed-region><text:deletion>', p('지운비밀'), '</text:deletion></text:changed-region></text:tracked-changes><text:sequence-decls/>',
    p('오픈 문서 표본', 'P1'),
    p('표지 글'),
    p('둘째 쪽의 첫 문단', 'P2'),
    h('추진 배경', 1),
    p(`여러   칸은\n    하나로<text:s text:c="3"/>세 칸 ${t('굵은 한글', 'T1')} ${t('bold', 'T1')} ${t('기울임 밑줄', 'T2')} ${t('빨간 취소선', 'T3')} ${t('바탕색', 'T4')} m${t('2', 'T5')} H${t('2', 'T6')}O ${t('큰 글자', 'T8')}${t('숨긴비밀', 'T7')}`),
    p(`<text:a xlink:type="simple" xlink:href="https://example.com/?a=1&amp;b=2" text:style-name="Internet_20_link">누리집</text:a> <text:a xlink:type="simple" xlink:href="javascript:alert(1)">위험한 주소</text:a><text:tab/>탭 뒤<text:line-break/>다음 줄<office:annotation office:name="1"><dc:creator>검토자</dc:creator>${p('주석비밀')}</office:annotation><office:annotation-end office:name="1"/>`),
    h('세부 배경', 2), h('다른 배경', 2), h('추진 내용', 1),
    `<text:list xml:id="list1" text:style-name="L1">${item(p('하나'))}${item(`${p('둘')}<text:list>${item(p('둘의 가'))}${item(`${p('둘의 나')}<text:list>${item(p('셋째 수준'))}</text:list>`)}</text:list>`)}</text:list>`,
    p('목록 사이의 문단'),
    `<text:list text:continue-list="list1" text:style-name="L1">${item(`${p('이어서 셋')}${p('번호 없는 둘째 문단')}`)}${item(p('열로 건너뜀'), 'text:start-value="10"')}</text:list>`,
    `<text:list text:style-name="L1">${item(p('새로 하나'))}</text:list>`,
    `<text:list text:style-name="L2">${item(`${p('참고')}<text:list>${item(p('기호 글꼴'))}</text:list>`)}</text:list>`,
    p('', 'Horizontal_20_Line'),
    p('바탕이 있는 문단', 'P5'),
    `<table:table table:name="표1" table:style-name="Table1"><table:table-column table:style-name="Table1.A" table:number-columns-repeated="2"/><table:table-column table:style-name="Table1.C"/>`
      + `<table:table-header-rows><table:table-row table:style-name="Table1.1">${cell(p('구분', 'P6'), 'table:style-name="Table1.A1" table:number-columns-spanned="2"')}<table:covered-table-cell/>${cell(p('내용', 'P6'))}</table:table-row></table:table-header-rows>`
      + `<table:table-row>${cell(p('묶음', 'Standard'), 'table:style-name="Table1.B2" table:number-rows-spanned="2"')}${cell(p('가', 'Standard'))}${cell(p('첫 문단', 'Standard') + p('오른쪽', 'P3') + `<text:list text:style-name="L1">${item(p('칸 안 목록', 'Standard'))}</text:list>`)}</table:table-row>`
      + `<table:table-row><table:covered-table-cell/>${cell(p('나', 'Standard'))}${cell(p(`<draw:frame text:anchor-type="as-char" svg:width="1cm" svg:height="1cm">${PICTURE}</draw:frame>`, 'P7'))}</table:table-row></table:table>`,
    p(`<draw:frame draw:style-name="fr1" text:anchor-type="paragraph" svg:width="6cm" svg:height="3cm"><draw:text-box fo:min-height="3cm">${p(`<draw:frame draw:style-name="fr1" text:anchor-type="paragraph" svg:width="2in" svg:height="36pt">${PICTURE}<svg:title>제목</svg:title><svg:desc>그림의 설명</svg:desc></draw:frame>그림 <text:sequence text:name="Drawing">1</text:sequence>: 빨간 점`, 'Caption')}</draw:text-box></draw:frame>그림이 달린 문단`),
    p('<draw:frame draw:style-name="fr2" text:anchor-type="paragraph" svg:width="30mm"><draw:image xlink:href="./Pictures/b.emf"/></draw:frame>'),
    p('<draw:frame svg:width="1cm" svg:height="1cm"><draw:image xlink:href="https://example.com/remote.png"/><svg:desc>인터넷 그림</svg:desc></draw:frame>원격 그림 문단'),
    p(`각주${'<text:note text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>'}${p('각주의 첫 줄')}${p('각주의 둘째 줄')}</text:note-body></text:note>와 미주<text:note text:note-class="endnote"><text:note-citation>i</text:note-citation><text:note-body>${p('미주의 글')}</text:note-body></text:note>.`),
    p('넓이는 <draw:frame text:anchor-type="as-char"><draw:object xlink:href="./Object 1"/><draw:image xlink:href="./ObjectReplacements/Object 1"/></draw:frame> 이다.'),
    p('<draw:frame svg:width="3cm" svg:height="2cm"><draw:object xlink:href="./Object 2"/><draw:image xlink:href="./ObjectReplacements/Object 2"/></draw:frame>'),
    p(`도형 문단<draw:custom-shape text:anchor-type="paragraph">${p('도형 안의 글')}<draw:enhanced-geometry/></draw:custom-shape><draw:line text:anchor-type="paragraph"/>`),
    `<text:section text:style-name="Sect1" text:name="단">${p('두 단으로 된 글')}${p('두 단의 둘째 문단')}</text:section>`,
    `<text:section text:display="none">${p('숨긴 구획의 글')}</text:section>`,
    p('가로 쪽의 글', 'P4'),
  ].join('');
}

/** 옮기는 것과 버리는 것을 두루 담은 표본 */
function makeRichOdt() {
  const math = '<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><semantics><mrow><mi>S</mi><mo>=</mo><mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></mfrac><msup><mi>h</mi><mn>2</mn></msup></mrow><annotation encoding="StarMath 5.0">S = {a+b} over 2 h^2</annotation></semantics></math>';
  return packOdt({
    content: contentXml(richBody(), AUTOMATIC), styles: stylesXml(),
    files: {
      'Pictures/a.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>', 'Pictures/a.png': PNG, 'Pictures/b.emf': makeEmf(),
      'Object 1/content.xml': `${HEAD}${math}`, 'ObjectReplacements/Object 1': PNG,
      'Object 2/content.xml': contentXml(''), 'ObjectReplacements/Object 2': 'VCLMTF',
    },
  });
}

/** 오른쪽에 띄운 로고, 왼쪽 쪽 전용 머리글, 빈 첫 쪽, 쪽 번호가 가운데인 바닥글. 그림은 Pictures/l.png */
function headerStyles() {
    const page = '<text:page-number text:select-page="current">3</text:page-number>';
    const tabs = '<style:paragraph-properties><style:tab-stops><style:tab-stop style:position="8.5cm" style:type="center"/><style:tab-stop style:position="17cm" style:type="right"/></style:tab-stops></style:paragraph-properties>';
    const more = 'style:parent-style-name="Standard"';
    const band = name => `<style:${name}-style><style:header-footer-properties fo:min-height="0.5cm" fo:margin-${name === 'header' ? 'bottom' : 'top'}="0.5cm"/></style:${name}-style>`;
    return `${HEAD}<office:document-styles ${XMLNS} office:version="1.3"><office:styles>${style('Standard', 'paragraph')}</office:styles><office:automatic-styles>${style('H', 'paragraph', tabs, more)}${style('R', 'paragraph', paraProps('fo:text-align="end"'), more)}`
        + style('fr1', 'graphic', '<style:graphic-properties style:vertical-pos="top" style:vertical-rel="paragraph" style:horizontal-pos="right" style:horizontal-rel="paragraph"/>')
        + `<style:page-layout style:name="L"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="1.5cm" fo:margin-bottom="1.5cm" fo:margin-left="2cm" fo:margin-right="2cm"/>${band('header')}${band('footer')}</style:page-layout></office:automatic-styles>`
        + `<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="L"><style:header>${p('기관명<draw:frame draw:style-name="fr1" text:anchor-type="paragraph" svg:width="3cm" svg:height="1cm"><draw:image xlink:href="Pictures/l.png"/></draw:frame>', 'H')}</style:header><style:header-left>${p('짝수 쪽', 'R')}</style:header-left><style:header-first>${p('', 'H')}</style:header-first>`
        + `<style:footer>${p(`담당 부서<text:tab/>- ${page} -<text:tab/>연락처`, 'H')}</style:footer></style:master-page></office:master-styles></office:document-styles>`;
}

module.exports = { makeRichOdt, packOdt, contentXml, headerStyles, paragraph: p };
