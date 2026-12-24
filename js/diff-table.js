/* ===================================================================
 * [diff-table.js] 신구조문대비표 생성
 * ===================================================================
 * 규정·법령·지침을 고칠 때 늘 따라붙는 산출물이다. 현행과 개정안을 나란히
 * 놓아 무엇이 바뀌었는지 보이게 한다.
 *
 * 법제처 실무 기준 중 이 모듈이 지키는 것:
 *   - **현행을 기준으로 순서를 잡는다.** 현행 조문 순서대로 내려가며
 *     개정안을 맞춰 놓는다. 개정안 기준으로 정렬하면 현행에서 사라진
 *     조문이 표에서 빠져 "무엇이 없어졌는지"를 볼 수 없다.
 *   - 새로 만든 항목은 현행 칸에 `<신설>`, 없앤 항목은 개정안 칸에 `<삭제>`.
 *   - 바뀌지 않은 항목도 그대로 둔다. 문맥이 없으면 대비표를 읽을 수 없다.
 *
 * 비교 단위는 글의 모양에 따라 고른다.
 *   - 제N조가 있으면 조·항·호·목의 구조로 읽어 같은 층끼리 맞춘다(statute.js).
 *   - 없으면 문단(줄) 단위로 맞춘다.
 * ===================================================================*/

import { alignStatutes, isArticle, parseStatute } from './statute.js';

'use strict';

/** 비교용 정규화 — 공백 차이만으로 "바뀜"이 되면 표가 잡음으로 찬다. */
function normalize(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
}

/**
 * IR 또는 문자열을 비교 단위(문단) 배열로 만든다.
 * 빈 줄은 버린다 — 대비표에서 빈 행은 의미가 없다.
 */
export function toUnits(source) {
    if (typeof source === 'string') {
        return source.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    }
    const blocks = source?.blocks || [];
    const out = [];
    const push = (t) => { const v = String(t || '').trim(); if (v) out.push(v); };

    for (const b of blocks) {
        if (!b) continue;
        switch (b.type) {
            case 'para': case 'heading': case 'quote': {
                const text = Array.isArray(b.runs)
                    ? b.runs.map(r => r.text || '').join('')
                    : (b.text || '');
                // 파서가 여러 줄을 한 문단으로 묶어 넘기므로 줄로 편다.
                for (const line of String(text).split(/\r?\n/)) push(line);
                break;
            }
            case 'list': {
                // 번호도 내용이다. 렌더러와 같은 모양으로 되살려야 '1.'을 '2.'로 고친 것이 보인다.
                const counts = [];
                for (const it of b.items || []) {
                    const level = it.level || 0;
                    counts.length = level + 1;
                    const ordered = typeof it === 'object' && (it.ordered ?? b.ordered);
                    counts[level] = ordered ? it.marker ?? (Number(counts[level]) || 0) + 1 : 0;
                    push(`${!ordered ? '' : typeof counts[level] === 'string' ? `${counts[level]} ` : `${counts[level]}. `}${typeof it === 'string' ? it : it.text}`);
                }
                break;
            }
            case 'code':
                for (const line of String(b.text || '').split(/\r?\n/)) push(line);
                break;
            case 'table':
                // 표는 문단 대비의 단위가 아니다. 셀을 줄로 펴면 대비표가
                // 원문과 전혀 다른 모양이 되므로 한 행으로만 요약한다.
                push(`[표 ${(b.rows || []).length + (b.header ? 1 : 0)}행]`);
                break;
            default:
                if (b.text) push(b.text);
        }
    }
    return out;
}

/**
 * 최장 공통 부분 수열(LCS)로 두 목록을 맞춘다.
 *
 * 단순 순서 비교(i번째끼리 비교)를 쓰면 한 줄만 삽입돼도 그 뒤가 전부
 * "바뀜"으로 밀린다. 대비표에서 그건 치명적이다 — 실제로 한 줄 고쳤는데
 * 표 전체가 빨갛게 나온다.
 *
 * @returns {Array<{type:'same'|'changed'|'added'|'removed', old?:string, new?:string}>}
 */
function alignByLcs(oldUnits, newUnits) {
    const a = oldUnits.map(normalize);
    const b = newUnits.map(normalize);
    const n = a.length, m = b.length;

    // 표본이 아주 크면 O(n*m) 표가 메모리를 먹는다. 실무 대비표 규모를
    // 넘어서면 정렬을 포기하고 순서 비교로 내려간다(그 사실을 호출자가 안다).
    if (n * m > 4_000_000) return null;

    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }

    const rows = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            rows.push({ type: 'same', old: oldUnits[i], new: newUnits[j] });
            i++; j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            rows.push({ type: 'removed', old: oldUnits[i] });
            i++;
        } else {
            rows.push({ type: 'added', new: newUnits[j] });
            j++;
        }
    }
    while (i < n) rows.push({ type: 'removed', old: oldUnits[i++] });
    while (j < m) rows.push({ type: 'added', new: newUnits[j++] });
    return rows;
}

