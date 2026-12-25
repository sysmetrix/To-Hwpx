'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const { chromium } = require('playwright');
const { buildDocx } = require('./make-docx-fixture');
const { buildDocxFidelityFixture } = require('./make-docx-fidelity-fixture');
const { buildXlsx } = require('./make-xlsx-fixture');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const PORT = 8732;
const MIN_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const CASES = [
  {
    name: 'markdown',
    file: 'sample.md',
    format: 'MD',
    previewPaper: 'A3',
    previewOrientation: 'landscape',
    minTables: 1,
    mustContain: [
      'Golden Markdown 제목 Alpha',
      '첫 문단입니다',
      'English Alpha',
      '특수문자',
      '목록 항목 하나',
      '표 값 한글',
      '표 안의 굵은 글씨',
      '표 안 코드',
      'console.log',
      'Quoted Alpha line',
      'bold quote',
      '링크 텍스트',
      '굵은 링크',
      '위험 링크',
      '관련 페이지:',
      '청년공간 예약 안내',
      '참고 자료:',
      '운영 매뉴얼 보기',
      '[이미지: 상대경로 이미지] — 불러오지 못했습니다',
      "작은따옴표 회귀: don't, 사용자의 '문서', ",
      "it's bold",
      "HTML 엔티티 작은따옴표 회귀: 사용자'문서, ",
      "강조'문장",
      "엔티티 목록 사용자'항목",
      "사용자'표",
      '문장 안의 ',
      '인라인 코드',
      '는 앞뒤 문장과 같은 문단에 자연스럽게 이어집니다.',
      '단독 코드 문단',
    ],
    mustNotContain: ['▶ Quoted Alpha line'],
    rawMustContain: ["don't", "사용자의 '문서'", "it's bold", "사용자'문서", "강조'문장", "사용자'항목", "사용자'표"],
    rawMustNotContain: ['&apos;', '&#39;', '&amp;#39;'],
  },
  {
    name: 'html',
    file: 'sample.html',
    format: 'HTML',
    minTables: 2,
    mustContain: [
      'Golden HTML 제목 Alpha',
      'HTML 하위 제목 Beta',
      '첫 문단입니다',
      '굵은 텍스트',
      '기울임 텍스트',
      '밑줄 텍스트',
      '취소선 텍스트',
      '색상 텍스트',
      '비순서 목록 하나',
      '중첩 목록 Alpha',
      '순서 목록 첫째',
      '표 값 한글',
      'HTML Quote Alpha',
      '병합 제목',
      '병합 값',
      '병합 본문',
    ],
    mustNotContain: ['▶ HTML Quote Alpha'],
  },
  {
    name: 'txt-utf8',
    file: 'sample.txt',
    format: 'TXT',
    minTables: 0,
    mustContain: ['Golden TXT 제목 Alpha', '첫 문단입니다', 'English Alpha', '목록 항목 하나', '둘째 문단'],
  },
  {
    name: 'txt-euckr',
    file: 'sample-euckr.txt',
    format: 'TXT',
    minTables: 0,
    mustContain: ['EUC-KR 제목', '첫 문단 한글 보존', '목록 하나', '목록 둘'],
  },
  {
    name: 'csv',
    file: 'sample.csv',
    format: 'CSV',
    minTables: 1,
    mustContain: [
      '구분',
      'CSV 제목',
      '표 값 한글',
      'English Cell',
      '빈 셀',
      '긴 텍스트',
      'long text wraps safely',
    ],
  },
  {
    name: 'xlsx',
    file: 'sample.xlsx',
    format: 'XLSX',
    minTables: 2,
    mustContain: ['Golden 첫 시트', 'XLSX 제목', '표 값 한글', 'English Cell', '계산 결과', '1234', 'long text wraps safely', '둘째 시트', '병합 제목', '재료비'],
  },
  {
    name: 'long-table',
    file: 'long-table.csv',
    format: 'CSV',
    minTables: 1,
    mustContain: [
      '긴 표 제목',
      '첫 번째 행',
      '마지막 행',
    ],
  },
  {
    name: 'json',
    file: 'sample.json',
    format: 'JSON',
    minTables: 1,
    mustContain: [
      'Golden JSON 제목 Alpha',
      'paragraph',
      '첫 문단입니다',
      'English Alpha',
      '목록 항목 하나',
      '표 값 한글',
      'long text wraps safely',
    ],
  },
  {
    name: 'json-ir',
    file: 'sample-ir.json',
    format: 'JSON',
    minTables: 1,
    mustContain: ['Golden IR JSON 제목', 'IR 굵은 텍스트', '와 일반 텍스트', 'IR 열', 'IR 셀', '제어문자 제거', 'IR 인용문'],
    rawMustNotContain: ['\u0001', '\u0002', '\u0003', '\u0004', '\u0005'],
  },
  {
    name: 'ipynb',
    file: 'sample.ipynb',
    format: 'IPYNB',
    minTables: 1,
    mustContain: [
      'Golden IPYNB 제목 Alpha',
      '첫 문단입니다',
      '목록 항목 하나',
      '노트북 링크',
      '표 값 한글',
      '코드 셀 Alpha',
      '출력 텍스트 Output Alpha',
    ],
  },
  {
    name: 'epub3',
    file: 'epub3.epub',
    format: 'EPUB',
    minTables: 1,
    mustContain: ['바닷가 마을 이야기', '첫째 장. 등대', '(등대)', '곁글: 등대는', '1920년대에 세운', '끝자리가 3일과', '합계 3,550명', '그림 1. 마을 지도', '차례 밖에 둔 글'],
  },
  {
    name: 'epub2',
    file: 'epub2.epub',
    format: 'EPUB',
    minTables: 1,
    mustContain: ['산골 학교 & 아이들', '1장 개학', '12월 첫째 월요일', '표 1. 계절별 방문객', '3장 방학'],
    rawMustNotContain: ['목차에만 있는 글'],
  },
  {
    name: 'docx',
    file: 'sample.docx',
    format: 'DOCX',
    minTables: 1,
    mustContain: [
      'Golden DOCX 제목 Alpha',
      'DOCX 하위 제목 Beta',
      '첫 문단입니다',
      'English Alpha',
      '굵은 텍스트',
      '기울임 텍스트',
      '목록 항목 하나',
      '표 값 한글',
      'long text wraps safely',
      '주석이 달린 문장',
      '[주석] 골든테스터: 주석 내용 확인용',
    ],
  },
  {
    name: 'docx-fidelity',
    file: 'docx-fidelity.docx',
    format: 'DOCX',
    minTables: 1,
    mustContain: [
      'DOCX 충실도 회귀 제목',
      '표 앞 본문',
      '첫 셀 첫 문단',
      '수동 줄바꿈 뒤',
      '첫 셀 둘째 문단',
      '가운데 셀',
      '표 뒤 본문',
    ],
  },
  {
    name: 'pptx-office',
    file: 'office.pptx',
    format: 'PPTX',
    minTables: 1,
    mustContain: ['[차트] 지역별 매출', '단계 5', '세부 과제', '그냥 글상자'],
  },
  {
    name: 'pptx-text-style',
    file: 'text-style.pptx',
    format: 'PPTX',
    minTables: 2,
    mustContain: ['테마색', '어두운 배경의 흰 글자와 ', '둘째 문단', '합친 칸'],
  },
  ...['docx', 'xlsx', 'pptx', 'html', 'md'].map(ext => ({
    name: `script-${ext}`,
    file: `script.${ext}`,
    format: ext.toUpperCase(),
    minTables: 1,
    mustContain: ['CO'],
  })),
  {
    name: 'odt-office',
    file: 'office.odt',
    format: 'ODT',
    minTables: 1,
    mustContain: ['오픈 문서 변환 시험', '보통 글', '넷째로 이어지는 항목', '둘째 문단', '각주 내용입니다', '글상자의 글', '쪽 나눔 뒤의 글', '머리글 시험'],
  },
  {
    name: 'rtf-word',
    file: 'word.rtf',
    format: 'RTF',
    minTables: 2,
    mustContain: ['사업 개요', '따옴표', '번호 하나', '글머리 둘', '링크 글', 'R2C2', '안4', '각주 내용입니다', '두 단 오른쪽', '기관 이름'],
  },
  {
    name: 'pptx',
    file: 'sample.pptx',
    format: 'PPTX',
    minTables: 1,
    mustContain: [
      'PPTX 골든 테스트 제목 Alpha',
      '슬라이드 본문 문단입니다',
      '목록 항목 하나',
      '목록 항목 English',
      '두 번째 슬라이드 제목',
      '두 번째 슬라이드 본문',
      '병합 헤더',
      '일반 헤더',
      '값1',
      '세로병합값',
      '값2',
      '값3',
      '값4',
      '그룹 도형 안 텍스트 Gamma',
      '[발표자 노트] 골든 발표자 노트 확인용',
    ],
  },
  {
    // PDF는 좌표에서 구조를 추론한다. 여기서는 그 추론이 실제 앱 경로에서
    // 살아 있는지만 본다 — 추론 규칙 자체의 회귀는 qa/pdf-gate.js가 맡는다.
    name: 'pdf',
    file: 'sample.pdf',
    format: 'PDF',
    minTables: 1,
    mustContain: [
      'PDF 추출 검증 문서',
      // 줄바꿈으로 잘린 문장이 한 문단으로 다시 이어붙는지
      '자동으로 줄바꿈이 일어나도록 충분히 긴 내용을 담고 있습니다',
      '2단계 제목',
      '홍길동',
      '표 다음 문단입니다',
    ],
  },
];

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.ipynb': 'application/x-ipynb+json; charset=utf-8',
  '.epub': 'application/epub+zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

