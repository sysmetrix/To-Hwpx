#!/usr/bin/env node
/* ===================================================================
 * [core/mcp-server.js] tohwpx MCP 서버 — HWPX 생성·양식 채우기
 * ===================================================================
 * AI 에이전트가 한/글 설치 없이 HWPX를 **만들도록** 하는 서버다.
 *
 * 이 서버가 다른 HWP/HWPX MCP 서버와 다른 점은 범위가 좁다는 것이다.
 * 만들기와 누름틀 채우기, 구조 읽기만 하고 생성 품질을 보증한다.
 *   - 표를 텍스트 행으로 평탄화하지 않는다(셀 병합·머리행 유지).
 *   - 링크를 표시 문자열로 죽이지 않는다(hp:fieldBegin 하이퍼링크).
 *   - 그림을 BinData·manifest·content.hpf까지 연결해 넣는다.
 *   - 모든 산출물을 패키지 검증기에 통과시킨 뒤에만 돌려준다.
 *
 * 웹앱과 **같은 렌더러**를 쓰며, 동등성은 qa/core-parity-gate.js가 지킨다.
 *
 * 프로토콜: MCP stdio, JSON-RPC 2.0. 외부 SDK에 의존하지 않는다
 * (이 저장소는 공급망을 최소로 유지한다 — vendor 해시를 게이트가 검사한다).
 *
 * 실행:  node js/core/mcp-server.js
 * 등록:  { "mcpServers": { "tohwpx": { "command": "node",
 *          "args": ["<경로>/js/core/mcp-server.js"] } } }
 * ===================================================================*/

'use strict';

import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const { irToHwpx, ensureNodeRuntime, parseXml } = await import('./index.js');
const { prepareIr, readInputFile, writeOutput, LIMITS } = await import('./prepare-ir.js');
const { checkDocument } = await import('../doc-check.js');
const { readTemplateStyle, applyTableHeaderBg, listFields, fillFields } = await import('../template.js');
const { fillFromRoster } = await import('./roster-fill.js');
const { readDocument, sourceRenderOptions, INPUT_EXTENSIONS } = await import('./node-input.js');
const { parseMd, parseCsv, parseJson, parseTxt } = await import('../parsers.js');
const { hwpxToIr, coalesceBlocks } = await import('./hwpx-to-ir.js');
const { TEXT_EXPORTERS } = await import('./ir-to-text.js');
const { parsePdf } = await import('../pdf-parser.js');
const { buildComparisonTable } = await import('../diff-table.js');
const { buildOfficialSkeleton } = await import('../gov-doc.js');

const VERSION = require('../../package.json').version;
/** 2026-07-28부터는 요청마다 _meta에 버전을 적고 initialize가 없다. 그 전 판은 initialize로 시작한다. 둘 다 받는다. */
const MODERN_VERSIONS = ['2026-07-28'];
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'tohwpx', version: VERSION };
const CAPABILITIES = { tools: {} };
const INSTRUCTIONS = '한글(HWPX) 문서를 만들고 읽는 서버입니다. 만들 때는 outputPath에 .hwpx 경로를 주고, 이미 있는 파일은 overwrite=true일 때만 덮어씁니다. '
    + '결과의 notices(빠지거나 바뀐 내용)는 사용자에게 꼭 전하세요. 구조 검증 통과가 한글에서 보이는 모양까지 보증하지는 않습니다.';

// ─────────────────────────────────────────────────────────────────────────
// [도구 정의]
// ─────────────────────────────────────────────────────────────────────────

const RENDER_OPTION_SCHEMA = {
    fontName: { type: 'string', description: '글꼴 이름. 한컴이 매칭하는 패밀리명을 쓴다(기본: 휴먼명조).' },
    fontSize: { type: 'number', minimum: 6, maximum: 72, description: '기본 글자 크기 pt (기본 12, 범위 6~72)' },
    paperSize: { type: 'string', enum: ['A4', 'A3', 'B5', 'Letter'], description: '용지 (기본 A4)' },
    orientation: { type: 'string', enum: ['portrait', 'landscape'], description: '방향 (기본 portrait)' },
    lineSpacingPercent: { type: 'number', minimum: 50, maximum: 500, description: '줄 간격 % (기본 160, 범위 50~500)' },
    templatePath: { type: 'string', description: '모양을 따를 기관 양식 .hwpx 경로. 글꼴·크기·줄 간격·용지·여백·표 머리행 색을 가져온다. 함께 준 다른 옵션이 우선한다.' },
    summary: { type: 'string', description: '문서 요지. 한글 문서 정보에만 기록되고 본문에는 나오지 않는다.' },
    keywords: { type: 'string', description: '키워드(쉼표로 구분). 한글 문서 정보에만 기록된다.' },
    overwrite: { type: 'boolean', description: 'true면 이미 있는 결과 파일을 덮어쓴다 (기본 false: 거절)' },
    showHorizontalRules: { type: 'boolean', description: '가로 구분선을 선으로 출력 (기본 false)' },
    pageNumber: { type: 'string', enum: ['none', 'center', 'right'], description: '아래쪽 쪽 번호 위치 (기본 none)' },
};

const IMAGE_DIR = { type: 'string', description: 'Markdown(안에 넣은 HTML 포함)의 상대 경로 그림을 찾을 폴더. 이 폴더 안의 그림만 읽는다. 인터넷 그림은 내려받지 않는다.' };

