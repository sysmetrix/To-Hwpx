/* ===================================================================
 * [equation.js]  LaTeX 수식 → 한글 수식 스크립트
 * ===================================================================
 * 모르는 명령이 하나라도 있으면 변환하지 않는다. 일부만 바뀐 수식은 틀린 수식이라
 * 원문을 그대로 보여 주는 편이 안전하다. 호출하는 쪽이 원문과 알림을 남긴다.
 *
 * 낱말 대응은 한글 2024에서 실제로 그려지는 것을 확인한 것만 둔다(npm run test:hancom).
 * ===================================================================*/

const GREEK = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi chi psi omega'.split(' ');
const GREEK_UPPER = 'Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega'.split(' ');
const FUNCTIONS = 'sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln lg exp lim max min det gcd'.split(' ');

const SYMBOLS = {
    ...Object.fromEntries(GREEK.map(name => [name, name])),
    ...Object.fromEntries(GREEK_UPPER.map(name => [name, name.toUpperCase()])),
    ...Object.fromEntries(FUNCTIONS.map(name => [name, name])),
    varepsilon: 'varepsilon', vartheta: 'vartheta', varphi: 'varphi',
    sum: 'sum', prod: 'prod', int: 'int', iint: 'dint', iiint: 'tint', oint: 'oint',
    times: 'times', cdot: 'cdot', div: 'div', pm: '+-', mp: '-+', ast: '*',
    leq: 'leq', le: 'leq', geq: 'geq', ge: 'geq', neq: '!=', ne: '!=', ll: '<<', gg: '>>',
    approx: 'approx', equiv: 'equiv', sim: 'sim', cong: 'cong', propto: 'propto',
    infty: 'inf', partial: 'partial', nabla: '∇', angle: 'angle', circ: 'circ', bullet: 'bullet',
    in: 'in', notin: '∉', ni: 'owns', subset: 'subset', supset: 'supset', subseteq: 'subseteq', supseteq: 'supseteq',
    cup: 'cup', cap: 'cap', emptyset: 'emptyset', varnothing: 'emptyset', forall: '∀', exists: 'exist',
    land: '∧', wedge: '∧', lor: '∨', vee: '∨', neg: '¬', lnot: '¬', oplus: 'oplus', otimes: 'otimes',
    rightarrow: 'rarrow', to: 'rarrow', leftarrow: 'larrow', leftrightarrow: 'lrarrow',
    Rightarrow: 'RARROW', implies: 'RARROW', Leftarrow: 'LARROW', Leftrightarrow: 'LRARROW', iff: 'LRARROW',
    therefore: 'therefore', because: 'because', perp: '⊥', parallel: '∥',
    cdots: 'cdots', ldots: 'ldots', dots: 'ldots', vdots: 'vdots', ddots: 'ddots',
    prime: 'prime', hbar: 'hbar', ell: 'ℓ', quad: '~~~', qquad: '~~~~~~',
    langle: '〈', rangle: '〉', lfloor: 'lfloor', rfloor: 'rfloor', lceil: 'lceil', rceil: 'rceil',
    mid: '|', vert: '|', lvert: '|', rvert: '|',
};
const ACCENTS = { hat: 'hat', widehat: 'hat', bar: 'bar', overline: 'bar', vec: 'vec', dot: 'dot', ddot: 'ddot', tilde: 'tilde', widetilde: 'tilde', underline: 'under' };
const MATRICES = { matrix: 'matrix', smallmatrix: 'matrix', pmatrix: 'pmatrix', bmatrix: 'bmatrix', vmatrix: 'dmatrix', cases: 'cases', aligned: 'eqalign', align: 'eqalign', 'align*': 'eqalign', gathered: 'eqalign', split: 'eqalign' };
const IGNORED = new Set(['displaystyle', 'textstyle', 'limits', 'nolimits', 'nonumber', 'notag', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr']);
const SPACES = { ',': '`', ':': '`', ';': '~', ' ': '~', '!': '' };

class Unsupported extends Error {}

function tokenize(latex) {
    return latex.replace(/(?<!\\)%.*$/gm, '').match(/\\[A-Za-z]+\*?|\\[\s\S]|\s+|[\s\S]/g) || [];
}

class Parser {
    constructor(latex) { this.t = tokenize(latex); this.i = 0; }
    peek() { while (/^\s+$/.test(this.t[this.i] || '')) this.i++; return this.t[this.i]; }
    next() { const token = this.peek(); this.i++; return token; }

    /** 중괄호 안의 원문(글자 그대로) */
    rawGroup() {
        if (this.next() !== '{') throw new Unsupported('{');
        let depth = 1, out = '';
        while (this.i < this.t.length) {
            const token = this.t[this.i++];
            if (token === '{') depth++;
            if (token === '}' && --depth === 0) return out;
            out += token;
        }
        throw new Unsupported('닫히지 않은 {');
    }

    group() {
        if (this.peek() === '{') {
            this.i++;
            const body = this.until(token => token === '}');
            this.i++;
            return `{${body}}`;
        }
        return `{${this.atom()}}`;
    }

    until(stop) {
        const out = [];
        for (;;) {
            const token = this.peek();
            if (token === undefined) {
                if (stop.end) return out.join(' ');
                throw new Unsupported('짝이 맞지 않는 괄호');
            }
            if (stop(token)) return out.join(' ');
            out.push(this.atom());
        }
    }

    delimiter() {
        const token = this.next();
        const map = { '\\{': 'lbrace', '\\}': 'rbrace', '\\|': '∥', '.': '.', '\\langle': '〈', '\\rangle': '〉', '\\lfloor': 'lfloor', '\\rfloor': 'rfloor', '\\lceil': 'lceil', '\\rceil': 'rceil', '\\vert': '|', '\\lvert': '|', '\\rvert': '|' };
        if (map[token]) return map[token];
        if (/^[()[\]|/]$/.test(token || '')) return token;
        throw new Unsupported(token);
    }

    atom() {
        const token = this.next();
        if (token === undefined) throw new Unsupported('빈 자리');
        if (token === '{') { this.i--; return this.group(); }
        if (token === '}') throw new Unsupported('}');
        if (token === '^' || token === '_') return `${token}${this.group()}`;
        if (token === '&') return '&';
        if (token === '\\\\') return '#';
        if (token === "'") return 'prime';
        if (token === '~') return '~';
        if (/^[0-9.]$/.test(token)) {
            let number = token;
            while (/^[0-9.,]$/.test(this.t[this.i] || '') && !(this.t[this.i] === ',' && !/^[0-9]$/.test(this.t[this.i + 1] || ''))) number += this.t[this.i++];
            return number;
        }
        if (!token.startsWith('\\')) {
            // 따옴표·# 등은 한글 수식에서 문법 글자다.
            if (/^["#`$]$/.test(token)) throw new Unsupported(token);
            return token;
        }
        const name = token.slice(1);
        if (name in SPACES) return SPACES[name];
        if (name === '{') return 'lbrace';
        if (name === '}') return 'rbrace';
        if (name === '|') return '∥';
        if (/^[%_&$#]$/.test(name)) return `"${name}"`;
        if (IGNORED.has(name)) return '';
        if (['frac', 'dfrac', 'tfrac'].includes(name)) return `{${this.group()} over ${this.group()}}`;
        if (name === 'binom') return `{left ( {${this.group()} atop ${this.group()}} right )}`;
        if (name === 'sqrt') {
            if (this.peek() !== '[') return `sqrt ${this.group()}`;
            this.i++;
            const degree = this.until(t => t === ']');
            this.i++;
            return `root {${degree}} of ${this.group()}`;
        }
        if (['text', 'textrm', 'mbox', 'operatorname'].includes(name)) return `"${this.rawGroup().replace(/["\\{}]/g, '')}"`;
        if (name === 'mathrm') return `{rm ${this.group()}}`;
        if (['mathbf', 'boldsymbol', 'bm'].includes(name)) return `{bold ${this.group()}}`;
        if (ACCENTS[name]) return `${ACCENTS[name]} ${this.group()}`;
        if (name === 'left') {
            const open = this.delimiter();
            const body = this.until(t => t === '\\right');
            this.i++;
            return `left ${open} ${body} right ${this.delimiter()}`;
        }
        if (name === 'begin') {
            const env = this.rawGroup();
            if (!MATRICES[env]) throw new Unsupported(`\\begin{${env}}`);
            const body = this.until(t => t === '\\end').replace(/[#\s]+$/, '');
            this.i++;
            if (this.rawGroup() !== env) throw new Unsupported(`\\end{${env}}`);
            return `${MATRICES[env]} {${body}}`;
        }
        if (Object.hasOwn(SYMBOLS, name)) return SYMBOLS[name];
        throw new Unsupported(token);
    }
}

/**
 * @param {string} latex
 * @returns {{script:string}|{unsupported:string}}
 */
export function latexToHwpScript(latex) {
    const source = String(latex || '').trim();
    if (!source) return { unsupported: '빈 수식' };
    try {
        const parser = new Parser(source);
        const stop = Object.assign(() => false, { end: true });
        let script = parser.until(stop).replace(/ +/g, ' ').trim();
        let level = 0;
        const topBreak = [...script].some(ch => { if (ch === '{') level++; else if (ch === '}') level--; return ch === '#' && level === 0; });
        if (topBreak) script = `eqalign {${script}}`;
        return { script };
    } catch (error) {
        if (error instanceof Unsupported) return { unsupported: error.message };
        throw error;
    }
}

/** 문장 속 $…$가 수식인지. 금액($5 … $10)이나 한글 문장을 수식으로 오해하지 않는다. */
export function looksLikeInlineMath(body, nextChar = '') {
    if (!body || /^\s|\s$/.test(body) || /[0-9]/.test(nextChar)) return false;
    if (/[가-힣]/.test(body.replace(/\\(?:text|textrm|mbox)\{[^}]*\}/g, ''))) return false;
    return /[\\^_=<>+]/.test(body) || /^[A-Za-z]$/.test(body) || /^[A-Za-z][A-Za-z0-9]?\([A-Za-z0-9, ]+\)$/.test(body);
}

const LAYOUT_WORDS = new Set('left right of rm bold matrix cases eqalign hat bar vec dot ddot tilde under'.split(' '));

/** 수식 폭을 글자 수로 어림한다. 분수는 넓은 쪽, 여러 줄은 가장 긴 줄, 첨자는 작게 센다. */
function measureEquation(script) {
    const tokens = script.match(/"[^"]*"|[A-Za-z]{2,}|\S/gu) || [];
    let i = 0;
    const letters = text => [...text].reduce((sum, ch) => sum + (/[ㄱ-ㆎ가-힣]/.test(ch) ? 1.7 : 1), 0);
    const sequence = () => {
        const rows = [0];
        let last = 0, mode = '', script = 0;
        const add = width => { rows[rows.length - 1] += width; last = width; };
        while (i < tokens.length) {
            const token = tokens[i++];
            if (token === '}') break;
            if (token === '#') { rows.push(0); continue; }
            if (token === '^' || token === '_') { mode = 'script'; continue; }
            if (token === 'over' || token === 'atop') { mode = 'over'; continue; }
            let width;
            if (token === '{') width = sequence();
            else if (LAYOUT_WORDS.has(token)) width = 0;
            else if (FUNCTIONS.includes(token)) width = token.length * 0.9;
            else if (token.startsWith('"')) width = letters(token.slice(1, -1));
            else if (/^[-+=<>&]$|^(?:times|div|leq|geq|approx|equiv|rarrow|larrow|lrarrow|RARROW|LARROW|LRARROW)$/.test(token)) width = 1.5;
            else if (/^[`~.]$/.test(token)) width = 0.5;
            else width = letters(token.length > 1 ? 'M' : token);
            if (mode === 'script') {
                // 위아래 첨자가 함께 있으면 넓은 쪽만 자리를 차지한다.
                width *= 0.7;
                rows[rows.length - 1] += Math.max(0, width - script);
                script = Math.max(script, width);
            } else if (mode === 'over') {
                rows[rows.length - 1] += Math.max(0, width - last);
                script = 0;
            } else { add(width); script = 0; }
            mode = '';
        }
        return Math.max(...rows);
    };
    return sequence();
}

/** 한글이 다시 계산하기 전까지 쓰는 크기 추정값(HWPUNIT). 겹치지 않게 넉넉히 잡는다. */
export function estimateEquationSize(script, basePt = 12) {
    const unit = basePt * 100;
    const lines = script.split('#').length;
    const depth = (script.match(/\bover\b|\batop\b/g) || []).length ? 1 : 0;
    const limits = /\b(sum|prod|int|dint|tint|oint|lim)\b/.test(script) ? 0.8 : 0;
    const height = Math.round(unit * 1.15 * lines * (1 + depth * 1.1 + limits));
    return { width: Math.max(unit, Math.round(unit * 0.64 * measureEquation(script))), height, baseLine: depth || limits || lines > 1 ? 62 : 85 };
}

/* ── 워드 수식(OMML) ─────────────────────────────────────────────────
 * OMML → LaTeX → 한글 수식으로 잇는다. 낱말 대응표를 하나만 두기 위해서다.
 * 모르는 구조가 있으면 null을 돌려주고, 호출하는 쪽이 ommlToText()의 한 줄 글자를 남긴다.
 * ─────────────────────────────────────────────────────────────────── */
const OMML_CHARS = {
    ...Object.fromEntries([...'αβγδεζηθικλμνξπρστυφχψω'].map((ch, i) => [ch, GREEK[i]])),
    ϵ: 'epsilon', ϑ: 'vartheta', ϕ: 'phi', φ: 'varphi',
    ...Object.fromEntries([...'ΓΔΘΛΞΠΣΥΦΨΩ'].map((ch, i) => [ch, GREEK_UPPER[i]])),
    '×': 'times', '⋅': 'cdot', '∙': 'cdot', '·': 'cdot', '÷': 'div', '±': 'pm', '∓': 'mp', '∗': 'ast', '−': '-',
    '≤': 'leq', '≥': 'geq', '≠': 'neq', '≪': 'll', '≫': 'gg', '≈': 'approx', '≡': 'equiv', '∼': 'sim', '≅': 'cong', '∝': 'propto',
    '∞': 'infty', '∂': 'partial', '∇': 'nabla', '∠': 'angle', '°': 'circ', '∈': 'in', '∉': 'notin', '∋': 'ni',
    '⊂': 'subset', '⊃': 'supset', '⊆': 'subseteq', '⊇': 'supseteq', '∪': 'cup', '∩': 'cap', '∅': 'emptyset', '∀': 'forall', '∃': 'exists',
    '∧': 'wedge', '∨': 'vee', '¬': 'neg', '⊕': 'oplus', '⊗': 'otimes', '→': 'rightarrow', '←': 'leftarrow', '↔': 'leftrightarrow',
    '⇒': 'Rightarrow', '⇐': 'Leftarrow', '⇔': 'Leftrightarrow', '∴': 'therefore', '∵': 'because', '⊥': 'perp', '∥': 'parallel',
    '⋯': 'cdots', '…': 'ldots', '⋮': 'vdots', '⋱': 'ddots', '′': 'prime', 'ℏ': 'hbar', 'ℓ': 'ell',
    '∑': 'sum', '∏': 'prod', '∫': 'int', '∬': 'iint', '∭': 'iiint', '∮': 'oint',
};
const OMML_ACCENTS = { '\u0302': 'hat', '\u0303': 'tilde', '\u0304': 'bar', '\u0305': 'bar', '\u0307': 'dot', '\u0308': 'ddot', '\u20D7': 'vec' };
const OMML_FENCES = { '': '.', '(': '(', ')': ')', '[': '[', ']': ']', '{': '\\{', '}': '\\}', '|': '|', '‖': '\\|', '∥': '\\|',
    '〈': '\\langle', '⟨': '\\langle', '〉': '\\rangle', '⟩': '\\rangle', '⌊': '\\lfloor', '⌋': '\\rfloor', '⌈': '\\lceil', '⌉': '\\rceil' };

const ommlChildren = (node, name) => Array.from(node?.childNodes || []).filter(child => child.nodeType === 1 && (!name || child.localName === name));
const ommlChild = (node, name) => ommlChildren(node, name)[0];
/** 속성 요소(m:chr 등)의 값. 요소가 없으면 fallback, 값이 비었으면 ''. */
function ommlProp(node, props, name, fallback = null) {
    const el = ommlChild(ommlChild(node, props), name);
    if (!el) return fallback;
    return Array.from(el.attributes || []).find(attr => attr.localName === 'val')?.value ?? '';
}
const ommlOn = (node, props, name) => { const value = ommlProp(node, props, name); return value !== null && !/^(0|off|false)$/i.test(value); };
/** 수식 글자꼴(𝑎, 𝐀)로 저장된 글자를 보통 글자로 되돌린다. */
const ommlRunText = node => ommlChildren(node, 't').map(t => t.textContent).join('').replace(/[\u{1D400}-\u{1D7FF}]/gu, ch => ch.normalize('NFKC'));

function ommlLatexText(text, aligned) {
    return text.replace(/[ㄱ-ㆎ가-힣]+(?: +[ㄱ-ㆎ가-힣]+)*|[\s\S]/gu, ch => {
        if (/^[ㄱ-ㆎ가-힣]/.test(ch)) return `\\text{${ch}}`;
        const name = Object.hasOwn(OMML_CHARS, ch) ? OMML_CHARS[ch] : null;
        if (name) return name === '-' ? '-' : `\\${name} `;
        if (ch === '&' && aligned) return '&';
        if ('{}%_&$#'.includes(ch)) return `\\${ch}`;
        if ('\\^~'.includes(ch)) throw new Unsupported(ch);
        return ch;
    });
}

function ommlLatex(node, aligned = false) {
    const arg = name => ommlLatex(ommlChild(node, name) || { childNodes: [] }, aligned);
    const all = root => ommlChildren(root).map(child => ommlLatex(child, aligned)).join('');
    const base = () => `{${arg('e')}}`;
    const name = node.localName;
    if (!name || ['oMath', 'oMathPara', 'e', 'num', 'den', 'sub', 'sup', 'deg', 'lim', 'fName', 'box', 'borderBox', 'ins', 'moveTo'].includes(name)) return all(node);
    if (/Pr$/.test(name) || ['del', 'moveFrom', 'bookmarkStart', 'bookmarkEnd', 'proofErr'].includes(name)) return '';
    switch (name) {
        case 'r': {
            const text = ommlRunText(node);
            if (ommlOn(node, 'rPr', 'nor')) {
                if (/["\\{}]/.test(text)) throw new Unsupported(text);
                return text ? `\\text{${text}}` : '';
            }
            return ommlLatexText(text, aligned);
        }
        case 'f': {
            const type = ommlProp(node, 'fPr', 'type', 'bar');
            if (type === 'noBar') throw new Unsupported('noBar');
            return type === 'lin' || type === 'skw' ? `{${arg('num')}}/{${arg('den')}}` : `\\frac{${arg('num')}}{${arg('den')}}`;
        }
        case 'sSup': return `${base()}^{${arg('sup')}}`;
        case 'sSub': return `${base()}_{${arg('sub')}}`;
        case 'sSubSup': return `${base()}_{${arg('sub')}}^{${arg('sup')}}`;
        case 'rad': {
            const degree = ommlOn(node, 'radPr', 'degHide') ? '' : arg('deg').trim();
            return degree ? `\\sqrt[${degree}]${base()}` : `\\sqrt${base()}`;
        }
        case 'nary': {
            const operator = OMML_CHARS[ommlProp(node, 'naryPr', 'chr', '∫') || '∫'];
            if (!['sum', 'prod', 'int', 'iint', 'iiint', 'oint'].includes(operator)) throw new Unsupported('nary');
            const sub = ommlOn(node, 'naryPr', 'subHide') ? '' : arg('sub').trim();
            const sup = ommlOn(node, 'naryPr', 'supHide') ? '' : arg('sup').trim();
            return `\\${operator}${sub ? `_{${sub}}` : ''}${sup ? `^{${sup}}` : ''} ${base()}`;
        }
        case 'd': {
            const open = OMML_FENCES[ommlProp(node, 'dPr', 'begChr', '(')];
            const close = OMML_FENCES[ommlProp(node, 'dPr', 'endChr', ')')];
            if (open === undefined || close === undefined) throw new Unsupported('괄호');
            const parts = ommlChildren(node, 'e');
            const inner = parts.length === 1 ? ommlChildren(parts[0]).filter(child => !/Pr$/.test(child.localName)) : [];
            if (open === '(' && close === ')' && inner.length === 1 && inner[0].localName === 'f' && ommlProp(inner[0], 'fPr', 'type') === 'noBar') {
                return `\\binom{${ommlLatex(ommlChild(inner[0], 'num'))}}{${ommlLatex(ommlChild(inner[0], 'den'))}}`;
            }
            if (open === '\\{' && close === '.' && inner.length === 1 && inner[0].localName === 'eqArr') {
                return ommlLatex(inner[0]).replace(/\{aligned\}/g, '{cases}');
            }
            const separator = ommlLatexText(ommlProp(node, 'dPr', 'sepChr', '|'), false);
            return `\\left${open} ${parts.map(part => ommlLatex(part, aligned)).join(separator)} \\right${close} `;
        }
        case 'func': {
            const fn = ommlChild(node, 'fName');
            const plain = ommlChildren(fn).every(child => child.localName === 'r' || /Pr$/.test(child.localName))
                && ommlChildren(fn, 'r').map(ommlRunText).join('').trim();
            const fname = plain ? (FUNCTIONS.includes(plain) ? `\\${plain} ` : /^[A-Za-z]+$/.test(plain) ? `\\operatorname{${plain}}` : arg('fName')) : arg('fName');
            return `${fname}${base()}`;
        }
        case 'limLow': {
            const word = ommlChildren(ommlChild(node, 'e'), 'r').map(ommlRunText).join('').trim();
            if (!FUNCTIONS.includes(word)) throw new Unsupported('limLow');
            return `\\${word}_{${arg('lim')}}`;
        }
        case 'm':
            return `\\begin{matrix}${ommlChildren(node, 'mr').map(row => ommlChildren(row, 'e').map(cell => ommlLatex(cell)).join('&')).join('\\\\')}\\end{matrix}`;
        case 'eqArr':
            return `\\begin{aligned}${ommlChildren(node, 'e').map(row => ommlLatex(row, true)).join('\\\\')}\\end{aligned}`;
        case 'acc': {
            const accent = OMML_ACCENTS[ommlProp(node, 'accPr', 'chr', '\u0302')];
            if (!accent) throw new Unsupported('acc');
            return `\\${accent}${base()}`;
        }
        case 'bar': return `\\${ommlProp(node, 'barPr', 'pos', 'bot') === 'top' ? 'overline' : 'underline'}${base()}`;
        default: throw new Unsupported(name);
    }
}

/** 수식으로 바꾸지 못했을 때 남길 한 줄 글자. 분수가 "ab"처럼 붙어 다른 뜻이 되지 않게 한다. */
export function ommlToText(node) {
    const name = node.localName;
    if (name === 'r') return ommlRunText(node);
    if (/Pr$/.test(name) || ['del', 'moveFrom'].includes(name)) return '';
    const text = root => (root ? ommlChildren(root).map(ommlToText).join('') : '');
    const wrap = child => { const body = text(ommlChild(node, child)); return [...body].length > 1 ? `(${body})` : body; };
    const script = (mark, child) => (text(ommlChild(node, child)) ? `${mark}${wrap(child)}` : '');
    switch (name) {
        case 'f': return `${wrap('num')}/${wrap('den')}`;
        case 'sSup': case 'sSub': case 'sSubSup': return `${wrap('e')}${script('_', 'sub')}${script('^', 'sup')}`;
        case 'sPre': return `${script('_', 'sub')}${script('^', 'sup')}${wrap('e')}`;
        case 'limLow': return `${text(ommlChild(node, 'e'))}${script('_', 'lim')}`;
        case 'limUpp': return `${text(ommlChild(node, 'e'))}${script('^', 'lim')}`;
        case 'rad': return `${ommlOn(node, 'radPr', 'degHide') ? '' : text(ommlChild(node, 'deg'))}√${wrap('e')}`;
        case 'nary': return `${ommlProp(node, 'naryPr', 'chr', '∫') || '∫'}${script('_', 'sub')}${script('^', 'sup')} ${text(ommlChild(node, 'e'))}`;
        case 'd': return `${ommlProp(node, 'dPr', 'begChr', '(')}${ommlChildren(node, 'e').map(text).join(ommlProp(node, 'dPr', 'sepChr', '|'))}${ommlProp(node, 'dPr', 'endChr', ')')}`;
        case 'm': return `[${ommlChildren(node, 'mr').map(row => ommlChildren(row, 'e').map(text).join(', ')).join('; ')}]`;
        case 'eqArr': return ommlChildren(node, 'e').map(row => text(row).replace(/&/g, '')).join('; ');
        case 'func': return `${text(ommlChild(node, 'fName'))} ${text(ommlChild(node, 'e'))}`;
        default: return text(node);
    }
}

/**
 * 워드 수식 하나(m:oMath) → 공통 run 조각.
 * @returns {{text:string, equation?:string}} equation이 없으면 옮기지 못해 글자로 남긴 것이다.
 */
export function ommlToRun(node) {
    try {
        const latex = ommlLatex(node).replace(/\s+/g, ' ').trim();
        const result = latexToHwpScript(latex);
        if (result.script) return { text: latex, equation: result.script };
    } catch (error) {
        if (!(error instanceof Unsupported)) throw error;
    }
    return { text: ommlToText(node).trim() };
}

/* ── MathML(전자책·웹 문서·ODT) ──────────────────────────────────────
 * OMML과 같은 길을 쓴다: MathML → LaTeX → 한글 수식. 모르는 구조가 있으면 통째로 글자로 남긴다.
 * ─────────────────────────────────────────────────────────────────── */
const MATH_INVISIBLE = /[\u2061-\u2064\u200b-\u200d\ufeff]/g;
const MATH_ACCENTS = { '^': 'hat', ˆ: 'hat', '\u0302': 'hat', '~': 'tilde', '˜': 'tilde', '\u0303': 'tilde', '¯': 'overline', '‾': 'overline', '\u0304': 'overline', '\u0305': 'overline', '―': 'overline', '−': 'overline', _: 'overline',
    '→': 'vec', '\u20d7': 'vec', '˙': 'dot', '\u0307': 'dot', '¨': 'ddot', '\u0308': 'ddot' };
const MATH_UNDERLINES = new Set(['_', '\u0332', '¯', '―', '‾', '−']);
const MATH_CLOSERS = { '(': ')', '[': ']', '{': '}', '⟨': '⟩', '〈': '〉', '⌊': '⌋', '⌈': '⌉', '|': '|', '‖': '‖', '∥': '∥' };
const MATH_TALL = new Set(['mfrac', 'mtable', 'msqrt', 'mroot', 'munder', 'mover', 'munderover', 'msup', 'msub', 'msubsup']);
const MATH_BIG = new Set(['sum', 'prod', 'int', 'iint', 'iiint', 'oint']);

const mathKids = node => Array.from(node.childNodes || []).filter(child => child.nodeType === 1 && !['annotation', 'annotation-xml', 'mphantom', 'maligngroup', 'malignmark'].includes(child.localName));
const mathToken = node => (node.textContent || '').replace(MATH_INVISIBLE, '').replace(/[\u{1D400}-\u{1D7FF}]/gu, ch => ch.normalize('NFKC')).replace(/\s+/g, ' ').trim();
/** 묶기만 하는 요소를 벗긴다. */
function mathCore(node) {
    let at = node;
    while (at && ['mrow', 'mstyle', 'mpadded', 'semantics'].includes(at.localName) && mathKids(at).length === 1) [at] = mathKids(at);
    return at;
}
const mathText = value => {
    if (/["\\{}]/.test(value)) throw new Unsupported(value);
    return `\\text{${value}}`;
};

/** 함수 이름과 합·적분 기호. 첨자가 옆이 아니라 위아래에 붙도록 중괄호로 싸지 않는다. */
function mathOperator(node) {
    const core = mathCore(node);
    if (!core || !['mi', 'mo', 'mtext'].includes(core.localName)) return '';
    const text = mathToken(core);
    if (FUNCTIONS.includes(text)) return `\\${text}`;
    return MATH_BIG.has(OMML_CHARS[text]) ? `\\${OMML_CHARS[text]}` : '';
}

function mathRow(nodes) {
    const text = nodes.map(node => (node.localName === 'mo' ? mathToken(node) : null));
    const out = [];
    for (let i = 0; i < nodes.length; i++) {
        const open = text[i];
        const closer = Object.hasOwn(MATH_CLOSERS, open ?? '') ? MATH_CLOSERS[open] : null;
        if (closer && !(open === closer && nodes[i].getAttribute('form') === 'postfix')) {
            let depth = 0, end = -1;
            for (let j = i + 1; j < nodes.length && end < 0; j++) {
                if (text[j] === closer) { if (depth) depth--; else end = j; }
                else if (text[j] === open) depth++;
            }
            const inner = nodes.slice(i + 1, end < 0 ? nodes.length : end);
            const table = inner.map(mathCore).find(node => node?.localName === 'mtable');
            if (open === '{' && end < 0 && table) {
                // 닫는 괄호가 없는 묶음(경우 나누기). 빈 mo로 끝을 적는 프로그램도 있다.
                const rest = inner.slice(1).filter(node => mathToken(node));
                if (mathCore(inner[0]) !== table || rest.length) throw new Unsupported('{');
                out.push(mathTable(table, 'cases'));
                break;
            }
            const tall = root => MATH_TALL.has(root.localName) || mathKids(root).some(tall);
            if (end > 0 && inner.some(tall)) {
                const lone = inner.length === 1 ? mathCore(inner[0]) : null;
                if (open === '(' && lone?.localName === 'mfrac' && /^0(?![.\d]*[1-9])/.test(lone.getAttribute('linethickness') || '')) {
                    const [top, bottom] = mathKids(lone);
                    out.push(`\\binom{${mathLatex(top)}}{${mathLatex(bottom)}}`);
                } else out.push(`\\left${OMML_FENCES[open] || '|'} ${mathRow(inner)} \\right${OMML_FENCES[closer] || '|'} `);
                i = end;
                continue;
            }
        }
        out.push(mathLatex(nodes[i]));
    }
    return out.join(' ');
}

function mathTable(node, name = '') {
    const rows = mathKids(node).map(row => {
        if (row.localName !== 'mtr') throw new Unsupported(row.localName);
        return mathKids(row).map(cell => {
            if (cell.localName !== 'mtd' || Number(cell.getAttribute('rowspan') || 1) > 1 || Number(cell.getAttribute('columnspan') || 1) > 1) throw new Unsupported('합친 칸');
            return mathRow(mathKids(cell));
        });
    });
    // 오른쪽·왼쪽으로 번갈아 맞춘 표는 등호를 맞춘 여러 줄 수식이다.
    const environment = name || (/^\s*right\s+left/.test(node.getAttribute('columnalign') || '') ? 'aligned' : 'matrix');
    return `\\begin{${environment}}${rows.map(cells => cells.join(' & ')).join(' \\\\ ')}\\end{${environment}}`;
}

function mathLatex(node) {
    if (!node) throw new Unsupported('빈 자리');
    const parts = mathKids(node);
    const arg = i => `{${mathLatex(parts[i])}}`;
    const base = () => mathOperator(parts[0]) || arg(0);
    // 적분 뒤의 {e}^{…}는 한글에서 지수가 떠 버린다. 한 글자는 싸지 않고, 긴 것은 첨자까지 한 덩어리로 싼다.
    const scripted = marks => {
        const operator = mathOperator(parts[0]);
        if (operator) return operator + marks;
        const body = mathLatex(parts[0]).trim();
        return /^(?:[A-Za-z0-9]|\\[A-Za-z]+)$/.test(body) ? `${body}${marks}` : `{{${body}}${marks}}`;
    };
    const sized = count => { if (parts.length !== count) throw new Unsupported(node.localName); };
    switch (node.localName) {
        case 'math': case 'mrow': case 'mstyle': case 'mpadded': case 'mtd': case 'menclose':
            if (node.localName === 'menclose') throw new Unsupported('menclose');
            return mathRow(parts);
        case 'semantics': return parts[0] ? mathLatex(parts[0]) : '';
        case 'none': return '';
        case 'mspace': return Number.parseFloat(node.getAttribute('width')) > 0 ? '\\ ' : '';
        case 'mn': return ommlLatexText(mathToken(node), false);
        case 'mtext': case 'ms': { const text = mathToken(node); return text ? mathText(text) : '\\ '; }
        case 'mi': {
            const text = mathToken(node);
            if (FUNCTIONS.includes(text)) return `\\${text} `;
            if (/^[A-Za-z]{2,}$/.test(text)) return `\\operatorname{${text}}`;
            const latex = ommlLatexText(text, false);
            const variant = node.getAttribute('mathvariant') || '';
            if (/^[A-Za-z]$/.test(text) && variant === 'normal') return `\\mathrm{${latex}}`;
            return /^bold/.test(variant) ? `\\mathbf{${latex}}` : latex;
        }
        case 'mo': {
            const text = mathToken(node);
            if (FUNCTIONS.includes(text)) return `\\${text} `;
            if (/^[A-Za-z]{2,}$/.test(text)) return `\\operatorname{${text}}`;
            return OMML_FENCES[text] && text !== '|' && text ? `${OMML_FENCES[text]} ` : ommlLatexText(text, false);
        }
        case 'mfrac':
            sized(2);
            if (/^0(?![.\d]*[1-9])/.test(node.getAttribute('linethickness') || '')) throw new Unsupported('mfrac');
            return node.getAttribute('bevelled') === 'true' ? `${arg(0)}/${arg(1)}` : `\\frac${arg(0)}${arg(1)}`;
        case 'msqrt': return `\\sqrt{${mathRow(parts)}}`;
        case 'mroot': sized(2); return `\\sqrt[${mathLatex(parts[1])}]${arg(0)}`;
        case 'msup': sized(2); return scripted(`^${arg(1)}`);
        case 'msub': sized(2); return scripted(`_${arg(1)}`);
        case 'msubsup': sized(3); return scripted(`_${arg(1)}^${arg(2)}`);
        case 'munderover':
            sized(3);
            if (!mathOperator(parts[0])) throw new Unsupported('munderover');
            return `${base()}_${arg(1)}^${arg(2)}`;
        case 'munder':
            sized(2);
            if (mathOperator(parts[0])) return `${base()}_${arg(1)}`;
            if (!MATH_UNDERLINES.has(mathToken(parts[1]))) throw new Unsupported('munder');
            return `\\underline${arg(0)}`;
        case 'mover': {
            sized(2);
            if (mathOperator(parts[0])) return `${base()}^${arg(1)}`;
            const mark = mathToken(parts[1]);
            if (!Object.hasOwn(MATH_ACCENTS, mark)) throw new Unsupported('mover');
            return `\\${MATH_ACCENTS[mark]}${arg(0)}`;
        }
        case 'mfenced': {
            const [open, close] = [node.getAttribute('open') ?? '(', node.getAttribute('close') ?? ')'].map(mark => OMML_FENCES[mark.trim()]);
            if (open === undefined || close === undefined) throw new Unsupported('괄호');
            const marks = [...(node.getAttribute('separators') ?? ',').replace(/\s/g, '')];
            const body = parts.map((part, i) => (i && marks.length ? ommlLatexText(marks[Math.min(i, marks.length) - 1], false) : '') + mathLatex(part)).join(' ');
            const only = parts.length === 1 ? mathCore(parts[0]) : null;
            if (open === '\\{' && close === '.' && only?.localName === 'mtable') return mathTable(only, 'cases');
            return `\\left${open} ${body} \\right${close} `;
        }
        case 'mtable': return mathTable(node);
        default: throw new Unsupported(node.localName);
    }
}

/** MathML → 한 줄 글자. 예: (a)/(b), x^2 */
export function mathmlToText(node) {
    if (node.nodeType !== 1) return node.nodeType === 3 || node.nodeType === 4 ? node.nodeValue.replace(MATH_INVISIBLE, '').trim() : '';
    const parts = Array.from(node.childNodes).filter(child => child.nodeType === 1);
    const part = i => (parts[i] ? mathmlToText(parts[i]) : '');
    const group = i => (/^[\p{L}\p{N}.]*$/u.test(part(i)) ? part(i) : `(${part(i)})`);
    switch (node.localName) {
        case 'annotation': case 'annotation-xml': case 'mphantom': return '';
        case 'semantics': return part(0);
        case 'mfrac': return `${group(0)}/${group(1)}`;
        case 'msqrt': return `√(${parts.map(mathmlToText).join('')})`;
        case 'mroot': return `${group(1)}√(${part(0)})`;
        case 'msup': case 'mover': return `${group(0)}^${group(1)}`;
        case 'msub': case 'munder': return `${group(0)}_${group(1)}`;
        case 'msubsup': case 'munderover': return `${group(0)}_${group(1)}^${group(2)}`;
        case 'mfenced': return `${node.getAttribute('open') ?? '('}${parts.map(mathmlToText).join(', ')}${node.getAttribute('close') ?? ')'}`;
        // 왼쪽 첨자는 글자 앞에 적는다. 예: _1^2C_6
        case 'mmultiscripts': {
            const at = parts.findIndex(child => child.localName === 'mprescripts');
            const marks = list => list.map((child, i) => (mathmlToText(child) ? `${i % 2 ? '^' : '_'}${mathmlToText(child)}` : '')).join('');
            return `${at < 0 ? '' : marks(parts.slice(at + 1))}${part(0)}${marks(parts.slice(1, at < 0 ? undefined : at))}`;
        }
        case 'mtable': return `[${parts.map(mathmlToText).join('; ')}]`;
        case 'mtr': return parts.map(mathmlToText).join(', ');
        // 분수 바로 뒤에 붙은 글자가 분모로 읽히지 않게 띄운다.
        default: return Array.from(node.childNodes).map((child, i, all) => mathmlToText(child)
            + (child.localName === 'mfrac' && /^[\p{L}\p{N}(√]/u.test(all[i + 1] ? mathmlToText(all[i + 1]) : '') ? ' ' : '')).join('');
    }
}

/**
 * MathML 수식 하나(math) → 공통 run 조각. 구조를 옮기지 못하면 함께 적힌 LaTeX 원문을 써 본다.
 * @returns {{text:string, equation?:string}} equation이 없으면 옮기지 못해 글자로 남긴 것이다.
 */
export function mathmlToRun(node) {
    const tex = Array.from(node.getElementsByTagName('*')).find(el => el.localName === 'annotation' && /^(application\/x-tex|TeX|LaTeX)$/i.test(el.getAttribute('encoding') || ''));
    for (const read of [() => mathLatex(node), () => tex?.textContent]) {
        try {
            const latex = (read() || '').replace(/\s+/g, ' ').trim();
            const result = latex ? latexToHwpScript(latex) : {};
            if (result.script) return { text: latex, equation: result.script };
        } catch (error) {
            if (!(error instanceof Unsupported)) throw error;
        }
    }
    return { text: mathmlToText(node).trim() || (tex?.textContent || '').trim() };
}
