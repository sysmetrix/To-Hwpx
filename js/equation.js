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

/** 한글이 다시 계산하기 전까지 쓰는 크기 추정값(HWPUNIT). 겹치지 않게 넉넉히 잡는다. */
export function estimateEquationSize(script, basePt = 12) {
    const unit = basePt * 100;
    const lines = script.split('#').length;
    const depth = (script.match(/\bover\b|\batop\b/g) || []).length ? 1 : 0;
    const limits = /\b(sum|prod|int|dint|tint|oint|lim)\b/.test(script) ? 0.8 : 0;
    const widest = Math.max(...script.split('#').map(line => line
        .replace(/\b(over|left|right|sqrt|root|of|rm|bold|matrix|[pbd]matrix|cases|eqalign|hat|bar|vec|dot|ddot|tilde|under|atop)\b/g, '')
        .replace(/\b[A-Za-z]{2,}\b/g, 'M').replace(/[{}\s^_&"]/g, '').length));
    const height = Math.round(unit * 1.15 * lines * (1 + depth * 1.1 + limits));
    return { width: Math.max(unit, Math.round(unit * 0.62 * widest)), height, baseLine: depth || limits ? 62 : 85 };
}