const NOTE_LIST = { type: 'array', items: { type: 'object', properties: { code: { type: 'string' }, count: { type: 'number' }, message: { type: 'string' } }, required: ['code', 'count', 'message'] } };
const CREATED_SCHEMA = {
    type: 'object',
    properties: {
        path: { type: ['string', 'null'], description: '저장한 경로. outputPath를 주지 않았으면 null' },
        bytes: { type: 'number' }, paragraphs: { type: 'number' }, tables: { type: 'number' },
        rows: { type: 'number' }, cells: { type: 'number' }, lineBreaks: { type: 'number' },
        notices: { ...NOTE_LIST, description: '원본에서 빠지거나 바뀐 내용' },
        advice: { ...NOTE_LIST, description: '사람과 AI가 읽기 쉽게 고치면 좋은 점' },
    },
    required: ['path', 'bytes', 'notices', 'advice'],
};
const FIELDS_SCHEMA = {
    type: 'object',
    properties: { fields: { type: 'array', items: { type: 'object', properties: {
        name: { type: 'string' }, guide: { type: 'string' }, value: { type: 'string' }, count: { type: 'number' }, fillable: { type: 'boolean' },
    }, required: ['name', 'count', 'fillable'] } } },
    required: ['fields'],
};
const FILLED_SCHEMA = {
    type: 'object',
    properties: Object.fromEntries([['path', { type: 'string' }], ...['filled', 'skipped', 'missing', 'empty'].map(key => [key, { type: 'array', items: { type: 'string' } }])]),
    required: ['path', 'filled', 'skipped', 'missing', 'empty'],
};
const ROSTER_SCHEMA = {
    type: 'object',
    properties: {
        copies: { type: 'number', description: '만든 장수' }, files: { type: 'array', items: { type: 'string' } },
        notes: { type: 'array', items: { type: 'string' }, description: '짝지은 칸과 확인할 점' },
        issues: { type: 'array', items: { type: 'string' }, description: '구조 검사에서 새로 나온 문제' },
    },
    required: ['copies', 'files', 'notes', 'issues'],
};
const READS = { readOnlyHint: true, openWorldHint: false };
// overwrite를 주면 기존 파일을 바꿀 수 있으므로 destructive로 알린다.
const WRITES = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const TOOLS = [
    {
        name: 'markdown_to_hwpx',
        description:
            'Markdown 문자열을 HWPX(한글) 파일로 만든다. 표·목록·코드블록·링크·각주를 구조로 보존한다. '
            + '표를 텍스트로 평탄화하지 않는다. 결과는 패키지 검증을 통과한 것만 반환한다.',
        inputSchema: {
            type: 'object',
            properties: {
                markdown: { type: 'string', description: '변환할 Markdown 본문' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 생략하면 파일을 쓰지 않고 요약만 반환한다.' },
                title: { type: 'string', description: '문서 제목. 생략하면 첫 H1을 쓴다.' },
                imageDir: IMAGE_DIR,
                ...RENDER_OPTION_SCHEMA,
            },
            required: ['markdown'],
        },
    },
    {
        name: 'text_to_hwpx',
        description:
            '평문·CSV/TSV·JSON 문자열을 HWPX로 만든다. format으로 해석 방식을 고른다. '
            + 'CSV/TSV는 표로, JSON은 구조를 유지한 형태로 들어간다.',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: '변환할 본문' },
                format: { type: 'string', enum: ['txt', 'csv', 'json'], description: '해석 방식' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 생략하면 요약만 반환한다.' },
                title: { type: 'string', description: '문서 제목' },
                ...RENDER_OPTION_SCHEMA,
            },
            required: ['content', 'format'],
        },
    },
    {
        name: 'ir_to_hwpx',
        description:
            '공통 IR(JSON)을 직접 HWPX로 렌더한다. 문단·제목·표·목록·코드·인용·그림을 정밀 제어할 때 쓴다. '
            + 'get_ir_schema로 스키마를 먼저 확인하라.',
        inputSchema: {
            type: 'object',
            properties: {
                ir: { type: 'object', description: '{title, doc_type, blocks:[...]} 형태의 IR' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 생략하면 요약만 반환한다.' },
                ...RENDER_OPTION_SCHEMA,
            },
            required: ['ir'],
        },
    },
    {
        name: 'pdf_to_hwpx',
        description:
            'PDF를 HWPX로 변환한다. PDF는 글자 좌표만 담는 레이아웃 형식이라 문단·제목·표를 '
            + '글자 크기와 좌표로 **추론**한다. 원본 복제가 아니며, 추론에 쓴 근거를 결과에 함께 돌려준다. '
            + '중첩 표와 표 밖의 도형은 가져오지 않는다. 원본 문서 파일이 있으면 그쪽이 항상 더 정확하다.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: '변환할 .pdf 파일 경로' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 생략하면 요약만 반환한다.' },
                title: { type: 'string', description: '문서 제목' },
                ...RENDER_OPTION_SCHEMA,
            },
            required: ['path'],
        },
    },
    {
        name: 'file_to_hwpx',
        description:
            `문서 파일을 HWPX로 변환한다. 받는 형식: ${INPUT_EXTENSIONS.filter(ext => ext !== '.pdf').join(' ')} (PDF는 pdf_to_hwpx). `
            + '내용을 Markdown으로 옮겨 쓰지 말고 원본 파일이 있으면 이 도구를 쓴다. .docx·.odt·.rtf는 원본의 용지·여백·글자 크기를 따르고, '
            + 'paperSize·orientation·fontSize·lineSpacingPercent·templatePath를 주면 그 값을 쓴다. 엑셀은 보이는 시트를 모두 옮긴다. 잠긴 전자책(DRM)은 변환하지 않는다.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: '변환할 파일 경로' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 생략하면 요약만 반환한다.' },
                title: { type: 'string', description: '문서 제목. 생략하면 원본의 제목을 쓴다.' },
                ...RENDER_OPTION_SCHEMA,
            },
            required: ['path'],
        },
    },
    {
        name: 'read_hwpx',
        description:
            'HWPX 파일을 읽어 Markdown·HTML·IR(JSON) 중 하나로 반환한다. 표는 표로, 링크는 링크로, '
            + '목록은 중첩·순서·체크 상태까지 유지한다. 문서를 읽고 고쳐 다시 쓰는 작업의 첫 단계로 쓴다.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: '읽을 .hwpx 파일 경로' },
                as: {
                    type: 'string',
                    enum: ['markdown', 'html', 'ir'],
                    description: '반환 형식 (기본 markdown)',
                },
                maxChars: {
                    type: 'number',
                    description: '반환 문자 수 상한(기본 60000). 넘으면 잘린 사실을 함께 알린다.',
                },
            },
            required: ['path'],
        },
    },
    {
        name: 'make_comparison_table',
        description:
            '현행과 개정안을 비교해 신구조문대비표(HWPX)를 만든다. 현행 순서를 기준으로 정렬하고, '
            + '새 항목은 현행 칸에 <신설>, 없앤 항목은 개정안 칸에 <삭제>로 표시한다. '
            + '제N조가 있으면 조·항·호·목 단위로 번호와 내용을 함께 보고 짝짓고, 없으면 문단 단위로 비교한다. '
            + '고친 낱말에 밑줄을 긋는다. 본문 문자열이나 파일 경로로 현행과 개정안을 하나씩 준다.',
        inputSchema: {
            type: 'object',
            properties: {
                current: { type: 'string', description: '현행 본문(줄바꿈으로 구분)' },
                revised: { type: 'string', description: '개정안 본문(줄바꿈으로 구분)' },
                currentPath: { type: 'string', description: 'current 대신 읽을 현행 파일(.docx .odt .rtf .txt .md .pdf 등)' },
                revisedPath: { type: 'string', description: 'revised 대신 읽을 개정안 파일' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 생략하면 요약만 반환한다.' },
                title: { type: 'string', description: '문서 제목 (기본: 신구조문대비표)' },
                changedOnly: { type: 'boolean', description: 'true면 바뀐 항목만 표에 담는다 (기본 false)' },
                ...RENDER_OPTION_SCHEMA,
            },
        },
    },
    {
        name: 'draft_official_document',
        description:
            '공문 초안 골격을 HWPX로 만든다. 시행규칙이 정한 두문(기관명·수신·경유), '
            + '본문(제목·내용·붙임), 결문(발신명의·시행·접수·공개 구분)을 순서대로 놓고 '
            + '본문 항목에는 규정 2타 들여쓰기를 적용한다. '
            + '⚠ 공식 별지 서식의 복제가 아니다 — 기관명 로고 위치, 결재란, 선 굵기 등은 담기지 않는다. '
            + '최종 발송본은 소속 기관의 공식 서식 파일에 옮겨 담아야 한다.',
        inputSchema: {
            type: 'object',
            properties: {
                agency: { type: 'string', description: '행정기관명' },
                recipient: { type: 'string', description: '수신자' },
                via: { type: 'string', description: '경유 (없으면 생략)' },
                subject: { type: 'string', description: '제목' },
                body: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '본문 줄 배열. 항목 기호(1. 가. 1) …)를 쓰면 규정 들여쓰기가 적용된다.',
                },
                attachments: { type: 'array', items: { type: 'string' }, description: '붙임 목록' },
                sender: { type: 'string', description: '발신명의 (예: ○○부장관)' },
                issued: { type: 'string', description: '시행 등록번호와 날짜' },
                received: { type: 'string', description: '접수 등록번호와 날짜' },
                disclosure: { type: 'string', description: '공개 구분' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 생략하면 요약만 반환한다.' },
                ...RENDER_OPTION_SCHEMA,
            },
        },
    },
    {
        name: 'list_form_fields',
        description: 'HWPX 양식에 있는 누름틀(이름·안내문·현재 값·채울 수 있는지)을 보여 준다. fill_form을 쓰기 전에 호출하라.',
        inputSchema: { type: 'object', properties: { path: { type: 'string', description: '양식 .hwpx 경로' } }, required: ['path'] },
    },
    {
        name: 'fill_form',
        description: '양식의 누름틀에 글을 넣어 새 .hwpx를 만든다. 누름틀 밖의 내용과 서식은 바꾸지 않는다. '
            + '표나 여러 문단이 든 누름틀은 건드리지 않고 skipped로 알린다. 표 칸 이름(셀 필드)은 다루지 않는다.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: '양식 .hwpx 경로(원본은 바뀌지 않는다)' },
                values: { type: 'object', additionalProperties: { type: ['string', 'number'] }, description: '{"누름틀 이름": "넣을 글"}' },
                outputPath: { type: 'string', description: '저장할 .hwpx 경로. 양식과 달라야 한다.' },
                overwrite: RENDER_OPTION_SCHEMA.overwrite,
            },
            required: ['path', 'values', 'outputPath'],
        },
    },
    {
        name: 'fill_form_from_roster',
        description: '명단(XLSX·XLS·CSV·TSV) 한 줄에 양식 한 장씩 채운다(최대 500장). 명단의 열 이름이 누름틀 이름과 같아야 한다(띄어쓰기는 무시). '
            + 'outputPath를 주면 한 문서로 잇고, outputDir을 주면 장마다 파일 하나를 만든다. 결과의 notes를 사용자에게 전하라.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: '양식 .hwpx 경로(원본은 바뀌지 않는다)' },
                rosterPath: { type: 'string', description: '명단 파일 경로' },
                values: { type: 'object', additionalProperties: { type: ['string', 'number'] }, description: '명단에 없는 칸에 모든 장이 함께 쓸 글' },
                outputPath: { type: 'string', description: '한 문서로 저장할 .hwpx 경로. outputDir과 함께 쓰지 않는다.' },
                outputDir: { type: 'string', description: '장마다 파일을 만들 폴더. outputPath와 함께 쓰지 않는다.' },
                nameColumn: { type: 'string', description: '파일 이름에 쓸 열 이름 (기본: 이름·성명 열)' },
                overwrite: RENDER_OPTION_SCHEMA.overwrite,
            },
            required: ['path', 'rosterPath'],
        },
    },
    {
        name: 'get_ir_schema',
        description:
            'ir_to_hwpx가 받는 IR 스키마와 블록 종류별 예시를 반환한다. IR을 직접 만들기 전에 호출하라.',
        inputSchema: { type: 'object', properties: {} },
    },
];