function serve() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let urlPath = decodeURIComponent(req.url.split('?')[0]);
      if (urlPath === '/') urlPath = '/index.html';
      const filePath = path.normalize(path.join(ROOT, urlPath));
      if (!filePath.startsWith(ROOT)) {
        res.writeHead(403);
        res.end('403');
        return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('404');
          return;
        }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(filePath)] || 'application/octet-stream' });
        res.end(data);
      });
    });
    srv.listen(PORT, '127.0.0.1', () => resolve(srv));
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function decodeXmlText(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractHpText(xml) {
  return [...xml.matchAll(/<hp:t(?:\s[^>]*)?>([\s\S]*?)<\/hp:t>/g)]
    .map(match => decodeXmlText(match[1]))
    .join('\n');
}

async function validateHwpxPackage(page, zip, testCase) {
  const required = [
    'META-INF/container.xml',
    'META-INF/manifest.xml',
    'META-INF/container.rdf',
    'Contents/header.xml',
    'Contents/section0.xml',
    'Contents/content.hpf',
    'Preview/PrvText.txt',
  ];

  assert(zip.file('mimetype'), `${testCase.name}: mimetype 엔트리 없음`);
  const mimetype = await zip.file('mimetype').async('string');
  assert(mimetype.trim() === 'application/hwp+zip', `${testCase.name}: mimetype 내용 불일치`);

  for (const entry of required) {
    assert(zip.file(entry), `${testCase.name}: 필수 엔트리 누락 ${entry}`);
  }

  const headerXml = await zip.file('Contents/header.xml').async('string');
  const sectionXml = await zip.file('Contents/section0.xml').async('string');
  const contentHpf = await zip.file('Contents/content.hpf').async('string');
  const manifestXml = await zip.file('META-INF/manifest.xml').async('string');
  assert(sectionXml.includes('hancom.co.kr/hwpml/2011/section'), `${testCase.name}: section namespace 누락`);
  assert(sectionXml.includes('hancom.co.kr/hwpml/2011/paragraph'), `${testCase.name}: paragraph namespace 누락`);
  assert(headerXml.includes('hancom.co.kr/hwpml/2011/head'), `${testCase.name}: header namespace 누락`);
  const bodyParaPr = (/<hh:paraPr\b[^>]*\bid="0"[\s\S]*?<\/hh:paraPr>/.exec(headerXml) || [])[0] || '';
  const expectedBodyLineSpacing = { 'docx-fidelity': 120, 'odt-office': 130 }[testCase.name] || 160;
  assert(bodyParaPr.includes(`<hh:lineSpacing type="PERCENT" value="${expectedBodyLineSpacing}" unit="HWPUNIT"/>`),
    `${testCase.name}: 기본 본문 줄 간격 ${expectedBodyLineSpacing}% 누락`);
  if (testCase.name === 'docx-fidelity') {
    const bodyCharPr = (/<hh:charPr\b[^>]*\bid="0"[^>]*>/.exec(headerXml) || [])[0] || '';
    assert(bodyCharPr.includes('height="1000"'),
      `${testCase.name}: 원본 기본 글자 크기 10pt가 HWPX 글자 모양에 보존되지 않음`);
  }

  const sectionWellFormed = await page.evaluate(xml => {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    return !doc.querySelector('parsererror');
  }, sectionXml);
  assert(sectionWellFormed, `${testCase.name}: section0.xml 파싱 오류`);

  const text = extractHpText(sectionXml);
  for (const expected of testCase.mustContain) {
    assert(text.includes(expected), `${testCase.name}: 텍스트 누락 "${expected}"`);
  }
  for (const unexpected of (testCase.mustNotContain || [])) {
    assert(!text.includes(unexpected), `${testCase.name}: 예전 인용구 마커가 남음 "${unexpected}"`);
  }
  for (const expected of (testCase.rawMustContain || [])) {
    assert(sectionXml.includes(expected), `${testCase.name}: section0.xml 원문 누락 "${expected}"`);
  }
  for (const unexpected of (testCase.rawMustNotContain || [])) {
    assert(!sectionXml.includes(unexpected), `${testCase.name}: section0.xml에 금지된 XML 엔티티가 남음 "${unexpected}"`);
  }

  const tableCount = (sectionXml.match(/<hp:tbl\b/g) || []).length;
  assert(tableCount >= testCase.minTables, `${testCase.name}: 표 개수 부족 (${tableCount} < ${testCase.minTables})`);
  if (testCase.name === 'markdown') {
    const hyperlinkBegins = [...sectionXml.matchAll(/<hp:fieldBegin\b[^>]*\btype="HYPERLINK"[^>]*>/g)].map(match => {
      const tag = match[0];
      return [tag, (/\bid="([^"]+)"/.exec(tag) || [])[1], (/\bfieldid="([^"]+)"/.exec(tag) || [])[1]];
    });
    const hyperlinkEnds = [...sectionXml.matchAll(/<hp:fieldEnd\b[^>]*\bbeginIDRef="([^"]+)"[^>]*\bfieldid="([^"]+)"[^>]*\/>/g)];
    assert(hyperlinkBegins.length === 4, `${testCase.name}: 본문·목록 Markdown 링크 4개가 HYPERLINK 필드로 생성되지 않음`);
    assert(hyperlinkEnds.length === hyperlinkBegins.length, `${testCase.name}: HYPERLINK fieldBegin/fieldEnd 개수 불일치`);
    for (const begin of hyperlinkBegins) {
      assert(hyperlinkEnds.some(end => end[1] === begin[1] && end[2] === begin[2]),
        `${testCase.name}: HYPERLINK fieldBegin과 fieldEnd ID 연결 불일치`);
    }
    assert(sectionXml.includes('<hp:stringParam name="Path">https://example.com/path?a=1&amp;b=2</hp:stringParam>'),
      `${testCase.name}: 링크 URL 또는 XML escaping 누락`);
    assert(!sectionXml.includes('javascript:alert'), `${testCase.name}: 위험한 javascript 링크가 HWPX에 남음`);
    assert(sectionXml.includes('<hp:stringParam name="Path">https://example.com/youth-space</hp:stringParam>')
      && sectionXml.includes('<hp:stringParam name="Path">https://example.com/manual</hp:stringParam>'),
      `${testCase.name}: 목록 항목 링크 URL이 HWPX 필드로 보존되지 않음`);
    const linkRun = [...sectionXml.matchAll(/<hp:run\b[^>]*\bcharPrIDRef="(\d+)"[^>]*>[\s\S]*?<\/hp:run>/g)]
      .find(match => match[0].includes('<hp:t>링크 텍스트</hp:t>'));
    const linkCharPr = linkRun
      ? ((new RegExp(`<hh:charPr\\b[^>]*\\bid="${linkRun[1]}"[\\s\\S]*?</hh:charPr>`).exec(headerXml) || [])[0] || '')
      : '';
    assert(linkCharPr.includes('textColor="#0563C1"') && linkCharPr.includes('<hh:underline '),
      `${testCase.name}: 링크용 파란색·밑줄 글자 모양 누락`);

    const imageRefs = [...sectionXml.matchAll(/<hc:img\b[^>]*\bbinaryItemIDRef="([^"]+)"/g)].map(m => m[1]);
    assert(imageRefs.length === 1 && imageRefs[0] === 'image1',
      `${testCase.name}: data URL 이미지가 단일 hc:img로 생성되지 않음`);
    assert(contentHpf.includes('<opf:item id="image1" href="BinData/image1.png" media-type="image/png" isEmbeded="1"/>'),
      `${testCase.name}: Markdown 이미지 content.hpf item 누락`);
    assert(zip.file('BinData/image1.png'), `${testCase.name}: Markdown 이미지 BinData 파일 누락`);
    assert(sectionXml.includes('<hp:imgClip left="0" right="75" top="0" bottom="75"/>') && sectionXml.includes('<hp:imgDim dimwidth="75" dimheight="75"/>'), `${testCase.name}: 그림의 자르기 영역이 원래 크기(1픽셀=75)가 아님`);
    assert(manifestXml.includes('odf:full-path="BinData/image1.png"') && manifestXml.includes('odf:media-type="image/png"'),
      `${testCase.name}: Markdown 이미지 package manifest 선언 누락`);

    const inlineCodePara = [...sectionXml.matchAll(/<hp:p\b[\s\S]*?<\/hp:p>/g)]
      .map(match => match[0])
      .find(para => para.includes('문장 안의 ') && para.includes('인라인 코드')
        && para.includes('는 앞뒤 문장과 같은 문단에 자연스럽게 이어집니다.'));
    assert(inlineCodePara, `${testCase.name}: 인라인 코드가 앞뒤 문장과 다른 문단으로 분리됨`);
    assert(/charPrIDRef="13"><hp:t>인라인 코드<\/hp:t>/.test(inlineCodePara),
      `${testCase.name}: 인라인 코드 런에 코드 글자 모양이 적용되지 않음`);
    assert(sectionXml.includes('<hp:t xml:space="preserve">단독 코드 문단</hp:t>'),
      `${testCase.name}: 단독 코드 문단의 기존 코드 블록 표현이 유지되지 않음`);
    const markdownTable = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
      .map(match => match[0])
      .find(table => table.includes('표 안의 굵은 글씨') && table.includes('표 안 코드'));
    assert(markdownTable && /charPrIDRef="7"><hp:t>표 안의 굵은 글씨<\/hp:t>/.test(markdownTable),
      `${testCase.name}: Markdown 표 셀의 굵게 서식이 보존되지 않음`);
    assert(markdownTable && /charPrIDRef="13"><hp:t>표 안 코드<\/hp:t>/.test(markdownTable),
      `${testCase.name}: Markdown 표 셀의 인라인 코드 서식이 보존되지 않음`);
  }

  const pagePr = (/<hp:pagePr\b[^>]*>/.exec(sectionXml) || [])[0] || '';
  const expectedLandscape = testCase.previewOrientation === 'landscape';
  assert(new RegExp(`landscape="${expectedLandscape ? 'NARROWLY' : 'WIDELY'}"`).test(pagePr),
    `${testCase.name}: 한컴 호환 landscape 값 불일치`);
  const pageWidth = +((/\bwidth="(\d+)"/.exec(pagePr) || [])[1]);
  const pageHeight = +((/\bheight="(\d+)"/.exec(pagePr) || [])[1]);
  assert(pageWidth < pageHeight, `${testCase.name}: HWPX 기본 용지 폭/높이를 회전 전에 유지하지 않음`);
  if (testCase.name === 'docx-fidelity') {
    assert(pageWidth === 61200 && pageHeight === 79200,
      `${testCase.name}: 원본 Letter 용지 크기가 보존되지 않음 (${pageWidth}×${pageHeight})`);
    const marginTag = (/<hp:margin\b[^>]*>/.exec(sectionXml) || [''])[0];
    const margin = name => +(new RegExp(`\\b${name}="(\\d+)"`).exec(marginTag) || [])[1];
    // 한글의 본문은 위 여백 + 머리말 여백에서 시작한다. 그 합이 Word의 위 여백과 같아야 한다.
    assert(margin('left') === 4250 && margin('right') === 4250 && margin('top') + margin('header') === 4800 && margin('bottom') + margin('footer') === 4800,
      `${testCase.name}: 원본 DOCX 페이지 여백이 HWPUNIT으로 보존되지 않음 (${marginTag})`);
    assert(sectionXml.includes('<hp:lineBreak/>'),
      `${testCase.name}: DOCX 수동 줄바꿈이 hp:lineBreak로 보존되지 않음`);
    const sourceTable = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
      .map(match => match[0])
      .find(table => table.includes('첫 셀 첫 문단')) || '';
    assert(/<hp:sz\b[^>]*\bwidth="36000"/.test(sourceTable)
      && /<hp:pos\b[^>]*\bhorzAlign="CENTER"/.test(sourceTable),
    `${testCase.name}: 원본 표 폭 또는 가운데 정렬이 보존되지 않음`);
    assert(sourceTable.includes('<hp:cellSz width="12000"')
      && sourceTable.includes('<hp:cellSz width="16000"')
      && sourceTable.includes('<hp:cellSz width="8000"'),
    `${testCase.name}: decimal gridCol 정규화 뒤 원본 열 비율이 보존되지 않음`);
    const firstCell = (/<hp:tc\b[\s\S]*?첫 셀 둘째 문단[\s\S]*?<\/hp:tc>/.exec(sourceTable) || [])[0] || '';
    assert((firstCell.match(/<hp:p\b/g) || []).length >= 2,
      `${testCase.name}: 한 셀의 다중 문단이 단일 문단으로 축약됨`);
    assert((sectionXml.match(/DOCX 충실도 회귀 제목/g) || []).length === 1,
      `${testCase.name}: 문서 제목이 합성 제목과 본문으로 중복 출력됨`);
    const highlightRun = [...sectionXml.matchAll(/<hp:run\b[^>]*\bcharPrIDRef="(\d+)"[^>]*>[\s\S]*?<\/hp:run>/g)]
      .find(match => match[0].includes('첫 셀 둘째 문단'));
    const highlightChar = highlightRun
      ? ((new RegExp(`<hh:charPr\\b[^>]*\\bid="${highlightRun[1]}"[\\s\\S]*?</hh:charPr>`).exec(headerXml) || [])[0] || '')
      : '';
    assert(highlightChar.includes('shadeColor="#FFFF00"'),
      `${testCase.name}: Word highlight가 HWPX 글자 음영으로 보존되지 않음`);
  }
  if (testCase.name === 'epub3') {
    assert((sectionXml.match(/<hp:footNote\b/g) || []).length === 3, `${testCase.name}: 각주 3개가 한글 각주가 되지 않음`);
    assert((sectionXml.match(/pageBreak="1"/g) || []).length === 4, `${testCase.name}: 장마다 새 쪽에서 시작하지 않음`);
    // 장식 그림은 두 번 쓰이지만 파일은 하나다.
    assert((sectionXml.match(/<hc:img\b/g) || []).length === 4 && (contentHpf.match(/href="BinData\//g) || []).length === 3,
      `${testCase.name}: 표지·지도·장식 그림이 맞게 들어가지 않음`);
  }
  if (testCase.name === 'ipynb') {
    assert((sectionXml.match(/type="HYPERLINK"/g) || []).length === 1,
      `${testCase.name}: Markdown 셀 링크가 HYPERLINK 필드로 생성되지 않음`);
    assert((sectionXml.match(/<hc:img\b/g) || []).length === 2,
      `${testCase.name}: Markdown 셀 이미지 + 코드 출력 이미지가 각각 hc:img로 생성되지 않음`);
    assert(contentHpf.includes('href="BinData/image1.png"') && zip.file('BinData/image1.png'),
      `${testCase.name}: Markdown 셀 data URL 이미지가 공통 그림 경로로 생성되지 않음`);
    assert(contentHpf.includes('href="BinData/ipynb-out1.png"') && zip.file('BinData/ipynb-out1.png'),
      `${testCase.name}: 코드 셀 이미지 출력이 HWPX 그림으로 생성되지 않음`);
    const codeTable = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
      .map(match => match[0])
      .find(table => table.includes('코드 셀 Alpha') && table.includes('print(message)'));
    assert(codeTable, `${testCase.name}: 코드 셀이 코드 블록 표로 출력되지 않음`);
    assert(/charPrIDRef="6"/.test(codeTable), `${testCase.name}: 코드 셀에 등폭 코드 글자 모양이 적용되지 않음`);
  }
  if (testCase.name === 'pptx-office') {
    assert((sectionXml.match(/<hc:img\b/g) || []).length === 3 && contentHpf.includes('media-type="image/emf"'), `${testCase.name}: 그림, 끼워 넣은 개체(EMF)와 새 차트의 미리 보기 그림이 모두 들어가지 않음`);
    const chartXml = await zip.file('Chart/chart1.xml')?.async('string');
    assert(/<hp:case hp:required-namespace="[^"]*ooxmlchart"><hp:chart [^>]*chartIDRef="Chart\/chart1\.xml"/.test(sectionXml) && contentHpf.includes('href="Chart/chart1.xml"')
      && chartXml && !/externalData|schemeClr val="accent|\sr:id=/.test(chartXml), `${testCase.name}: 한글 차트가 연결되지 않았거나 바깥 참조·테마 색 이름이 남음`);
  }
  if (testCase.name.startsWith('script-')) {
    const idsOf = tag => [...headerXml.matchAll(/<hh:charPr id="(\d+)"[\s\S]*?<\/hh:charPr>/g)].filter(([xml]) => xml.includes(`<hh:${tag}/>`)).map(([, id]) => id);
    assert(['supscript', 'subscript'].every(tag => idsOf(tag).some(id => sectionXml.includes(`charPrIDRef="${id}"><hp:t>2`))), `${testCase.name}: 위·아래 첨자가 빠짐`);
  }
  if (testCase.name === 'pptx-text-style') {
    const charColor = text => {
      const id = new RegExp(`charPrIDRef="(\\d+)"><hp:t>${text}`).exec(sectionXml)?.[1];
      return new RegExp(`<hh:charPr id="${id}"[^>]*textColor="([^"]+)"`).exec(headerXml)?.[1];
    };
    assert(charColor('어두운 칸') === '#FFFFFF' && charColor('구분') === '#FFFFFF' && charColor('어두운 배경') === '#000000' && charColor('노랑') !== '#FFFF00' && charColor('빨강') === '#C00000',
      `${testCase.name}: 글자색이 바탕에 맞지 않음`);
    assert(['156082', '1F3864', 'C1E5F5'].every(color => headerXml.includes(`faceColor="#${color}"`)), `${testCase.name}: 칸 바탕색이 빠짐`);
    assert((sectionXml.match(/type="HYPERLINK"/g) || []).length === 3, `${testCase.name}: 링크 수가 다름`);
  }
  if (testCase.name === 'rtf-word') {
    const lastXml = await zip.file('Contents/section1.xml').async('string');
    assert(lastXml.includes('가로 둘째 쪽') && lastXml.includes('가로 머리글'), `${testCase.name}: 가로 구역의 글이나 머리글이 빠짐`);
    assert(/<hp:cellSpan colSpan="1" rowSpan="2"\/>/.test(sectionXml) && /<hp:cellSpan colSpan="2" rowSpan="1"\/>/.test(sectionXml) && headerXml.includes('faceColor="#00B0F0"'), `${testCase.name}: 표 병합이나 칸 바탕색이 빠짐`);
    assert(sectionXml.includes('type="HYPERLINK"') && /colCount="2"/.test(sectionXml) && !/비밀/.test(sectionXml), `${testCase.name}: 링크나 다단이 빠졌거나 숨긴 글이 새어 나옴`);
  }
  if (testCase.name === 'odt-office') {
    const secondXml = await zip.file('Contents/section1.xml').async('string');
    assert(secondXml.includes('가로 구역의 글') && secondXml.includes('둘째 구역 머리글'), `${testCase.name}: 가로 구역의 글이나 머리글이 빠짐`);
    assert((sectionXml.match(/<hc:img\b/g) || []).length === 2 && contentHpf.includes('media-type="image/emf"'), `${testCase.name}: PNG와 EMF 그림이 모두 들어가지 않음`);
    assert(/<hp:cellSpan colSpan="1" rowSpan="2"\/>/.test(sectionXml) && /<hp:cellSpan colSpan="2" rowSpan="1"\/>/.test(sectionXml), `${testCase.name}: 표 병합이 빠짐`);
    assert(headerXml.includes('faceColor="#003366"') && /pageBreak="1"/.test(sectionXml), `${testCase.name}: 칸 바탕색이나 쪽 나눔이 빠짐`);
    assert(!/새면안되는주석|지운글비밀/.test(sectionXml), `${testCase.name}: 주석이나 지운 글이 본문에 새어 나옴`);
  }
  if (testCase.name === 'pptx') {
    assert((sectionXml.match(/<hc:img\b/g) || []).length === 1,
      `${testCase.name}: 슬라이드 그림(p:pic)이 hc:img로 생성되지 않음`);
    assert(contentHpf.includes('href="BinData/pptx-img1.png"') && zip.file('BinData/pptx-img1.png'),
      `${testCase.name}: 슬라이드 그림이 공통 그림 경로로 생성되지 않음`);
    const slideTable = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
      .map(match => match[0])
      .find(table => table.includes('병합 헤더') && table.includes('세로병합값'));
    assert(slideTable, `${testCase.name}: 슬라이드 안 표(a:tbl)가 HWPX 표로 생성되지 않음`);
    assert(/<hp:cellSpan colSpan="2" rowSpan="1"\/>/.test(slideTable),
      `${testCase.name}: a:tc gridSpan(가로 병합)이 HWPX cellSpan으로 보존되지 않음`);
    assert(/<hp:cellSpan colSpan="1" rowSpan="2"\/>/.test(slideTable),
      `${testCase.name}: a:tc rowSpan(세로 병합)이 HWPX cellSpan으로 보존되지 않음`);
    assert(sectionXml.includes('그룹 도형 안 텍스트 Gamma'),
      `${testCase.name}: p:grpSp(그룹 도형) 안 텍스트가 누락됨`);
  }
  if (testCase.name === 'json') {
    const objectArrayTable = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
      .map(match => match[0])
      .find(table => table.includes('구분') && table.includes('값') && table.includes('비고')
        && table.includes('표 제목') && table.includes('long text wraps safely'));
    assert(objectArrayTable, `${testCase.name}: 객체 배열이 행형 데이터 표로 변환되지 않음`);
  }
  if (testCase.name === 'html') {
    assert(/<hp:cellSpan colSpan="2" rowSpan="1"\/>/.test(sectionXml),
      `${testCase.name}: colspan 병합이 HWPX cellSpan으로 보존되지 않음`);
    assert(/<hp:cellSpan colSpan="1" rowSpan="2"\/>/.test(sectionXml),
      `${testCase.name}: rowspan 병합이 HWPX cellSpan으로 보존되지 않음`);
  }
  if (testCase.name === 'html' || testCase.name === 'docx') {
    const charPrById = new Map([...headerXml.matchAll(/<hh:charPr\b[^>]*\bid="(\d+)"[\s\S]*?<\/hh:charPr>/g)]
      .map(match => [match[1], match[0]]));
    const charPrForText = expected => {
      const run = [...sectionXml.matchAll(/<hp:run\b[^>]*\bcharPrIDRef="(\d+)"[^>]*>[\s\S]*?<\/hp:run>/g)]
        .find(match => match[0].includes(expected));
      return run ? (charPrById.get(run[1]) || '') : '';
    };
    assert(charPrForText('굵은 텍스트').includes('<hh:bold/>'), `${testCase.name}: 굵게 서식 누락`);
    assert(charPrForText('기울임 텍스트').includes('<hh:italic/>'), `${testCase.name}: 기울임 서식 누락`);
    if (testCase.name === 'html') {
      assert(charPrForText('밑줄 텍스트').includes('<hh:underline '), `${testCase.name}: 밑줄 서식 누락`);
      assert(charPrForText('취소선 텍스트').includes('<hh:strikeout '), `${testCase.name}: 취소선 서식 누락`);
      assert(charPrForText('색상 텍스트').includes('textColor="#C62828"'), `${testCase.name}: 글자색 서식 누락`);
    }
  }
  const dataTables = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
    .map(match => match[0])
    .filter(table => /<hp:tbl\b[^>]*\bborderFillIDRef="1"/.test(table));
  if (testCase.minTables > 0) {
    assert(dataTables.length >= 1, `${testCase.name}: 일반 데이터 표를 찾지 못함`);
  }
  for (const table of dataTables) {
    const tableOpen = (/<hp:tbl\b[^>]*>/.exec(table) || [])[0] || '';
    const posOpen = (/<hp:pos\b[^>]*\/>/.exec(table) || [])[0] || '';
    const outMarginOpen = (/<hp:outMargin\b[^>]*\/>/.exec(table) || [])[0] || '';
    const firstRow = (/<hp:tr>[\s\S]*?<\/hp:tr>/.exec(table) || [])[0] || '';
    const headerFlags = [...firstRow.matchAll(/<hp:tc\b[^>]*\bheader="([^"]+)"/g)].map(match => match[1]);
    assert(/\bpageBreak="CELL"/.test(tableOpen), `${testCase.name}: 일반 표 여러 쪽 지원이 '나눔(CELL)'이 아님`);
    assert(/\brepeatHeader="[01]"/.test(tableOpen), `${testCase.name}: 일반 표 제목 줄 반복 값이 유효하지 않음`);
    assert(/\btreatAsChar="0"/.test(posOpen), `${testCase.name}: 일반 표가 글자처럼 취급됨`);
    assert(/\bflowWithText="1"/.test(posOpen), `${testCase.name}: 일반 표가 본문 흐름을 따르지 않음`);
    assert(/\bhorzRelTo="COLUMN"/.test(posOpen), `${testCase.name}: 일반 표 가로 기준이 단(COLUMN)이 아님`);
    assert(/\bhorzAlign="(?:LEFT|CENTER|RIGHT)"/.test(posOpen), `${testCase.name}: 일반 표 가로 정렬 값이 유효하지 않음`);
    assert(/\bbottom="850"/.test(outMarginOpen), `${testCase.name}: 일반 표 아래쪽 바깥 여백이 3mm가 아님`);
    assert(headerFlags.length > 0 && headerFlags.every(flag => flag === '1'),
      `${testCase.name}: 일반 표 첫 행이 제목 셀로 지정되지 않음`);
  }
  const codeTables = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
    .map(match => match[0])
    .filter(table => /<hp:tbl\b[^>]*\bborderFillIDRef="11"/.test(table));
  for (const table of codeTables) {
    const outMarginOpen = (/<hp:outMargin\b[^>]*\/>/.exec(table) || [])[0] || '';
    assert(/\bbottom="850"/.test(outMarginOpen), `${testCase.name}: 코드문 아래쪽 바깥 여백이 3mm가 아님`);
  }
  if (testCase.name === 'markdown') {
    const hrTableMatch = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
      .find(match => /<hp:tc\b[^>]*\bborderFillIDRef="10"/.test(match[0]));
    assert(!hrTableMatch, `${testCase.name}: 기본 설정에서 구분선 표가 표시됨`);
  }
  if (testCase.name === 'markdown' || testCase.name === 'html') {
    assert(headerXml.includes('<hh:paraPr id="19"'), `${testCase.name}: 인용구 문단 모양 paraPr id=19 누락`);
    assert(headerXml.includes('<hh:borderFill id="19"'), `${testCase.name}: 인용구 borderFill id=19 누락`);
    assert(sectionXml.includes('paraPrIDRef="19"'), `${testCase.name}: 인용구 문단 paraPrIDRef=19 누락`);
    const quoteParaPr = (/<hh:paraPr\b[^>]*\bid="19"[\s\S]*?<\/hh:paraPr>/.exec(headerXml) || [])[0] || '';
    assert(/<hc:next value="850" unit="HWPUNIT"\/>/.test(quoteParaPr),
      `${testCase.name}: 인용구 아래 간격이 3mm가 아님`);
  }
}

function assertHorizontalRuleAsBlank(sectionXml, label) {
  const hrTableMatch = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)]
    .find(match => /<hp:tc\b[^>]*\bborderFillIDRef="10"/.test(match[0]));
  assert(!hrTableMatch, `${label}: 구분선 표가 남아 있음`);
  assert(/<hp:p\b[^>]*\bparaPrIDRef="9"[\s\S]*?<hp:t> <\/hp:t>[\s\S]*?<\/hp:p>/.test(sectionXml),
    `${label}: 구분선이 빈 줄 문단으로 대체되지 않음`);
}

function assertHorizontalRuleTable(sectionXml, label) {
  const tables = [...sectionXml.matchAll(/<hp:tbl\b[\s\S]*?<\/hp:tbl>/g)].map(match => match[0]);
  const hrTable = tables.find(table => /<hp:tc\b[^>]*\bborderFillIDRef="10"/.test(table));
  assert(hrTable, `${label}: 표시 옵션에서 구분선 표가 생성되지 않음`);
  const outMarginOpen = (/<hp:outMargin\b[^>]*\/>/.exec(hrTable) || [])[0] || '';
  assert(/\btop="850"/.test(outMarginOpen) && /\bbottom="850"/.test(outMarginOpen),
    `${label}: 구분선 표 위아래 바깥 여백이 3mm가 아님`);
  assert(/\btreatAsChar="1"/.test(hrTable), `${label}: 구분선 표가 글자처럼 취급되지 않음`);
}

async function runCase(page, testCase) {
  const inputPath = path.join(FIXTURES, testCase.file);
  assert(fs.existsSync(inputPath), `${testCase.name}: fixture 없음 ${inputPath}`);

  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  if (testCase.previewPaper) {
    await page.locator('#paper-size').evaluate((el, value) => {
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, testCase.previewPaper);
  }
  if (testCase.previewOrientation) {
    await page.locator(`[data-orient="${testCase.previewOrientation}"]`).evaluate(el => el.click());
  } else {
    await page.locator('[data-orient="portrait"]').evaluate(el => el.click());
  }

  const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
  await page.setInputFiles('#file-input', inputPath);
  await page.locator('#convert-btn').click();
  const download = await downloadPromise;
  const outPath = path.join(os.tmpdir(), `to-hwpx-golden-${testCase.name}.hwpx`);
  await download.saveAs(outPath);

  const buf = fs.readFileSync(outPath);
  const zip = await JSZip.loadAsync(buf);
  await validateHwpxPackage(page, zip, testCase);
  if (testCase.name === 'docx-fidelity') {
    const ir = JSON.parse(await page.locator('#ir-content').textContent());
    assert(ir.audit?.sourceFormat === 'docx' && ir.audit.status === 'repaired',
      `${testCase.name}: DOCX 사전 감사가 결함을 repaired 상태로 보고하지 않음`);
    assert((ir.audit.repairs || []).length >= 3,
      `${testCase.name}: 알려진 OOXML 결함 정규화 내역이 충분히 기록되지 않음`);
    assert(ir.pageSetup?.widthHwp === 61200 && ir.pageSetup?.heightHwp === 79200,
      `${testCase.name}: DOCX 페이지 설정이 공통 IR에 기록되지 않음`);
    assert(ir.typography?.baseFontSizePt === 10 && ir.typography?.lineSpacingPercent === 120,
      `${testCase.name}: styles.xml 기본 10pt/120% 타이포그래피가 IR에 보존되지 않음`);
    assert(ir.blocks?.find(block => block.type === 'table')?.header?.[0]?.blocks?.length >= 2,
      `${testCase.name}: DOCX 셀 다중 문단이 IR blocks에 보존되지 않음`);
  }
  if (testCase.name === 'markdown') {
    const nestedImageSource = await page.evaluate(() => normalizeMarkdownImageSource(
      '[https://example.com/image.jpg](https://example.com/image.jpg)'
    ));
    assert(nestedImageSource === 'https://example.com/image.jpg',
      `${testCase.name}: 이미지 URL 자리에 중첩된 Markdown 링크 문법을 실제 URL로 정규화하지 못함`);
    const failedImageFallback = await page.evaluate(() => markdownImageFallback({
      alt: '청년공간 이미지 예시',
      src: '[https://example.com/image.jpg](https://example.com/image.jpg)',
    }, '이미지 서버의 브라우저 접근 정책(CORS)으로 가져오지 못했습니다.'));
    assert(failedImageFallback.runs?.some(run => run.href === 'https://example.com/image.jpg'),
      `${testCase.name}: 원격 이미지 실패 fallback에 클릭 가능한 원본 링크가 남지 않음`);

    const resultText = await page.locator('#result-area').textContent();
    assert(resultText.includes('이미지 제외: 상대경로 이미지는 이미지 파일을 함께 선택하는 방식이 아직 필요합니다.'),
      `${testCase.name}: 상대경로 이미지 실패가 결과 카드 경고에 표시되지 않음`);
  }
  if (testCase.previewPaper) {
    await page.locator('#preview-result-btn').click();
    const previewState = await page.locator('#preview-ir').evaluate(host => {
      const pages = [...host.querySelectorAll('.ir-page')];
      const el = pages[0];
      return {
      paper: el.dataset.paper,
      orientation: el.dataset.orientation,
      width: el.style.getPropertyValue('--preview-page-width'),
      ratio: el.style.getPropertyValue('--preview-page-ratio'),
      pageCount: pages.length,
      inlineCodeParagraphs: pages.flatMap(page => [...page.querySelectorAll('p')]).filter(p =>
        p.textContent.includes('문장 안의 인라인 코드는 앞뒤 문장과 같은 문단에 자연스럽게 이어집니다.')
        && p.querySelector('code')?.textContent === '인라인 코드'
      ).length,
      renderedWidth: el.getBoundingClientRect().width,
      renderedHeight: el.getBoundingClientRect().height,
      overflow: getComputedStyle(el).overflow,
      clippedPages: pages.filter(page => page.scrollHeight > page.clientHeight + 1).length,
    }});
    assert(previewState.paper === testCase.previewPaper,
      `${testCase.name}: 미리보기에 용지 크기가 반영되지 않음`);
    assert(previewState.orientation === testCase.previewOrientation,
      `${testCase.name}: 미리보기에 용지 방향이 반영되지 않음`);
    assert(previewState.width === '1440px' && previewState.ratio === '420 / 297',
      `${testCase.name}: A3 가로 미리보기 페이지 비율/폭이 잘못됨`);
    assert(previewState.inlineCodeParagraphs === 1,
      `${testCase.name}: 미리보기에서 인라인 코드가 앞뒤 문장과 분리됨`);
    assert(previewState.renderedWidth > previewState.renderedHeight && previewState.pageCount > 1,
      `${testCase.name}: 긴 가로 문서가 가로 비율의 여러 페이지로 나뉘지 않음`);
    assert(previewState.overflow === 'hidden' && previewState.clippedPages === 0,
      `${testCase.name}: 미리보기 페이지에서 내용이 잘림`);
    const pageInfo = await page.locator('#preview-pagecount').textContent();
    assert(/^A3 · 가로 · \d+쪽$/.test(pageInfo.trim()), `${testCase.name}: 미리보기 용지 안내가 잘못됨`);
  }
  console.log(`PASS ${testCase.format.padEnd(5)} ${testCase.file}`);
}

async function convertThroughUi(page, { inputPath, format, text, baseName, setup, returnPackage = false }) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  if (!inputPath) {
    assert(await page.locator('#start-paste').isVisible(), 'direct: 첫 화면에서 직접 입력 진입점이 보이지 않음');
    await page.locator('#start-paste').click();
    await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
    assert(await page.locator('.input-mode-tabs').isVisible(), 'direct: 일반 모드에서 직접 입력 탭이 보이지 않음');
  }

  const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
  if (inputPath) {
    await page.setInputFiles('#file-input', inputPath);
  } else {
    await page.locator(`.paste-format-btn[data-paste-format="${format}"]`).click();
    assert(await page.locator('#paste-format').inputValue() === format,
      `direct ${format}: 입력 형식 버튼 선택이 select 값과 동기화되지 않음`);
    await page.locator('#paste-name').fill(baseName);
    await page.locator('#paste-input').fill(text);
  }
  if (setup) await setup(page);
  await page.locator('#convert-btn').click();
  const download = await downloadPromise;
  // 구역들이 동시에 돌므로 이름을 정해 저장하면 서로 덮어쓴다. 내려받은 파일을 그대로 읽는다.
  const zip = await JSZip.loadAsync(fs.readFileSync(await download.path()));
  const section = await zip.file('Contents/section0.xml').async('string');
  if (!returnPackage) return section;
  return {
    section,
    header: await zip.file('Contents/header.xml').async('string'),
  };
}

async function validateDirectInput(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(`${baseUrl}?admin=0`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
  assert(await page.locator('#start-paste').isVisible(),
    'direct: 일반 사용자에게 직접 입력 시작 버튼이 보이지 않음 (v4.8.3 베타 공개)');
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  assert(await page.locator('.input-mode-tabs').isVisible(),
    'direct: 일반 사용자에게 직접 입력 탭이 보이지 않음 (v4.8.3 베타 공개)');
  assert(await page.locator('.paste-preview-panel:not([hidden])').count() === 1,
    'direct: 일반 모드에서 미리보기 패널이 노출되지 않음 (v4.10.6부터 정식 공개)');
  const desktopWorkbench = await page.evaluate(() => {
    const editor = document.querySelector('.paste-editor')?.getBoundingClientRect();
    const preview = document.querySelector('.paste-preview-panel')?.getBoundingClientRect();
    const editorBody = document.querySelector('.paste-editor-body')?.getBoundingClientRect();
    const previewOutput = document.querySelector('.paste-preview-output')?.getBoundingClientRect();
    return editor && preview && editorBody && previewOutput ? {
      editorX: editor.x,
      editorY: editor.y,
      editorWidth: editor.width,
      previewX: preview.x,
      previewY: preview.y,
      previewWidth: preview.width,
      editorWorkHeight: editorBody.height,
      previewWorkHeight: previewOutput.height,
    } : null;
  });
  assert(desktopWorkbench && desktopWorkbench.previewX > desktopWorkbench.editorX
    && Math.abs(desktopWorkbench.previewY - desktopWorkbench.editorY) < 10,
  'direct layout: 데스크톱에서 편집기와 미리보기가 나란히 배치되지 않음');
  assert(Math.abs(desktopWorkbench.editorWidth - desktopWorkbench.previewWidth) <= 2
    && Math.abs(desktopWorkbench.editorWorkHeight - desktopWorkbench.previewWorkHeight) <= 2
    && desktopWorkbench.previewWorkHeight >= 360,
  `direct layout: 입력·미리보기 작업 영역의 폭/높이가 균형적이지 않음 (${JSON.stringify(desktopWorkbench)})`);
  assert(await page.locator('#mode-paste .svc-beta-badge').count() === 0,
    'direct commercial: 직접 입력 탭에 베타 배지가 남아 있음');
  assert(await page.locator('.paste-notice--quality').isVisible(),
    'direct commercial: 로컬 처리·미리보기 한계 안내가 보이지 않음');

  // 내용 기반 자동 적용 → 사용자가 형식을 고르면 잠금 → 자동 감지 켜기로 복귀.
  assert((await page.locator('#paste-detection-mode').textContent()).includes('자동 감지')
    && (await page.locator('#paste-format-recommendation').textContent()).includes('자동으로 적용'),
  'direct detect: 빈 편집기에서 자동 감지 동작이 명확히 안내되지 않음');
  await page.locator('#paste-input').fill('{"제목":"자동 감지","값":1}');
  await page.waitForFunction(() => document.querySelector('#paste-format')?.value === 'json');
  assert((await page.locator('#paste-detection-mode').textContent()).includes('자동 적용')
    && (await page.locator('#paste-format-recommendation').textContent()).includes('JSON'),
  'direct detect: 유효한 JSON을 JSON으로 자동 적용하지 않음');
  await page.locator('.paste-format-btn[data-paste-format="md"]').click();
  assert(await page.locator('#paste-redetect').isVisible()
    && (await page.locator('#paste-detection-mode').textContent()).includes('수동 선택')
    && (await page.locator('#paste-redetect').textContent()).includes('자동 감지 켜기'),
  'direct detect: 사용자가 고른 형식이 잠기거나 자동 감지 복귀 행동이 나타나지 않음');
  await page.locator('#paste-input').fill('{"제목":"잠금 유지","값":2}');
  assert(await page.locator('#paste-format').inputValue() === 'md',
    'direct detect: 사용자 형식 잠금을 자동 감지가 덮어씀');
  await page.locator('#paste-redetect').click();
  assert(await page.locator('#paste-format').inputValue() === 'json',
    'direct detect: 자동 감지 재개가 JSON 형식을 적용하지 않음');

  // 오류 위치 진단과 변환 차단.
  await page.locator('#paste-input').fill('{\n  "값": 1,\n}');
  await page.waitForFunction(() => document.querySelector('.paste-diagnostic[data-severity="error"]'));
  assert((await page.locator('.paste-diagnostic[data-severity="error"]').textContent()).includes('JSON 문법 오류'),
    'direct diagnostics: JSON 오류 설명이 누락됨');
  assert(await page.locator('#convert-btn').isDisabled(),
    'direct diagnostics: 복구 불가능한 문법 오류인데 변환 버튼이 활성화됨');
  await page.locator('.paste-diagnostic[data-severity="error"]').click();
  assert((await page.locator('#paste-cursor-status').textContent()).includes('행'),
    'direct diagnostics: 진단 클릭이 편집 위치 상태를 갱신하지 않음');

  // 소스 편집기 찾기·바꾸기와 줄/글자 상태.
  await page.locator('.paste-format-btn[data-paste-format="txt"]').click();
  await page.locator('#paste-input').fill('사과 한 개\n사과 두 개');
  await page.locator('#paste-find-toggle').click();
  await page.locator('#paste-find').fill('사과');
  await page.locator('#paste-replace').fill('배');
  await page.locator('#paste-replace-all').click();
  assert(await page.locator('#paste-input').inputValue() === '배 한 개\n배 두 개',
    'direct editor: 모두 바꾸기가 원문에 반영되지 않음');
  assert((await page.locator('#paste-line-numbers').textContent()).trim() === '1\n2',
    'direct editor: 줄 번호가 입력 줄 수와 동기화되지 않음');

  // 명시적으로 켠 경우에만 IndexedDB에 저장하고 새로고침 후 사용자가 복구를 선택한다.
  await page.locator('#paste-draft-enabled').check();
  await page.locator('#paste-input').fill('# 복구할 초안\n\n본문');
  await page.waitForTimeout(1200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  await page.locator('#paste-draft-recovery:not([hidden])').waitFor({ state: 'visible' });
  assert(await page.locator('#paste-input').inputValue() === '',
    'direct draft: 사용자 확인 전에 초안을 자동으로 덮어씀');
  await page.locator('#paste-restore-draft').click();
  assert((await page.locator('#paste-input').inputValue()).includes('복구할 초안'),
    'direct draft: 저장된 초안을 복구하지 못함');
  await page.locator('#paste-delete-draft').click();
  await page.locator('#paste-draft-enabled').uncheck();

  await page.locator('.paste-format-btn[data-paste-format="md"]').click();
  await page.locator('#paste-input').fill('# 일반 모드 미리보기\n\n본문 내용');
  await page.waitForFunction(() => document.querySelector('#paste-preview-status')?.textContent.includes('MD 해석 완료'));
  assert((await page.locator('#paste-preview-output').textContent()).includes('일반 모드 미리보기'),
    'direct: 일반 모드에서 직접 입력 미리보기가 동작하지 않음 (v4.10.6부터 정식 공개)');
  const longMarkdown = Array.from({ length: 120 }, (_, index) =>
    `## 항목 ${index + 1}\n\n이 문단은 입력과 미리보기의 스크롤 위치 연동을 검증합니다.`).join('\n\n');
  await page.locator('#paste-input').fill(longMarkdown);
  await page.waitForFunction(() => document.querySelector('#paste-preview-output')?.scrollHeight
    > document.querySelector('#paste-preview-output')?.clientHeight * 2);
  const sourceToPreview = await page.evaluate(async () => {
    const source = document.querySelector('#paste-input');
    const preview = document.querySelector('#paste-preview-output');
    source.scrollTop = (source.scrollHeight - source.clientHeight) * 0.42;
    source.dispatchEvent(new Event('scroll'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      source: source.scrollTop / (source.scrollHeight - source.clientHeight),
      preview: preview.scrollTop / (preview.scrollHeight - preview.clientHeight),
    };
  });
  assert(Math.abs(sourceToPreview.source - sourceToPreview.preview) < 0.03,
    `direct scroll: 입력→미리보기 진행률이 연동되지 않음 (${JSON.stringify(sourceToPreview)})`);
  const previewToSource = await page.evaluate(async () => {
    const source = document.querySelector('#paste-input');
    const preview = document.querySelector('#paste-preview-output');
    preview.scrollTop = (preview.scrollHeight - preview.clientHeight) * 0.76;
    preview.dispatchEvent(new Event('scroll'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      source: source.scrollTop / (source.scrollHeight - source.clientHeight),
      preview: preview.scrollTop / (preview.scrollHeight - preview.clientHeight),
      lines: document.querySelector('#paste-line-numbers').scrollTop,
    };
  });
  assert(Math.abs(previewToSource.source - previewToSource.preview) < 0.03
    && previewToSource.lines > 0,
  `direct scroll: 미리보기→입력·줄 번호 진행률이 연동되지 않음 (${JSON.stringify(previewToSource)})`);
  await page.locator('#paste-scroll-sync').uncheck();
  const independentScroll = await page.evaluate(async () => {
    const source = document.querySelector('#paste-input');
    const preview = document.querySelector('#paste-preview-output');
    const before = preview.scrollTop;
    source.scrollTop = 0;
    source.dispatchEvent(new Event('scroll'));
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { before, after: preview.scrollTop };
  });
  assert(Math.abs(independentScroll.before - independentScroll.after) < 1,
    'direct scroll: 연동을 끈 뒤에도 미리보기가 함께 움직임');
  await page.locator('#paste-scroll-sync').check();
  assert(await page.locator('#paste-html-action').isVisible(),
    'direct: 일반 모드에서 HTML 복사/다운로드 버튼이 노출되지 않음 (v4.10.6부터 정식 공개)');
  await page.locator('#open-changelog').click();
  assert(!(await page.locator('#changelog-modal').isVisible()),
    'admin: 일반 모드에서 버전 클릭으로 업데이트 내역이 열림');
  await page.goto(`${baseUrl}?admin=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
  await page.locator('#open-changelog').click();
  assert(await page.locator('#changelog-modal').isVisible(),
    'admin: 관리자 모드에서 버전 클릭으로 업데이트 내역이 열리지 않음');
  await page.locator('.changelog-tab[data-tab="admin"]').click();
  const changelogTabGap = await page.evaluate(() => {
    const header = document.querySelector('#changelog-modal .modal-header')?.getBoundingClientRect();
    const tabs = document.querySelector('#changelog-modal .changelog-tabs')?.getBoundingClientRect();
    return header && tabs ? Math.round(tabs.top - header.bottom) : null;
  });
  assert(changelogTabGap === 0, 'ux: 업데이트 내역 탭 라인이 모달 제목 영역과 떨어져 있음');
  assert(await page.locator('[data-lab-toggle]').getAttribute('aria-pressed') === 'true',
    'admin: 관리자 모드 토글 상태가 켜짐으로 표시되지 않음');
  assert((await page.locator('.changelog-implemented-panel').textContent()).includes('현재 구현된 기능'),
    'admin: 현재 구현된 기능 목록이 누락됨');
  assert((await page.locator('.changelog-experiment-panel').textContent()).includes('원본 서식 우선 모드 고도화'),
    'admin: 추천 실험 기능 안내가 상태판 기준으로 표시되지 않음');
  await page.locator('.changelog-tab[data-tab="quality"]').click();
  const qualityText = await page.locator('#changelog-content').textContent();
  assert(qualityText.includes('포맷별 변환 품질 평가')
    && qualityText.includes('평가 주기')
    && qualityText.includes('버전/일자별 추이')
    && qualityText.includes('HTML 문서')
    && qualityText.includes('CSS'),
    'admin: 포맷 품질 평가 탭의 핵심 내용이 누락됨');
  assert(await page.locator('#changelog-content .quality-est-tag').count() > 0
    && qualityText.includes('내용 보존도')
    && qualityText.includes('생성 안정성'),
    'admin: 변환률/성공률 추정 배지 또는 의미 풀이가 누락됨');

  // 고도화 계획 탭 — 내용은 roadmap.json에서 오고, 화면에 하드코딩하지 않는다.
  await page.locator('.changelog-tab[data-tab="roadmap"]').click();
  await page.locator('.roadmap-panel').waitFor({ state: 'visible', timeout: 15000 });
  const roadmapInfo = await page.evaluate(async () => {
    const res = await fetch('roadmap.json');
    const data = await res.json();
    const expectedItems = (data.phases || []).reduce((n, p) => n + (p.items || []).length, 0);
    const manualEl = document.querySelector('.rm-manual');
    const firstPhase = document.querySelector('.rm-phase');
    return {
      phases: document.querySelectorAll('.rm-phase').length,
      expectedPhases: (data.phases || []).length,
      items: document.querySelectorAll('.rm-item').length,
      expectedItems,
      manual: document.querySelectorAll('.rm-manual-list li').length,
      expectedManual: (data.manualVerification || []).length,
      // 수동 확인이 단계 목록보다 위에 있어야 한다. 자동 게이트가 많다고
      // 한컴 시각 확인이 대체되지 않는다는 것이 이 저장소의 황금률이고,
      // 화면이 그 반대 인상을 주면 안 된다.
      manualAbovePhases: manualEl && firstPhase
        ? manualEl.compareDocumentPosition(firstPhase) === Node.DOCUMENT_POSITION_FOLLOWING
        : false,
      text: document.querySelector('.roadmap-panel').textContent,
    };
  });
  assert(roadmapInfo.phases === roadmapInfo.expectedPhases && roadmapInfo.phases > 0,
    `admin roadmap: 단계 수가 roadmap.json과 다름 (${roadmapInfo.phases}/${roadmapInfo.expectedPhases})`);
  assert(roadmapInfo.items === roadmapInfo.expectedItems,
    `admin roadmap: 항목 수가 roadmap.json과 다름 (${roadmapInfo.items}/${roadmapInfo.expectedItems})`);
  assert(roadmapInfo.manual === roadmapInfo.expectedManual && roadmapInfo.manual > 0,
    `admin roadmap: 수동 확인 항목이 roadmap.json과 다름 (${roadmapInfo.manual}/${roadmapInfo.expectedManual})`);
  assert(roadmapInfo.manualAbovePhases,
    'admin roadmap: 사람이 확인할 항목이 완료 목록보다 아래에 있음 — 자동 게이트가 시각 확인을 대체한다는 인상을 준다');
  assert(roadmapInfo.text.includes('시각 통과가 아닙니다'),
    'admin roadmap: 구조 게이트 통과가 시각 통과가 아니라는 경고가 누락됨');

  await page.keyboard.press('Escape');

  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  await page.locator('.paste-format-btn[data-paste-format="md"]').click();
  await page.locator('#paste-input').fill('# 미리보기 제목\n\n본문 **강조**\n\n| A | B |\n| - | - |\n| 1 | 2 |');
  await page.waitForFunction(() => document.querySelector('#paste-preview-status')?.textContent.includes('MD 해석 완료'));
  const previewText = await page.locator('#paste-preview-output').textContent();
  assert(previewText.includes('미리보기 제목') && previewText.includes('강조') && previewText.includes('1'),
    'direct preview: 직접 입력 미리보기가 해석 결과를 표시하지 않음');
  await page.locator('#copy-paste-preview').click();
  assert(await page.locator('#paste-html-action').count() === 1,
    'direct preview: HTML 액션 버튼이 없음');
  await page.locator('#paste-html-action').click();
  assert(await page.locator('#download-paste-html').isVisible(),
    'direct preview: HTML 다운로드 메뉴가 없음');
  const htmlDownloadPromise = page.waitForEvent('download');
  await page.locator('#download-paste-html').click();
  const htmlDownload = await htmlDownloadPromise;
  assert(htmlDownload.suggestedFilename().endsWith('.html'),
    'direct preview: HTML 다운로드 파일명이 .html이 아님');
  await page.locator('#paste-html-action').click();
  await page.locator('#copy-paste-html').click();

  const directSettingsPackage = await convertThroughUi(page, {
    format: 'md',
    text: '# 직접 설정\n\n[링크](https://example.com/direct)',
    baseName: 'direct-settings',
    returnPackage: true,
    setup: async (p) => {
      await p.locator('.advanced-settings > summary').click();
      await p.locator('#line-spacing').selectOption('180');
      await p.locator('#paragraph-spacing').selectOption('relaxed');
      await p.locator('#link-style').selectOption('url');
    },
  });
  assert(directSettingsPackage.section.includes('링크 (https://example.com/direct)'),
    'direct settings: 직접 입력 변환에 링크 주소 표시 설정이 적용되지 않음');
  const directBodyPara = (/<hh:paraPr\b[^>]*\bid="0"[\s\S]*?<\/hh:paraPr>/.exec(directSettingsPackage.header) || [])[0] || '';
  assert(directBodyPara.includes('value="180"'),
    'direct settings: 직접 입력 변환에 줄 간격 설정이 적용되지 않음');
  await page.evaluate(() => {
    localStorage.removeItem('tohwpx_lineSpacing');
    localStorage.removeItem('tohwpx_paragraphSpacing');
    localStorage.removeItem('tohwpx_linkStyle');
  });

  const cases = [
    ['md', 'sample.md'],
    ['html', 'sample.html'],
    ['txt', 'sample.txt'],
    ['csv', 'sample.csv'],
    ['json', 'sample.json'],
  ];

  for (const [format, file] of cases) {
    const inputPath = path.join(FIXTURES, file);
    const baseName = path.basename(file, path.extname(file));
    const text = fs.readFileSync(inputPath, 'utf8');
    const fileXml = await convertThroughUi(page, { inputPath, format, baseName });
    const pasteXml = await convertThroughUi(page, { format, text, baseName });
    assert(extractHpText(pasteXml) === extractHpText(fileXml),
      `direct ${format}: 파일 업로드와 직접 입력의 HWPX 본문이 다름`);
    assert((pasteXml.match(/<hp:tbl\b/g) || []).length === (fileXml.match(/<hp:tbl\b/g) || []).length,
      `direct ${format}: 파일 업로드와 직접 입력의 표 개수가 다름`);
    assert((pasteXml.match(/type="HYPERLINK"/g) || []).length === (fileXml.match(/type="HYPERLINK"/g) || []).length,
      `direct ${format}: 파일 업로드와 직접 입력의 링크 개수가 다름`);
    assert((pasteXml.match(/<hc:img\b/g) || []).length === (fileXml.match(/<hc:img\b/g) || []).length,
      `direct ${format}: 파일 업로드와 직접 입력의 이미지 개수가 다름`);
    console.log(`PASS DIRECT ${format.toUpperCase().padEnd(4)} file/paste parity`);
  }

  const tsv = '이름\t수량\t비고\n사과\t2\t신선함\n배\t\t빈 셀 보존';
  const tsvXml = await convertThroughUi(page, { format: 'csv', text: tsv, baseName: '표-붙여넣기' });
  const tsvText = extractHpText(tsvXml);
  for (const expected of ['이름', '수량', '비고', '사과', '2', '신선함', '배', '빈 셀 보존']) {
    assert(tsvText.includes(expected), `direct TSV: 텍스트 누락 "${expected}"`);
  }
  assert((tsvXml.match(/<hp:tbl\b/g) || []).length >= 1, 'direct TSV: HWPX 표가 생성되지 않음');

  const plainHtmlXml = await convertThroughUi(page, {
    format: 'html',
    text: '웹 화면에서 복사한 일반 텍스트도 보존됩니다.',
    baseName: '일반-텍스트-html',
  });
  assert(extractHpText(plainHtmlXml).includes('웹 화면에서 복사한 일반 텍스트도 보존됩니다.'),
    'direct HTML: 태그 없는 일반 텍스트가 누락됨');

  await page.goto(`${baseUrl}?lab=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
  assert(await page.locator('#start-paste').isVisible(),
    'admin: 호환용 ?lab=1에서 직접 입력 시작 버튼이 보이지 않음');
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  assert(await page.locator('.input-mode-tabs').isVisible(),
    'admin: 호환용 ?lab=1에서 직접 입력 탭이 보이지 않음');
  await page.locator('#open-changelog').click();
  await page.locator('.changelog-tab[data-tab="admin"]').click();
  assert(await page.locator('[data-lab-toggle]').getAttribute('aria-pressed') === 'true',
    'admin: 호환용 ?lab=1 후 관리자 토글 상태가 켜짐으로 표시되지 않음');
  // paste_preview/html_actions는 v4.10.6부터 정식 공개되어 ADMIN_FEATURES가 비어있음
  // → 개별 기능 토글 목록 자체가 렌더링되지 않는 것을 확인
  assert(await page.locator('.admin-feature-toggle').count() === 0,
    'admin: ADMIN_FEATURES가 비었는데 기능 토글이 렌더링됨');
  await page.locator('[data-lab-toggle]').click();
  await page.waitForLoadState('domcontentloaded');
  // 직접 입력 탭은 v4.8.3부터 일반 공개 — 관리자 모드 해제 후에도 항상 노출
  assert(await page.locator('#start-paste').isVisible(),
    'admin: 토글을 끈 뒤 직접 입력 시작 버튼이 사라짐');
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  assert(await page.locator('.input-mode-tabs').isVisible(),
    'admin: 토글을 끈 뒤 직접 입력 탭이 사라짐 (일반 사용자에게 항상 노출돼야 함)');
  await page.locator('#open-changelog').click();
  assert(!(await page.locator('#changelog-modal').isVisible()),
    'admin: 토글을 끈 뒤 일반 모드에서 업데이트 내역이 열림');

  await page.goto(`${baseUrl}?admin=0`, { waitUntil: 'domcontentloaded' });
  console.log('PASS DIRECT TSV + plain HTML + admin-gated input UI');
}

// XSS 하드닝 회귀: 이스케이프(escHtml/xmlEsc)와 URL allowlist(normalizeSafeHyperlink/
// 미리보기 href 검사)는 "사람이 지키는" 불변식이라 한 곳만 빠져도 뚫린다. parse→HWPX
// 생성, parse→미리보기(innerHTML) 두 경로에 공격 페이로드를 흘려 실행/유입을 모두 차단.
async function validateXssHardening(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;

  // 스크립트 주입 + onerror 이벤트 핸들러 + javascript: 링크.
  // '안전마커'와 정상 링크는 "정상 입력은 이스케이프 후 보존"을 확인하는 기준점.
  const mdPayload = [
    '# 제목 <img src=x onerror="window.__xssFired=1">',
    '',
    '본문 <script>window.__xssFired=1</script> 안전마커',
    '',
    '[악성 링크](javascript:window.__xssFired=1)',
    '',
    '[정상 링크](https://example.com/safe)',
  ].join('\n');

  // (1) HWPX 생성 경로 — 위험 URL은 제거되고 마크업은 이스케이프되어야 한다.
  const mdSection = await convertThroughUi(page, { format: 'md', text: mdPayload, baseName: 'xss-md' });
  assert(!/javascript:/i.test(mdSection), 'xss: section0.xml에 javascript: URL이 남음');
  // 위험 마크업은 이스케이프되어 본문 텍스트로만 남아야 한다(원시 <tag> 형태 금지).
  // HWPX엔 HTML 엔진이 없어 &lt;img onerror=...&gt; 같은 이스케이프 텍스트는 무해하다.
  // 따라서 "원시 태그가 들어갔는가"만 검사한다(이벤트 핸들러 실행은 미리보기 경로에서 검증).
  assert(!/<(?:script|img|iframe|svg)\b/i.test(mdSection),
    'xss: section0.xml에 이스케이프되지 않은 원시 HTML 태그가 남음');
  assert(mdSection.includes('안전마커'), 'xss: 정상 본문(안전마커)이 보존되지 않음');
  assert(mdSection.includes('https://example.com/safe'), 'xss: 정상 링크가 보존되지 않음');
  assert((mdSection.match(/type="HYPERLINK"/g) || []).length === 1,
    'xss: 위험 링크가 걸러지지 않았거나 정상 링크가 누락됨(HYPERLINK는 정확히 1개)');

  // (2) HTML 입력 경로(DOMParser → textContent)도 동일하게 안전해야 한다.
  const htmlSection = await convertThroughUi(page, {
    format: 'html',
    text: '<p>안전마커 <a href="javascript:window.__xssFired=1">악성</a></p><script>window.__xssFired=1</script>',
    baseName: 'xss-html',
  });
  assert(!/javascript:/i.test(htmlSection) && !htmlSection.includes('<script'),
    'xss: HTML 입력에서 javascript: URL 또는 <script가 section0.xml에 유입됨');
  assert(htmlSection.includes('안전마커'), 'xss: HTML 입력의 정상 본문이 보존되지 않음');

  // (3) 미리보기 렌더(innerHTML 경로) — 실제 XSS 표면. 실행/요소 생성이 0이어야 한다.
  await page.goto(`${baseUrl}?admin=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  await page.locator('.paste-format-btn[data-paste-format="md"]').click();
  await page.locator('#paste-input').fill(mdPayload);
  await page.waitForFunction(() => document.querySelector('#paste-preview-status')?.textContent.includes('해석 완료'));
  await page.waitForTimeout(250);   // <img onerror>가 비동기로 실행될 틈을 준 뒤 확인
  const probe = await page.evaluate(() => ({
    fired: !!window.__xssFired,
    scripts: document.querySelectorAll('#paste-preview-output script').length,
    onerror: [...document.querySelectorAll('#paste-preview-output *')]
      .filter(el => el.getAttribute && el.getAttribute('onerror')).length,
    jsHrefs: [...document.querySelectorAll('#paste-preview-output a')]
      .filter(a => (a.getAttribute('href') || '').trim().toLowerCase().startsWith('javascript:')).length,
    imgs: document.querySelectorAll('#paste-preview-output img').length,
  }));
  assert(probe.fired === false, 'xss: 미리보기에서 주입 스크립트가 실행됨(window.__xssFired)');
  assert(probe.scripts === 0, 'xss: 미리보기에 <script> 요소가 생성됨');
  assert(probe.onerror === 0, 'xss: 미리보기에 onerror 이벤트 핸들러 요소가 생성됨');
  assert(probe.jsHrefs === 0, 'xss: 미리보기에 javascript: 링크가 생성됨');
  assert(probe.imgs === 0, 'xss: 미리보기가 주입 이미지를 실제 <img>로 렌더함(플레이스홀더여야 함)');

  await page.goto(`${baseUrl}?admin=0`, { waitUntil: 'domcontentloaded' });
  console.log('PASS XSS hardening (HWPX 이스케이프 + URL allowlist + 미리보기 innerHTML)');
}

async function validateCommercialUx(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });

  const analyticsInitial = await page.evaluate(() => ({
    consent: window.ToHwpxAnalytics?.consent(),
    posthogLoaded: !!window.posthog,
    bannerHidden: document.getElementById('analytics-consent-banner')?.hidden,
  }));
  assert(analyticsInitial.consent === null && !analyticsInitial.posthogLoaded && analyticsInitial.bannerHidden === false,
    'privacy: 선택 전 분석이 로드되었거나 동의 배너가 보이지 않음');
  const posthogRequests = [];
  page.on('request', request => {
    if (request.url().startsWith('https://us.i.posthog.com/')) posthogRequests.push(request.url());
  });
  await page.route('https://us.i.posthog.com/**', route => route.abort());
  await Promise.all([
    page.waitForRequest(request => request.url().startsWith('https://us.i.posthog.com/'), { timeout: 10000 }),
    page.locator('#analytics-consent-allow').click(),
  ]);
  await page.waitForFunction(() => !!window.posthog);
  assert(posthogRequests.length > 0, 'privacy: 명시 동의 후에도 분석 스크립트 요청이 시작되지 않음');
  await page.evaluate(() => window.ToHwpxAnalytics.setConsent('denied'));
  const analyticsDenied = await page.evaluate(() => ({
    consent: window.ToHwpxAnalytics.consent(),
    stored: localStorage.getItem('tohwpx_analytics_consent'),
    bannerHidden: document.getElementById('analytics-consent-banner').hidden,
  }));
  assert(analyticsDenied.consent === 'denied' && analyticsDenied.stored === 'denied' && analyticsDenied.bannerHidden,
    'privacy: 분석 거부/철회 상태가 저장·반영되지 않음');

  const heroDropText = await page.locator('#drop-zone .drop-sub').textContent();
  assert(heroDropText.includes('MD · PDF · DOCX · PPTX · XLSX · CSV · JSON · IPYNB · ODT · RTF · EPUB'),
    'ux: 첫 화면 드롭존 입력 포맷 순서가 안내 기준과 다름');
  const expectedDropFormats = ['MD', 'PDF', 'DOCX', 'PPTX', 'XLSX', 'CSV', 'JSON', 'IPYNB'];
  const heroDropFormats = await page.locator('#drop-zone .drop-fmt-icons img').evaluateAll(
    icons => icons.map(icon => icon.alt));
  const converterDropFormats = await page.locator('#converter-drop-area .cda-fmt-icons img').evaluateAll(
    icons => icons.map(icon => icon.alt));
  assert(JSON.stringify(heroDropFormats) === JSON.stringify(expectedDropFormats),
    'ux: 첫 화면 드롭존 아이콘이 입력 포맷 순서와 다름');
  assert(JSON.stringify(converterDropFormats) === JSON.stringify(expectedDropFormats),
    'ux: 변환 작업면 드롭존 아이콘이 입력 포맷 순서와 다름');
  for (const icon of ['csv.svg', 'json.svg']) {
    assert(fs.existsSync(path.join(ROOT, 'icons', 'brand', icon)),
      `ux: 드롭존 전용 아이콘 누락 — ${icon}`);
  }
  // 베타 배지는 관리자 전용 — 일반 사용자 화면엔 generic 배지 제거 + 모든 .badge-beta가 hidden
  assert(await page.locator('.hero-beta-badge').count() === 0,
    'ux: 첫 화면 generic 베타 배지가 일반 사용자에게 남아 있음');
  const guestBeta = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.badge-beta')];
    return { count: all.length, allHidden: all.every(el => el.hidden),
      converterBetaHidden: document.getElementById('converter-beta')?.hidden !== false };
  });
  assert(guestBeta.count > 0 && guestBeta.allHidden && guestBeta.converterBetaHidden,
    'ux: 일반 사용자에게 베타 배지가 노출됨(관리자 전용이어야 함)');
  await page.goto(`${baseUrl}?admin=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  const adminBeta = await page.evaluate(() => {
    const all = [...document.querySelectorAll('.badge-beta')];
    return { count: all.length, allShown: all.every(el => !el.hidden),
      rootClass: document.documentElement.classList.contains('admin-mode') };
  });
  assert(adminBeta.count > 0 && adminBeta.allShown && adminBeta.rootClass,
    'ux: 관리자 모드에서 베타 배지가 표시되지 않음');
  await page.goto(`${baseUrl}?admin=0`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  assert((await page.locator('#file-input').getAttribute('accept')).startsWith('.md,.markdown,.pdf,.docx,.pptx,.xlsx,.xls,.csv,.json,.ipynb,.odt,.rtf,.epub'),
    'ux: 파일 선택 accept 순서가 드롭존 입력 포맷 순서와 다름');
  const versionButtonText = (await page.locator('#open-changelog').textContent()).trim();
  assert(/^📋 v\d+\.\d+\.\d+$/.test(versionButtonText) && !versionButtonText.includes('업데이트 내역'),
    'ux: 상단 버전 버튼 문구가 버전만 표시하지 않음');
  assert(await page.locator('.nav-related-link').count() === 0,
    'ux: 상단 배너의 MD→HWPX/MD→HTML 연계 링크가 남아 있음');
  assert(await page.locator('#open-onboarding-guide').count() === 0,
    'ux: 드롭존 아래 중복 도움말 버튼이 남아 있음');
  const footerText = await page.locator('footer').textContent();
  assert(!footerText.includes('버그 신고')
    && !footerText.includes('스킬 문서')
    && !footerText.includes('파일은 서버에 전송되지 않으며')
    && !footerText.includes('브라우저 안에서 완전히 처리됩니다'),
    'ux: 하단 관련 링크 또는 중복 로컬 처리 문구가 남아 있음');
  const footerLinks = await page.locator('footer a').evaluateAll(links => links.map(link => link.getAttribute('href')));
  assert(footerLinks.includes('notices.html')
    && !footerLinks.some(href => /github\.com|bwyf\.or\.kr/.test(href || '')),
    'ux: HTML 고지 링크가 없거나 GitHub/BWYF 외부 링크가 남아 있음');

  const helpButton = page.locator('#open-help');
  await page.locator('#open-help').click();
  assert(await page.locator('#onboarding-guide-modal').isVisible(), 'ux: 상단 도움말 버튼이 모달을 열지 못함');
  assert(await page.locator('.help-tab[data-help-tab="usage"]').getAttribute('aria-selected') === 'true',
    'ux: 상단 도움말 기본 탭이 사용법이 아님');
  await page.locator('.help-tab[data-help-tab="shortcuts"]').click();
  assert(await page.locator('#help-panel-shortcuts').isVisible()
    && (await page.locator('#help-panel-shortcuts').textContent()).includes('Ctrl/⌘ + O'),
    'ux: 도움말 안 단축키 탭 핵심 내용이 누락됨');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+/');
  assert(await page.locator('#onboarding-guide-modal').isVisible()
    && await page.locator('.help-tab[data-help-tab="shortcuts"]').getAttribute('aria-selected') === 'true',
    'ux: Shift+/ 단축키가 도움말의 단축키 탭으로 연결되지 않음');
  await page.keyboard.press('Escape');

  await helpButton.click();
  assert(await page.locator('#onboarding-guide-modal').isVisible(), 'ux: 도움말 모달이 열리지 않음');
  const onboardingText = await page.locator('#onboarding-guide-modal').textContent();
  assert(onboardingText.includes('대부분의 문서는 아래 순서만 기억하면 됩니다')
    && onboardingText.includes('단축키')
    && onboardingText.includes('세부 설정'),
    'ux: 도움말 사용법/세부 설정/단축키 탭 문구가 누락됨');

  // 세부 설정 탭: 패널 노출 + 변환률/성공률 풀이 + 인터랙티브 미리보기 칩 동작
  await page.locator('.help-tab[data-help-tab="detail"]').click();
  const detailPanelText = await page.locator('#help-panel-detail').textContent();
  assert(await page.locator('#help-panel-detail').isVisible()
    && detailPanelText.includes('본문 고급 서식')
    && detailPanelText.includes('제목 스타일'),
    'ux: 도움말 세부 설정 탭 또는 인터랙티브 미리보기 내용이 누락됨');
  await page.locator('.detail-demo-chips[data-demo-key="heading"] .detail-demo-chip[data-demo-val="prominent"]').click();
  assert(await page.locator('#detail-demo-doc').getAttribute('data-heading') === 'prominent',
    'ux: 세부 설정 미리보기 칩이 미리보기 상태를 바꾸지 못함');
  await page.keyboard.press('Escape');
  await helpButton.click();
  await page.locator('#onboarding-open-advanced').click();
  assert(await page.locator('#advanced-guide-modal').isVisible(), 'ux: 처음 안내에서 고급 사용 팁으로 이동하지 못함');
  const advancedText = await page.locator('#advanced-guide-modal').textContent();
  assert(advancedText.includes('문서 모양')
    && advancedText.includes('보존 한계')
    && advancedText.includes('문단 앞/뒤 간격'),
    'ux: 고급 사용 팁 핵심 내용이 누락됨');
  await page.keyboard.press('Escape');
  assert(await helpButton.evaluate(el => document.activeElement === el),
    'ux: 고급 사용 팁 종료 후 상단 도움말 버튼으로 포커스가 복귀하지 않음');

  assert(await page.locator('.hero-badges').count() === 0,
    'ux: 드롭존 아래 PC/모바일/설치/로컬 처리 버튼이 남아 있음 (지원 환경 모달로 이동해야 함)');
  assert(await page.locator('#main-nav #open-env-guide').count() === 0,
    'ux: 저빈도 지원 환경 버튼이 헤더를 계속 차지함');
  const envGuideBtn = page.locator('.site-footer #open-env-guide');
  assert((await envGuideBtn.textContent()).includes('지원 환경'), 'ux: 푸터에 지원 환경 진입점이 없음');
  const pasteEmphasis = await page.locator('#start-paste').evaluate(button => {
    const own = getComputedStyle(button);
    const peer = getComputedStyle(document.getElementById('start-samples'));
    return { classed: button.classList.contains('start-action--primary'),
      background: own.backgroundColor, peerBackground: peer.backgroundColor, color: own.color };
  });
  assert(pasteEmphasis.classed && pasteEmphasis.background !== pasteEmphasis.peerBackground
    && pasteEmphasis.color === 'rgb(255, 255, 255)',
  'ux: 자주 쓰는 직접 입력이 실제 렌더에서 메인색 핵심 행동으로 강조되지 않음');
  const brandPalette = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    return {
      primary: root.getPropertyValue('--c-primary').trim().toLowerCase(),
      accent: root.getPropertyValue('--c-accent').trim().toLowerCase(),
      background: root.getPropertyValue('--c-bg').trim().toLowerCase(),
      theme: document.querySelector('meta[name="theme-color"]')?.content.toLowerCase(),
      footerAlign: getComputedStyle(document.querySelector('.footer-bottom')).justifyContent,
    };
  });
  assert(brandPalette.primary === '#146c63'
    && brandPalette.accent === '#d36b32'
    && brandPalette.background === '#f7f8f5'
    && brandPalette.theme === '#146c63',
  `ux brand: 제이드+귤 전용 팔레트가 일관되지 않음 (${JSON.stringify(brandPalette)})`);
  assert(brandPalette.footerAlign === 'center', 'ux footer: 저작권 문구가 중앙 정렬되지 않음');
  const darkPasteContrast = await page.locator('#start-paste').evaluate(button => {
    const root = document.documentElement;
    const previousTheme = root.dataset.theme;
    root.dataset.theme = 'dark';
    const style = getComputedStyle(button);
    const rgb = value => (value.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
    const luminance = value => {
      const channels = rgb(value).map(channel => {
        const normalized = channel / 255;
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
      });
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    };
    const foreground = luminance(style.color);
    const background = luminance(style.backgroundColor);
    const ratio = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    if (previousTheme) root.dataset.theme = previousTheme;
    else delete root.dataset.theme;
    return ratio;
  });
  assert(darkPasteContrast >= 4.5,
    `ux: 다크 모드 직접 입력 버튼의 텍스트 명암비가 WCAG AA 미달 (${darkPasteContrast.toFixed(2)}:1)`);
  assert(await page.locator('#recent-start').count() === 0,
    'ux: 최근 작업이 첫 화면 아래에 자동 누적되는 구형 패널이 남아 있음');
  const compactFooterText = await page.locator('.site-footer').textContent();
  assert(compactFooterText.includes('MIT License. By Sysmetrix')
    && !compactFooterText.includes('기술 스택:')
    && !compactFooterText.includes('파일은 서버에 저장되지 않습니다.'),
    'ux: 컴팩트 푸터의 제작자 표기 또는 정보 정리가 반영되지 않음');
  const envGuideModal = page.locator('#env-guide-modal');
  assert(!(await envGuideModal.isVisible()), 'ux: 지원 환경 모달이 열기 전부터 보임');

  await envGuideBtn.focus();
  await envGuideBtn.press('Enter');
  assert(await envGuideModal.isVisible(), 'ux: 지원 환경 버튼 클릭(키보드) 1번으로 모달이 열리지 않음');
  assert(await page.locator('.env-tab[data-env-tab="pc"]').getAttribute('aria-selected') === 'true'
    && await page.locator('#env-panel-pc').isVisible(),
    'ux: 지원 환경 모달의 기본 탭이 PC 브라우저가 아님');
  await page.waitForFunction(() => {
    const modal = document.querySelector('#env-guide-modal');
    return modal?.contains(document.activeElement);
  });
  await page.keyboard.press('Tab');
  assert(await envGuideModal.evaluate(modal => modal.contains(document.activeElement)),
    'ux: 지원 환경 모달 Tab 포커스가 배경으로 이탈함');

  await page.locator('.env-tab[data-env-tab="install"]').click();
  assert(await page.locator('#env-panel-install').isVisible()
    && !(await page.locator('#env-panel-pc').isVisible()),
    'ux: 지원 환경 모달에서 설치 탭 전환이 되지 않음');
  assert(await page.locator('img[src="icons/chrome-install.svg"]').count() === 1,
    'ux: Chrome 설치 아이콘 안내가 없음');
  assert(await page.locator('img[src="icons/edge-install.svg"]').count() === 1,
    'ux: Edge 설치 아이콘 안내가 없음');
  const chromeInstallIcon = fs.readFileSync(path.join(ROOT, 'icons/chrome-install.svg'), 'utf8');
  const edgeInstallIcon = fs.readFileSync(path.join(ROOT, 'icons/edge-install.svg'), 'utf8');
  assert(chromeInstallIcon.includes('width="128"')
    && edgeInstallIcon.includes('width="128"')
    && chromeInstallIcon.includes('feDropShadow')
    && edgeInstallIcon.includes('feDropShadow')
    && chromeInstallIcon.includes('linearGradient')
    && edgeInstallIcon.includes('linearGradient'),
    'ux: Chrome/Edge 설치 아이콘의 색상 또는 배경 스타일이 통일되지 않음');
  const installPanelText = await page.locator('#env-panel-install').textContent();
  assert(installPanelText.includes('브라우저마다 설치 아이콘 모양이 다릅니다'),
    'ux: 브라우저별 아이콘 차이 안내가 없음');
  assert(installPanelText.includes('이미 설치된 경우에는 아이콘이 나타나지 않을 수 있습니다'),
    'ux: 설치 아이콘이 보이지 않는 경우의 설명이 없음');

  await page.locator('.env-tab[data-env-tab="privacy"]').click();
  assert(await page.locator('#env-panel-privacy').isVisible(), 'ux: 지원 환경 모달에서 로컬 처리 탭 전환이 되지 않음');

  await page.keyboard.press('Escape');
  assert(!(await envGuideModal.isVisible()), 'ux: 지원 환경 모달이 ESC로 닫히지 않음');
  assert(await envGuideBtn.evaluate(el => document.activeElement === el),
    'ux: 지원 환경 모달 종료 후 열기 버튼으로 포커스가 복귀하지 않음');

  await page.locator('[data-workspace-route="guide"]').first().click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'guide');
  const mdCard = page.locator('.format-card[data-ext="md"]');
  assert(await page.locator('#format-more-tabs').isVisible()
    && await page.locator('#format-more-panels').count() === 1
    && await page.locator('#format-more-toggle').count() === 0,
    'ux: 포맷 안내 버튼 라인이 기본 표시 상태가 아님');
  // 라벨은 제목 텍스트 노드 + 무엇을 볼 수 있는지 알려주는 <small> 부제로 이뤄진다.
  // 부제가 없으면 탭 줄만 맥락 없이 떠 있게 되므로 둘 다 확인한다.
  const moreLabelHead = await page.locator('.service-info-label').evaluate(
    el => el.firstChild?.textContent.trim());
  assert(moreLabelHead === '더 알아보기'
    && (await page.locator('.service-info-label small').textContent()).trim().length > 0
    && await page.locator('#panel-dev-story').isVisible()
    && await page.locator('.service-info .format-tab[data-target="panel-dev-story"]').getAttribute('aria-selected') === 'true',
    'ux: 변환 안내 진입 시 개발 배경이 기본으로 열리지 않거나 라벨/부제가 없음');
  const basicTab = page.locator('.service-info .format-tab[data-target="panel-basic"]');
  await basicTab.click();
  assert(await page.locator('#panel-basic').isVisible()
    && await basicTab.getAttribute('aria-selected') === 'true',
    'ux: 입력 포맷 버튼 클릭 후 패널이 열리지 않음');
  await basicTab.click();
  assert(await page.locator('.service-info .format-panel.active').count() === 0
    && await basicTab.getAttribute('aria-selected') === 'false',
    'ux: 입력 포맷 버튼 재클릭 후 패널이 닫히지 않음');
  await basicTab.click();
  await mdCard.focus();
  await mdCard.press('Enter');
  assert(await page.locator('#format-modal').isVisible(), 'ux: 포맷 카드 Enter 조작 실패');
  await page.keyboard.press('Escape');
  assert(await mdCard.evaluate(el => document.activeElement === el), 'ux: 포맷 모달 종료 후 카드로 포커스가 복귀하지 않음');

  const tabs = page.locator('.service-info .format-tab');
  assert(await page.locator('#formats-title').count() === 0,
    'ux: 입력 포맷 섹션에 별도 상단 타이틀이 다시 노출됨');
  const tabTargets = await tabs.evaluateAll(els => els.map(e => e.dataset.target));
  assert(JSON.stringify(tabTargets) === JSON.stringify(
    ['panel-dev-story', 'panel-basic', 'panel-support', 'panel-how']),
    'ux: 포맷 탭 순서가 개발 배경/입력 포맷/지원 현황/변환 과정이 아님');
  assert((await tabs.first().textContent()).trim() === '개발 배경',
    'ux: 첫 탭이 개발 배경이 아님');
  assert((await tabs.nth(1).textContent()).trim() === '입력 포맷',
    'ux: 입력 포맷 탭에 설명 문구가 섞여 있음');
  assert((await tabs.nth(2).textContent()).trim() === '지원 현황',
    'ux: 지원 현황 탭에 불필요한 이모지 또는 설명 문구가 섞여 있음');
  // 앞에서 입력 포맷을 열었으므로 개발 배경으로 전환한 뒤 재클릭 닫기도 검증한다.
  await tabs.first().click();
  assert(await page.locator('#panel-dev-story').isVisible(),
    'ux: 입력 포맷에서 개발 배경 탭으로 전환되지 않음');
  await tabs.first().click();
  assert(await page.locator('.service-info .format-panel.active').count() === 0,
    'ux: 개발 배경 탭을 다시 눌러 닫을 수 없음');
  await tabs.first().click();
  assert(await page.locator('#panel-dev-story').isVisible(), 'ux: 개발 배경 탭 클릭 후 패널이 열리지 않음');
  const devStoryText = await page.locator('#panel-dev-story').textContent();
  assert(devStoryText.includes('AI 시대의 작업물을 한글 행정 문서로 연결합니다')
    && devStoryText.includes('청소년 문화 활동 지원 사업')
    && devStoryText.includes('10초'),
    'ux: 개발 배경 패널에 헤드라인/사례/시간 절약 문구가 누락됨');
  await tabs.first().click(); // 다시 닫아 다음 검사에 영향 없게 함
  assert((await page.locator('#panel-basic > .section-sub').textContent()).includes('보존 범위와 제한사항'),
    'ux: 입력 포맷 패널 리드문에 카드 선택 안내 문구가 없음');
  const basicCardOrder = await page.locator('#panel-basic .format-card').evaluateAll(cards =>
    cards.map(card => card.getAttribute('data-ext')));
  assert(JSON.stringify(basicCardOrder) === JSON.stringify(['md', 'docx', 'pptx', 'html', 'csv', 'json', 'txt', 'hwp', 'ipynb', 'pdf', 'odt', 'rtf', 'epub']),
    'ux: 입력 포맷 카드 순서가 MD/DOCX/PPTX/HTML/CSV/XLSX/JSON/TXT/HWP/IPYNB/PDF/ODT/RTF/EPUB 기준과 다름');
  await tabs.nth(1).click();
  // HWP는 표·그림·글꼴을 옮기지만 글상자는 그대로가 아니다. 카드가 둘 다 말해야 한다.
  const hwpCard = page.locator('#panel-basic .format-card[data-ext="hwp"]');
  await hwpCard.click();
  const hwpInfo = await page.locator('#format-modal, .format-modal, [role="dialog"]:visible').first().textContent();
  assert(/병합/.test(hwpInfo) && /원본 글꼴·장평·자간을 그대로/.test(hwpInfo) && /글상자/.test(hwpInfo) && !/텍스트만 추출|목차 점선/.test(hwpInfo),
    'ux: HWP 카드가 옮기는 것과 옮기지 않는 것을 함께 알리지 않음');
  await page.keyboard.press('Escape');
  await page.locator('#panel-basic .format-card[data-ext="csv"]').click();
  const sheetInfo = await page.locator('#format-modal').textContent();
  assert(/칸 바탕색과 열 너비 비율도 유지/.test(sheetInfo) && /한글에서 편집할 수 있는 차트/.test(sheetInfo) && /글자 색·굵게·기울임·밑줄·취소선·위아래 첨자·가로 맞춤/.test(sheetInfo) && /글꼴·글자 크기·테두리·조건부 서식·도형은 옮기지 않음/.test(sheetInfo) && /구형 XLS의 글자 서식·링크·차트·그림은 옮기지 않음/.test(sheetInfo),
    'ux: 엑셀 카드가 옮기는 서식과 빠지는 서식을 함께 알리지 않음');
  await page.keyboard.press('Escape');
  await page.locator('#panel-basic .format-card[data-ext="html"]').click();
  const htmlInfo = await page.locator('#format-modal').textContent();
  assert(/표 칸의 그림/.test(htmlInfo) && /SVG 그림/.test(htmlInfo) && /MathML/.test(htmlInfo) && /접근 차단 그림은 대체 문구/.test(htmlInfo) && !/이미지·SVG 미지원/.test(htmlInfo),
    'ux: HTML 카드가 옮기는 그림과 빠지는 그림을 함께 알리지 않음');
  await page.keyboard.press('Escape');
  await page.locator('#panel-basic .format-card[data-ext="docx"]').click();
  const docxInfo = await page.locator('#format-modal').textContent();
  assert(/워드 수식/.test(docxInfo) && /숨긴 글은 옮기지 않고/.test(docxInfo) && /표 테두리의 모양·굵기·색/.test(docxInfo) && /들여쓰기·내어쓰기, 앞뒤 간격, 줄 간격/.test(docxInfo) && /제목에 걸린 번호, 제목의 글자 크기와 굵기/.test(docxInfo) && /머리글\/바닥글의 글·맞춤·그림/.test(docxInfo) && !/정렬·그림 제외/.test(docxInfo) && /그 쪽의 글상자로/.test(docxInfo) && /글상자는 글만 본문으로/.test(docxInfo) && /한글 차트와 값 표로/.test(docxInfo) && /스마트아트의 모양은 빠짐/.test(docxInfo),
    'ux: DOCX 카드가 글상자·수식·차트를 어떻게 다루는지 알리지 않음');
  await page.keyboard.press('Escape');
  await page.locator('#panel-basic .format-card[data-ext="odt"]').click();
  const odtInfo = await page.locator('#format-modal').textContent();
  assert(/개요 번호/.test(odtInfo) && /들여쓰기·간격·줄 간격/.test(odtInfo) && /글상자와 도형은 글만/.test(odtInfo) && !/표 테두리/.test(odtInfo) && /바꾸지 못한 수식은 한 줄 글자로/.test(odtInfo) && /암호가 걸린 파일/.test(odtInfo) && !/RTF/.test(odtInfo),
    'ux: ODT 카드가 옮기는 것과 빠지는 것을 함께 알리지 않음');
  await page.keyboard.press('Escape');
  await page.locator('#panel-basic .format-card[data-ext="rtf"]').click();
  const rtfInfo = await page.locator('#format-modal').textContent();
  assert(/표 속의 표/.test(rtfInfo) && /들여쓰기·간격·줄 간격/.test(rtfInfo) && /글상자는 글만/.test(rtfInfo) && /숨긴 글/.test(rtfInfo) && !/예정/.test(rtfInfo), 'ux: RTF 카드가 옮기는 것과 빠지는 것을 함께 알리지 않음');
  await page.keyboard.press('Escape');
  const pdfCard = page.locator('#panel-basic .format-card[data-ext="pdf"]');
  assert(await pdfCard.getAttribute('aria-disabled') !== 'true', 'ux: 지원 중인 PDF 카드가 비활성 상태임');
  await pdfCard.click();
  const pdfModalText = await page.locator('#format-modal').textContent();
  assert(pdfModalText.includes('본문 그림') && pdfModalText.includes('글자 인식을 직접 고를 때만'),
    'ux: PDF 상세 안내가 실제 파서의 그림 보존/OCR 제한 계약과 다름');
  await page.keyboard.press('Escape');
  await page.locator('#panel-basic .format-card[data-ext="epub"]').click();
  const epubInfo = await page.locator('#format-modal').textContent();
  assert(/장\(파일\)마다 새 쪽/.test(epubInfo) && /각주로/.test(epubInfo) && /고칠 수 있는 한글 수식으로/.test(epubInfo) && !/수식은 글자만/.test(epubInfo) && /잠긴 책\(DRM\)은 변환할 수 없음/.test(epubInfo) && !/예정/.test(epubInfo),
    'ux: EPUB 카드가 옮기는 것과 잠긴 책 제한을 함께 알리지 않음');
  await page.keyboard.press('Escape');
  assert(await page.locator('.format-card.coming-soon').count() === 0, 'ux: 지원 중인 포맷이 예정으로 남아 있음');
  await tabs.nth(2).click();
  assert(!(await page.locator('#panel-support').textContent()).includes('PC / 모바일 브라우저'),
    'ux: 지원 현황에 포맷이 아닌 PC / 모바일 브라우저 행이 남아 있음');
  const supportOrder = await page.locator('#panel-support tbody tr').evaluateAll(rows =>
    rows.slice(0, 14).map(row => row.cells[0].textContent.trim()));
  assert(JSON.stringify(supportOrder) === JSON.stringify([
    'MD (Markdown)', 'DOCX', 'PPTX', 'HTML', 'CSV', 'XLSX', 'JSON', 'TXT', 'HWP', 'IPYNB', 'PDF', 'ODT', 'RTF', 'EPUB',
  ]), 'ux: 지원 현황 표 순서가 포맷 카드/안내 순서와 다름');
  assert((await page.locator('#panel-support tbody tr').nth(10).textContent()).includes('베타'),
    'ux: 지원 현황에서 PDF가 베타 입력으로 표시되지 않음');
  await tabs.first().focus();
  await tabs.first().press('ArrowRight');
  assert(await tabs.nth(1).getAttribute('aria-selected') === 'true', 'ux: 포맷 탭 방향키 전환 실패');

  await page.evaluate(() => {
    validateHwpx = async () => ({ pass: false, issues: ['golden warning'] });
  });
  let downloaded = false;
  page.once('download', () => { downloaded = true; });
  await page.setInputFiles('#file-input', path.join(FIXTURES, 'sample.md'));
  await page.locator('#convert-btn').click();
  await page.locator('.result-card--warn').waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForTimeout(1000);
  assert(!downloaded, 'ux: 구조 검증 경고 산출물이 자동 다운로드됨');
  assert((await page.locator('.result-note').textContent()).includes('자동 다운로드를 중지'),
    'ux: 자동 다운로드 중지 안내 누락');

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert(manifest.id === './' && manifest.start_url === './' && manifest.scope === './',
    'pwa: 하위 경로용 id/start_url/scope 불일치');
  assert(manifest.theme_color.toLowerCase() === '#146c63'
    && manifest.background_color.toLowerCase() === '#f7f8f5',
  'pwa: 제이드 브랜드색과 앱 배경색이 manifest에 반영되지 않음');
  assert(manifest.icons.some(icon => icon.src === 'icons/app-icon-192.png' && icon.type === 'image/png')
    && manifest.icons.some(icon => icon.src === 'icons/app-icon-512.png' && icon.type === 'image/png'),
    'pwa: PNG 설치 아이콘이 manifest에 없음');
  assert(manifest.icons.some(icon => icon.src === 'icons/app-icon-maskable-512.png'
      && icon.type === 'image/png' && icon.purpose === 'maskable'),
    'pwa: 전용 maskable 512 PNG 설치 아이콘이 manifest에 없음');
  const serviceWorker = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert(serviceWorker.includes("'./icons/chrome-install.svg'")
    && serviceWorker.includes("'./icons/edge-install.svg'")
    && serviceWorker.includes("'./icons/app-icon-192.png'")
    && serviceWorker.includes("'./icons/app-icon-512.png'")
    && serviceWorker.includes("'./icons/app-icon-maskable-512.png'")
    && serviceWorker.includes("'./icons/favicon.ico'")
    && serviceWorker.includes("'./icons/apple-touch-icon.png'")
    && serviceWorker.includes("'./icons/brand/csv.svg'")
    && serviceWorker.includes("'./icons/brand/json.svg'")
    && serviceWorker.includes("'./js/posthog-init.js'"),
    'pwa: 설치/분석 앱 셸 파일이 오프라인 캐시에 없음');
  assert(serviceWorker.includes('isCacheableRequest')
    && serviceWorker.includes('CACHEABLE_URLS.has(url.href)')
    && serviceWorker.includes("url.hash = ''"),
    'pwa: 서비스 워커가 명시 허용 URL만 런타임 캐시하도록 제한되지 않음');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const svgName of ['logo-mark.svg', 'app-icon.svg', 'app-icon-maskable.svg']) {
    const svg = fs.readFileSync(path.join(ROOT, 'icons', svgName), 'utf8').toLowerCase();
    assert(svg.includes('#0f514b') && svg.includes('#d36b32') && !svg.includes('#48698d'),
      `brand icon: ${svgName}이 제이드+귤 팔레트로 갱신되지 않음`);
  }
  for (const [file, expected] of [
    ['favicon-16.png', 16], ['favicon-32.png', 32], ['favicon-48.png', 48],
    ['apple-touch-icon.png', 180], ['app-icon-maskable-512.png', 512],
  ]) {
    const png = fs.readFileSync(path.join(ROOT, 'icons', file));
    assert(png.subarray(1, 4).toString('ascii') === 'PNG'
      && png.readUInt32BE(16) === expected && png.readUInt32BE(20) === expected,
    `brand icon: ${file} PNG 시그니처 또는 ${expected}px 크기 불일치`);
  }
  const faviconIco = fs.readFileSync(path.join(ROOT, 'icons', 'favicon.ico'));
  assert(faviconIco.readUInt16LE(0) === 0 && faviconIco.readUInt16LE(2) === 1
    && faviconIco.readUInt16LE(4) === 3,
  'brand icon: favicon.ico가 16/32/48 멀티사이즈 아이콘이 아님');
  assert(indexHtml.includes('icons/favicon-16.png') && indexHtml.includes('icons/favicon-32.png')
    && indexHtml.includes('icons/favicon-48.png') && indexHtml.includes('icons/favicon.ico')
    && indexHtml.includes('icons/apple-touch-icon.png'),
  'brand icon: 브라우저/Windows/iOS 파비콘 링크가 index.html에 없음');
  assert(indexHtml.includes('<script src="js/posthog-init.js" defer></script>')
    && !indexHtml.includes("var POSTHOG_KEY"),
    'security: PostHog 초기화가 CSP 비호환 인라인 스크립트로 남아 있음');
  await page.locator('#workspace-steps [data-workspace-route="settings"]').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  const rhwpFrame = await page.locator('#rhwp-iframe').evaluate(iframe => ({
    src: iframe.getAttribute('src'),
    dataSrc: iframe.getAttribute('data-src'),
  }));
  assert(!rhwpFrame.src && rhwpFrame.dataSrc === 'https://edwardkim.github.io/rhwp/',
    'security: rhwp iframe이 사용자 확인 전부터 외부 뷰어를 로드함');
  assert(await page.locator('.help-dot[aria-label="줄 간격 도움말"]').count() === 0
    && await page.locator('.help-dot[aria-label="가로 구분선 도움말"]').count() === 0
    && await page.locator('.help-dot[aria-label="페이지 여백 도움말"]').count() === 1
    && await page.locator('.help-dot[aria-label="본문 고급 서식 도움말"]').count() === 1
    && await page.locator('#open-advanced-guide').count() === 0,
    'ux: 세부 설정 도움말 또는 고급 사용 팁 중복 진입점 상태가 기준과 다름');
  const titleSourceLabel = await page.locator('[data-title-source="heading"]').textContent();
  assert(titleSourceLabel.trim() === '문서 첫 문장'
    && await page.locator('[data-title-source="custom"]').textContent() === '직접 입력'
    && !(await page.locator('.title-input-wrap').isVisible()),
    'ux: 문서 제목 기본 기준 또는 직접 입력 숨김 상태가 기준과 다름');
  await page.locator('[data-title-source="custom"]').click();
  assert(await page.locator('.title-input-wrap').isVisible()
    && (await page.locator('#doc-title').getAttribute('placeholder')).includes('문서 제목을 입력'),
    'ux: 문서 제목 직접 입력 선택 시 입력칸이 나타나지 않음');
  await page.locator('[data-title-source="filename"]').click();
  assert(!(await page.locator('.title-input-wrap').isVisible()),
    'ux: 자동 제목 기준으로 돌아갔는데 직접 입력칸이 남아 있음');
  if (!(await page.locator('.advanced-settings').getAttribute('open'))) {
    await page.locator('.advanced-settings > summary').click();
  }
  const detailHelpDot = page.locator('.help-dot[aria-label="본문 고급 서식 도움말"]');
  await detailHelpDot.scrollIntoViewIfNeeded();
  await page.waitForTimeout(50);
  await detailHelpDot.click();
  await page.locator('#help-popover').waitFor({ state: 'visible', timeout: 3000 });
  assert((await page.locator('#help-popover').textContent()).includes('문단 간격'),
    'ux: 물음표 도움말 커스텀 툴팁이 표시되지 않음');
  assert(await page.locator('#workflow-hint').count() === 0,
    'ux: 고정 1/2/3단계 안내가 남아 있음');

  // ESC는 "더 알아보기" 포맷 탭의 버튼·패널을 함께 닫는다. 작업물은 지우지 않는다
  // (작업물 유지는 tests/input-fidelity-e2e.js가 확인한다).
  await page.locator('[data-workspace-route="guide"]').first().click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'guide');
  assert(await page.locator('.format-tab.active').count() === 1,
    'ux: 변환 안내 진입 시 개발 배경이 열리지 않음(ESC 회귀 테스트 준비 실패)');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  assert(await page.locator('.format-tab.active').count() === 0,
    'ux: ESC 후 포맷 탭 버튼이 열린 상태로 남음');
  assert(await page.locator('.format-panel.active').count() === 0,
    'ux: ESC 후 포맷 패널이 열린 상태로 남음');

  console.log('PASS UX    keyboard, modal, warning download, PWA scope');
}

async function validateOfflineAppShell(page, context) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(baseUrl, { waitUntil: 'load' });
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller && window.__appReady, null, { timeout: 30000 });
  const warmCache = await page.evaluate(async () => ({
    keys: await caches.keys(),
    index: !!(await caches.match(new URL('index.html', location.href))),
    root: !!(await caches.match(new URL('./', location.href))),
    heavy: (await Promise.all((await caches.keys()).map(async key => (await (await caches.open(key)).keys()).map(r => r.url)))).flat()
      .filter(url => /rhwp_bg\.wasm|pdf\.worker/.test(url)),
  }));
  assert(warmCache.index && warmCache.root,
    `offline: 전환 전 앱 셸 캐시 누락 (${JSON.stringify(warmCache)})`);
  assert(warmCache.heavy.length === 0, `offline: 첫 방문에 무거운 엔진까지 받음 (${warmCache.heavy})`);

  await context.setOffline(true);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
    const shell = await page.evaluate(() => ({
      controlled: !!navigator.serviceWorker.controller,
      logoReady: !!document.querySelector('img[src="icons/logo-mark.svg"]')?.complete,
    }));
    assert(shell.controlled && shell.logoReady, 'offline: 앱 셸 또는 로고가 캐시에서 복원되지 않음');

    const download = page.waitForEvent('download', { timeout: 30000 });
    await page.setInputFiles('#file-input', path.join(FIXTURES, 'sample.xlsx'));
    await page.locator('#convert-btn').click();
    await download;
    assert(await page.locator('#result-area').isVisible(), 'offline: 캐시된 XLSX Worker 변환 실패');
  } finally {
    await context.setOffline(false);
  }
  console.log('PASS PWA   warm-cache offline reload + XLSX conversion');
}

async function validateRejectedInputs(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  const cases = [
    { name: 'malformed JSON', file: { name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{"open":') }, expect: 'JSON 파싱 오류' },
    { name: 'malformed IPYNB', file: { name: 'broken.ipynb', mimeType: 'application/json', buffer: Buffer.from('{not notebook') }, expect: 'IPYNB 파싱 오류' },
    { name: 'unclosed CSV quote', file: { name: 'broken.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n"open,cell') }, expect: '닫히지 않은 따옴표' },
    { name: 'broken DOCX', file: { name: 'broken.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('not a zip') }, expect: 'DOCX ZIP 열기 실패' },
    { name: 'broken EPUB', file: { name: 'broken.epub', mimeType: 'application/epub+zip', buffer: Buffer.from('not a zip') }, expect: 'EPUB ZIP 열기 실패' },
    { name: 'broken XLSX worker input', file: { name: 'broken.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]) }, expect: 'XLSX' },
    { name: 'HWP5 binary (too small)', file: { name: 'legacy.hwp', mimeType: 'application/octet-stream', buffer: Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) }, expect: 'HWP5 바이너리' },
    // 512바이트(CFBF 헤더 섹터 최소 크기) 이상이라 @rhwp/core(WASM) 로딩까지 실제로 진행되지만,
    // magic 뒤가 전부 0이라 유효한 OLE2 구조가 아니므로 열기 단계에서 실패해야 한다.
    { name: 'HWP5 binary (corrupt body)', file: { name: 'legacy2.hwp', mimeType: 'application/octet-stream', buffer: Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.alloc(600)]) }, expect: 'HWP5 바이너리를 열지 못했습니다' },
  ];

  for (const testCase of cases) {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
    let downloaded = false;
    const onDownload = () => { downloaded = true; };
    page.on('download', onDownload);
    await page.setInputFiles('#file-input', testCase.file);
    await page.locator('#convert-btn').click();
    await page.locator('.result-card--error').waitFor({ state: 'visible', timeout: 30000 });
    const failureText = await page.locator('#result-area').textContent();
    assert(failureText.includes(testCase.expect), `${testCase.name}: 기대 오류 문구 누락`);
    await page.waitForTimeout(200);
    assert(!downloaded, `${testCase.name}: 실패 입력에서 HWPX가 다운로드됨`);
    page.off('download', onDownload);
  }

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
  await page.setInputFiles('#file-input', {
    name: 'oversized.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.alloc(20 * 1024 * 1024 + 1),
  });
  await page.waitForTimeout(200);
  const oversizedState = {
    toast: await page.locator('#app-toast').textContent(),
    disabled: await page.locator('#convert-btn').isDisabled(),
    queueCount: await page.locator('.fq-item').count(),
  };
  assert(oversizedState.toast.includes('20MB 초과') && oversizedState.disabled && oversizedState.queueCount === 0,
    `xlsx security: 20MB 초과 입력 사전 차단 실패 ${JSON.stringify(oversizedState)}`);

  console.log(`PASS FAIL  ${cases.length} malformed inputs + XLSX 20MB limit rejected`);
}

async function installDelayedXlsxWorker(page, delayMs = 700) {
  await page.evaluate((delay) => {
    const NativeWorker = window.Worker;
    window.__xlsxWorkerCount = 0;
    window.Worker = class DelayedWorker {
      constructor(...args) {
        window.__xlsxWorkerCount++;
        this.inner = new NativeWorker(...args);
      }
      postMessage(...args) { return this.inner.postMessage(...args); }
      terminate() { return this.inner.terminate(); }
      addEventListener(type, listener, options) {
        if (type === 'message') {
          this.inner.addEventListener(type, event => setTimeout(() => listener.call(this, event), delay), options);
        } else {
          this.inner.addEventListener(type, event => listener.call(this, event), options);
        }
      }
      removeEventListener(...args) { return this.inner.removeEventListener(...args); }
    };
  }, delayMs);
}

async function validateAsyncAnalysisCoordination(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  const xlsxPath = path.join(FIXTURES, 'sample.xlsx');
  const mdPath = path.join(FIXTURES, 'sample.md');

  // 늦게 끝난 이전 XLSX가 새 Markdown 미리보기를 덮지 않아야 한다.
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady);
  await installDelayedXlsxWorker(page);
  await page.setInputFiles('#file-input', xlsxPath);
  await page.waitForFunction(() => window.__xlsxWorkerCount === 1);
  await page.locator('#reset-btn').click();
  await page.setInputFiles('#file-input', mdPath);
  await page.waitForFunction(() => document.querySelector('#ir-content')?.textContent.includes('Golden Markdown 제목 Alpha'));
  await page.waitForTimeout(900);
  const currentPreview = await page.locator('#ir-content').textContent();
  assert(currentPreview.includes('Golden Markdown 제목 Alpha') && !currentPreview.includes('Golden 첫 시트'),
    'async: 늦게 끝난 이전 XLSX가 현재 Markdown 미리보기를 덮음');

  // 미리보기 분석 중 변환을 눌러도 같은 XLSX Worker Promise를 공유해야 한다.
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady);
  await installDelayedXlsxWorker(page);
  await page.setInputFiles('#file-input', xlsxPath);
  await page.waitForFunction(() => window.__xlsxWorkerCount === 1);
  const download = page.waitForEvent('download', { timeout: 30000 });
  await page.locator('#convert-btn').click();
  await download;
  const workerCount = await page.evaluate(() => window.__xlsxWorkerCount);
  assert(workerCount === 1, `async: 같은 XLSX를 미리보기와 변환에서 ${workerCount}번 파싱함`);

  // 원격 이미지 4개는 최대 4개까지 함께 요청하되 결과 순서는 원문 순서여야 한다.
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady);
  const starts = [];
  await page.route('**/__slow-image/*.png', async route => {
    starts.push(Date.now());
    await new Promise(resolve => setTimeout(resolve, 400));
    await route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(MIN_PNG_B64, 'base64') });
  });
  const assetBaseUrl = `http://127.0.0.1:${PORT}/`;
  const remoteMd = Array.from({ length: 4 }, (_, i) => `![원격 ${i + 1}](${assetBaseUrl}__slow-image/${i + 1}.png)`).join('\n\n');
  const startedAt = Date.now();
  await page.setInputFiles('#file-input', { name: 'parallel-images.md', mimeType: 'text/markdown', buffer: Buffer.from(remoteMd) });
  await page.waitForFunction(() => document.querySelector('#ir-content')?.textContent.includes('"externalImageCount": 4'));
  const elapsed = Date.now() - startedAt;
  await page.unroute('**/__slow-image/*.png');
  assert(starts.length === 4 && Math.max(...starts) - Math.min(...starts) < 250,
    `async: 원격 이미지 요청 시작이 직렬화됨 (${starts.join(', ')})`);
  assert(elapsed < 1300, `async: 400ms 이미지 4개 분석이 ${elapsed}ms 걸림(직렬 처리 의심)`);
  const remoteIr = JSON.parse(await page.locator('#ir-content').textContent());
  assert(remoteIr.blocks.filter(block => block.type === 'image').map(block => block.binName).join(',') === 'image1.png,image2.png,image3.png,image4.png',
    'async: 병렬 이미지 결과의 원문 순서/binName이 바뀜');

  console.log(`PASS ASYNC stale preview blocked + XLSX parse shared + 4 images ${elapsed}ms`);
}

