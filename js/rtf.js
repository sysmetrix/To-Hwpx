/* ===================================================================
 * [rtf.js]  서식 있는 텍스트(RTF) → DOCX 꾸러미
 * ===================================================================
 * RTF와 DOCX는 같은 워드 문서 모형을 다른 글자로 적은 것이다. 그래서 RTF를 IR로 바로 옮기지 않고
 * DOCX의 XML로 바꿔 적은 뒤 기존 DOCX 해석기에 넘긴다. 목록 번호·병합 표·구역·머리글·각주·수식의
 * 규칙을 두 번 만들지 않기 위해서다.
 *
 * 읽는 법: 제어 낱말(\b, \par)과 묶음({ })이 전부다. 묶음이 끝나면 서식이 묶음 앞의 값으로 돌아간다.
 * RTF의 글자는 필요한 서식을 스스로 모두 적으므로, 스타일은 이름만 옮기고 서식은 글자에 적는다.
 * ===================================================================*/

import { CJK } from './para-shape.js';

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"'
    + ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"'
    + ' xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';
const MAX_DEPTH = 1000;

// ── 글자 코드 ───────────────────────────────────────────────────────

/** 글꼴의 문자 집합(\fcharset) → 코드 페이지. 0과 1은 문서의 기본값을 함께 본다. */
const CHARSETS = { 77: 10000, 128: 932, 129: 949, 130: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250 };
const ENCODINGS = { 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 1361: 'euc-kr', 950: 'big5', 874: 'windows-874', 10000: 'macintosh', 65001: 'utf-8', 866: 'ibm866' };
const DOUBLE_BYTE = new Set([932, 936, 949, 950, 1361]);
const decoders = new Map();

function decodeBytes(bytes, page) {
    const label = ENCODINGS[page] || (page >= 1250 && page <= 1258 ? `windows-${page}` : 'windows-1252');
    if (!decoders.has(label)) decoders.set(label, new TextDecoder(label));
    return decoders.get(label).decode(Uint8Array.from(bytes));
}

/** 기호 글꼴의 글자는 번호만 있고 뜻이 없다. 문서에서 흔히 쓰는 것만 보통 글자로 바꾼다. */
const WINGDINGS = { 0x4a: '☺', 0x6c: '●', 0x6d: '❍', 0x6e: '■', 0x6f: '□', 0x71: '❑', 0x72: '❒', 0x74: '◆', 0x75: '◆', 0x76: '❖', 0x77: '◆', 0x9f: '•', 0xa7: '▪', 0xa8: '◻', 0xd8: '➢', 0xe0: '→', 0xe8: '➔', 0xf0: '⇨', 0xfb: '✗', 0xfc: '✓', 0xfd: '☒', 0xfe: '☑' };
const SYMBOL = {
    ...Object.fromEntries([...'αβχδεφγηιϕκλμνοπθρστυϖωξψζ'].map((ch, i) => [0x61 + i, ch])),
    ...Object.fromEntries([...'ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ'].map((ch, i) => [0x41 + i, ch])),
    0xa3: '≤', 0xa5: '∞', 0xab: '↔', 0xac: '←', 0xad: '↑', 0xae: '→', 0xaf: '↓', 0xb0: '°', 0xb1: '±', 0xb3: '≥', 0xb4: '×', 0xb7: '•', 0xb8: '÷', 0xb9: '≠', 0xba: '≡', 0xbb: '≈', 0xbc: '…',
    0xc5: '⊕', 0xc6: '∅', 0xc7: '∩', 0xc8: '∪', 0xce: '∈', 0xd0: '∠', 0xd1: '∇', 0xd5: '∏', 0xd6: '√', 0xdb: '⇔', 0xdc: '⇐', 0xde: '⇒', 0xe5: '∑', 0xf2: '∫',
};
function symbolText(code, fontName) {
    const at = code & 0xff;
    if (/wingdings/i.test(fontName)) return WINGDINGS[at] || '';
    return SYMBOL[at] || (at >= 0x20 && at < 0x7f ? String.fromCharCode(at) : '');
}

/** 스타일 번호 → 이름표. 해석기는 이름표의 숫자를 제목 수준으로 읽으므로 글자로 적는다. */
const styleId = number => `s${String(number).replace(/\d/g, digit => 'abcdefghij'[digit])}`;
/** 문서가 번호를 글자로도 적어 둔 것(\listtext, \pntext). 목록으로 옮기지 못할 때만 쓴다. */
const MARKER = '<!--marker-->';
/** 옛 방식 글머리표(\pn)에 붙이는 목록 번호의 시작 */
const OLD_BULLETS = 90000;

const clean = text => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])/g, '').replace(/(^|[^\ud800-\udbff])[\udc00-\udfff]/g, '$1');
const esc = text => clean(String(text)).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── 제어 낱말 표 ────────────────────────────────────────────────────