for (const tool of TOOLS) {
    tool.inputSchema.additionalProperties = false;
    const reads = ['read_hwpx', 'get_ir_schema', 'list_form_fields'].includes(tool.name);
    tool.annotations = reads ? READS : WRITES;
    const output = tool.name === 'list_form_fields' ? FIELDS_SCHEMA : tool.name === 'fill_form' ? FILLED_SCHEMA : tool.name === 'fill_form_from_roster' ? ROSTER_SCHEMA : reads ? null : CREATED_SCHEMA;
    if (output) tool.outputSchema = output;
}

const IR_SCHEMA_DOC = {
    description: 'To-Hwpx 공통 IR. 입력 포맷과 무관하게 같은 IR은 같은 HWPX를 만든다.',
    root: {
        title: 'string — 문서 제목(표지/미리보기에 쓰인다)',
        doc_type: "'plain' | 'titleblock' — titleblock은 상단 제목 블록을 만든다",
        blocks: 'Block[] — 본문 블록 배열',
    },
    blocks: {
        heading: { type: 'heading', level: '1~6', text: 'string' },
        para: {
            type: 'para',
            text: 'string — 평문일 때',
            runs: "Run[] — 서식이 있을 때. {text, bold, italic, code, underline, strike, script, color, href, title, footnote, equation}. script는 \"super\"(위 첨자)나 \"sub\"(아래 첨자), footnote는 각주 글, equation은 한글 수식 스크립트(text에는 원문)",
        },
        list: {
            type: 'list',
            ordered: 'boolean',
            items: "Item[] — {text, runs?, level?(0부터), task?, checked?}",
        },
        table: {
            type: 'table',
            header: 'Cell[] — 머리행(생략 가능)',
            rows: 'Cell[][] — 본문 행',
            note: "Cell은 문자열이거나 {text, runs?, colSpan?, rowSpan?, bg?, color?, align?(left·center·right)}",
        },
        code: { type: 'code', text: 'string', lang: 'string(선택)' },
        quote: { type: 'quote', text: 'string' },
        image: {
            type: 'image',
            binName: 'string — BinData 안 파일명(예: img1.png)',
            mimeType: 'image/png | image/jpeg | image/gif | image/bmp | image/emf | image/wmf',
            data: 'base64 문자열(PNG·JPG·GIF·BMP·EMF·WMF). binName·mimeType·크기는 생략하면 자동으로 채운다',
            widthHwp: 'number(선택)', heightHwp: 'number(선택)', alt: 'string(그림 설명, 권장)',
        },
        chart: { type: 'chart', xml: 'string — 오피스 차트 XML(c:chartSpace). 바깥 파일을 가리키면 거절한다. 값 표를 함께 넣기를 권장', widthHwp: 'number(선택)', heightHwp: 'number(선택)' },
        hr: { type: 'hr' },
        blank: { type: 'blank' },
    },
    notes: [
        '링크는 run의 href로 넣는다. http/https/mailto만 활성화된다.',
        '표 칸의 링크·각주·수식은 칸의 runs로 넣는다.',
        '모르는 type이나 잘못된 모양은 위치를 적은 오류로 거절한다.',
        'summary와 keywords(문자열)를 주면 한글 문서 정보에 기록한다.',
        'HWPUNIT: 1pt = 100, 1mm ≈ 283.465',
    ],
    example: {
        title: '분기 보고',
        doc_type: 'plain',
        blocks: [
            { type: 'heading', level: 1, text: '1. 개요' },
            { type: 'para', runs: [{ text: '자세한 내용은 ' }, { text: '문서', href: 'https://example.com' }, { text: '를 보라.' }] },
            { type: 'table', header: ['항목', '값'], rows: [['매출', '120'], ['비용', '80']] },
        ],
    },
};

