/* 입력 동등성 게이트: node qa/input-parity-gate.js
 * 같은 바이트를 실제 브라우저와 Node(CLI·MCP·스킬)가 똑같은 IR로 읽는지 본다.
 * test:core는 IR부터 HWPX까지를, 이 게이트는 파일에서 IR까지를 맡는다.
 * node-dom.js·parse5·Node 시트 작업자가 브라우저와 어긋나면 여기서 잡힌다. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withConverter, ROOT } = require('./lib/browser-convert.js');
const { makeEmf, makeWmf, makePictureDocx } = require('../tests/metafile-samples.js');
const epub = require('../tests/make-epub-fixtures.js');
const { makeRichOdt, packOdt } = require('../tests/odt-samples.js');
const { makeBorderDocx, makeHiddenDocx, makeListStyleDocx, makeSpacingDocx } = require('../tests/docx-samples.js');

const DIRS = ['qa/fixtures', 'tests/fixtures', 'tests/fixtures/fidelity', 'samples'];
const EXT = /\.(md|html|docx|odt|rtf|pptx|xlsx|ipynb|csv|txt|json|epub)$/;

/** 브라우저의 HTML 오류 복구 규칙까지 같은지 보는 입력. */
const TRICKY = {
    'html 닫지 않은 태그': ['html', '<h1>제목<p>가<b>굵게<i>둘</b>기울임</i><ul><li>하나<li>둘<ol start=3><li>셋</ul><p>끝'],
    'html 표 밖으로 밀리는 글': ['html', '<table>밀림<tr><td>가<td colspan=2>나<tr><th>다<table><tr><td>안쪽</table></table>뒤'],
    'html 엔티티와 공백': ['html', '<p>&nbsp;가&hellip;&#44032;&#x1F600; &lt;b&gt;\n  나<br>다</p><pre>\n  코드\n\n끝 </pre>'],
    'html 건너뛸 요소': ['html', '<title>문서 & 제목</title><nav>x</nav><template><p>y</template><noscript><p>z</noscript><svg><title>그림</title></svg><script>1<2</script><p>본문'],
    'html 색·링크·취소선': ['html', '<p style="color:rgb(1,2,3)">가<a href="https://e.com/?a=1&b=2" title="t">나</a><font color=red>다</font><del>라</del><u>마</u></p>'],
    'html 깨진 문서': ['html', '</p><td>칸<frameset><p><<>&amp&;<!-- 주석 <p> --><![CDATA[x]]><div><p></div>'],
    'html 빈 문서': ['html', ''],
    'html 그림': ['html', '<h1><img src=a.png>제목</h1><p>가<img src="b.png" width=10 style="height: 5px">나<ol><li>둘<img src=c.png>셋<ul><li>넷</ul></ol><figure><picture><source srcset="d.png 1x, e.png 2x"><img alt="마"></picture><figcaption>설명</figure><table><tr><td><a href="https://e.com"><img src=//f.com/f.png></a><td><img width=1 height=1 src=g.png>글</table><svg><text>벡터</text></svg><noscript><img src=h.png></noscript><pre><img src=i.png>코드</pre>'],
    'html 루비와 싸인 목록': ['html', '<p><ruby>漢<rp>(</rp><rt> 한 </rt></ruby></p><ul><li>가<div><ol><li>나</ol></div></ul>'],
    'md 안의 HTML': ['md', '# 가\n\n<table><tr><td>1<td>2</table>\n\n<div>둘<br><b>셋</b></div>\n\n<p align="center">넷</p>\n'],
};

const bytesToText = (_, value) => (value instanceof Uint8Array ? { u8: Buffer.from(value).toString('base64') } : value);