async function validateBatchKanban(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });

  // setInputFiles는 경로와 buffer를 같은 배열에 섞을 수 없어 전부 buffer로 통일한다.
  const files = [
    { name: 'sample.md',   mimeType: 'text/markdown; charset=utf-8', buffer: fs.readFileSync(path.join(FIXTURES, 'sample.md')) },
    { name: 'sample.html', mimeType: 'text/html; charset=utf-8',     buffer: fs.readFileSync(path.join(FIXTURES, 'sample.html')) },
    { name: 'sample.csv',  mimeType: 'text/csv; charset=utf-8',      buffer: fs.readFileSync(path.join(FIXTURES, 'sample.csv')) },
    { name: 'broken.json', mimeType: 'application/json',             buffer: Buffer.from('{"open":') },
  ];
  await page.setInputFiles('#file-input', files);
  await page.waitForTimeout(300);

  assert(await page.locator('.file-queue-board').isVisible(), 'batch: 배치 큐가 칸반 보드로 렌더링되지 않음');
  const columnKeys = await page.locator('.fq-column').evaluateAll(cols => cols.map(c => c.dataset.status));
  assert(JSON.stringify(columnKeys) === JSON.stringify(['pending', 'converting', 'done', 'error']),
    'batch: 칸반 컬럼 순서가 대기/변환 중/완료/실패가 아님');
  const pendingBefore = (await page.locator('.fq-column[data-status="pending"] .fq-column-count').textContent()).trim();
  assert(pendingBefore === '4', 'batch: 변환 전 대기 컬럼 카운트가 파일 개수(4)와 다름');

  await page.locator('#convert-btn').click();
  await page.locator('.batch-result-head').waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForTimeout(300);

  const doneCount    = (await page.locator('.fq-column[data-status="done"] .fq-column-count').textContent()).trim();
  const errorCount   = (await page.locator('.fq-column[data-status="error"] .fq-column-count').textContent()).trim();
  const pendingAfter = (await page.locator('.fq-column[data-status="pending"] .fq-column-count').textContent()).trim();
  const runningAfter = (await page.locator('.fq-column[data-status="converting"] .fq-column-count').textContent()).trim();
  assert(doneCount === '3', `batch: 성공 3개가 완료 컬럼으로 이동하지 않음 (완료=${doneCount})`);
  assert(errorCount === '1', `batch: 실패 1개가 실패 컬럼으로 이동하지 않음 (실패=${errorCount})`);
  assert(pendingAfter === '0' && runningAfter === '0', 'batch: 변환 완료 후에도 대기/변환 중 컬럼에 항목이 남음');
  assert(await page.locator('.fq-column[data-status="error"] .file-queue-item.is-error').count() === 1,
    'batch: 실패 카드에 is-error 클래스가 반영되지 않음');

  // 변환 리포트 — 기관 일괄 전환에서는 파일만이 아니라 "무엇이 어떻게
  // 처리됐는지의 기록"이 필요하다. 실패 행이 빠지면 리포트가 거짓말이 된다.
  assert(await page.locator('#batch-report-btn').count() === 1, 'batch: 변환 리포트 버튼이 없음');
  const reportPromise = page.waitForEvent('download', { timeout: 20000 });
  await page.locator('#batch-report-btn').click();
  const report = await reportPromise;
  const reportPath = path.join(os.tmpdir(), `to-hwpx-golden-report-${process.pid}.csv`);
  await report.saveAs(reportPath);
  const csv = fs.readFileSync(reportPath, 'utf8');
  fs.unlinkSync(reportPath);

  assert(csv.charCodeAt(0) === 0xFEFF, 'batch: 리포트 CSV에 BOM이 없어 Excel에서 한글이 깨진다');
  const reportLines = csv.trim().split(/\r?\n/);
  assert(reportLines.length === 5, `batch: 리포트 행이 머리행+4개여야 함 (${reportLines.length}줄)`);
  assert(/실패/.test(csv), 'batch: 리포트에 실패 행이 빠짐 — 성공만 담으면 리포트가 거짓말이 된다');
  assert((csv.match(/성공/g) || []).length === 3, 'batch: 리포트 성공 건수 불일치');

  console.log('PASS BATCH 칸반 보드 + 변환 리포트(실패 행 포함)');
}