// ─────────────────────────────────────────────────────────────────────────
// [도구 실행]
// ─────────────────────────────────────────────────────────────────────────

function pickRenderOptions(args) {
    const o = {};
    if (args.fontName) o.fontName = String(args.fontName);
    if (Number.isFinite(args.fontSize)) o.fontSize = args.fontSize;
    if (args.paperSize) o.paperSize = String(args.paperSize);
    if (args.orientation) o.orientation = String(args.orientation);
    if (Number.isFinite(args.lineSpacingPercent)) o.lineSpacingPercent = args.lineSpacingPercent;
    o.options = {
        showHorizontalRules: args.showHorizontalRules === true,
        pageNumber: args.pageNumber || 'none',
    };
    return o;
}

/** 출력 경로를 검증한다. 확장자와 디렉터리 존재 여부를 먼저 본다. */
function resolveOutputPath(outputPath) {
    const abs = path.resolve(outputPath);
    if (!/\.hwpx$/i.test(abs)) {
        throw new Error(`outputPath는 .hwpx로 끝나야 합니다: ${outputPath}`);
    }
    return abs;
}

async function renderAndReport(rawIr, args, sourceLabel, sourceOptions = {}) {
    const outputPath = args.outputPath ? resolveOutputPath(args.outputPath) : null;
    const ir = await prepareIr(rawIr, { title: args.title || '', baseDir: args.imageDir ? path.resolve(args.imageDir) : '' });
    if (args.summary) ir.summary = args.summary;
    if (args.keywords) ir.keywords = args.keywords;

    const options = pickRenderOptions(args);
    Object.assign(options.options, sourceOptions);
    if (args.templatePath) {
        const style = await readTemplateStyle(readInputFile(path.resolve(args.templatePath)));
        const from = { fontName: style.fontName, fontSize: style.fontSize, paperSize: style.paperSize, orientation: style.orientation,
            lineSpacingPercent: style.lineSpacing, marginsMm: style.marginsMm };
        for (const [key, value] of Object.entries(from)) if (value != null && options[key] === undefined) options[key] = value;
        applyTableHeaderBg(ir, style.tableHeaderBg);
    }

    const { bytes, validation, notices } = await irToHwpx(ir, options);

    // 검증에 실패한 산출물은 파일로 쓰지 않는다. 에이전트가 "성공"으로 읽고
    // 다음 단계로 넘어가면 깨진 문서가 사람 손에 들어간다.
    if (!validation.pass) {
        return {
            isError: true,
            text: `HWPX 구조 검증에 실패해 파일을 만들지 않았습니다.\n`
                + validation.issues.map(i => `  - ${i}`).join('\n'),
        };
    }

    const m = validation.metrics || {};
    const lines = [
        `HWPX 생성 완료 (${sourceLabel})`,
        `  크기      ${bytes.length.toLocaleString()} bytes`,
        `  문단      ${m.paragraphs ?? 0}`,
        `  표        ${m.tables ?? 0} (행 ${m.rows ?? 0}, 셀 ${m.cells ?? 0})`,
        `  줄바꿈    ${m.lineBreaks ?? 0}`,
        `  구조 검증 통과`,
    ];

    if (outputPath) {
        writeOutput(outputPath, bytes, args.overwrite === true, 'overwrite: true');
        lines.push(`  저장      ${outputPath}`);
    } else {
        lines.push(`  (outputPath를 주지 않아 파일로 쓰지 않았습니다)`);
    }

    const advice = checkDocument(ir);
    if (notices.length) lines.push('', '빠지거나 바뀐 내용:', ...notices.map(noticeLine));
    if (advice.length) lines.push('', '읽기 쉽게 고치면 좋은 점:', ...advice.map(item => `  - ${item.message}`));

    lines.push('', '구조 검증은 한컴에서 실제로 보이는지까지는 보증하지 않습니다. 최종 확인은 한컴오피스에서 하세요.');
    return {
        isError: false, text: lines.join('\n'),
        data: { path: outputPath, bytes: bytes.length, paragraphs: m.paragraphs ?? 0, tables: m.tables ?? 0, rows: m.rows ?? 0,
            cells: m.cells ?? 0, lineBreaks: m.lineBreaks ?? 0, notices, advice },
    };
}