/** 「제3조의2」에서 조문 번호만 뽑는다. 없으면 null. */
function articleKey(text) {
    const m = /^제\s*(\d+)\s*조(?:\s*의\s*(\d+))?/.exec(String(text || '').trim());
    return m ? `${m[1]}${m[2] ? '-' + m[2] : ''}` : null;
}

/** 글자 이중자 기반 유사도(Dice). 0~1. */
function similarity(a, b) {
    const s1 = normalize(a), s2 = normalize(b);
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1;
    if (s1.length < 2 || s2.length < 2) return s1 === s2 ? 1 : 0;

    const grams = new Map();
    for (let i = 0; i < s1.length - 1; i++) {
        const g = s1.slice(i, i + 2);
        grams.set(g, (grams.get(g) || 0) + 1);
    }
    let hits = 0;
    for (let i = 0; i < s2.length - 1; i++) {
        const g = s2.slice(i, i + 2);
        const c = grams.get(g);
        if (c > 0) { grams.set(g, c - 1); hits++; }
    }
    return (2 * hits) / (s1.length - 1 + s2.length - 1);
}

/** 이 정도는 닮아야 "같은 조문을 고친 것"으로 본다. */
const PAIR_THRESHOLD = 0.5;

/**
 * 두 항목이 **같은 것의 개정**인지 판단한다.
 *
 * 조문 번호가 같으면 같은 조문이다(내용이 크게 바뀌어도). 번호가 없거나
 * 다르면 본문 유사도로 본다.
 */
function isSameItem(oldText, newText) {
    const ko = articleKey(oldText), kn = articleKey(newText);
    if (ko && kn) return ko === kn;
    if (ko !== null || kn !== null) return false;   // 한쪽만 조문이면 다른 것
    return similarity(oldText, newText) >= PAIR_THRESHOLD;
}

/**
 * 붙어 있는 삭제/신설을 "고침"으로 합친다 — **같은 항목일 때만.**
 *
 * LCS는 한 줄을 고친 것을 (삭제 + 신설)로 본다. 그것이 같은 행의 좌우여야
 * 읽힌다. 그러나 **아무 삭제와 아무 신설을 붙이면 안 된다.** 실제로 그렇게
 * 했다가 "제4조(문서의 보존)"과 "제2조의2(개방형 문서)"가 한 행에 놓였다 —
 * 서로 아무 관계가 없는데 개정된 것처럼 보인다. 법령 문서에서 그런 표는
 * 없느니만 못하다.
 *
 * 그래서 인접 쌍만 보지 않고, 삭제 항목마다 뒤따르는 신설 후보 중에서
 * 같은 조문(또는 충분히 닮은 문장)을 찾아 짝짓는다.
 */
function pairEdits(rows) {
    const used = new Set();
    const out = [];

    for (let k = 0; k < rows.length; k++) {
        if (used.has(k)) continue;
        const cur = rows[k];

        if (cur.type !== 'removed') { out.push(cur); continue; }

        // 뒤쪽의 연속된 편집 구간에서만 짝을 찾는다. 멀리 떨어진 항목과
        // 묶으면 현행 순서가 무너진다(대비표는 현행 순서가 기준이다).
        let partner = -1;
        for (let j = k + 1; j < rows.length; j++) {
            if (rows[j].type === 'same') break;          // 편집 구간 종료
            if (used.has(j) || rows[j].type !== 'added') continue;
            if (isSameItem(cur.old, rows[j].new)) { partner = j; break; }
        }

        if (partner >= 0) {
            used.add(partner);
            out.push({ type: 'changed', old: cur.old, new: rows[partner].new });
        } else {
            out.push(cur);
        }
    }

    return out;
}

/**
 * 고친 낱말만 표시한다: 현행은 밑줄, 개정안은 굵은 밑줄.
 * 칸 전체를 굵게 하면 긴 항에서 무엇이 바뀌었는지 다시 읽어 찾아야 한다.
 */