async function validatePaperMatrix(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  const papers = {
    A3: [84189, 119055],
    A4: [59528, 84188],
    B5: [51430, 72817],
    Letter: [61200, 79200],
  };
  const previewWidths = {};
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  await page.locator('.advanced-settings > summary').click();

  for (const [paper, [rawWidth, rawHeight]] of Object.entries(papers)) {
    for (const orientation of ['portrait', 'landscape']) {
      await page.locator('#paper-size').selectOption(paper);
      await page.locator(`[data-orient="${orientation}"]`).click();
      const result = await page.evaluate(async ({ paper, orientation }) => {
        const host = document.createElement('div');
        host.className = 'preview-ir';
        host.style.cssText = 'position:fixed;left:-9999px;top:0;width:1600px;height:900px;display:block';
        const sheet = document.createElement('div');
        sheet.className = 'ir-page';
        sheet.textContent = 'paper matrix';
        host.appendChild(sheet);
        document.body.appendChild(host);
        applyPreviewPaper(sheet);
        const rect = sheet.getBoundingClientRect();
        const preview = {
          paper: sheet.dataset.paper,
          orientation: sheet.dataset.orientation,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
        host.remove();

        const blob = await buildHwpx({ title: 'paper matrix', doc_type: 'plain', blocks: [{ type: 'para', text: 'test' }] },
          '휴먼명조', 12, null, paper, null, orientation);
        const zip = await JSZip.loadAsync(await blob.arrayBuffer());
        const section = await zip.file('Contents/section0.xml').async('string');
        const pagePr = (section.match(/<hp:pagePr\b[^>]*>/) || [])[0] || '';
        const lineSeg = (section.match(/<hp:lineseg\b[^>]*>/) || [])[0] || '';
        return { preview, pagePr, lineSeg };
      }, { paper, orientation });

      const landscape = orientation === 'landscape';
      assert(result.preview.paper === paper && result.preview.orientation === orientation,
        `paper matrix: ${paper} ${orientation} 미리보기 상태 불일치`);
      assert(landscape ? result.preview.width > result.preview.height : result.preview.width < result.preview.height,
        `paper matrix: ${paper} ${orientation} 미리보기 실제 비율 불일치`);
      previewWidths[`${paper}:${orientation}`] = result.preview.width;
      assert(result.pagePr.includes(`landscape="${landscape ? 'NARROWLY' : 'WIDELY'}"`),
        `paper matrix: ${paper} ${orientation} pagePr 방향 불일치`);
      assert(result.pagePr.includes(`width="${rawWidth}"`) && result.pagePr.includes(`height="${rawHeight}"`),
        `paper matrix: ${paper} 기본 용지 치수 불일치`);
      const expectedContentWidth = (landscape ? rawHeight : rawWidth) - 2 * Math.round(20 * 283.465);
      assert(result.lineSeg.includes(`horzsize="${expectedContentWidth}"`),
        `paper matrix: ${paper} ${orientation} 회전 후 본문 폭 불일치`);
    }
  }
  assert(previewWidths['A3:landscape'] > previewWidths['A4:landscape']
      && previewWidths['A4:landscape'] > previewWidths['A4:portrait']
      && previewWidths['A4:portrait'] > previewWidths['B5:portrait'],
    'paper matrix: 미리보기에서 용지 크기·방향별 상대 크기가 구분되지 않음');
  console.log('PASS PAPER  A3/A4/B5/Letter × portrait/landscape');
}

async function validateLineSpacingOption(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  await page.locator('.advanced-settings > summary').click();
  const defaultValue = await page.locator('#line-spacing').inputValue();
  assert(defaultValue === '160', 'line spacing: UI 기본값 160%가 아님');

  const header = await page.evaluate(async () => {
    const blob = await buildHwpx(
      { title: 'line spacing', doc_type: 'plain', blocks: [{ type: 'para', text: '줄 간격 테스트' }] },
      '휴먼명조',
      12,
      null,
      'A4',
      null,
      'portrait',
      180
    );
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return zip.file('Contents/header.xml').async('string');
  });
  const bodyParaPr = (/<hh:paraPr\b[^>]*\bid="0"[\s\S]*?<\/hh:paraPr>/.exec(header) || [])[0] || '';
  const listParaPr = (/<hh:paraPr\b[^>]*\bid="5"[\s\S]*?<\/hh:paraPr>/.exec(header) || [])[0] || '';
  const codeParaPr = (/<hh:paraPr\b[^>]*\bid="6"[\s\S]*?<\/hh:paraPr>/.exec(header) || [])[0] || '';
  assert(bodyParaPr.includes('value="180"'), 'line spacing: 본문 줄 간격 180% 반영 실패');
  assert(listParaPr.includes('value="180"'), 'line spacing: 목록 줄 간격 180% 반영 실패');
  assert(codeParaPr.includes('value="140"'), 'line spacing: 코드 블록 전용 줄 간격이 변경됨');
  console.log('PASS LINE  line spacing default + HWPX paraPr');
}

async function validateDetailSettingsUx(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  const shapeSummary = await page.locator('#advanced-settings-summary').evaluate(el => ({
    text: el.textContent.trim(),
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    whiteSpace: getComputedStyle(el).whiteSpace,
  }));
  assert(shapeSummary.text.includes('현재:')
    && shapeSummary.text.includes('줄 160%')
    && !shapeSummary.text.includes('문단')
    && shapeSummary.whiteSpace === 'nowrap'
    && shapeSummary.scrollWidth <= shapeSummary.clientWidth + 1,
    'detail settings: 문서 기본 설정 현재값 요약이 한 줄에서 잘림');
  const optionalDetailGuide = await page.locator('.advanced-settings').evaluate(details => ({
    open: details.open,
    text: details.querySelector('.adv-summary-guide')?.textContent.replace(/\s+/g, ' ').trim() || '',
  }));
  assert(!optionalDetailGuide.open
    && optionalDetailGuide.text.includes('선택 사항')
    && optionalDetailGuide.text.includes('처음이라면 기본값 그대로'),
  'detail settings: 초보자용 선택 사항·기본값 안내가 접힌 상태에서 보이지 않음');
  const basicControlLayout = await page.evaluate(() => {
    const grid = document.querySelector('.document-shape-grid');
    const ids = [...grid.querySelectorAll('#font-size, #line-spacing, #paper-size, [data-orient="portrait"], #auto-download')]
      .map(el => el.id || `orient-${el.dataset.orient}`);
    const orientation = document.querySelector('[data-orient="portrait"]')?.closest('.form-row')?.getBoundingClientRect();
    const download = document.querySelector('#auto-download')?.closest('.form-row')?.getBoundingClientRect();
    const heights = [
      document.querySelector('#font-size'),
      document.querySelector('#line-spacing'),
      document.querySelector('#paper-size'),
      document.querySelector('[aria-label="용지 방향"]'),
      document.querySelector('.auto-download-control'),
    ].map(el => Math.round(el.getBoundingClientRect().height));
    return {
      ids,
      downloadAfterOrientation: !!orientation && !!download && download.left > orientation.left,
      sameRow: !!orientation && !!download && Math.abs(download.top - orientation.top) <= 1,
      heights,
      heightSpread: Math.max(...heights) - Math.min(...heights),
    };
  });
  assert(basicControlLayout.ids.join(',') === 'font-size,line-spacing,paper-size,orient-portrait,auto-download',
    'detail settings: 기본 설정 순서가 글꼴 크기→줄 간격→용지 크기→용지 방향→자동 다운로드가 아님');
  assert(basicControlLayout.downloadAfterOrientation && basicControlLayout.sameRow,
    'detail settings: 자동 다운로드가 용지 방향 오른쪽 같은 행에 배치되지 않음');
  assert(basicControlLayout.heightSpread <= 2,
    `detail settings: 기본 설정 컨트롤 높이가 서로 맞지 않음 (${basicControlLayout.heights.join('/')} → 편차 ${basicControlLayout.heightSpread}px)`);
  const autoDownloadOn = await page.locator('.auto-download-control').evaluate(control => ({
    enabled: control.dataset.enabled,
    text: control.textContent.replace(/\s+/g, ' ').trim(),
    aria: document.querySelector('#auto-download').getAttribute('aria-label'),
    border: getComputedStyle(control).borderColor,
    background: getComputedStyle(control).backgroundColor,
  }));
  await page.locator('.auto-download-control').click();
  await page.waitForTimeout(250);
  const autoDownloadOff = await page.locator('.auto-download-control').evaluate(control => ({
    enabled: control.dataset.enabled,
    text: control.textContent.replace(/\s+/g, ' ').trim(),
    aria: document.querySelector('#auto-download').getAttribute('aria-label'),
    border: getComputedStyle(control).borderColor,
    background: getComputedStyle(control).backgroundColor,
  }));
  assert(autoDownloadOn.enabled === 'true' && autoDownloadOn.text.includes('✓ 켜짐')
    && autoDownloadOn.aria.includes('켜짐') && !autoDownloadOn.text.includes('자동 저장'),
    'detail settings: 자동 다운로드 켜짐 상태가 텍스트·접근성 이름으로 식별되지 않음');
  assert(autoDownloadOff.enabled === 'false' && autoDownloadOff.text.includes('○ 꺼짐')
    && autoDownloadOff.aria.includes('꺼짐'),
    'detail settings: 자동 다운로드 꺼짐 상태가 텍스트·접근성 이름으로 식별되지 않음');
  assert(autoDownloadOn.border !== autoDownloadOff.border || autoDownloadOn.background !== autoDownloadOff.background,
    'detail settings: 자동 다운로드 켜짐/꺼짐 시각 스타일이 구분되지 않음');
  await page.locator('.auto-download-control').click();
  const closedSummaryStyle = await page.locator('.advanced-settings > summary').evaluate(el => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, color: style.color };
  });
  assert(closedSummaryStyle.background !== closedSummaryStyle.color,
    'detail settings: 문서 세부 설정 진입 탭의 회색 배경 스타일을 확인할 수 없음');
  await page.locator('.advanced-settings > summary').click();

  const defaults = await page.evaluate(() => ({
    govButtons: [...document.querySelectorAll('[data-gov-doc]')].map(btn => ({
      value: btn.dataset.govDoc,
      active: btn.classList.contains('is-active'),
      label: btn.textContent.trim(),
    })),
    hrButtons: [...document.querySelectorAll('[data-hr-display]')].map(btn => ({
      value: btn.dataset.hrDisplay,
      active: btn.classList.contains('is-active'),
    })),
    marginMap: !!document.querySelector('.margin-paper-map .margin-paper-inner'),
    marginSideLabels: document.querySelectorAll('.margin-page-label--left, .margin-page-label--right').length,
    marginSideLabelsInsidePaper: (() => {
      const paper = document.querySelector('.margin-paper')?.getBoundingClientRect();
      const labels = [...document.querySelectorAll('.margin-page-label--left, .margin-page-label--right')]
        .map(label => label.getBoundingClientRect());
      return !!paper && labels.length === 2 && labels.every(rect =>
        rect.left >= paper.left - 1 && rect.right <= paper.right + 1
        && rect.top >= paper.top - 1 && rect.bottom <= paper.bottom + 1);
    })(),
    marginInputs: ['top', 'header', 'left', 'right', 'bottom', 'footer']
      .filter(side => document.querySelector(`#margin-${side}`)).length,
    detailOptionLabels: {
      stylePolicy: [...document.querySelector('#style-policy').options].map(option => option.textContent.trim()),
      paragraph: [...document.querySelector('#paragraph-spacing').options].map(option => option.textContent.trim()),
      heading: [...document.querySelector('#heading-style').options].map(option => option.textContent.trim()),
      table: [...document.querySelector('#table-style').options].map(option => option.textContent.trim()),
      link: [...document.querySelector('#link-style').options].map(option => option.textContent.trim()),
      titleBody: [...document.querySelector('#title-body-policy').options].map(option => option.textContent.trim()),
    },
  }));
  assert(defaults.hrButtons.length === 2, 'detail settings: 가로 구분선 표시 옵션 누락');
  assert(defaults.hrButtons.some(btn => btn.value === 'hide' && btn.active),
    'detail settings: 가로 구분선 기본값이 숨김이 아님');
  // 공문서 항목 들여쓰기 — 규정 기반 변환이라 기본값이 "끔"이어야 한다.
  // 일반 문서에도 "1."로 시작하는 줄은 흔하고, 켜져 있으면 원문보다 나빠진다.
  assert(defaults.govButtons.length === 2, 'detail settings: 공문서 항목 들여쓰기 옵션 누락');
  assert(defaults.govButtons.some(btn => btn.value === 'off' && btn.active),
    'detail settings: 공문서 항목 들여쓰기 기본값이 끔이 아님');
  assert(defaults.marginMap, 'detail settings: 페이지 여백 종이 미니맵 누락');
  assert(defaults.marginSideLabels === 2, 'detail settings: 페이지 여백 좌우 라벨 누락');
  assert(defaults.marginSideLabelsInsidePaper, 'detail settings: 페이지 여백 좌우 라벨이 종이 영역 밖으로 침범함');
  assert(defaults.marginInputs === 6, 'detail settings: 페이지 여백 입력 6개가 유지되지 않음');
  assert(defaults.detailOptionLabels.heading.includes('큰 제목·굵게')
    && defaults.detailOptionLabels.table.includes('머리행 음영')
    && defaults.detailOptionLabels.link.includes('텍스트+주소')
    && defaults.detailOptionLabels.titleBody.includes('본문 첫 제목 제거')
    && defaults.detailOptionLabels.stylePolicy.includes('원본 우선'),
    'detail settings: 세부 옵션명이 변환 결과 중심 문구로 표시되지 않음');
  for (const id of ['style-policy', 'paragraph-spacing', 'heading-style', 'table-style', 'link-style', 'image-max-width', 'image-align', 'page-number', 'title-body-policy']) {
    assert(await page.locator(`#${id}`).count() === 1, `detail settings: #${id} 컨트롤 누락`);
  }

  // 본문 서식이 세그먼트 버튼 UI로 노출되고, 버튼이 숨김 select(값 소스)를 구동하는지 검증
  const segDefault = await page.evaluate(() => ({
    styleBtns: document.querySelectorAll('.detail-field .seg-btn[data-seg-for="style-policy"]').length,
    activeMatchesSelect: [...document.querySelectorAll('.detail-field .seg-btn.is-active[data-seg-for]')]
      .every(btn => document.getElementById(btn.dataset.segFor)?.value === btn.dataset.segValue),
    selectHidden: (() => {
      const sel = document.getElementById('style-policy');
      return !!sel && sel.getBoundingClientRect().width <= 2;
    })(),
    // 원본 서식 처리는 전제이므로 상위 마스터(.detail-field--master)에 있고, 세부 그리드 밖에 있어야 함
    styleIsMaster: !!document.querySelector('.detail-field--master select#style-policy'),
    styleNotInGrid: !document.querySelector('.detail-settings-grid #style-policy'),
  }));
  assert(segDefault.styleIsMaster && segDefault.styleNotInGrid,
    'detail settings: 원본 서식 처리가 상위 마스터로 분리되지 않음');
  assert(segDefault.styleBtns === 3, 'detail settings: 원본 서식 처리 세그먼트 버튼 3개가 없음');
  assert(segDefault.activeMatchesSelect, 'detail settings: 세그먼트 활성 버튼이 숨김 select 값과 어긋남');
  assert(segDefault.selectHidden, 'detail settings: 데이터 소스 select가 화면에서 숨겨지지 않음');
  await page.locator('.detail-field .seg-btn[data-seg-for="heading-style"][data-seg-value="prominent"]').click();
  const headingAfter = await page.evaluate(() => ({
    value: document.getElementById('heading-style').value,
    active: document.querySelector('.detail-field .seg-btn.is-active[data-seg-for="heading-style"]')?.dataset.segValue,
    stored: localStorage.getItem('tohwpx_headingStyle'),
  }));
  assert(headingAfter.value === 'prominent' && headingAfter.active === 'prominent' && headingAfter.stored === 'prominent',
    'detail settings: 세그먼트 버튼 클릭이 select 값/활성표시/localStorage에 반영되지 않음');

  const detailOutput = await page.evaluate(async () => {
    const ir = {
      title: 'detail output',
      doc_type: 'plain',
      blocks: [
        { type: 'heading', level: 1, text: '큰 제목', color: '#2457A6' },
        { type: 'para', runs: [{ text: '링크', href: 'https://example.com/path' }] },
        { type: 'table', header: ['구분', '값'], rows: [['A', '10']] },
        {
          type: 'image',
          alt: 'sample',
          widthHwp: 40000,
          heightHwp: 20000,
          binName: 'image1.png',
          mimeType: 'image/png',
          data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        },
      ],
    };
    const blob = await buildHwpx(ir, '휴먼명조', 12, null, 'A4', null, 'portrait', 160, {
      paragraphSpacing: 'relaxed',
      headingStyle: 'prominent',
      tableStyle: 'report',
      linkStyle: 'url',
      imageMaxWidth: 50,
      imageAlign: 'right',
    });
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return {
      header: await zip.file('Contents/header.xml').async('string'),
      section: await zip.file('Contents/section0.xml').async('string'),
    };
  });
  const bodyPara = (/<hh:paraPr\b[^>]*\bid="0"[\s\S]*?<\/hh:paraPr>/.exec(detailOutput.header) || [])[0] || '';
  const listPara = (/<hh:paraPr\b[^>]*\bid="5"[\s\S]*?<\/hh:paraPr>/.exec(detailOutput.header) || [])[0] || '';
  const h1Char = (/<hh:charPr\b[^>]*\bid="1"[^>]*>/.exec(detailOutput.header) || [])[0] || '';
  const imageWidth = Number(((/<hp:curSz\b[^>]*\bwidth="(\d+)"/.exec(detailOutput.section) || [])[1]) || 0);
  assert(bodyPara.includes('<hc:next value="1134"'), 'detail settings: 문단 넓게 프리셋이 HWPX paraPr에 반영되지 않음');
  assert(listPara.includes('<hc:intent value="-1800"') && listPara.includes('<hc:left value="600"'),
    'detail settings: 글머리 hanging indent가 첫 글자 기준으로 설정되지 않음');
  assert(h1Char.includes('height="2000"'), 'detail settings: 제목 강조 프리셋이 H1 크기에 반영되지 않음');
  assert(detailOutput.header.includes('faceColor="#EAF2FF"'), 'detail settings: 보고서형 표 머리행 색상이 생성되지 않음');
  assert(detailOutput.section.includes('링크 (https://example.com/path)'), 'detail settings: 링크 주소 함께 표시가 본문에 반영되지 않음');
  assert(detailOutput.section.includes('horzAlign="RIGHT"') && imageWidth > 0 && imageWidth < 26000,
    'detail settings: 이미지 최대 폭/오른쪽 정렬이 그림 XML에 반영되지 않음');

  // 이미지 블록 자체 정렬(예: DOCX 가운데)이 전역 옵션(left)보다 우선되는지 — 원본 정렬 보존
  const perImageAlign = await page.evaluate(async () => {
    const ir = { title: 't', doc_type: 'plain', blocks: [{
      type: 'image', align: 'center', alt: 'c', widthHwp: 40000, heightHwp: 20000,
      binName: 'image1.png', mimeType: 'image/png', data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    }] };
    const blob = await buildHwpx(ir, '휴먼명조', 12, null, 'A4', null, 'portrait', 160, { imageAlign: 'left' });
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return zip.file('Contents/section0.xml').async('string');
  });
  assert(perImageAlign.includes('horzAlign="CENTER"') && /<hp:p\b[^>]*\bparaPrIDRef="12"/.test(perImageAlign),
    'detail settings: 이미지 블록 자체 정렬(원본 가운데)이 전역 옵션보다 우선되지 않음');

  const tableMargins = await page.evaluate(async () => {
    const table = { type: 'table', header: ['가'], rows: [['1']] };
    const blob = await buildHwpx({ title: '', doc_type: 'plain', blocks: [table, { ...table, outMarginHwp: { top: 0, bottom: 141 } }] }, '휴먼명조', 12);
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return [...(await zip.file('Contents/section0.xml').async('string')).matchAll(/<hp:outMargin [^>]*bottom="(\d+)"/g)].map(match => match[1]).join();
  });
  assert(tableMargins === '850,141', `detail settings: 표 아래 여백은 기본 3mm, 원본 값이 있으면 그 값이어야 함 (${tableMargins})`);

  const keptTitle = await page.evaluate(() => {
    const ir = { title: '', doc_type: 'plain', blocks: [{ type: 'heading', level: 1, text: '본문 제목' }, { type: 'para', text: '본문' }] };
    applyDocumentTitlePolicy(ir, new File(['# 본문 제목'], 'sample.md', { type: 'text/markdown' }), '', 'heading', 'keep');
    return { title: ir.title, firstBlock: ir.blocks[0]?.text, blockCount: ir.blocks.length };
  });
  assert(keptTitle.title === '본문 제목' && keptTitle.firstBlock === '본문 제목' && keptTitle.blockCount === 2,
    'detail settings: 첫 제목 본문 유지 토글 정책이 적용되지 않음');
  const removedParsedTitle = await page.evaluate(() => {
    const ir = { title: '본문 제목', doc_type: 'plain', blocks: [{ type: 'heading', level: 1, text: '본문 제목' }, { type: 'para', text: '본문' }] };
    applyDocumentTitlePolicy(ir, new File(['# 본문 제목'], 'sample.md', { type: 'text/markdown' }), '', 'heading', 'remove');
    return { title: ir.title, firstBlock: ir.blocks[0]?.text, blockCount: ir.blocks.length };
  });
  assert(removedParsedTitle.title === '본문 제목' && removedParsedTitle.firstBlock === '본문' && removedParsedTitle.blockCount === 1,
    'detail settings: 파서가 제목을 선점한 경우 첫 제목 제거 정책이 적용되지 않음');

  const hrBlankSection = await page.evaluate(async () => {
    const blob = await buildHwpx(
      { title: 'hr blank', doc_type: 'plain', blocks: [{ type: 'para', text: '앞' }, { type: 'hr' }, { type: 'para', text: '뒤' }] },
      '휴먼명조',
      12,
      null,
      'A4',
      null,
      'portrait'
    );
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return zip.file('Contents/section0.xml').async('string');
  });
  assertHorizontalRuleAsBlank(hrBlankSection, 'detail settings');
  const hrTableSection = await page.evaluate(async () => {
    const blob = await buildHwpx(
      { title: 'hr show', doc_type: 'plain', blocks: [{ type: 'para', text: '앞' }, { type: 'hr' }, { type: 'para', text: '뒤' }] },
      '휴먼명조',
      12,
      null,
      'A4',
      null,
      'portrait',
      160,
      { showHorizontalRules: true }
    );
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    return zip.file('Contents/section0.xml').async('string');
  });
  assertHorizontalRuleTable(hrTableSection, 'detail settings');
  console.log('PASS DETAIL hr option + margin paper map');
}