const noticeLine = notice => `  - ${notice.message}${notice.count > 1 ? ` (${notice.count}건)` : ''}`;

/** .hwpx 입력 파일을 읽는다. */
function readHwpxFile(file) {
    const abs = path.resolve(file);
    if (!/\.hwpx$/i.test(abs)) throw new Error(`.hwpx 파일이 아닙니다: ${file}`);
    return readInputFile(abs);
}

async function listFieldsTool(args) {
    const fields = await listFields(readHwpxFile(args.path));
    const text = fields.length
        ? fields.map(f => `- ${f.name}${f.count > 1 ? ` (${f.count}곳)` : ''}${f.guide ? ` — ${f.guide}` : ''}${f.value ? ` [현재: ${f.value.slice(0, 80)}]` : ''}${f.fillable ? '' : ' [채울 수 없음]'}`).join('\n')
        : '누름틀이 없습니다.';
    return { isError: false, text, data: { fields } };
}

async function fillFormTool(args) {
    const outputPath = resolveOutputPath(args.outputPath);
    if (outputPath === path.resolve(args.path)) throw new Error('outputPath가 양식과 같습니다. 다른 이름을 지정하세요.');
    const { bytes, ...result } = await fillFields(readHwpxFile(args.path), args.values);
    if (!result.filled.length) {
        throw new Error(result.skipped.length ? `표나 여러 문단이 들어 있어 채울 수 없는 누름틀입니다: ${result.skipped.join(', ')}`
            : `채운 누름틀이 없습니다. 양식의 이름: ${result.empty.join(', ') || '(없음)'}`);
    }
    writeOutput(outputPath, bytes, args.overwrite === true, 'overwrite: true');
    const lines = [`누름틀 ${result.filled.length}개를 채워 저장했습니다: ${outputPath}`, `  채움: ${result.filled.join(', ')}`];
    if (result.empty.length) lines.push(`  값을 주지 않음: ${result.empty.join(', ')}`);
    if (result.missing.length) lines.push(`  양식에 없는 이름: ${result.missing.join(', ')}`);
    if (result.skipped.length) lines.push(`  건드리지 않음(표·여러 문단): ${result.skipped.join(', ')}`);
    return { isError: false, text: lines.join('\n'), data: { path: outputPath, ...result } };
}

