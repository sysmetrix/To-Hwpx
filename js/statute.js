/* ===================================================================
 * [statute.js] 규정·법령 글의 조·항·호·목 구조 해석과 짝짓기
 * ===================================================================
 * 신구조문대비표(diff-table.js)가 쓴다. 줄 배열을 받아 나무로 만들고,
 * 현행과 개정안의 같은 층끼리만 순서를 지키며 짝짓는다.
 *
 * 짝짓는 기준은 번호와 내용 둘 다다. 번호만 보면 중간에 호 하나를 넣었을 때
 * 뒤의 호가 전부 "개정"으로 밀리고, 내용만 보면 크게 고친 조문을 놓친다.
 * ===================================================================*/

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳㉑㉒㉓㉔㉕㉖㉗㉘㉙㉚㉛㉜㉝㉞㉟㊱㊲㊳㊴㊵㊶㊷㊸㊹㊺㊻㊼㊽㊾㊿';
const BRANCH = '(?:\\s*의\\s*(\\d+))?';
// "제3조에 따라", "제3조 및 제4조"처럼 문장 속 인용으로 시작하는 줄은 조문 제목이 아니다.
const ARTICLE = new RegExp(`^제\\s*(\\d+)\\s*조${BRANCH}(?=\\s*[(（<]|\\s+(?!및|또는|내지|부터|까지|제\\s*\\d|각\\s*호|에|의)|$)\\s*(?:[(（]([^)）]*)[)）])?`);

/** 층이 낮을수록 바깥이다. 부칙의 조문은 번호를 새로 시작하므로 부칙 안에 둔다. */
const LEVELS = [
    { type: '부칙', test: /^부\s*칙(?=\s|[<(〈]|$)/ },
    { type: '장', test: new RegExp(`^제\\s*(\\d+)\\s*[편장절관]${BRANCH}(?=\\s|$)`) },
    { type: '조', test: ARTICLE },
    { type: '항', test: new RegExp(`^([${CIRCLED}])`) },
    // "2026. 12. 24."처럼 날짜로 시작하는 줄은 호가 아니다.
    { type: '호', test: new RegExp(`^(\\d{1,3})${BRANCH}\\.(?!\\s*\\d+\\s*\\.)(?=\\s)`) },
    { type: '목', test: new RegExp(`^([가-하])${BRANCH}\\.(?=\\s)`) },
    { type: '세', test: /^(\d{1,3})\)(?=\s)/ },
    { type: '세세', test: /^([가-하])\)(?=\s)/ },
];

/** 줄의 층과 번호. 표시가 없으면 앞줄에 딸린 글(level = Infinity)이다. */
export function classifyLine(line) {
    for (let level = 0; level < LEVELS.length; level++) {
        const m = LEVELS[level].test.exec(line);
        if (!m) continue;
        const { type } = LEVELS[level];
        const number = type === '부칙' ? '' : `${m[1]}${m[2] ? `의${m[2]}` : ''}`;
        return { level, type, number, title: type === '조' ? (m[3] || '').trim() : '', body: line.slice(m[0].length).trim() };
    }
    return { level: Infinity, type: '글', number: '', title: '', body: line };
}

export const isArticle = line => ARTICLE.test(line);

/** 줄 배열 → 나무. 장은 조를 품지 않는다(장이 바뀌어도 조 번호는 이어진다). */
export function parseStatute(lines) {
    const root = { level: -1, children: [] };
    const stack = [root];
    for (const text of lines) {
        const node = { ...classifyLine(text), text, children: [] };
        if (node.level !== Infinity) while (stack.length > 1 && stack.at(-1).level >= node.level) stack.pop();
        stack.at(-1).children.push(node);
        if (node.level !== Infinity && node.type !== '장') stack.push(node);
        else if (node.type === '장') stack.length = stack.findLastIndex(item => item.type === '부칙' || item === root) + 1;
    }
    return root.children;
}

/** 두 항목을 같은 것으로 볼 만한 정도. 0이면 짝이 아니다. */
function matchScore(a, b, similarity) {
    if (a.type !== b.type) return 0;
    const alike = similarity(a.body || a.text, b.body || b.text);
    if (a.type === '글') return alike >= 0.5 ? alike : 0;
    if (a.type === '부칙') return 0.5 + alike / 2;
    const sameTitle = !!a.title && a.title === b.title;
    // 조문은 번호가 곧 이름이다. 호·목은 번호가 쉽게 밀리므로 내용을 더 무겁게 본다.
    if (a.number === b.number) {
        if (a.type === '조' || a.type === '장') return 0.6 + 0.3 * alike + (sameTitle ? 0.2 : 0);
        return 0.3 + 0.8 * alike;
    }
    if (sameTitle && alike >= 0.5) return 0.4 + 0.6 * alike;
    return alike >= 0.7 ? alike : 0;
}

const flatten = node => [node.text, ...node.children.flatMap(flatten)];
const deepText = node => flatten(node).join('\n');

/**
 * 같은 층의 형제끼리 순서를 지키며 총점이 가장 높게 짝짓고, 짝마다 아래층으로 내려간다.
 * @returns {Array<{type:'same'|'changed'|'added'|'removed', old?:string, new?:string, renumbered?:boolean}>}
 */
export function alignStatutes(oldNodes, newNodes, tools) {
    const { similarity, normalize } = tools;
    const n = oldNodes.length, m = newNodes.length;
    const oldTexts = oldNodes.map(node => normalize(deepText(node))), newTexts = newNodes.map(node => normalize(deepText(node)));
    const score = oldNodes.map((a, i) => newNodes.map((b, j) => (oldTexts[i] === newTexts[j] ? 1.2 : matchScore(a, b, similarity))));
    const best = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
        best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], score[i][j] ? score[i][j] + best[i + 1][j + 1] : 0);
    }
    const rows = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
        if (i < n && j < m && score[i][j] && best[i][j] === score[i][j] + best[i + 1][j + 1]) {
            const a = oldNodes[i++], b = newNodes[j++];
            const same = normalize(a.text) === normalize(b.text);
            rows.push({ type: same ? 'same' : 'changed', old: a.text, new: b.text, ...(!same && a.number !== b.number && normalize(a.body) === normalize(b.body) ? { renumbered: true } : {}) });
            rows.push(...alignStatutes(a.children, b.children, tools));
        } else if (i < n && (j >= m || best[i][j] === best[i + 1][j])) {
            rows.push(...flatten(oldNodes[i++]).map(text => ({ type: 'removed', old: text })));
        } else {
            rows.push(...flatten(newNodes[j++]).map(text => ({ type: 'added', new: text })));
        }
    }
    return rows;
}