async function validateMobileFormFontSize(page) {
  // iOS Safari는 포커스되는 입력 요소의 computed font-size가 16px 미만이면 페이지를 자동 확대한다.
  // 768px 이하 뷰포트에서 실제 타이핑이 발생하는 대표 폼 컨트롤이 16px 이상인지 확인한다.
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');
  await page.locator('.advanced-settings > summary').click();
  const sizes = await page.evaluate(() => {
    const px = sel => {
      const el = document.querySelector(sel);
      return el ? parseFloat(getComputedStyle(el).fontSize) : null;
    };
    return {
      optionSelect: px('#font-size'),
      marginInput: px('#margin-top'),
      pasteTextarea: px('#paste-input'),
      workbenchColumns: getComputedStyle(document.querySelector('.paste-workbench')).gridTemplateColumns,
      editorX: document.querySelector('.paste-editor').getBoundingClientRect().x,
      previewX: document.querySelector('.paste-preview-panel').getBoundingClientRect().x,
    };
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  assert(sizes.optionSelect >= 16,
    `mobile: 옵션 select font-size가 16px 미만이라 iOS 자동 확대 위험 (${sizes.optionSelect}px)`);
  assert(sizes.marginInput >= 16,
    `mobile: 여백 입력 font-size가 16px 미만이라 iOS 자동 확대 위험 (${sizes.marginInput}px)`);
  assert(sizes.pasteTextarea >= 16,
    `mobile: 직접 입력 textarea font-size가 16px 미만이라 iOS 자동 확대 위험 (${sizes.pasteTextarea}px)`);
  assert(sizes.workbenchColumns === 'none' && Math.abs(sizes.editorX - sizes.previewX) < 2,
    'mobile: 직접 입력 편집기와 미리보기가 세로 흐름으로 전환되지 않음');
  console.log('PASS MOBILE 768px 이하 폼 컨트롤 font-size >= 16px (iOS 자동 확대 방지)');

  // 글자 크기 하한 — 한글은 획이 많아 11px 아래에서는 실질적으로 읽을 수 없다.
  // 여백 미니맵 라벨이 8.64px, 단계 라벨이 9.6px까지 내려가 있었다.
  // 읽으라고 넣은 글자가 읽히지 않으면 자리만 차지하는 것이다.
  const tiny = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      if (el.children.length || !el.textContent.trim()) continue;   // leaf 텍스트만
      // 가시성으로 거르지 않는다. 변환 진행 단계 라벨처럼 평소 숨어 있다가
      // 나중에 보이는 UI가 검사에서 빠지면 거기서만 글자가 다시 작아진다.
      // font-size는 숨은 요소에서도 계산되므로 그대로 읽으면 된다.
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (size < 11) out.push(`${el.className || el.tagName}=${size.toFixed(2)}px`);
    }
    return [...new Set(out)];
  });
  assert(tiny.length === 0,
    `타이포 하한: 11px 미만 글자 ${tiny.length}종 — ${tiny.slice(0, 6).join(', ')}`);
  console.log('PASS TYPO  본문 글자 크기 하한 11px (한글 가독)');
}