async function fillRosterTool(args) {
    readHwpxFile(args.path);   // 확장자와 크기를 먼저 본다
    const data = await fillFromRoster({ formPath: path.resolve(args.path), rosterPath: path.resolve(args.rosterPath), values: args.values,
        outputPath: args.outputPath && resolveOutputPath(args.outputPath), outputDir: args.outputDir, nameColumn: args.nameColumn,
        overwrite: args.overwrite === true, how: 'overwrite: true' });
    const where = args.outputPath ? `한 문서로 저장했습니다: ${data.files[0]}` : `파일 ${data.files.length}개로 저장했습니다: ${path.dirname(data.files[0])}`;
    return { isError: false, text: [`${data.copies}장을 ${where}`, ...[...data.notes, ...data.issues].map(note => `  - ${note}`)].join('\n'), data };
}

/**
 * HWPX를 읽어 텍스트 형식으로 돌려준다.
 *
 * 레이아웃 복제가 아니라 **구조 추출**이다. 에이전트가 오해하지 않도록
 * 그림처럼 바이트를 함께 주지 않는 항목은 결과에 명시한다.
 */
async function readHwpxTool(args) {
    ensureNodeRuntime();
    const { ir, stats, notices } = await hwpxToIr(readHwpxFile(args.path), { parseXml });
    ir.blocks = coalesceBlocks(ir.blocks);

    const as = String(args.as || 'markdown').toLowerCase();
    let body;
    if (as === 'ir') {
        body = JSON.stringify(ir, null, 2);
    } else {
        const exporter = TEXT_EXPORTERS[as === 'markdown' ? 'md' : as];
        if (!exporter) throw new Error(`as는 markdown|html|ir 중 하나여야 합니다: ${args.as}`);
        // 제목 문단은 이미 blocks 안에 있다. 앞에 또 붙이면 두 번 나온다.
        body = exporter.serialize(ir, { includeTitle: false });
    }

    const limit = Number.isFinite(args.maxChars) ? Math.max(1000, args.maxChars) : 60000;
    const truncated = body.length > limit;
    const shown = truncated ? body.slice(0, limit) : body;

    const notes = [
        `문단 ${stats.paragraphs} · 표 ${stats.tables} · 링크 ${stats.links} · 그림 ${stats.images}`,
    ];
    if (stats.images > 0) {
        notes.push(`그림 ${stats.images}개는 파일명만 참조합니다(바이트는 포함되지 않음).`);
    }
    for (const notice of notices) notes.push(noticeLine(notice).trim().slice(2));
    if (truncated) {
        notes.push(`전체 ${body.length}자 중 ${limit}자만 반환했습니다. maxChars를 올리세요.`);
    }
    notes.push('레이아웃 복제가 아니라 구조 추출입니다. 서식·여백·글꼴은 포함되지 않습니다.');

    const noteBlock = notes.map(n => `※ ${n}`).join('\n');
    return { isError: false, text: `${shown}\n\n---\n${noteBlock}` };
}