function changedCells(oldText, newText) {
    const a = oldText.match(/\s+|[^\s]+/g) || [], b = newText.match(/\s+|[^\s]+/g) || [];
    const whole = () => [{ text: oldText }, { text: newText, runs: [{ text: newText, bold: true }] }];
    // 거의 다 바뀐 글은 낱말 표시가 오히려 어지럽다.
    if (a.length * b.length > 1_000_000 || similarity(oldText, newText) < 0.4) return whole();
    const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
    const left = [], right = [];
    const add = (runs, text, changed) => {
        const last = runs.at(-1);
        if (last && last.changed === changed) last.text += text; else runs.push({ text, changed });
    };
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) { add(left, a[i++], false); add(right, b[j++], false); }
        else if (j >= b.length || (i < a.length && dp[i + 1][j] >= dp[i][j + 1])) add(left, a[i++], true);
        else add(right, b[j++], true);
    }
    // 고친 낱말 사이의 빈칸만 떼어 놓으면 밑줄이 끊긴다. 앞뒤가 모두 고친 글이면 함께 묶는다.
    const joined = list => list.reduce((out, run, k) => {
        const changed = run.changed || (!run.text.trim() && !!list[k - 1]?.changed && !!list[k + 1]?.changed);
        if (out.at(-1)?.changed === changed) out.at(-1).text += run.text; else out.push({ text: run.text, changed });
        return out;
    }, []);
    const runs = (list, bold) => joined(list).map(({ text, changed }) => (changed ? { text, underline: true, ...(bold ? { bold: true } : {}) } : { text }));
    return [{ text: oldText, runs: runs(left, false) }, { text: newText, runs: runs(right, true) }];
}

const MARK_NEW = '<신설>';
const MARK_DELETED = '<삭제>';

/**
 * 신구조문대비표 IR을 만든다.
 *
 * @param {object|string} oldSource 현행
 * @param {object|string} newSource 개정안
 * @param {{title?:string, includeUnchanged?:boolean}} [options]
 * @returns {{ir:object, report:object}}
 */
export function buildComparisonTable(oldSource, newSource, options = {}) {
    const oldUnits = toUnits(oldSource);
    const newUnits = toUnits(newSource);

    const articleCounts = [oldUnits, newUnits].map(units => units.filter(isArticle).length);
    const structured = articleCounts.every((count, i) => count > 0 || ![oldUnits, newUnits][i].length)
        && articleCounts[0] + articleCounts[1] > 0 && Math.max(...articleCounts) <= 1000;
    let rows = structured
        ? alignStatutes(parseStatute(oldUnits), parseStatute(newUnits), { similarity, normalize })
        : alignByLcs(oldUnits, newUnits);
    const degraded = rows === null;
    if (degraded) {
        // 정렬을 포기한 경로 — 순서대로 짝짓는다. 정확도가 낮다는 사실을
        // report에 남겨 호출자가 사용자에게 알릴 수 있게 한다.
        const len = Math.max(oldUnits.length, newUnits.length);
        rows = [];
        for (let i = 0; i < len; i++) {
            const o = oldUnits[i], nu = newUnits[i];
            if (o === undefined) rows.push({ type: 'added', new: nu });
            else if (nu === undefined) rows.push({ type: 'removed', old: o });
            else if (normalize(o) === normalize(nu)) rows.push({ type: 'same', old: o, new: nu });
            else rows.push({ type: 'changed', old: o, new: nu });
        }
    } else if (!structured) {
        rows = pairEdits(rows);
    }

    const includeUnchanged = options.includeUnchanged !== false;
    const shown = includeUnchanged ? rows : rows.filter(r => r.type !== 'same');

    const report = {
        oldUnits: oldUnits.length,
        newUnits: newUnits.length,
        same: rows.filter(r => r.type === 'same').length,
        changed: rows.filter(r => r.type === 'changed').length,
        added: rows.filter(r => r.type === 'added').length,
        removed: rows.filter(r => r.type === 'removed').length,
        degraded,
        tables: [...oldUnits, ...newUnits].filter(unit => /^\[표 \d+행\]$/.test(unit)).length,
        unit: structured ? '조·항·호' : '문단',
        renumbered: rows.filter(r => r.renumbered).length,
        articles: rows.filter(r => isArticle(r.old || r.new || '')).length,
    };

    // 바뀐 쪽만 굵게 표시한다. 양쪽을 다 굵게 하면 무엇이 바뀐 건지 안 보인다.
    const cell = (text, emphasize) => (
        emphasize
            ? { text: String(text), runs: [{ text: String(text), bold: true }] }
            : { text: String(text) }
    );

    const tableRows = shown.map(r => {
        switch (r.type) {
            case 'same':
                return [cell(r.old, false), cell(r.new, false)];
            case 'changed':
                return changedCells(r.old, r.new);
            case 'added':
                return [cell(MARK_NEW, false), cell(r.new, true)];
            case 'removed':
                return [cell(r.old, false), cell(MARK_DELETED, true)];
            default:
                return [cell('', false), cell('', false)];
        }
    });

    const blocks = [
        {
            type: 'table',
            header: [cell('현 행', true), cell('개 정 안', true)],
            rows: tableRows.length ? tableRows : [[cell('(내용 없음)', false), cell('(내용 없음)', false)]],
        },
    ];

    return {
        ir: {
            title: options.title || '신구조문대비표',
            doc_type: 'plain',
            blocks,
        },
        report,
    };
}

export const COMPARISON_MARKS = Object.freeze({ added: MARK_NEW, removed: MARK_DELETED });