async function validatePretendardCompatibility(page) {
  const baseUrl = `http://127.0.0.1:${PORT}/index.html`;
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  await page.locator('#start-paste').click();
  await page.waitForFunction(() => document.body.dataset.workspaceRoute === 'settings');

  const options = await page.locator('#doc-font option').evaluateAll(nodes =>
    nodes.map(node => ({ value: node.value, text: node.textContent.trim() })));
  assert(options.some(option => option.value === 'Pretendard GOV Variable'
      && option.text === 'Pretendard GOV Variable'), 'font: Pretendard GOV Variable 선택 항목 누락');
  assert(!options.some(option => option.value === 'Pretendard GOV'),
    'font: 사용자 선택지에 대체 등록명이 중복 노출됨');
  const resolution = await page.evaluate(async () => ({
    variable: await resolveOutputFontName('Pretendard GOV Variable', [
      { family: 'Pretendard GOV Variable', fullName: 'Pretendard GOV Variable Regular', postscriptName: 'PretendardGOVVariable-Regular' }
    ]),
    gov: await resolveOutputFontName('Pretendard GOV Variable', [
      { family: 'Pretendard GOV', fullName: 'Pretendard GOV Regular', postscriptName: 'PretendardGOV-Regular' }
    ]),
    both: await resolveOutputFontName('Pretendard GOV Variable', [
      { family: 'Pretendard GOV', fullName: 'Pretendard GOV Regular', postscriptName: 'PretendardGOV-Regular' },
      { family: 'Pretendard GOV Variable', fullName: 'Pretendard GOV Variable Regular', postscriptName: 'PretendardGOVVariable-Regular' }
    ]),
    absent: await resolveOutputFontName('Pretendard GOV Variable', []),
    other: await resolveOutputFontName('Noto Sans KR', []),
  }));
  assert(resolution.variable === 'Pretendard GOV Variable', 'font: Variable 설치명 감지 실패');
  assert(resolution.gov === 'Pretendard GOV', 'font: GOV 설치명 감지 실패');
  assert(resolution.both === 'Pretendard GOV Variable', 'font: 두 글꼴 설치 시 Variable 우선순위 실패');
  assert(resolution.absent === 'Pretendard GOV Variable', 'font: 감지 불가 기본값 불일치');
  assert(resolution.other === 'Noto Sans KR', 'font: 다른 글꼴 이름이 변경됨');

  for (const [primary, substitute] of [
    ['Pretendard GOV Variable', 'Pretendard GOV'],
    ['Pretendard GOV', 'Pretendard GOV Variable'],
  ]) {
    const header = await page.evaluate(async fontName => {
      const blob = await buildHwpx(
        { title: 'font compatibility', doc_type: 'plain', blocks: [{ type: 'para', text: '글꼴 호환성' }] },
        fontName
      );
      const zip = await JSZip.loadAsync(await blob.arrayBuffer());
      return zip.file('Contents/header.xml').async('string');
    }, primary);
    const primaryFonts = header.match(new RegExp(`<hh:font id="0" face="${primary}" type="TTF" isEmbedded="0">`, 'g')) || [];
    const substituteFonts = header.match(new RegExp(`<hh:substFont face="${substitute}" type="TTF" isEmbedded="0"\\/>`, 'g')) || [];
    assert(primaryFonts.length === 7, `font: ${primary} 주 글꼴 7개 기록 실패`);
    assert(substituteFonts.length === 7, `font: ${substitute} 대체 글꼴 7개 기록 실패`);
    assert(/<hh:font id="0" face="Pretendard GOV(?: Variable)?"[^>]*>\s*<hh:substFont[^>]*\/>\s*<hh:typeInfo/.test(header),
      'font: substFont가 typeInfo보다 앞에 기록되지 않음');
    const codeCharPr = (/<hh:charPr\b[^>]*\bid="6"[\s\S]*?<\/hh:charPr>/.exec(header) || [])[0] || '';
    assert(/<hh:fontRef hangul="0" latin="0" hanja="0" japanese="0" other="0" symbol="0" user="0"\/>/.test(codeCharPr),
      `font: ${primary} 선택값이 코드문 글꼴에 반영되지 않음`);
    assert(!header.includes('face="D2Coding"'), 'font: 코드문에 D2Coding 고정 글꼴이 남아 있음');
  }

  await page.locator('.advanced-settings > summary').click();
  await page.locator('#open-font-guide').click();
  const guideText = await page.locator('#font-guide-modal').textContent();
  assert(guideText.includes('Pretendard GOV Variable'), 'font: 안내 페이지 대표 명칭 누락');
  const configuredDownload = await page.evaluate(() =>
    FONT_DOWNLOADS.find(font => font.name === 'Pretendard GOV Variable')?.local?.[0] || '');
  assert(configuredDownload === 'fonts/PretendardGOVVariable.ttf', 'font: Variable 다운로드 설정 불일치');
  const renderedDownload = await page.locator('#font-guide-modal a[download]').evaluateAll(links =>
    links.map(link => link.getAttribute('href')).find(href => /Pretendard/i.test(href || '')) || '');
  assert(!renderedDownload || renderedDownload === configuredDownload,
    'font: 미설치 상태의 Variable 다운로드 링크 불일치');
  console.log('PASS FONT   installed Pretendard name + reverse substFont');
}