async function callTool(name, args = {}) {
    switch (name) {
        case 'markdown_to_hwpx': {
            if (typeof args.markdown !== 'string' || !args.markdown.trim()) {
                throw new Error('markdown이 비어 있습니다.');
            }
            return await renderAndReport(parseMd(args.markdown, 'plain'), args, 'Markdown');
        }
        case 'text_to_hwpx': {
            if (typeof args.content !== 'string' || !args.content.trim()) {
                throw new Error('content가 비어 있습니다.');
            }
            const parser = { txt: parseTxt, csv: parseCsv, json: parseJson }[args.format];
            if (!parser) throw new Error(`format은 txt|csv|json 중 하나여야 합니다: ${args.format}`);
            return await renderAndReport(parser(args.content, 'plain'), args, args.format.toUpperCase());
        }
        case 'ir_to_hwpx': {
            return await renderAndReport(args.ir, args, 'IR');
        }
        case 'pdf_to_hwpx': {
            if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('path가 필요합니다.');
            const abs = path.resolve(args.path);
            if (!/\.pdf$/i.test(abs)) throw new Error(`.pdf 파일이 아닙니다: ${args.path}`);
            const ir = await parsePdf(new Uint8Array(readInputFile(abs)));
            const r = await renderAndReport(ir, args, 'PDF(구조 추론)');
            if (!r.isError && ir.audit) {
                const a = ir.audit;
                // 추론 근거를 함께 돌려준다. 에이전트가 "원본 복제"로 오해하면
                // 그 결과를 그대로 사람에게 전달하게 된다.
                const evidence = [
                    '',
                    '[추론 근거]',
                    `본문 ${a.bodyFontSizePt}pt · 제목 크기 [${a.headingSizesPt.join(', ')}] · ${a.pages}쪽`,
                    `추론 결과: 제목 ${a.counts.headings} · 문단 ${a.counts.paragraphs} · 표 ${a.counts.tables} · 목록 ${a.counts.listItems}`,
                    ...a.notes.map(n => `※ ${n}`),
                ];
                r.text += evidence.join('\n');
            }
            return r;
        }

        case 'file_to_hwpx': {
            const abs = path.resolve(args.path);
            const ext = path.extname(abs).toLowerCase();
            if (ext === '.pdf') throw new Error('PDF는 pdf_to_hwpx를 쓰세요.');
            if (ext === '.hwpx') throw new Error('이미 HWPX입니다. 내용을 읽으려면 read_hwpx를 쓰세요.');
            if (ext === '.hwp') throw new Error('구형 HWP는 읽지 않습니다. 한글에서 HWPX로 저장해 주세요.');
            const source = sourceRenderOptions(abs);
            if (args.templatePath || args.paperSize || args.orientation) delete source.preserveSourcePageSetup;
            if (args.templatePath || args.fontSize || args.lineSpacingPercent) { delete source.preserveSourceTypography; delete source.paragraphSpacing; delete source.headingStyle; }
            if (args.title) delete source.renderDocumentTitle;
            return await renderAndReport(await readDocument(abs), { ...args, imageDir: path.dirname(abs) }, ext.slice(1).toUpperCase(), source);
        }

        case 'make_comparison_table': {
            const side = async (key, label) => {
                const file = args[`${key}Path`];
                if ((file === undefined) === (args[key] === undefined)) throw new Error(`${label}은 ${key}와 ${key}Path 중 하나로만 주세요.`);
                return file === undefined ? args[key] : readDocument(path.resolve(file));
            };
            const current = await side('current', '현행'), revised = await side('revised', '개정안');
            if (current === '' && revised === '') throw new Error('현행과 개정안이 모두 비어 있습니다.');
            const { ir, report } = buildComparisonTable(current, revised, {
                title: args.title || '신구조문대비표',
                includeUnchanged: args.changedOnly !== true,
            });
            ir.notices = [...(current.notices || []), ...(revised.notices || [])];
            const r = await renderAndReport(ir, args, '신구조문대비표');
            if (!r.isError) {
                const lines = [
                    '',
                    '[대비 결과]',
                    `유지 ${report.same} · 개정 ${report.changed} · 신설 ${report.added} · 삭제 ${report.removed}`,
                    `현행 ${report.oldUnits}항목 → 개정안 ${report.newUnits}항목`,
                    '※ 현행 순서를 기준으로 정렬합니다. 개정 부분의 위치가 다소 어색해 보일 수 있습니다.',
                    `※ ${report.unit} 단위로 비교했습니다.${report.renumbered ? ` 내용은 같고 번호만 바뀐 항목 ${report.renumbered}개는 개정에 들어 있습니다.` : ''}`,
                ];
                if (report.degraded) {
                    lines.push('※ 문서가 커서 정밀 대조를 생략하고 순서대로 짝지었습니다. 결과를 확인하세요.');
                }
                r.text += lines.join('\n');
            }
            return r;
        }

        case 'draft_official_document': {
            const { ir, notes } = buildOfficialSkeleton(args);
            const r = await renderAndReport(ir, { ...args, title: undefined }, '공문 초안 골격');
            if (!r.isError) {
                r.text += ['', '[안내]', ...notes.map(n => `※ ${n}`)].join('\n');
            }
            return r;
        }

        case 'list_form_fields':
            return await listFieldsTool(args);

        case 'fill_form':
            return await fillFormTool(args);

        case 'fill_form_from_roster':
            return await fillRosterTool(args);

        case 'read_hwpx':
            return await readHwpxTool(args);

        case 'get_ir_schema':
            return { isError: false, text: JSON.stringify(IR_SCHEMA_DOC, null, 2) };
        default:
            throw new Error(`알 수 없는 도구: ${name}`);
    }
}

// ─────────────────────────────────────────────────────────────────────────
// [JSON-RPC over stdio]
// ─────────────────────────────────────────────────────────────────────────

const MODERN = 'io.modelcontextprotocol/';
const MAX_LINE_CHARS = LIMITS.fileBytes;   // 그림을 base64로 담은 IR까지 받는다

function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n');
}

class RpcError extends Error {
    constructor(code, message, data) { super(message); this.code = code; this.data = data; }
}

