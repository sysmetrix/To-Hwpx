'use strict';

/** 전자책 표본을 만든다: node tests/make-epub-fixtures.js
 *  tests/fixtures/epub2.epub · epub3.epub. 글과 그림은 모두 이 파일에서 만든 것이다. */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const JSZip = require('jszip');

/** 단색 바탕에 띠가 있는 PNG */
function makePng(width, height, [r, g, b]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const stripe = Math.floor(y * 8 / height) === 5;
    for (let x = 0; x < width; x++) raw.set(stripe ? [255, 255, 255] : [r, g, b], y * (width * 3 + 1) + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const CONTAINER = '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';

/** @param {Record<string, string|Buffer|null>} files null이면 그 파일을 넣지 않는다 */
async function zipEpub(files) {
  const zip = new JSZip();
  const date = new Date(Date.UTC(2026, 0, 1));
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE', date });
  for (const [name, data] of Object.entries({ 'META-INF/container.xml': CONTAINER, ...files })) {
    if (data !== null) zip.file(name, data, { date, createFolders: false });
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** 장만 주면 나머지를 채운 작은 책. 시험이 함께 쓴다. */
function opf({ version = '3.0', title = '시험 책', items = [], spine = [], meta = '' }) {
  const manifest = items.map(([id, href, type = 'application/xhtml+xml', extra = '']) => `<item id="${id}" href="${href}" media-type="${type}" ${extra}/>`).join('\n    ');
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${version}" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:identifier id="uid">urn:uuid:00000000-0000-4000-8000-000000000001</dc:identifier><dc:title>${title}</dc:title><dc:language>ko</dc:language>${meta}
  </metadata>
  <manifest>
    ${manifest}
  </manifest>
  <spine${version[0] === '2' ? ' toc="ncx"' : ''}>${spine.map(item => (Array.isArray(item) ? `<itemref idref="${item[0]}" ${item[1]}/>` : `<itemref idref="${item}"/>`)).join('')}</spine>
</package>`;
}

const page = (title, body, attrs = '') => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="ko">
<head>${title ? `<title>${title}</title>` : '<title/>'}<script src="../x.js"/><link rel="stylesheet" href="../style.css"/></head>
<body${attrs}>
${body}
</body>
</html>`;
const page2 = (title, body) => page(title, body)
  .replace('<!DOCTYPE html>', '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">')
  .replace(' xmlns:epub="http://www.idpf.org/2007/ops"', '');

const TABLE = '<table><caption>표 1. 계절별 방문객</caption><thead><tr><th>계절</th><th>방문객</th><th>비고</th></tr></thead><tbody><tr><td>봄</td><td>1,200명</td><td rowspan="2">축제 기간</td></tr><tr><td>여름</td><td>2,350명</td></tr><tr><td colspan="2">합계 3,550명</td><td><b>잠정</b></td></tr></tbody></table>';

function epub3() {
  return zipEpub({
    'OEBPS/content.opf': opf({
      title: '바닷가 마을 이야기', meta: '<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>',
      items: [['cover', 'text/cover.xhtml', undefined, 'properties="svg"'], ['nav', 'nav.xhtml', undefined, 'properties="nav"'],
        ['c1', 'text/chapter1.xhtml'], ['c2', 'text/2%EC%9E%A5.xhtml'], ['c3', 'text/chapter3.xhtml'], ['notes', 'text/notes.xhtml'], ['extra', 'text/extra.xhtml'],
        ['coverimg', 'images/cover.png', 'image/png', 'properties="cover-image"'], ['map', 'images/마을%20지도.png', 'image/png'], ['orn', 'images/ornament.png', 'image/png'], ['css', 'style.css', 'text/css']],
      spine: ['cover', 'nav', 'c1', ['extra', 'linear="no"'], 'c2', 'c3', 'notes'],
    }),
    'OEBPS/style.css': 'body { line-height: 1.8 }',
    'OEBPS/nav.xhtml': page('차례', '<nav epub:type="toc" id="toc"><h1>차례</h1><ol><li><a href="text/chapter1.xhtml">첫째 장</a></li><li><a href="text/2%EC%9E%A5.xhtml">둘째 장</a></li><li><a href="text/chapter3.xhtml">셋째 장</a></li></ol></nav>'),
    'OEBPS/text/cover.xhtml': page('표지', '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100%" height="100%" viewBox="0 0 600 800"><title>표지 그림</title><image width="600" height="800" xlink:href="../images/cover.png"/></svg>', ' epub:type="cover"'),
    'OEBPS/text/chapter1.xhtml': page('', `<section epub:type="chapter"><h1>첫째 장. 등대</h1>
<p>마을 끝에는 오래된 등대<a epub:type="noteref" href="#fn1">1</a>가 있다. 아침마다 <em>안개</em>가 걷히면 <strong>붉은 지붕</strong>이 보인다.</p>
<p/>
<p>할머니는 등대를 <ruby>燈臺<rp>(</rp><rt>등대</rt><rp>)</rp></ruby>라고 적었다.&nbsp;자세한 내용은 <a href="2%EC%9E%A5.xhtml#market">둘째 장</a>과 <a href="https://example.com/light">누리집</a>에 있다.</p>
<p class="ornament"><img src="../images/ornament.png" alt="장식"/></p>
<aside epub:type="sidebar"><p>곁글: 등대는 하루에 두 번 불을 밝힌다.</p></aside>
<aside epub:type="footnote" id="fn1"><p>1. 1920년대에 세운 것으로 전해진다. <a epub:type="backlink" href="#ref1">↩</a></p></aside>
</section>`),
    'OEBPS/text/2장.xhtml': page('둘째 장', `<h1 id="market">둘째 장. 시장</h1>
<p>장날은 닷새마다 선다<sup><a role="doc-noteref" href="notes.xhtml#n1">2</a></sup>. 파는 것은 다음과 같다.</p>
<ul><li>말린 생선<ul><li>멸치</li><li>오징어</li></ul></li><li>미역과 다시마</li><li>손으로 짠 그물</li></ul>
<ol start="3"><li>세 번째로 넓은 골목</li><li>네 번째로 오래된 가게</li></ol>
${TABLE}
<p>표에서 보듯 여름에 사람이 가장 많다.</p>`),
    'OEBPS/text/chapter3.xhtml': page('셋째 장', `<a id="start"/><h1>셋째 장. 지도</h1>
<figure><img src="../images/%EB%A7%88%EC%9D%84%20%EC%A7%80%EB%8F%84.png" alt="마을 지도"/><figcaption>그림 1. 마을 지도</figcaption></figure>
<blockquote><p>길은 모두 바다로 이어진다.</p></blockquote>
<p>지도의 북쪽이 등대이다<a epub:type="noteref" href="notes.xhtml#n2">3</a>.</p>
<p class="ornament"><img src="../images/ornament.png" alt="장식"/></p>`),
    'OEBPS/text/notes.xhtml': page('주석', '<section epub:type="endnotes" role="doc-endnotes"><h2>주석</h2><ol><li id="n1" epub:type="endnote"><p>끝자리가 3일과 8일인 날이다. <a role="doc-backlink" href="2%EC%9E%A5.xhtml">돌아가기</a></p></li><li id="n2" epub:type="endnote"><p>실제 방위와 조금 다르다.</p></li></ol></section>'),
    'OEBPS/text/extra.xhtml': page('더 읽기', '<h1>더 읽기</h1><p>차례 밖에 둔 글이다.</p>'),
    'OEBPS/images/cover.png': makePng(600, 800, [20, 108, 99]),
    'OEBPS/images/마을 지도.png': makePng(480, 300, [214, 170, 92]),
    'OEBPS/images/ornament.png': makePng(120, 24, [90, 90, 90]),
  });
}

function epub2() {
  return zipEpub({
    'OEBPS/content.opf': opf({
      version: '2.0', title: '산골 학교 &amp; 아이들', meta: '<meta name="cover" content="coverimg"/>',
      items: [['ncx', 'toc.ncx', 'application/x-dtbncx+xml'], ['cover', 'cover.html'], ['c1', 'ch1.html'], ['c2', 'ch2.html'], ['c3', 'ch3.html'], ['coverimg', 'img/cover.png', 'image/png'], ['p1', 'img/school.png', 'image/png']],
      spine: [['cover', 'linear="no"'], 'c1', 'c2', 'c3'],
    }),
    'OEBPS/toc.ncx': '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head/><docTitle><text>산골 학교</text></docTitle><navMap><navPoint id="n1" playOrder="1"><navLabel><text>목차에만 있는 글</text></navLabel><content src="ch1.html"/></navPoint></navMap></ncx>',
    'OEBPS/cover.html': page2('표지', '<div><img src="img/cover.png" alt="표지"/></div>'),
    'OEBPS/ch1.html': page2('1장', '<h2>1장 개학</h2><p>첫눈이 온 날 학교 문이 열렸다.<a href="#note1" id="r1">[1]</a></p><p>교실에는 난로가 하나 있었다.<br/>아이들은 그 옆에 모였다.</p><hr/><p id="note1"><a href="#r1">[1]</a> 12월 첫째 월요일이다.</p>'),
    'OEBPS/ch2.html': page2('2장', `<h2>2장 수업</h2><p>오전에는 <b>국어</b>와 <i>산수</i>를 배웠다.</p><ul><li>읽기</li><li>쓰기</li></ul>${TABLE}`),
    'OEBPS/ch3.html': page2('3장', '<h2>3장 방학</h2><p><img src="./img/school.png" alt="학교 전경" width="240"/></p><p>&ldquo;봄에 다시 만나자.&rdquo; 선생님이 말했다&hellip;</p>'),
    'OEBPS/img/cover.png': makePng(450, 600, [52, 74, 120]),
    'OEBPS/img/school.png': makePng(480, 320, [150, 90, 70]),
  });
}

module.exports = { makePng, zipEpub, opf, page };

if (require.main === module) {
  (async () => {
    for (const [name, make] of [['epub3', epub3], ['epub2', epub2]]) {
      const file = path.join(__dirname, 'fixtures', `${name}.epub`);
      fs.writeFileSync(file, await make());
      console.log(`${file} ${fs.statSync(file).size}B`);
    }
  })();
}