/**
 * 코어 동등성 게이트가 의존하는 디버그 훅을 지킨다.
 *
 * qa/core-parity-gate.js는 브라우저가 **실제로 렌더에 넘긴** IR과 옵션을
 * window.__tohwpxDebug.lastRender에서 꺼내 Node 코어와 비교한다. 이 훅이
 * 비거나 필드가 빠지면 그 게이트가 조용히 무의미해지므로 여기서 고정한다.
 */
async function validateCoreParityHook(page) {
  const mdPath = path.join(FIXTURES, 'sample.md');
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
  await page.setInputFiles('#file-input', mdPath);
  await page.locator('#convert-btn').click();
  await downloadPromise;

  const snap = await page.evaluate(() => {
    const s = window.__tohwpxDebug?.lastRender;
    if (!s) return null;
    return {
      hasIr: !!s.ir && Array.isArray(s.ir.blocks),
      blockCount: s.ir?.blocks?.length ?? -1,
      optionKeys: Object.keys(s.options || {}).sort(),
      innerOptionKeys: Object.keys(s.options?.options || {}).sort(),
    };
  });

  assert(snap, 'core-hook: window.__tohwpxDebug.lastRender가 비어 있음 — test:core가 무력화된다');
  assert(snap.hasIr && snap.blockCount > 0, `core-hook: IR 블록이 비었음 (${snap.blockCount})`);

  // 렌더러 호출에 넘기는 인자와 훅이 남기는 필드가 어긋나면 비교 전제가 깨진다.
  const required = ['fontName', 'fontSize', 'lineSpacingPercent', 'marginsMm', 'options', 'orientation', 'paperSize'];
  const missing = required.filter(k => !snap.optionKeys.includes(k));
  assert(missing.length === 0, `core-hook: 렌더 옵션 누락 ${missing.join(', ')}`);
  assert(snap.innerOptionKeys.length > 0, 'core-hook: 문서 세부 옵션(options.options)이 비었음');

  const concurrent = await page.evaluate(async () => {
    const makeIr = label => ({
      title: '', doc_type: 'plain',
      blocks: Array.from({ length: 45 }, (_, i) => i === 0
        ? { type: 'heading', level: 1, text: `${label} 제목`, color: '#C00000' }
        : { type: 'para', runs: [{ text: `${label}-${i}`, sizePt: 20, href: `https://example.com/${label}/${i}` }] }),
    });
    const render = async (ir, fontSize) => {
      const blob = await buildHwpx(ir, '휴먼명조', fontSize, null, 'A4', null, 'portrait', 160, { renderDocumentTitle: false });
      const zip = await JSZip.loadAsync(await blob.arrayBuffer());
      return Promise.all([
        zip.file('Contents/header.xml').async('string'),
        zip.file('Contents/section0.xml').async('string'),
      ]);
    };
    const baseA = await render(makeIr('A'), 10);
    const baseB = await render(makeIr('B'), 20);
    const inputA = makeIr('A');
    const inputB = makeIr('B');
    const before = [JSON.stringify(inputA), JSON.stringify(inputB)];
    const [actualA, actualB] = await Promise.all([render(inputA, 10), render(inputB, 20)]);
    return {
      sameA: baseA[0] === actualA[0] && baseA[1] === actualA[1],
      sameB: baseB[0] === actualB[0] && baseB[1] === actualB[1],
      inputsUnchanged: JSON.stringify(inputA) === before[0] && JSON.stringify(inputB) === before[1],
    };
  });
  assert(concurrent.sameA && concurrent.sameB, 'core-hook: 브라우저 동시 렌더가 순차 기준과 다름');
  assert(concurrent.inputsUnchanged, 'core-hook: 렌더러가 입력 IR을 변경함');

  // 확장자가 png여도 내용이 TIFF면 한글에서 빈 그림이 된다. 넣지 않고 개수와 함께 알려야 한다.
  const emf = require('./metafile-samples').makeEmf().toString('base64');
  const pictures = await page.evaluate(async emfBase64 => {
    const { parseBytes } = await import('/js/parsers.js');
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
    const files = { 'a.png': png, 'b.png': new Uint8Array([0x49, 0x49, 0x2A, 0, 8, 0, 0, 0]), 'c.emf': new Uint8Array(40), 'd.emf': Uint8Array.from(atob(emfBase64), c => c.charCodeAt(0)) };
    const convert = async names => {
      const zip = new JSZip();
      zip.file('word/document.xml', `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:a="a"><w:body>${names.map((_, i) => `<w:p><w:r><w:drawing><a:blip r:embed="r${i}"/></w:drawing></w:r></w:p>`).join('')}<w:p><w:r><w:t>끝</w:t></w:r></w:p></w:body></w:document>`);
      zip.file('word/_rels/document.xml.rels', `<Relationships>${names.map((name, i) => `<Relationship Id="r${i}" Type="${R}/image" Target="media/${name}"/>`).join('')}</Relationships>`);
      for (const name of names) zip.file(`word/media/${name}`, files[name]);
      const ir = await parseBytes('docx', await zip.generateAsync({ type: 'arraybuffer' }));
      return { images: ir.blocks.filter(block => block.type === 'image').length, lost: (ir.notices || []).find(item => item.code === 'IMAGE_NOT_EMBEDDED')?.count || 0 };
    };
    return { good: await convert(['a.png', 'd.emf']), mixed: await convert(['a.png', 'b.png', 'c.emf']) };
  }, emf);
  assert(pictures.good.images === 2 && pictures.good.lost === 0, `docx-images: 정상 그림 ${JSON.stringify(pictures.good)}`);
  assert(pictures.mixed.images === 1 && pictures.mixed.lost === 2, `docx-images: 못 읽는 그림 알림 ${JSON.stringify(pictures.mixed)}`);

  // 구역이 여럿인 DOCX: 화면에서도 구역 파일을 나누고, 미리보기가 쪽 나눔을 따른다.
  const { makeSectionDocx } = await import('./make-section-docx.mjs');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });
  await page.setInputFiles('#file-input', { name: 'sections.docx', mimeType: 'application/octet-stream', buffer: await makeSectionDocx() });
  const sectionDownload = page.waitForEvent('download');
  await page.locator('#convert-btn').click();
  const sectionZip = await JSZip.loadAsync(fs.readFileSync(await (await sectionDownload).path()));
  assert(sectionZip.file(/^Contents\/section\d+\.xml$/).length === 3, `sections: 구역 파일이 3개가 아님 ${Object.keys(sectionZip.files).join(' ')}`);
  await page.locator('.result-card').waitFor();
  assert(await page.locator('.result-card--error').count() === 0, 'sections: 구역이 여럿인 문서 변환 실패');

  console.log('PASS CORE  parity hook + browser concurrent render isolation + unreadable pictures reported + sections');
}