(async () => {
    const { parseInput } = await import('../js/core/node-input.js');
    const inputs = DIRS.flatMap(dir => fs.readdirSync(path.join(ROOT, dir)).filter(name => EXT.test(name)).map(name => `${dir}/${name}`))
        .map(rel => [rel, path.extname(rel).slice(1), fs.readFileSync(path.join(ROOT, rel))]);
    for (const [label, [ext, text]] of Object.entries(TRICKY)) inputs.push([label, ext, Buffer.from(text)]);
    const gzip = require('node:zlib').gzipSync;
    inputs.push(['docx EMF·WMF·압축본·개체 그림', 'docx', await makePictureDocx([{ name: 'a.emf', data: makeEmf() }, { name: 'b.wmf', data: makeWmf(false) }, { name: 'c.emz', data: gzip(makeEmf()) },
        { name: 'd.wmz', data: gzip(makeWmf()) }, { name: 'e.emz', data: gzip(Buffer.alloc(17 * 1024 * 1024)) }, { name: 'f.wmf', data: makeWmf(), vml: 'width:2cm;height:10mm', alt: '개체' }])]);
    inputs.push(['epub 짝이 어긋난 장과 잘못된 주소', 'epub', await epub.zipEpub({
        'OEBPS/content.opf': `<!DOCTYPE package>${epub.opf({ items: [['a', 'a.xhtml'], ['b', 'b.xhtml'], ['c', '../../c.xhtml'], ['d', 'd.svg', 'image/svg+xml']], spine: ['a', 'b', 'c', 'd', 'none'] }).replace(/^<\?xml[^>]*>/, '')}`,
        'OEBPS/a.xhtml': '<!DOCTYPE html [<!ENTITY x "y">]><html xmlns="http://www.w3.org/1999/xhtml"><head><title/></head><body><p>가<b>나</p><!-- 닫지 않은 주석 <p>다 < 라 & 마 &hellip; <math><mi>x</mi><mo/></math><table><caption>제목</caption><tr><td/><td>칸</td></tr></table><p a="닫지 않은 따옴표>바</p>',
        'OEBPS/b.xhtml': epub.page('', '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:image href="%zz.png"/><svg:text>글자</svg:text></svg:svg><p><a href="a.xhtml#%zz">링크</a><img src="//e.com/a.png"/><img src="data:image/png;base64,AAAA"/></p>'),
        'OEBPS/d.svg': '<svg xmlns="http://www.w3.org/2000/svg"><title>쪽</title><image href="none.png"/></svg>',
    })]);

    inputs.push(['docx 숨긴 글', 'docx', await makeHiddenDocx()], ['docx 표 테두리와 스타일', 'docx', await makeBorderDocx()], ['docx 문단 간격', 'docx', await makeSpacingDocx()], ['docx 스타일 번호와 제목', 'docx', await makeListStyleDocx()]);
    inputs.push(['odt LibreOffice 구조', 'odt', await makeRichOdt()], ['odt 깨진 XML', 'odt', await packOdt({ content: '<a>' })]);

    // 코드 페이지마다 다른 글자 해독과 망가진 묶음
    inputs.push(['rtf 코드 페이지와 깨진 묶음', 'rtf', Buffer.from("{\\rtf1\\ansi\\ansicpg949{\\fonttbl{\\f0\\fcharset0 A;}{\\f1\\fcharset128 B;}{\\f2\\fcharset134 C;}{\\f3\\fcharset136 D;}{\\f4\\fcharset204 E;}{\\f5\\fcharset2 Symbol;}}\\'b0\\'a1 {\\f1\\'83\\'5c\\'82\\'a0}{\\f2\\'c4\\'e3}{\\f3\\'a7\\'41}{\\f4\\'cf}{\\f5 abc\\'b3}\\u-10179?\\u-8704?\\par \\trowd\\cellx900 x\\cell\\row}} \\par{\\b", 'latin1')], ['rtf 아닌 파일', 'rtf', Buffer.from('PK')]);

    let failed = 0;
    const seen = {};
    await withConverter(async (_, { page }) => {
        for (const [label, ext, bytes] of inputs) {
            const web = await page.evaluate(async ([kind, base64]) => {
                const { parseBytes } = await import('/js/parsers.js');
                const encode = u8 => { let s = ''; for (const c of u8) s += String.fromCharCode(c); return btoa(s); };
                try {
                    const ir = await parseBytes(kind, Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer);
                    return JSON.stringify(ir, (key, value) => (value instanceof Uint8Array ? { u8: encode(value) } : value));
                } catch (error) { return `오류: ${error.message}`; }
            }, [ext, bytes.toString('base64')]);
            let node;
            try { node = JSON.stringify(await parseInput(`x.${ext}`, bytes), bytesToText); }
            catch (error) { node = `오류: ${error.message}`; }
            seen[ext] = (seen[ext] || 0) + 1;
            if (web === node) continue;
            failed++;
            let at = 0;
            while (at < web.length && web[at] === node[at]) at++;
            console.error(`FAIL  ${label}\n      웹  : …${web.slice(Math.max(0, at - 60), at + 120)}\n      Node: …${node.slice(Math.max(0, at - 60), at + 120)}`);
        }
    });
    for (const ext of ['html', 'docx', 'odt', 'rtf', 'pptx', 'xlsx', 'ipynb', 'epub']) if (!seen[ext]) { failed++; console.error(`FAIL  ${ext} 표본이 없음`); }
    console.log(`${inputs.length - failed}/${inputs.length} 같음 (${Object.entries(seen).map(([ext, n]) => `${ext} ${n}`).join(' · ')})`);
    if (failed) { console.error('입력 동등성 실패 — 웹앱과 명령줄이 같은 파일을 다르게 읽는다.'); process.exit(1); }
    console.log('INPUT PARITY: PASS');
})().catch(error => { console.error(error); process.exit(1); });