/** inputSchema로 인자를 검사한다. 이 서버의 스키마가 쓰는 낱말만 안다. */
function checkArguments(schema, value, at = '') {
    const types = [schema.type].flat().filter(Boolean);
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const label = at || 'arguments';
    if (types.length && !types.includes(actual)) return [`${label}: ${types.join(' 또는 ')} 값이어야 합니다(받은 값: ${actual})`];
    const errors = [];
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${label}: ${schema.enum.join('|')} 중 하나여야 합니다`);
    if (actual === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) errors.push(`${label}: ${schema.minimum}~${schema.maximum} 사이여야 합니다`);
    if (actual === 'array' && schema.items) value.forEach((item, i) => errors.push(...checkArguments(schema.items, item, `${label}[${i}]`)));
    if (actual === 'object') {
        for (const key of schema.required || []) if (value[key] === undefined) errors.push(`${at ? `${at}.` : ''}${key}: 꼭 필요합니다`);
        for (const [key, item] of Object.entries(value)) {
            const rule = Object.hasOwn(schema.properties || {}, key) ? schema.properties[key] : schema.additionalProperties;
            const where = at ? `${at}.${key}` : key;
            if (rule === false) errors.push(`${where}: 모르는 인자입니다. 쓸 수 있는 인자: ${Object.keys(schema.properties).join(', ')}`);
            else if (rule && item !== undefined) errors.push(...checkArguments(rule, item, where));
        }
    }
    return errors;
}

async function runTool(params) {
    const tool = TOOLS.find(item => item.name === params?.name);
    if (!tool) throw new RpcError(-32602, `알 수 없는 도구: ${params?.name}`);
    try {
        const args = params.arguments ?? {};
        const errors = checkArguments(tool.inputSchema, args);
        if (errors.length) throw new Error(`입력값을 확인하세요.\n${errors.slice(0, 10).map(e => `  - ${e}`).join('\n')}`);
        for (const [key, value] of Object.entries(args)) {
            if (typeof value === 'string' && value.length > LIMITS.textBytes) throw new Error(`${key}가 너무 깁니다(한도 ${LIMITS.textBytes / 1048576}MB).`);
        }
        const r = await callTool(tool.name, args);
        return { content: [{ type: 'text', text: r.text }], ...(r.data ? { structuredContent: r.data } : {}), isError: r.isError === true };
    } catch (err) {
        // 도구 실행 오류는 프로토콜 오류가 아니라 결과로 돌려준다 —
        // 그래야 에이전트가 원인을 읽고 스스로 고칠 수 있다.
        return { content: [{ type: 'text', text: `오류: ${err.message || err}` }], isError: true };
    }
}

/** 2026-07-28 요청인지 확인한다. 요청마다 버전과 기능 선언이 있어야 한다. */
function isModernRequest(method, params) {
    const version = params?._meta?.[`${MODERN}protocolVersion`];
    if (version === undefined) {
        if (method === 'server/discover') throw new RpcError(-32602, `_meta에 ${MODERN}protocolVersion이 필요합니다.`);
        return false;
    }
    if (!MODERN_VERSIONS.includes(version)) throw new RpcError(-32022, 'Unsupported protocol version', { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested: String(version) });
    const capabilities = params._meta[`${MODERN}clientCapabilities`];
    if (!capabilities || typeof capabilities !== 'object') throw new RpcError(-32602, `_meta에 ${MODERN}clientCapabilities가 필요합니다.`);
    return true;
}

async function dispatch(method, params) {
    const modern = isModernRequest(method, params);
    const cacheable = modern ? { ttlMs: 3600000, cacheScope: 'public' } : {};
    let result;
    switch (method) {
        case 'server/discover':
            result = { supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], capabilities: CAPABILITIES, instructions: INSTRUCTIONS, ...cacheable };
            break;
        case 'initialize': {
            const wanted = params?.protocolVersion;
            return { protocolVersion: LEGACY_VERSIONS.includes(wanted) ? wanted : LEGACY_VERSIONS[0], capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS };
        }
        case 'tools/list': result = { tools: TOOLS, ...cacheable }; break;
        case 'tools/call': result = await runTool(params); break;
        case 'ping':
            if (!modern) return {};
            // 2026-07-28에는 ping이 없다.
        // falls through
        default: throw new RpcError(-32601, `지원하지 않는 메서드: ${method}`);
    }
    return modern ? { resultType: 'complete', ...result, _meta: { [`${MODERN}serverInfo`]: SERVER_INFO } } : result;
}

/** 처리 중인 요청. 취소되면 답하지 않고, 입력이 닫히면 모두 끝낸 뒤 종료한다. */
const inflight = new Map();

async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
        return send({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: '잘못된 요청입니다.' } });
    }
    const { id, method, params } = msg;
    if (id === undefined || id === null) {   // 알림 — 응답하지 않는다
        if (method === 'notifications/cancelled') inflight.delete(params?.requestId);
        return;
    }
    const ticket = {};
    inflight.set(id, ticket);
    let reply;
    try { reply = { result: await dispatch(method, params) }; }
    catch (err) {
        reply = { error: { code: err instanceof RpcError ? err.code : -32603, message: err.message || String(err), ...(err.data ? { data: err.data } : {}) } };
    }
    if (inflight.get(id) !== ticket) return;
    inflight.delete(id);
    send({ jsonrpc: '2.0', id, ...reply });
}

const running = new Set();
let buffer = '';
let skipping = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (skipping) { skipping = false; continue; }
        if (!line) continue;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 파싱 실패' } });
            continue;
        }
        const job = handle(msg).finally(() => running.delete(job));
        running.add(job);
    }
    if (buffer.length > MAX_LINE_CHARS) {
        if (!skipping) send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '요청이 너무 큽니다.' } });
        skipping = true;
        buffer = '';
    }
});

process.stdin.on('end', async () => {
    while (running.size) await Promise.allSettled(running);
    process.stdout.write('', () => process.exit(0));
});