const SPECIAL_TEXT = { bullet: '•', endash: '–', emdash: '—', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', emspace: '\u2003', enspace: '\u2002', qmspace: '\u2005' };
/** 내용이 아닌 묶음. \* 로 시작하는 모르는 묶음은 따로 적지 않아도 버린다. */
const SKIPPED = new Set(('filetbl revtbl rsidtbl generator nonshppict shprslt objdata objclass objname xe tc tcn rxe bkmkstart bkmkend atrfstart atrfend atndate atnref atnid atntime atnicn atnparent '
    + 'template themedata colorschememapping latentstyles datastore mmathPr mmathPict pnseclvl pntxta pntxtb ftnsep ftnsepc ftncn aftnsep aftnsepc aftncn datafield formfield blipuid falt panose fontemb '
    + 'fontfile nonesttables wgrffmtfilter xmlnstbl fchars lchars background mvfmf mvfml mvtof mvtol private1 passwordhash userprops keywords comment doccomm author operator company manager category hlinkbase subject '
    + 'creatim revtim printim buptim svb hl ebcstart ebcend').split(' '));
/** \* 뒤에 와도 읽어야 하는 묶음 */
const KNOWN_STARRED = new Set('shppict shpinst fldinst listtable listoverridetable cs ts nesttableprops annotation atnauthor ud moMath moMathPara picprop pn do'.split(' '));
const NUMBER_FORMATS = { 0: 'decimal', 1: 'upperRoman', 2: 'lowerRoman', 3: 'upperLetter', 4: 'lowerLetter', 5: 'ordinal', 10: 'ideographDigital', 11: 'japaneseCounting', 14: 'decimalFullWidth', 18: 'decimalEnclosedCircle', 22: 'decimalZero', 23: 'bullet',
    24: 'ganada', 25: 'chosung', 26: 'decimalEnclosedFullstop', 27: 'decimalEnclosedParen', 28: 'decimalEnclosedCircleChinese', 41: 'koreanDigital', 42: 'koreanCounting', 43: 'koreanLegal', 44: 'koreanDigital2', 255: 'none' };
const SECTION_NUMBERS = { pgwsxn: 'w', pghsxn: 'h', marglsxn: 'left', margrsxn: 'right', margtsxn: 'top', margbsxn: 'bottom', headery: 'header', footery: 'footer', cols: 'cols', colsx: 'gap', pgnstarts: 'start' };
const PAPER_NUMBERS = { paperw: 'w', paperh: 'h', margl: 'left', margr: 'right', margt: 'top', margb: 'bottom' };
const SECTION_TYPES = { sbknone: 'continuous', sbkcol: 'nextColumn', sbkpage: '', sbkeven: 'evenPage', sbkodd: 'oddPage' };
const ALIGNMENTS = { ql: '', qc: 'center', qr: 'right', qj: 'both', qd: 'distribute' };
const AREAS = { header: ['header', 'default'], headerr: ['header', 'default'], headerl: ['header', 'even'], headerf: ['header', 'first'], footer: ['footer', 'default'], footerr: ['footer', 'default'], footerl: ['footer', 'even'], footerf: ['footer', 'first'] };
const PLAIN = Object.freeze({ size: 24 });

// ── 본문 하나(본문·머리글·각주·글상자)를 쌓는 곳 ────────────────────

class Story {
    constructor(part) {
        this.part = part;           // 그림 관계를 적을 파일
        this.blocks = [];
        this.levels = [];           // 열려 있는 표. 0번이 바깥 표다
        this.runs = [];
        this.faces = {};            // 지금 문단의 글꼴 {latin, korean}
        this.text = '';
        this.format = '';
        this.lastParagraph = -1;    // blocks에서 마지막 문단의 자리(구역 설정을 붙인다)
    }

    write(text, format) {
        if (!text) return;
        if (format !== this.format) this.flush();
        this.format = format;
        this.text += text;
    }

    flush() {
        if (!this.text) return;
        const body = this.text.split(/([\t\n])/).map(part => (part === '\t' ? '<w:tab/>' : part === '\n' ? '<w:br/>' : part && `<w:t xml:space="preserve">${esc(part)}</w:t>`)).join('');
        this.runs.push(`<w:r>${this.format && `<w:rPr>${this.format}</w:rPr>`}${body}</w:r>`);
        this.text = '';
    }

    raw(xml) { this.flush(); this.runs.push(xml); }

    get empty() { return !this.runs.length && !this.text; }

    paragraph(props, depth, sectPr = '') {
        this.flush();
        this.close(depth);
        const target = depth ? this.level(depth).content : this.blocks;
        // 워드패드처럼 옛 방식으로 적은 글머리표도 목록으로 옮긴다. 번호는 글자 그대로 두어야 값이 달라지지 않는다.
        const bullet = !props.includes('<w:numPr>') && this.runs.map(run => /^<!--marker--><!--(\d+)-->/.exec(run)?.[1]).find(Boolean);
        const all = (bullet ? props.replace(/^((?:<w:pStyle[^>]*>|<w:pageBreakBefore\/>|<w:framePr[^>]*>)*)/, `$1<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${bullet}"/></w:numPr>`) : props) + sectPr;
        const listed = all.includes('<w:numPr>');
        this.runs = this.runs.filter(run => !(listed && run.startsWith(MARKER))).map(run => run.replace(MARKER, ''));
        target.push(`<w:p>${all && `<w:pPr>${all}</w:pPr>`}${this.runs.join('')}</w:p>`);
        if (!depth) this.lastParagraph = target.length - 1;
        this.runs = [];
        this.faces = {};
    }

    level(depth) {
        while (this.levels.length < depth) this.levels.push({ rows: [], cells: [], content: [] });
        return this.levels[depth - 1];
    }

    /** depth보다 안쪽에 있는 표를 끝내 바깥 칸이나 본문에 넣는다. */
    close(depth) {
        while (this.levels.length > depth) {
            const done = this.levels.pop();
            if (done.cells.length || done.content.length) this.endRow(done, null);
            if (!done.rows.length) continue;
            const target = this.levels.length ? this.levels.at(-1).content : this.blocks;
            target.push(tableXml(done.rows));
        }
    }

    endCell(depth) {
        this.close(depth);
        const level = this.level(depth);
        level.cells.push(level.content);
        level.content = [];
    }

    endRow(level, row) {
        if (level.content.length) { level.cells.push(level.content); level.content = []; }
        if (level.cells.length) level.rows.push({ cells: level.cells, row: row || { cells: [], left: 0 } });
        level.cells = [];
    }

    finish(props = '') {
        if (!this.empty) this.paragraph(props, 0);
        this.close(0);
        return this.blocks.join('');
    }
}

// 여백을 적지 않은 표에 워드가 쓰는 칸 여백
const TABLE_STYLE = '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:tblPr><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>';
const padsXml = pads => ['top', 'left', 'bottom', 'right'].filter(side => side in pads).map(side => `<w:${side} w:w="${pads[side]}" w:type="dxa"/>`).join('');
const RTF_LINES = {
    brdrs: 'single', brdrth: 'thick', brdrdb: 'double', brdrdot: 'dotted', brdrdash: 'dashed', brdrdashsm: 'dashSmallGap', brdrdashd: 'dotDash', brdrdashdd: 'dotDotDash', brdrdashdotstr: 'dashDotStroked',
    brdrtriple: 'triple', brdrtnthsg: 'thinThickSmallGap', brdrthtnsg: 'thickThinSmallGap', brdrtnthtnsg: 'thinThickThinSmallGap', brdrtnthmg: 'thinThickMediumGap', brdrthtnmg: 'thickThinMediumGap', brdrtnthtnmg: 'thinThickThinMediumGap',
    brdrtnthlg: 'thinThickLargeGap', brdrthtnlg: 'thickThinLargeGap', brdrtnthtnlg: 'thinThickThinLargeGap', brdrwavy: 'wave', brdrwavydb: 'doubleWave', brdrhair: 'single', brdrsh: 'single', brdremboss: 'single', brdrengrave: 'single', brdroutset: 'single', brdrinset: 'single',
};
/** 칸 테두리. RTF는 칸마다 네 변을 모두 적으므로 적지 않은 변은 선이 없다. */
const bordersXml = (borders = {}) => (Object.values(borders).some(line => line.kind)
    ? `<w:tcBorders>${['top', 'left', 'bottom', 'right'].filter(side => borders[side]?.kind).map((side) => {
        const { kind, width = 10, color } = borders[side];
        return `<w:${side} w:val="${kind}" w:sz="${Math.max(2, Math.round(width / 20 * 8))}" w:space="0" w:color="${color || 'auto'}"/>`;
    }).join('')}</w:tcBorders>` : '');
function rowProps(row) {
    const xml = `${row.keep ? '<w:cantSplit/>' : ''}${row.height ? `<w:trHeight w:val="${Math.abs(row.height)}" w:hRule="${row.height < 0 ? 'exact' : 'atLeast'}"/>` : ''}${row.header ? '<w:tblHeader/>' : ''}`;
    return xml && `<w:trPr>${xml}</w:trPr>`;
}

/** 행마다 따로 적힌 칸 경계(\cellx)를 하나의 격자로 맞춘다. */
function tableXml(rows) {
    const edges = [];
    const edge = x => {
        const near = edges.find(value => Math.abs(value - x) <= 20);
        if (near === undefined) edges.push(x);
        return near ?? x;
    };
    for (const { cells, row } of rows) {
        row.at = [edge(row.left || 0)];
        // 칸 정의가 모자라면 앞 칸과 같은 너비로 잇는다.
        for (let i = 0; i < Math.max(cells.length, row.cells.length); i++) {
            const last = row.at.at(-1);
            const width = i ? last - row.at.at(-2) : 1440;
            row.at.push(edge(Math.max(row.cells[i]?.x ?? last + width, last + 30)));
        }
    }
    edges.sort((a, b) => a - b);
    const index = x => edges.indexOf(x);
    const body = rows.map(({ cells, row }) => {
        const before = index(row.at[0]);
        const list = [];
        cells.forEach((content, i) => {
            const def = row.cells[i] || {};
            const [from, to] = [row.at[i], row.at[i + 1]];
            // 가로로 합친 칸은 첫 칸이 자리를 모두 차지한다.
            if (def.hMerged && list.length) { list.at(-1).to = to; list.at(-1).content.push(...content.filter(xml => /<w:(?:t|drawing|tbl)[ >]/.test(xml))); return; }
            list.push({ def, from, to, content: [...content] });
        });
        const xml = list.map(({ def, from, to, content }) => {
            const span = index(to) - index(from);
            const props = `<w:tcW w:w="${to - from}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}${def.vMerge ? `<w:vMerge${def.vMerge === 'restart' ? ' w:val="restart"' : ''}/>` : ''}`
                + bordersXml(def.borders)
                + `${def.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${def.fill}"/>` : ''}${def.pads ? `<w:tcMar>${padsXml(def.pads)}</w:tcMar>` : ''}${def.vAlign ? `<w:vAlign w:val="${def.vAlign}"/>` : ''}`;
            const inner = content.length ? content.join('') + (content.at(-1).startsWith('<w:tbl>') ? '<w:p/>' : '') : '<w:p/>';
            return `<w:tc><w:tcPr>${props}</w:tcPr>${inner}</w:tc>`;
        }).join('');
        const pad = before ? `<w:tc><w:tcPr><w:tcW w:w="${row.at[0] - edges[0]}" w:type="dxa"/>${before > 1 ? `<w:gridSpan w:val="${before}"/>` : ''}</w:tcPr><w:p/></w:tc>` : '';
        return `<w:tr>${rowProps(row)}${pad}${xml}</w:tr>`;
    }).join('');
    const align = rows[0].row.align;
    return `<w:tbl><w:tblPr><w:tblW w:w="${edges.at(-1) - edges[0]}" w:type="dxa"/>${align ? `<w:jc w:val="${align}"/>` : ''}${Object.keys(rows[0].row.pads || {}).length ? `<w:tblCellMar>${padsXml(rows[0].row.pads)}</w:tblCellMar>` : ''}</w:tblPr>`
        + `<w:tblGrid>${edges.slice(1).map((x, i) => `<w:gridCol w:w="${x - edges[i]}"/>`).join('')}</w:tblGrid>${body}</w:tbl>`;
}

// ── 읽기 ────────────────────────────────────────────────────────────

class Reader {
    constructor(bytes) {
        this.bytes = bytes;
        this.at = 0;
        this.page = 1252;
        this.fonts = new Map();
        this.colors = [];
        this.styles = [];
        this.lists = [];
        this.overrides = [];
        this.paper = { w: 12240, h: 15840, left: 1800, right: 1800, top: 1440, bottom: 1440 };
        this.section = this.newSection();
        this.notes = { footnote: [], endnote: [] };
        this.comments = [];
        this.author = '';
        this.media = [];
        this.parts = [];            // 머리글·바닥글 파일
        this.oldBullets = [];
        this.row = null;            // 바깥 표의 행 정의
        this.nestedRow = null;
        this.seen = { hidden: 0, pictures: 0 };
        this.tail = '';             // 문단 끝(\par) 없이 끝난 마지막 문단의 서식
        this.body = new Story({ name: 'document', rels: [] });
        this.pending = [];          // 아직 글자로 바꾸지 않은 바이트
        this.lead = false;
        this.skip = 0;              // \u 뒤에 건너뛸 대체 글자 수
        this.stack = [];
        this.state = { mode: 'story', story: this.body, chr: PLAIN, par: {}, uc: 1, font: null, sink: null, end: null, starred: false, fresh: false };
    }

    newSection() { return { props: {}, refs: [] }; }

    // ── 글자 ──

    fontPage() {
        const font = this.fonts.get(this.state.font ?? this.defaultFont);
        return font?.page || (font?.charset > 1 ? CHARSETS[font.charset] : 0) || (font?.charset === 0 ? 0 : this.page);
    }

    readsSymbols() { return this.state.mode === 'story' || !!this.state.sink?.symbols; }

    byte(value) {
        if (this.skip) { this.skip--; return; }
        this.pending.push(value);
        const page = this.fontPage() || this.page;
        this.lead = !this.lead && DOUBLE_BYTE.has(page) && value > 0x80;
    }

    flushBytes() {
        if (!this.pending.length) return;
        const bytes = this.pending;
        this.pending = [];
        this.lead = false;
        const font = this.fonts.get(this.state.font ?? this.defaultFont);
        if (font?.charset === 2 && this.readsSymbols()) { this.text(bytes.map(code => symbolText(code, font.name)).join('')); return; }
        let page = this.fontPage();
        if (!page) {
            // 서양 글꼴로 적힌 바이트라도 한국어 문서에서는 한글인 경우가 많다. 문서의 코드로 온전히 풀리면 그쪽을 쓴다.
            const guess = DOUBLE_BYTE.has(this.page) ? decodeBytes(bytes, this.page) : '\ufffd';
            if (!guess.includes('\ufffd')) { this.text(guess); return; }
            page = 1252;
        }
        this.text(decodeBytes(bytes, page));
    }

    text(value) {
        const { mode, sink, story, chr } = this.state;
        this.state.fresh = false;
        if (mode === 'sink') { sink.text += value; return; }
        if (mode === 'fonts') { if (this.state.entry) this.state.entry.name += value; return; }
        if (mode === 'colors') { for (const ch of value) if (ch === ';') this.endColor(); return; }
        if (mode === 'math') { this.mathText(value); return; }
        if (mode !== 'story' || !value) return;
        if (chr.deleted) return;
        if (chr.hidden) { if (value.trim()) this.seen.hidden++; return; }
        // 줄 높이는 글꼴이 정한다. 문단에서 처음 나온 한글과 영문의 글꼴을 적어 둔다.
        const kind = CJK.test(value) ? 'korean' : value.trim() ? 'latin' : '';
        if (kind && !story.faces[kind]) story.faces[kind] = this.fonts.get(this.state.font ?? this.defaultFont)?.name.replace(/;.*$/, '').trim() || '';
        story.write(value, this.format());
    }

    format() {
        const { chr, par } = this.state;
        // 제목의 글자 크기는 본문과 같아도 적어야 제목 기본 크기로 커지지 않는다.
        const size = chr.size !== this.normalSize || par.outline < 9 ? chr.size : 0;
        if (chr.xml !== undefined && chr.written === size) return chr.xml;
        const color = this.colors[chr.color];
        const fill = this.colors[chr.fill];
        const xml = `${chr.bold ? '<w:b/>' : ''}${chr.italic ? '<w:i/>' : ''}${chr.strike ? '<w:strike/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}`
            + `${size ? `<w:sz w:val="${size}"/>` : ''}`
            + `${chr.underline ? '<w:u w:val="single"/>' : ''}${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''}${chr.script ? `<w:vertAlign w:val="${chr.script}"/>` : ''}`;
        this.state.chr = Object.freeze({ ...chr, xml, written: size });
        return xml;
    }

    setChr(change) { this.flushBytes(); this.state.chr = { ...this.state.chr, ...change, xml: undefined }; }

    // ── 묶음 ──

    open() {
        this.flushBytes();
        this.skip = 0;
        if (this.stack.length >= MAX_DEPTH) throw new Error('RTF 파싱 오류: 묶음이 너무 깊습니다. 파일이 손상되었을 수 있습니다.');
        this.stack.push(this.state);
        const wait = this.state.mode === 'choose';   // \upr 다음의 첫 묶음은 옛 프로그램용 사본이다
        this.state = { ...this.state, end: null, starred: false, fresh: true, ...(wait ? { mode: 'skip', choosing: true } : {}) };
    }

    close() {
        this.flushBytes();
        this.skip = 0;
        const done = this.state;
        done.end?.(done);
        if (this.stack.length === 1) this.tail = this.paragraphXml(done.par);
        if (this.stack.length) this.state = this.stack.pop();
    }

    /** 이 묶음의 글자를 모아 끝날 때 넘긴다. */
    collect(done) {
        const sink = { text: '' };
        this.state.mode = 'sink';
        this.state.sink = sink;
        this.state.end = () => done(sink.text);
    }

    /** 이 묶음을 따로 쌓는 글(머리글·각주·글상자)로 읽는다. */
    branch(part, done) {
        const story = new Story(part);
        Object.assign(this.state, { mode: 'story', story, shape: null, inShape: false, field: null, chr: { size: this.normalSize || 24 }, par: {} });
        this.state.end = state => done(story.finish(this.paragraphXml(state.par, story)), story);
    }

    run() {
        const { bytes } = this;
        const size = bytes.length;
        while (this.at < size) {
            const code = bytes[this.at++];
            if (code === 0x7b) this.open();
            else if (code === 0x7d) { this.close(); if (!this.stack.length) break; }
            else if (code === 0x5c) this.control();
            else if (code === 0x0a || code === 0x0d || code === 0) continue;
            else if (this.state.mode === 'pict') {
                let end = this.at;
                while (end < size && bytes[end] !== 0x5c && bytes[end] !== 0x7b && bytes[end] !== 0x7d) end++;
                this.state.sink.hex.push(bytes.subarray(this.at - 1, end));
                this.at = end;
            }
            else if (code >= 0x80 || this.lead) this.byte(code);
            else {
                this.flushBytes();
                if (this.skip) this.skip--;
                else {
                    // 보통 글자는 한꺼번에 읽는다.
                    let end = this.at;
                    while (end < size && bytes[end] >= 0x20 && bytes[end] < 0x80 && bytes[end] !== 0x5c && bytes[end] !== 0x7b && bytes[end] !== 0x7d) end++;
                    let text = '';
                    for (let i = this.at - 1; i < end; i += 8192) text += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + 8192)));
                    this.at = end;
                    this.literal(text);
                }
            }
        }
        while (this.stack.length) this.close();
        this.flushBytes();
    }

    literal(text) {
        const font = this.fonts.get(this.state.font ?? this.defaultFont);
        this.text(font?.charset === 2 && this.readsSymbols() ? [...text].map(ch => symbolText(ch.charCodeAt(0), font.name)).join('') : text);
    }

    control() {
        const { bytes } = this;
        const code = bytes[this.at];
        const isLetter = value => (value >= 0x61 && value <= 0x7a) || (value >= 0x41 && value <= 0x5a);
        if (!isLetter(code)) {
            this.at++;
            const symbol = String.fromCharCode(code ?? 0);
            if (symbol === "'") {
                const value = Number.parseInt(String.fromCharCode(bytes[this.at], bytes[this.at + 1]), 16);
                this.at += 2;
                if (Number.isNaN(value)) return;
                if (value < 0x80 && !this.lead) { this.flushBytes(); if (this.skip) this.skip--; else this.literal(String.fromCharCode(value)); } else this.byte(value);
                return;
            }
            this.flushBytes();
            if (symbol === '*') { this.state.starred = true; return; }
            if (this.skip) { this.skip--; return; }
            if (symbol === '\n' || symbol === '\r') { this.word('par', null); return; }
            const text = { '\\': '\\', '{': '{', '}': '}', '~': '\u00a0', _: '\u2011', '\t': '\t' }[symbol];
            if (text) this.text(text);
            return;
        }
        const start = this.at;
        while (isLetter(bytes[this.at])) this.at++;
        const word = String.fromCharCode(...bytes.subarray(start, Math.min(this.at, start + 64)));
        const digits = this.at;
        if (bytes[this.at] === 0x2d) this.at++;
        while (bytes[this.at] >= 0x30 && bytes[this.at] <= 0x39) this.at++;
        const number = this.at > digits ? Number.parseInt(String.fromCharCode(...bytes.subarray(digits, Math.min(this.at, digits + 12))), 10) : null;
        if (bytes[this.at] === 0x20) this.at++;
        if (word === 'bin') {
            const length = Math.max(0, number || 0);
            if (this.state.mode === 'pict') this.state.sink.binary = bytes.subarray(this.at, this.at + length);
            this.at += length;
            return;
        }
        this.flushBytes();
        if (word === 'u') {
            this.skip = 0;
            const unit = ((number || 0) + 65536) % 65536;
            const font = this.fonts.get(this.state.font ?? this.defaultFont);
            const isSymbol = unit >= 0xf000 && unit <= 0xf0ff;
            this.text(isSymbol && this.readsSymbols() ? symbolText(unit, font?.name || '') || '•' : String.fromCharCode(unit));
            this.skip = this.state.uc;
            return;
        }
        if (this.skip) { this.skip--; return; }
        this.word(word, Number.isNaN(number) ? null : number);
    }

    // ── 제어 낱말 ──

    word(word, number) {
        const state = this.state;
        const { fresh, starred } = state;
        state.fresh = false;
        if (word === 'uc') { state.uc = Math.max(0, number ?? 1); return; }
        if (state.choosing && word === 'ud') { const outer = this.stack.at(-2) || state; Object.assign(state, { mode: outer.mode === 'choose' ? 'story' : outer.mode, choosing: false }); return; }
        if (state.mode === 'skip') return;
        if (state.mode === 'math') { this.mathWord(word, number, fresh || starred); return; }
        if (starred || fresh) {
            state.starred = false;
            if (this.destination(word, number)) return;
            if (starred && !KNOWN_STARRED.has(word)) { state.mode = 'skip'; return; }
        }
        if (state.mode === 'fonts') { this.fontWord(word, number); return; }
        if (state.mode === 'colors') { this.color[{ red: 0, green: 1, blue: 2 }[word]] = number || 0; return; }
        if (state.mode === 'pict') { this.pictureWord(word, number); return; }
        if (state.mode === 'list') { this.listWord(word, number); return; }
        if (state.mode === 'shape') { if (/^shp(?:left|top|right|bottom|bx|by|fblwtxt)/.test(word)) state.shape[word] = number ?? 0; return; }
        if (word in SPECIAL_TEXT) { this.text(SPECIAL_TEXT[word]); return; }
        if (state.mode === 'sink') { if (state.style) this.formatWord(word, number); else if (word === 'tab') this.text(' '); else if (word === 'f') state.font = number || 0; return; }
        if (this.formatWord(word, number)) return;
        this.storyWord(word, number);
    }

    /** 묶음의 첫 낱말이 정하는 쓰임새. 처리했으면 true */
    destination(word, number) {
        const state = this.state;
        if (word in AREAS) {
            if (state.story !== this.body) { state.mode = 'skip'; return true; }
            const [kind, which] = AREAS[word];
            const part = { name: `part${this.parts.length + 1}`, kind, rels: [], xml: '' };
            this.parts.push(part);
            const section = this.section;
            this.branch(part, xml => {
                part.xml = xml || '<w:p/>';
                const id = this.relate(this.body.part, kind, `${part.name}.xml`);
                section.refs = section.refs.filter(ref => ref.kind !== kind || ref.which !== which);
                section.refs.push({ kind, which, id });
            });
            return true;
        }
        switch (word) {
            case 'fonttbl': state.mode = 'fonts'; return true;
            case 'colortbl': state.mode = 'colors'; this.color = []; return true;
            case 'stylesheet': state.mode = 'styles'; return true;
            case 'listtable': case 'listoverridetable': state.mode = 'list'; state.list = null; return true;
            case 'info': state.mode = 'skip'; return true;
            case 'upr': state.mode = 'choose'; return true;
            // 한글은 도형을 shpinst가 아니라 shppict에 적는다.
            case 'shppict': if (state.inShape) this.startShape(); return true;
            case 'pict': this.startPicture(); return true;
            case 'shp': state.inShape = true; return true;
            case 'shpinst': case 'do': this.startShape(); return true;
            case 'sp': if (state.shape) { state.mode = 'shape'; state.property = { name: '' }; } else state.mode = 'skip'; return true;
            case 'sn': if (!state.property) { state.mode = 'skip'; return true; } { const property = state.property; this.collect(text => { property.name = text.trim(); }); } return true;
            case 'sv': {
                if (!state.property) { state.mode = 'skip'; return true; }
                const { property, shape } = state;
                this.collect(text => { shape.sp[property.name] = text; });
                return true;
            }
            case 'shptxt': case 'dptxbxtext': {
                const { shape } = state;
                if (!shape) return false;
                this.branch(state.story.part, xml => { shape.text = xml; });
                return true;
            }
            case 'picprop': if (state.sink?.hex) { const shape = { sp: {} }; state.sink.shape = shape; state.shape = shape; state.mode = 'shape'; } return true;
            case 'field': { if (state.mode !== 'story') { state.field = null; return true; } state.field = { code: null, story: state.story }; state.end = done => this.endField(done.field); return true; }
            case 'fldinst': { const { field } = state; if (!field) { state.mode = 'skip'; return true; } this.collect(text => { field.code = text.trim(); }); return true; }
            case 'fldrslt': if (state.field) this.startResult(state.field); return true;
            case 'footnote': this.startNote(); return true;
            case 'atnauthor': this.collect(text => { this.author = text.trim(); }); return true;
            case 'annotation': {
                const id = this.comments.push('') - 1;
                const { author } = this;
                const host = state.story;
                this.branch({ name: 'comments', rels: [] }, xml => {
                    this.comments[id] = `<w:comment w:id="${id}" w:author="${esc(author)}">${xml || '<w:p/>'}</w:comment>`;
                    host.raw(`<w:r><w:commentReference w:id="${id}"/></w:r>`);
                });
                return true;
            }
            case 'nesttableprops': this.nestedRow = this.newRow(); state.nested = true; return true;
            case 'pntext': case 'listtext': {
                if (state.mode !== 'story') { state.mode = 'skip'; return true; }
                const host = state.story;
                this.collect(raw => {
                    const text = raw.trim();
                    if (!text) return;
                    let id = '';
                    if (/^[^\p{L}\p{N}]$/u.test(text)) {
                        if (!this.oldBullets.includes(text)) this.oldBullets.push(text);
                        id = `<!--${OLD_BULLETS + this.oldBullets.indexOf(text)}-->`;
                    }
                    host.raw(`${MARKER}${id}<w:r><w:t xml:space="preserve">${esc(text)} </w:t></w:r>`);
                });
                state.sink.symbols = true;
                return true;
            }
            case 'object': case 'result': case 'mmath': return true;
            case 'moMathPara': case 'moMath': this.startMath(word); return true;
            case 'pn': state.mode = 'skip'; return true;
            case 'cs': case 'ts': if (state.mode === 'styles') { state.mode = 'skip'; return true; } return false;
            case 's': if (state.mode !== 'styles') return false; this.startStyle(number || 0); return true;
            default:
                if (state.mode === 'styles') { if (word !== 'f') this.startStyle(0); this.formatWord(word, number); return true; }
                if (state.mode === 'fonts') { this.fontWord(word, number); return true; }
                if (state.mode === 'list') { this.listDestination(word); return true; }
                if (SKIPPED.has(word)) { state.mode = 'skip'; return true; }
                return false;
        }
    }

    // ── 표(글꼴·색·스타일·목록) ──

    fontWord(word, number) {
        const { state } = this;
        if (word === 'f') {
            state.entry = { name: '', charset: 1, page: 0 };
            state.font = number || 0;
            this.fonts.set(state.font, state.entry);
        } else if (word === 'fcharset' && state.entry) state.entry.charset = number || 0;
        else if (word === 'cpg' && state.entry) state.entry.page = number || 0;
        else if (['panose', 'falt', 'fontemb', 'fontfile', 'fname'].includes(word)) state.mode = 'skip';
    }

    /** 색 하나는 쌍반점으로 끝난다. 값이 없는 색(보통 0번)은 자동 색이다. */
    endColor() {
        this.colors.push(this.color.length ? [0, 1, 2].map(i => Math.min(255, this.color[i] || 0).toString(16).padStart(2, '0')).join('').toUpperCase() : null);
        this.color = [];
    }

    startStyle(id) {
        const { state } = this;
        const sink = { text: '' };
        Object.assign(state, { mode: 'sink', sink, style: true, chr: PLAIN, par: {} });
        state.end = done => {
            const name = sink.text.replace(/;[\s\S]*$/, '').trim();
            if (id === 0) { this.normalSize = done.chr.size; this.normalLine = done.par.line; }
            this.styles.push(`<w:style w:type="paragraph"${id ? '' : ' w:default="1"'} w:styleId="${styleId(id)}"><w:name w:val="${esc(name || `Style${id}`)}"/></w:style>`);
        };
    }

    listDestination(word) {
        const { state } = this;
        if (word === 'list') { state.list = { id: 0, levels: [] }; this.lists.push(state.list); }
        else if (word === 'listlevel' && state.list) { state.level = { format: 'decimal', start: 1, text: '' }; state.list.levels.push(state.level); }
        else if (word === 'leveltext' && state.level) {
            const { level } = state;
            this.collect(text => {
                // 첫 글자는 길이, 0~8번 글자는 그 수준의 번호가 들어갈 자리다.
                const units = [...text.replace(/;$/, '')];
                level.text = units.slice(1, 1 + units[0]?.charCodeAt(0)).map(ch => (ch.charCodeAt(0) < 9 ? `%${ch.charCodeAt(0) + 1}` : ch)).join('');
            });
        } else if (word === 'listoverride') { state.override = { list: 0, ls: 0, starts: [] }; this.overrides.push(state.override); }
        else if (word === 'lfolevel' && state.override) { state.override.starts.push(null); state.inOverride = true; }
        else state.mode = 'skip';
    }

    listWord(word, number) {
        const { list, level, override, inOverride } = this.state;
        if (word === 'listid') { if (override) override.list = number; else if (list) list.id = number; }
        else if (word === 'ls' && override) override.ls = number;
        else if (word === 'levelstartat' && inOverride) override.starts[override.starts.length - 1] = number;
        else if (word === 'levelstartat' && level) level.start = number ?? 1;
        else if ((word === 'levelnfc' || word === 'levelnfcn') && level) level.format = NUMBER_FORMATS[number] || 'decimal';
    }

    // ── 서식 ──

    formatWord(word, number) {
        const { par } = this.state;
        const on = number !== 0;
        // 칸 테두리(\clbrdrt) 바로 뒤에 오는 선의 모양·굵기·색. 문단 테두리도 같은 낱말을 쓴다.
        if (this.cellLine && /^brdr(?!(?:[tblr]|btw|bar)$)/.test(word)) {
            if (word === 'brdrw') this.cellLine.width = number || 0;
            else if (word === 'brdrcf') this.cellLine.color = this.colors[number] || '';
            else if (RTF_LINES[word]) this.cellLine.kind = RTF_LINES[word];
            return true;
        }
        this.cellLine = null;
        switch (word) {
            case 'plain': this.state.chr = PLAIN; this.state.font = this.defaultFont; return true;
            case 'b': this.setChr({ bold: on }); return true;
            case 'i': this.setChr({ italic: on }); return true;
            case 'strike': case 'striked': this.setChr({ strike: on }); return true;
            case 'super': this.setChr({ script: on ? 'superscript' : '' }); return true;
            case 'sub': this.setChr({ script: on ? 'subscript' : '' }); return true;
            case 'nosupersub': this.setChr({ script: '' }); return true;
            case 'v': this.setChr({ hidden: on }); return true;
            case 'deleted': this.setChr({ deleted: on }); return true;
            case 'fs': this.setChr({ size: number > 0 ? number : 24 }); return true;
            case 'cf': this.setChr({ color: number || 0 }); return true;
            case 'highlight': case 'cb': case 'chcbpat': this.setChr({ fill: number || 0 }); return true;
            case 'f': this.flushBytes(); this.state.font = number || 0; return true;
            case 'ulnone': this.setChr({ underline: false }); return true;
            case 'pard': this.state.par = {}; return true;
            case 's': this.state.par = { ...par, style: number || 0 }; return true;
            case 'intbl': this.state.par = { ...par, table: true }; return true;
            case 'itap': this.state.par = { ...par, depth: number || 0 }; return true;
            case 'ls': this.state.par = { ...par, list: number || 0 }; return true;
            case 'ilvl': this.state.par = { ...par, level: number || 0 }; return true;
            case 'outlinelevel': this.state.par = { ...par, outline: number ?? 9 }; return true;
            case 'pagebb': this.state.par = { ...par, breakBefore: on }; return true;
            case 'sl': this.state.par = { ...par, line: { value: Math.abs(number || 0), exact: number < 0, multiple: par.line?.multiple } }; return true;
            case 'slmult': this.state.par = { ...par, line: { ...par.line, multiple: number === 1 } }; return true;
            case 'li': case 'ri': case 'fi': case 'sb': case 'sa': this.state.par = { ...par, [word]: number || 0 }; return true;
            case 'sbauto': case 'saauto': case 'contextualspace': case 'nowwrap': this.state.par = { ...par, [word]: on }; return true;
            case 'cbpat': this.state.par = { ...par, fill: number || 0 }; return true;
            case 'brdrt': case 'brdrb': this.state.par = { ...par, border: word === 'brdrt' ? 'top' : 'bottom' }; return true;
            case 'brdrl': case 'brdrr': case 'box': case 'brdrbtw': case 'brdrbar': return true;
            case 'brdrnone': case 'brdrnil': this.state.par = { ...par, border: '' }; return true;
            case 'posxc': case 'posxr': case 'posxl': this.state.par = { ...par, frame: { posxc: 'center', posxr: 'right', posxl: 'left' }[word] }; return true;
            case 'tqc': case 'tqr': case 'tqdec': this.state.par = { ...par, tabType: { tqc: 'center', tqr: 'right', tqdec: 'decimal' }[word] }; return true;
            case 'tldot': case 'tlhyph': case 'tlul': this.state.par = { ...par, tabLeader: { tldot: 'dot', tlhyph: 'hyphen', tlul: 'underscore' }[word] }; return true;
            case 'tx': this.state.par = { ...par, tabs: [...(par.tabs || []), { at: number || 0, type: par.tabType || 'left', leader: par.tabLeader }], tabType: '', tabLeader: '' }; return true;
            default:
                if (word in ALIGNMENTS) { this.state.par = { ...par, align: ALIGNMENTS[word] }; return true; }
                if (/^ul(?:d|dash|dashd|dashdd|db|hwave|ldash|th|thd|thdash|thdashd|thdashdd|thldash|uldbwave|ldbwave|w|wave)?$/.test(word)) { this.setChr({ underline: on }); return true; }
                return false;
        }
    }

    /** 간격·들여쓰기. RTF는 문단마다 모두 적으므로 적지 않은 값은 0이다. */
    spacingXml(par) {
        const { li, ri, fi, line } = par;
        const attributes = [par.sb && `w:before="${par.sb}"`, par.sbauto && 'w:beforeAutospacing="1"', par.sa && `w:after="${par.sa}"`, par.saauto && 'w:afterAutospacing="1"',
            line?.value ? `w:line="${line.value}" w:lineRule="${line.multiple ? 'auto' : line.exact ? 'exact' : 'atLeast'}"` : this.normalLine?.value && 'w:line="240" w:lineRule="auto"'].filter(Boolean);
        const sides = [li && `w:left="${li}"`, ri && `w:right="${ri}"`, fi && (fi < 0 ? `w:hanging="${-fi}"` : `w:firstLine="${fi}"`)].filter(Boolean);
        return `${par.nowwrap ? '<w:wordWrap w:val="0"/>' : ''}${attributes.length ? `<w:spacing ${attributes.join(' ')}/>` : ''}${sides.length ? `<w:ind ${sides.join(' ')}/>` : ''}${par.contextualspace ? '<w:contextualSpacing/>' : ''}`;
    }

    /** 빈 문단의 크기와 줄 높이를 정하는 글꼴은 문단 기호에 적는다. */
    markXml(story) {
        const { font } = this.state;
        const plain = font === undefined || font === null || font === this.defaultFont ? this.styleFont ?? this.defaultFont : font;
        const name = story?.empty ? this.fonts.get(plain)?.name.replace(/;.*$/, '').trim() : '';
        const { latin, korean } = name ? { latin: name, korean: name } : story?.faces || {};
        const size = this.state.chr.size !== this.normalSize && story?.empty ? this.state.chr.size : 0;
        const fonts = latin || korean ? `<w:rFonts${latin ? ` w:ascii="${esc(latin)}"` : ''}${korean ? ` w:eastAsia="${esc(korean)}"` : ''}/>` : '';
        return fonts || size ? `<w:rPr>${fonts}${size ? `<w:sz w:val="${size}"/>` : ''}</w:rPr>` : '';
    }

    paragraphXml(par, story = this.state.story) {
        const fill = this.colors[par.fill];
        const tabs = (par.tabs || []).map(tab => `<w:tab w:val="${tab.type}"${tab.leader ? ` w:leader="${tab.leader}"` : ''} w:pos="${tab.at}"/>`).join('');
        // 제목 스타일에 딸린 번호는 제목으로 남기고 번호를 글자로 적는다. 글자가 없는 번호 모양은 번호가 없는 것이다.
        const list = par.list && !(par.outline < 9) && this.lists.find(item => item.id === this.overrides.find(override => override.ls === par.list)?.list);
        const numbered = !!(list && list.levels[par.level || 0]?.text);
        return `${par.style !== undefined ? `<w:pStyle w:val="${styleId(par.style)}"/>` : ''}${par.breakBefore ? '<w:pageBreakBefore/>' : ''}${par.frame ? `<w:framePr w:xAlign="${par.frame}"/>` : ''}`
            + `${numbered ? `<w:numPr><w:ilvl w:val="${par.level || 0}"/><w:numId w:val="${par.list}"/></w:numPr>` : ''}${par.border ? `<w:pBdr><w:${par.border} w:val="single" w:sz="4" w:space="1" w:color="auto"/></w:pBdr>` : ''}`
            + `${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''}${tabs && `<w:tabs>${tabs}</w:tabs>`}${this.spacingXml(par)}${par.align ? `<w:jc w:val="${par.align}"/>` : ''}${par.outline < 9 ? `<w:outlineLvl w:val="${par.outline}"/>` : ''}${this.markXml(story)}`;
    }

    // ── 본문 ──

    depth() { const { par } = this.state; return par.depth > 1 ? par.depth : par.table || par.depth === 1 ? 1 : 0; }

    storyWord(word, number) {
        const { state } = this;
        const { story, par } = state;
        if (word === 'trowd') { if (state.nested) this.nestedRow = this.newRow(); else this.row = this.newRow(); return; }
        if (this.rowWord(state.nested ? this.nestedRow : this.row, word, number)) return;
        switch (word) {
            case 'ansicpg': this.page = number || 1252; return;
            case 'mac': this.page = 10000; return;
            case 'deff': this.defaultFont = number || 0; return;
            // 글꼴을 적지 않은 문단(빈 문단)에 쓰는 글꼴
            case 'stshfloch': this.styleFont = number || 0; return;
            case 'par': story.paragraph(this.paragraphXml(par), this.depth()); return;
            case 'tab': this.text('\t'); return;
            case 'line': case 'lbr': this.text('\n'); return;
            case 'page': story.raw('<w:r><w:br w:type="page"/></w:r>'); return;
            case 'column': story.raw('<w:r><w:br w:type="column"/></w:r>'); return;
            case 'chpgn': this.pageField(story); return;
            case 'cell': case 'nestcell': {
                const depth = word === 'cell' ? 1 : Math.max(2, this.depth());
                story.flush();
                if (!story.empty || !story.levels[depth - 1]?.content.length || story.levels.length > depth) story.paragraph(this.paragraphXml(par), depth);
                story.endCell(depth);
                return;
            }
            case 'row': story.close(1); if (story.levels.length) story.endRow(story.levels[0], cloneRow(this.row)); return;
            case 'nestrow': if (story.levels.length > 1) story.endRow(story.levels.at(-1), cloneRow(this.nestedRow)); return;
            case 'sect': this.endSection(); return;
            case 'sectd': if (story === this.body) this.section.props = {}; return;
            case 'facingp': this.facing = number !== 0; return;
            case 'landscape': this.paper.landscape = true; return;
            case 'pgnstart': this.paper.start = number; return;
            default:
        }
        if (word in PAPER_NUMBERS) { if (number > 0) { this.paper[PAPER_NUMBERS[word]] = number; this.sized = true; } return; }
        if (story !== this.body) return;
        const { props } = this.section;
        if (word in SECTION_NUMBERS) props[SECTION_NUMBERS[word]] = number;
        else if (word in SECTION_TYPES) props.type = SECTION_TYPES[word];
        else if (word === 'titlepg') props.title = true;
        else if (word === 'lndscpsxn') props.landscape = true;
        else if (word === 'linebetcol') props.line = true;
        else if (word === 'pgnrestart') props.restart = true;
        else if (word === 'colno') props.at = (number || 1) - 1;
        else if (word === 'colw' || word === 'colsr') { const widths = props.widths = props.widths || []; const at = props.at || 0; widths[at] = { ...widths[at], [word]: number }; }
    }

    newRow() { return { cells: [], left: 0, next: {}, pads: {} }; }

    rowWord(row, word, number) {
        if (!row) return /^(?:cl|tr)[a-z]|^cellx$/.test(word) && word !== 'cldgll';
        switch (word) {
            case 'cellx': row.cells.push({ ...row.next, x: number || 0 }); row.next = {}; return true;
            case 'clmrg': row.next.hMerged = true; return true;
            case 'clvmgf': row.next.vMerge = 'restart'; return true;
            case 'clvmrg': row.next.vMerge = 'continue'; return true;
            case 'clbrdrt': case 'clbrdrl': case 'clbrdrb': case 'clbrdrr':
                this.cellLine = {};
                row.next.borders = { ...row.next.borders, [{ t: 'top', l: 'left', b: 'bottom', r: 'right' }[word.at(-1)]]: this.cellLine };
                return true;
            case 'clcbpat': row.next.fill = this.colors[number] || ''; return true;
            case 'clvertalc': row.next.vAlign = 'center'; return true;
            case 'clvertalb': row.next.vAlign = 'bottom'; return true;
            // 워드는 칸의 위쪽 여백을 clpadl에, 왼쪽 여백을 clpadt에 바꿔 적는다. 표 전체의 여백(trpadd)은 그대로다.
            case 'clpadl': row.next.pads = { ...row.next.pads, top: number || 0 }; return true;
            case 'clpadt': row.next.pads = { ...row.next.pads, left: number || 0 }; return true;
            case 'clpadb': row.next.pads = { ...row.next.pads, bottom: number || 0 }; return true;
            case 'clpadr': row.next.pads = { ...row.next.pads, right: number || 0 }; return true;
            case 'trpaddl': row.pads.left = number || 0; return true;
            case 'trpaddr': row.pads.right = number || 0; return true;
            case 'trpaddt': row.pads.top = number || 0; return true;
            case 'trpaddb': row.pads.bottom = number || 0; return true;
            case 'trrh': row.height = number || 0; return true;
            case 'trkeep': row.keep = true; return true;
            case 'trleft': row.left = number || 0; return true;
            case 'trhdr': row.header = true; return true;
            case 'trqc': row.align = 'center'; return true;
            case 'trqr': row.align = 'right'; return true;
            default: return /^(?:cl|tr)[a-z]/.test(word);
        }
    }

    // ── 구역 ──

    sectionXml() {
        const { props, refs } = this.section;
        const { paper } = this;
        const value = name => props[name] ?? paper[name];
        const landscape = props.landscape || paper.landscape;
        const [w, h] = [value('w'), value('h')];
        // 용지를 적지 않은 파일(워드패드 등)은 앱의 기본 용지를 쓰게 비워 둔다.
        const sized = this.sized || props.w || props.h;
        const start = props.restart ? props.start ?? 1 : undefined;
        const count = Math.max(1, props.cols || 1);
        const widths = props.widths?.filter(item => item?.colw) || [];
        const cols = count > 1 ? (widths.length === count
            ? `<w:cols w:num="${count}" w:equalWidth="0"${props.line ? ' w:sep="1"' : ''}>${widths.map(item => `<w:col w:w="${item.colw}" w:space="${item.colsr || 0}"/>`).join('')}</w:cols>`
            : `<w:cols w:num="${count}" w:space="${props.gap ?? 720}"${props.line ? ' w:sep="1"' : ''}/>`) : '';
        return `<w:sectPr>${refs.map(ref => `<w:${ref.kind}Reference w:type="${ref.which}" r:id="${ref.id}"/>`).join('')}${props.type ? `<w:type w:val="${props.type}"/>` : ''}`
            + (sized ? `<w:pgSz w:w="${w}" w:h="${h}"${landscape ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="${value('top')}" w:right="${value('right')}" w:bottom="${value('bottom')}" w:left="${value('left')}" w:header="${props.header ?? 720}" w:footer="${props.footer ?? 720}" w:gutter="0"/>` : '')
            + `${start !== undefined ? `<w:pgNumType w:start="${start}"/>` : ''}${cols}${props.title ? '<w:titlePg/>' : ''}</w:sectPr>`;
    }

    endSection() {
        const story = this.body;
        if (this.state.story !== story) return;
        const xml = this.sectionXml();
        const last = story.blocks.length - 1;
        if (story.empty && !story.levels.length && last >= 0 && story.lastParagraph === last && !story.blocks[last].includes('<w:sectPr>')) {
            const p = story.blocks[last];
            story.blocks[last] = p.startsWith('<w:p><w:pPr>') ? p.replace('</w:pPr>', `${xml}</w:pPr>`) : p.replace('<w:p>', `<w:p><w:pPr>${xml}</w:pPr>`);
        } else story.paragraph(this.paragraphXml(this.state.par), 0, xml);
        this.section = { props: { ...this.section.props }, refs: [] };
    }

    // ── 필드·각주 ──

    pageField(story) {
        story.raw(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`);
    }

    startResult(field) {
        const { story } = field;
        this.state.end = null;
        story.flush();
        const link = /^HYPERLINK\s+(?:\\[a-z]\s+)*"([^"]+)"/i.exec(field.code || '');
        if (link && !/^\\l/i.test((field.code || '').replace(/^HYPERLINK\s+/i, ''))) { field.link = link[1]; field.from = story.runs.length; field.paragraphs = story.blocks.length; return; }
        if (/^HYPERLINK\b/i.test(field.code || '')) { field.done = true; return; }
        field.begun = true;
        story.raw(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${esc(field.code || '')} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>`);
    }

    endField(field) {
        const { story } = field;
        story.flush();
        if (field.link) {
            // 여러 문단에 걸친 링크는 글만 남긴다.
            if (field.paragraphs === story.blocks.length && field.from < story.runs.length) {
                const inner = story.runs.splice(field.from).join('');
                story.runs.push(`<w:hyperlink w:url="${esc(field.link)}">${inner}</w:hyperlink>`);
            }
        } else if (field.begun) story.raw('<w:r><w:fldChar w:fldCharType="end"/></w:r>');
        else if (!field.done && /^PAGE\b/i.test(field.code || '')) this.pageField(story);
    }

    startNote() {
        const host = this.state.story;
        // \ftnalt가 뒤따르면 미주다.
        const ahead = String.fromCharCode(...this.bytes.subarray(this.at, this.at + 12));
        const kind = /^\s*\\ftnalt/.test(ahead) ? 'endnote' : 'footnote';
        const list = this.notes[kind];
        const id = list.push('') + 1;
        this.branch({ name: 'notes', rels: [] }, xml => {
            list[id - 2] = `<w:${kind} w:id="${id}">${xml || '<w:p/>'}</w:${kind}>`;
            host.raw(`<w:r><w:${kind}Reference w:id="${id}"/></w:r>`);
        });
    }

    // ── 그림·글상자 ──

    relate(part, type, target) {
        const id = `rId${part.rels.length + 1}`;
        part.rels.push(`<Relationship Id="${id}" Type="${REL}/${type}" Target="${esc(target)}"/>`);
        return id;
    }

    startPicture() {
        const { state } = this;
        const sink = { hex: [], binary: null, info: {}, text: '' };
        const { shape } = state;
        Object.assign(state, { mode: 'pict', sink });
        state.end = () => {
            const picture = this.pictureBytes(sink);
            if (!picture) { this.seen.pictures++; return; }
            const { info } = sink;
            const size = side => Math.max(1, Math.round((info[`pic${side}goal`] || (info[`pic${side}`] || 1) * 15) * (info[side === 'w' ? 'picscalex' : 'picscaley'] || 100) / 100));
            const entry = { ...picture, w: size('w'), h: size('h'), alt: sink.shape?.sp.wzDescription || '' };
            // 도형 속성(pib) 안의 그림은 도형이 끝날 때 도형의 자리와 크기로 넣는다.
            if (shape) { shape.picture = entry; return; }
            state.story.raw(this.drawing(state.story.part, entry));
        };
    }

    pictureWord(word, number) {
        const { info } = this.state.sink;
        if (/^pic(?:w|h|wgoal|hgoal|scalex|scaley)$/.test(word)) info[word] = number;
        else if (['pngblip', 'jpegblip', 'emfblip', 'wmetafile', 'dibitmap', 'wbitmap', 'macpict'].includes(word)) info.kind = word;
    }

    pictureBytes({ hex, binary, info }) {
        let data = binary;
        if (!data) {
            const value = code => (code >= 0x30 && code <= 0x39 ? code - 48 : code >= 0x61 && code <= 0x66 ? code - 87 : code >= 0x41 && code <= 0x46 ? code - 55 : -1);
            data = new Uint8Array(hex.reduce((sum, chunk) => sum + chunk.length, 0) >> 1);
            let digits = 0;
            for (const chunk of hex) for (const code of chunk) {
                const digit = value(code);
                if (digit >= 0) { data[digits >> 1] |= digits & 1 ? digit : digit << 4; digits++; }
            }
            data = data.subarray(0, digits >> 1);
        }
        if (data.length < 8) return null;
        const ext = { pngblip: 'png', jpegblip: 'jpg', emfblip: 'emf', wmetafile: 'wmf', dibitmap: 'bmp' }[info.kind];
        if (!ext) return null;
        if (ext === 'bmp') {
            // DIB에는 파일 머리가 없다. 색상표 크기를 셈해 붙인다.
            const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
            const header = view.getUint32(0, true);
            const bits = header >= 40 ? view.getUint16(14, true) : 24;
            const used = header >= 40 ? view.getUint32(32, true) : 0;
            const offset = 14 + header + (bits <= 8 ? (used || 1 << bits) * 4 : header === 40 && view.getUint32(16, true) === 3 ? 12 : 0);
            const file = new Uint8Array(14 + data.length);
            const out = new DataView(file.buffer);
            out.setUint16(0, 0x4d42, true); out.setUint32(2, file.length, true); out.setUint32(10, offset, true);
            file.set(data, 14);
            return { data: file, ext };
        }
        if (ext === 'wmf' && !(data[0] === 0xd7 && data[1] === 0xcd)) {
            // 크기를 적은 배치형 머리글을 붙여야 어디서나 같은 크기로 보인다.
            const file = new Uint8Array(22 + data.length);
            const out = new DataView(file.buffer);
            [0xcdd7, 0x9ac6, 0, 0, 0, Math.min(32767, info.picwgoal || info.picw || 1440), Math.min(32767, info.pichgoal || info.pich || 1440), 1440, 0, 0].forEach((word, i) => out.setUint16(i * 2, word, true));
            let sum = 0;
            for (let i = 0; i < 20; i += 2) sum ^= out.getUint16(i, true);
            out.setUint16(20, sum, true);
            file.set(data, 22);
            return { data: file, ext };
        }
        return { data: data.slice(), ext };
    }

    drawing(part, picture, anchor = '') {
        const name = `image${this.media.length + 1}.${picture.ext}`;
        this.media.push({ name, data: picture.data });
        const id = this.relate(part, 'image', `media/${name}`);
        const [cx, cy] = [picture.w * 635, picture.h * 635];
        const body = `<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${this.media.length}" name="그림 ${this.media.length}" descr="${esc(picture.alt)}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="${id}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>`;
        return `<w:r><w:drawing>${anchor ? anchor.replace('@', body) : `<wp:inline>${body}</wp:inline>`}</w:drawing></w:r>`;
    }

    startShape() { Object.assign(this.state, { mode: 'shape', shape: { sp: {} }, inShape: false, end: done => this.endShape(done.shape) }); }

    endShape(shape) {
        const { story } = this.state;
        const { sp, picture, text } = shape;
        if (sp.fHidden === '1' || sp.fPseudoInline === '1' && !picture && !text) return;
        const pick = (list, value, fallback) => list[Number(value)] || fallback;
        const horizontal = 'shpbxpage' in shape ? 'page' : 'shpbxmargin' in shape ? 'margin' : 'column';
        const vertical = 'shpbypage' in shape ? 'page' : 'shpbymargin' in shape ? 'margin' : 'paragraph';
        const place = (align, offset) => (align ? `<wp:align>${align}</wp:align>` : `<wp:posOffset>${Math.round((offset || 0) * 635)}</wp:posOffset>`);
        const anchor = `<wp:anchor behindDoc="${sp.fBehindDocument === '1' || shape.shpfblwtxt === 1 ? 1 : 0}">`
            + `<wp:positionH relativeFrom="${pick(['margin', 'page', 'column', 'character', 'leftMargin', 'rightMargin', 'insideMargin', 'outsideMargin'], sp.posrelh ?? NaN, horizontal)}">${place(pick(['', 'left', 'center', 'right', 'left', 'right'], sp.posh, ''), shape.shpleft)}</wp:positionH>`
            + `<wp:positionV relativeFrom="${pick(['margin', 'page', 'paragraph', 'line', 'topMargin', 'bottomMargin', 'insideMargin', 'outsideMargin'], sp.posrelv ?? NaN, vertical)}">${place(pick(['', 'top', 'center', 'bottom', 'top', 'bottom'], sp.posv, ''), shape.shptop)}</wp:positionV>@</wp:anchor>`;
        if (picture) {
            const [w, h] = [shape.shpright - shape.shpleft, shape.shpbottom - shape.shptop];
            if (w > 0 && h > 0) Object.assign(picture, { w, h });
            if (sp.wzDescription) picture.alt = sp.wzDescription;
            story.raw(this.drawing(story.part, picture, anchor));
        } else if (text) {
            // 쪽 번호를 가운데 띄운 상자에 넣는 문서가 많다. 상자의 자리를 글의 맞춤으로 옮긴다.
            const side = story.part.kind && pick(['', '', 'center', 'right', '', 'right'], sp.posh, '');
            const placed = side ? text.replace(/<w:p>(?:<w:pPr>(.*?)<\/w:pPr>)?/g, (whole, props = '') => (props.includes('<w:jc') ? whole : `<w:p><w:pPr>${props}<w:jc w:val="${side}"/></w:pPr>`)) : text;
            story.raw(`<w:r><w:drawing>${anchor.replace('@', `<wp:extent cx="1" cy="1"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:txbx><w:txbxContent>${placed}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic>`)}</w:drawing></w:r>`);
        }
    }

    // ── 수식 ── (\mf → m:f 처럼 DOCX 수식과 이름이 같다)

    startMath(word) {
        const { state } = this;
        const host = state.story;
        const root = { name: word.slice(1), children: [], text: '' };
        Object.assign(state, { mode: 'math', math: root });
        state.end = () => { const xml = mathXml(root); if (xml) host.raw(xml); };
    }

    mathWord(word, number, first) {
        const { state } = this;
        if (!first || !/^m[A-Za-z]/.test(word)) {
            if (/^m(?:nor)$/.test(word) && state.math.name === 'r') state.math.normal = true;
            return;
        }
        state.starred = false;
        if (word === 'mmathPict' || word === 'mctrlPr') { state.mode = 'skip'; return; }
        const child = { name: word.slice(1), children: [], text: '' };
        state.math.children.push(child);
        state.math = child;
    }

    mathText(value) { this.state.math.text += value; }
}

const cloneRow = row => (row ? { ...row, cells: row.cells.map(cell => ({ ...cell })) } : null);

function mathXml(node, inProps = false) {
    const props = /Pr$/.test(node.name);
    if (node.name === 'r') return node.text ? `<m:r>${node.normal ? '<m:rPr><m:nor/></m:rPr>' : ''}<m:t xml:space="preserve">${esc(node.text)}</m:t></m:r>` : '';
    if (inProps && !props) return `<m:${node.name} m:val="${esc(node.text.trim())}"/>`;
    return `<m:${node.name}>${node.children.map(child => mathXml(child, props)).join('')}</m:${node.name}>`;
}

// ── DOCX 꾸러미 ─────────────────────────────────────────────────────

/**
 * RTF 바이트 → DOCX 바이트.
 * @returns {Promise<{docx:ArrayBuffer, seen:{hidden:number, pictures:number}}>}
 */
export async function rtfToDocx(buffer) {
    let bytes = new Uint8Array(buffer);
    let start = 0;
    while (start < Math.min(64, bytes.length) && [0xef, 0xbb, 0xbf, 0x20, 0x0a, 0x0d, 0x09].includes(bytes[start])) start++;
    bytes = bytes.subarray(start);
    if (String.fromCharCode(...bytes.subarray(0, 5)) !== '{\\rtf') throw new Error('RTF 파싱 오류: RTF 문서가 아닙니다. 확장자만 바꾼 파일이면 원래 확장자로 올려 주세요.');
    const reader = new Reader(bytes);
    reader.run();
    const { body } = reader;
    const content = body.finish(reader.tail);

    const zip = new globalThis.JSZip();
    const wrap = (tag, xml) => `${HEAD}<w:${tag} ${NS}>${xml}</w:${tag}>`;
    const relations = part => { if (part.rels.length) zip.file(`word/_rels/${part.name}.xml.rels`, `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${part.rels.join('')}</Relationships>`); };
    zip.file('word/document.xml', wrap('document', `<w:body>${content}${reader.sectionXml()}</w:body>`));
    relations(body.part);
    for (const part of reader.parts) {
        zip.file(`word/${part.name}.xml`, wrap(part.kind === 'header' ? 'hdr' : 'ftr', part.xml));
        relations(part);
    }
    const line = reader.normalLine;
    const spacing = line?.value ? `<w:spacing w:line="${line.value}" w:lineRule="${line.multiple ? 'auto' : line.exact ? 'exact' : 'atLeast'}"/>` : '';
    zip.file('word/styles.xml', wrap('styles', `<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="${reader.normalSize || 24}"/></w:rPr></w:rPrDefault><w:pPrDefault>${spacing && `<w:pPr>${spacing}</w:pPr>`}</w:pPrDefault></w:docDefaults>${reader.styles.join('')}${TABLE_STYLE}`));
    zip.file('word/settings.xml', wrap('settings', reader.facing ? '<w:evenAndOddHeaders/>' : ''));
    if (reader.overrides.length || reader.oldBullets.length) {
        const abstract = reader.lists.map((list, i) => `<w:abstractNum w:abstractNumId="${i}">${list.levels.map((level, n) => `<w:lvl w:ilvl="${n}"><w:start w:val="${level.start}"/><w:numFmt w:val="${level.format}"/><w:lvlText w:val="${esc(level.text)}"/></w:lvl>`).join('')}</w:abstractNum>`).join('');
        const nums = reader.overrides.map(item => {
            const at = reader.lists.findIndex(list => list.id === item.list);
            const starts = item.starts.map((value, n) => (value === null ? '' : `<w:lvlOverride w:ilvl="${n}"><w:startOverride w:val="${value}"/></w:lvlOverride>`)).join('');
            return at < 0 ? '' : `<w:num w:numId="${item.ls}"><w:abstractNumId w:val="${at}"/>${starts}</w:num>`;
        }).join('');
        const bullets = [0, 1].map(pass => reader.oldBullets.map((text, i) => {
            const id = OLD_BULLETS + i;
            return pass ? `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`
                : `<w:abstractNum w:abstractNumId="${id}"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="${esc(text)}"/></w:lvl></w:abstractNum>`;
        }).join(''));
        zip.file('word/numbering.xml', wrap('numbering', abstract + bullets[0] + nums + bullets[1]));
    }
    for (const kind of ['footnote', 'endnote']) if (reader.notes[kind].length) zip.file(`word/${kind}s.xml`, wrap(`${kind}s`, reader.notes[kind].join('')));
    if (reader.comments.length) zip.file('word/comments.xml', wrap('comments', reader.comments.join('')));
    for (const { name, data } of reader.media) zip.file(`word/media/${name}`, data);
    return { docx: await zip.generateAsync({ type: 'arraybuffer', compression: 'STORE' }), seen: reader.seen };
}