/**
 * 폴더 드롭 — 전환기의 실제 작업 단위는 "파일 하나"가 아니라 "폴더 하나"다.
 *
 * 브라우저 자동화로는 DataTransfer에 실제 디렉터리 엔트리를 넣을 수 없으므로,
 * 브라우저가 폴더 드롭 시 주는 것과 같은 모양의 FileSystemEntry 트리를 만들어
 * 드롭 처리 진입점을 직접 호출한다.
 */
/** 양식 채우기의 명단 읽기. 문서 변환과 같은 파일을 읽되 병합한 칸은 아래 줄에도 채운다. */
async function validateRosterRows(page) {
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__appReady, null, { timeout: 30000 });
  const base64 = fs.readFileSync(path.join(FIXTURES, 'sample.xlsx')).toString('base64');
  const found = await page.evaluate(async data => {
    const { readRows } = await import('/js/parsers.js');
    const { matchRoster, readRoster, copyFileName } = await import('/js/template.js');
    const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
    const { sheets } = await readRows('xlsx', bytes.buffer);
    const roster = matchRoster(sheets, ['항 목', '분류', '없는 칸']);
    return { sheet: roster.sheet, columns: [...roster.columns], unused: roster.unused, entries: roster.entries,
      none: matchRoster(sheets, ['없는 칸']), notes: readRoster(sheets, ['항목', '성명'], { given: ['성명'] }).notes, file: copyFileName(' 가/나\t다 ', 4, 120) };
  }, base64);
  assert(found.none === null && found.sheet === '둘째 시트'
    && JSON.stringify(found.columns) === '[["항 목",1],["분류",0]]' && found.unused.join() === '금액',
  `roster: 시트와 열 이름을 잘못 짝지음 (${JSON.stringify(found)})`);
  assert(found.notes.join('|') === '명단에서 채우는 칸: 항목|쓰지 않는 열: 분류, 금액' && found.file === '005_가나 다.hwpx',
    `roster: 안내나 파일 이름이 다름 (${JSON.stringify([found.notes, found.file])})`);
  const last = found.entries.at(-1);
  assert(found.entries[0].join() === '사업비,강사료,500000' && last.join() === '사업비,재료비,30000',
    `roster: 병합한 칸이나 값이 다름 (${JSON.stringify(found.entries)})`);
}

async function validateFolderDrop(page) {
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.JSZip && window.marked && window.__appReady, null, { timeout: 30000 });

  const queued = await page.evaluate(async () => {
    const mkFile = (name, content) => ({
      isFile: true, isDirectory: false, name,
      file: (cb) => cb(new File([content], name)),
    });
    // readEntries()는 한 번에 일부만 주고 빈 배열로 끝을 알린다.
    // 앱이 반복 호출하지 않으면 항목이 조용히 잘리므로 그 계약을 그대로 흉내낸다.
    const mkDir = (name, children) => {
      let served = false;
      return {
        isFile: false, isDirectory: true, name,
        createReader: () => ({
          readEntries: (cb) => { if (served) { cb([]); } else { served = true; cb(children); } },
        }),
      };
    };

    const tree = mkDir('root', [
      mkFile('a.md', '# 문서 A'),
      mkFile('b.csv', '이름,값'),
      mkFile('readme.xyz', '지원하지 않는 형식'),
      mkDir('sub', [
        mkFile('c.md', '# 문서 C'),
        mkFile('d.txt', '하위 폴더 텍스트.'),
      ]),
    ]);

    await window.__tohwpxTest.handleDropTransfer({
      items: [{ kind: 'file', webkitGetAsEntry: () => tree }],
      files: [],
    });
    return window.__tohwpxTest.queueLength();
  });

  // 하위 폴더까지 4개(a.md, b.csv, sub/c.md, sub/d.txt).
  // 지원하지 않는 readme.xyz는 폴더 안 잡동사니이므로 조용히 걸러야 한다 —
  // 파일마다 경고를 띄우면 폴더 드롭을 쓸 수 없다.
  assert(queued === 4, `folder: 하위 폴더 포함 4개가 큐에 담겨야 함 (${queued}개)`);

  const names = await page.$$eval('.file-queue-item .fq-name, .file-queue-item strong',
    els => els.map(e => e.textContent.trim()));
  const joined = names.join(' ');
  assert(/c\.md/.test(joined) && /d\.txt/.test(joined),
    `folder: 하위 폴더 파일이 큐에 없음 (${joined})`);
  assert(!/readme\.xyz/.test(joined), 'folder: 지원하지 않는 파일이 큐에 들어감');

  console.log('PASS FOLDER 폴더 드롭(하위 폴더 재귀 + 미지원 확장자 제외)');
}

(async () => {
  const docxPath = path.join(FIXTURES, 'sample.docx');
  if (!fs.existsSync(docxPath)) {
    await buildDocx(docxPath);
  }
  const docxFidelityPath = path.join(FIXTURES, 'docx-fidelity.docx');
  await buildDocxFidelityFixture(docxFidelityPath);
  const xlsxPath = path.join(FIXTURES, 'sample.xlsx');
  if (!fs.existsSync(xlsxPath)) {
    await buildXlsx(xlsxPath);
  }
  const eucKrPath = path.join(FIXTURES, 'sample-euckr.txt');
  if (!fs.existsSync(eucKrPath)) {
    fs.writeFileSync(eucKrPath, Buffer.from('IyBFVUMtS1Igwaa48Q0KDQrDuSC5rrTcIMfRsdsgurjBuA0KDQotILjxt88gx8+zqg0KLSC48bfPILXR', 'base64'));
  }

  const srv = await serve();
  const browser = await chromium.launch();

  // 구역마다 새 컨텍스트를 줘 localStorage·IndexedDB·서비스워커가 서로 섞이지 않게 하고 동시에 돌린다.
  async function isolated(name, fn) {
    const context = await browser.newContext({ acceptDownloads: true });
    await context.addInitScript(() => {
      localStorage.setItem('tohwpx_autoDownload', 'true');
      localStorage.setItem('tohwpx_onboarding_seen', '1');
    });
    await context.route('https://edwardkim.github.io/**', route => route.abort());
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => {
      const message = err.message || '';
      // localStorage 접근 오류는 테스트 인프라 아티팩트(addInitScript가 sandboxed iframe에서 실행)이므로 무시.
      // "Access is denied"(IE), "sandboxed ... lacks the 'allow-same-origin' flag"(Chromium) 두 패턴 모두 처리.
      if (/localStorage/i.test(message)) return;
      console.error(`[PAGE ERROR] ${name}:`, message);
      pageErrors.push(message);
    });
    try {
      await fn(page, context);
      assert(pageErrors.length === 0, `${name} 브라우저 오류 발생: ${pageErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  }

  const half = Math.ceil(CASES.length / 2);
  const runCases = cases => async page => { for (const testCase of cases) await runCase(page, testCase); };
  const sections = [
    ['ux', validateCommercialUx],
    ['direct', validateDirectInput],
    ['detail', validateDetailSettingsUx],
    ['cases-1', runCases(CASES.slice(0, half))],
    ['cases-2', runCases(CASES.slice(half))],
    ['paper', validatePaperMatrix],
    ['rejected', validateRejectedInputs],
    ['offline', validateOfflineAppShell],
    ['async', validateAsyncAnalysisCoordination],
    ['batch', validateBatchKanban],
    ['xss', validateXssHardening],
    ['line', validateLineSpacingOption],
    ['mobile', validateMobileFormFontSize],
    ['font', validatePretendardCompatibility],
    ['core', validateCoreParityHook],
    ['roster', validateRosterRows],
    ['folder', validateFolderDrop],
  ];
  // GOLDEN_ONLY=direct,ux 처럼 일부 구역만 돌릴 수 있다. 릴리스에서는 지정하지 않는다.
  const only = process.env.GOLDEN_DIRECT_ONLY === '1' ? ['direct'] : (process.env.GOLDEN_ONLY || '').split(',').filter(Boolean);
  const unknown = only.filter(name => !sections.some(([key]) => key === name));
  assert(unknown.length === 0, `알 수 없는 GOLDEN_ONLY 구역: ${unknown.join(', ')}`);
  const queue = sections.filter(([name]) => !only.length || only.includes(name));
  const total = queue.length;
  const failures = [];

  try {
    const worker = async () => {
      while (queue.length) {
        const [name, fn] = queue.shift();
        const started = Date.now();
        try {
          await isolated(name, fn);
          if (process.env.GOLDEN_TIMING) console.log(`  · ${name} ${((Date.now() - started) / 1000).toFixed(1)}s`);
        } catch (err) {
          failures.push(name);
          console.error(`FAIL ${name}: ${err.stack || err.message}`);
        }
      }
    };
    const workers = Math.max(1, Number(process.env.GOLDEN_WORKERS) || 4);
    await Promise.all(Array.from({ length: Math.min(workers, total) }, worker));
    assert(failures.length === 0, `실패한 구역: ${failures.join(', ')}`);
    console.log(only.length ? `\nGOLDEN PARTIAL: ${total} sections passed` : `\nGOLDEN: ${CASES.length} cases, ${total} sections passed`);
  } finally {
    await browser.close();
    srv.close();
  }
})().catch(err => {
  console.error('\nGOLDEN: FAIL');
  console.error(err.stack || err.message);
  process.exit(1);
});
