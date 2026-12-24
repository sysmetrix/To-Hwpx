/* ===================================================================
 * [compare-page.js] 신구조문대비표 화면
 * ===================================================================
 * 비교 규칙은 diff-table.js, 문서 읽기는 parsers.js, HWPX 생성은 app.js가
 * 넘겨 준 함수를 쓴다. 이 파일은 화면만 맡는다. 문서 내용은 저장하지 않는다.
 * ===================================================================*/

import { buildComparisonTable } from './diff-table.js';

'use strict';

const SIDES = { old: '현행', new: '개정안' };
const PREVIEW_ROWS = 200;
const $ = id => document.getElementById(id);

const sources = { old: null, new: null };   // 파일에서 읽은 IR. 글을 직접 고치면 비운다.
const generation = { old: 0, new: 0 };
let callbacks = {};
let downloadUrl = '';

function element(tag, text = '', className = '') {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function clearResult() {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = '';
    $('compare-result').hidden = true;
    $('compare-result').replaceChildren();
}

function setStatus(message, isError = false) {
    $('compare-status').textContent = message;
    $('compare-status').classList.toggle('is-error', isError);
}

function syncSide(side) {
    const source = sources[side];
    $(`compare-${side}-name`).textContent = source ? source.name : '';
    $(`compare-${side}-clear`).hidden = !source;
    $(`compare-${side}-text`).disabled = !!source;
    $('compare-run').disabled = !['old', 'new'].every(key => sources[key] || $(`compare-${key}-text`).value.trim());
}

async function openFile(side, file) {
    if (!file) return;
    const turn = ++generation[side];
    clearResult();
    setStatus(`${SIDES[side]} 파일을 읽는 중입니다.`);
    try {
        const ir = await callbacks.readFile(file);
        if (turn !== generation[side]) return;   // 그사이 다른 파일을 골랐거나 비웠다
        sources[side] = { name: file.name, ir };
        setStatus('');
    } catch (error) {
        if (turn !== generation[side]) return;
        setStatus(`${SIDES[side]} 파일을 읽지 못했습니다. ${error.message}`, true);
    }
    syncSide(side);
}

function cellNode(tag, cell) {
    const node = element(tag);
    for (const run of cell.runs || [{ text: cell.text }]) {
        const span = element('span', run.text);
        span.classList.toggle('is-bold', !!run.bold);
        span.classList.toggle('is-underline', !!run.underline);
        node.append(span);
    }
    return node;
}

function renderResult({ ir, report }, blob, fileName, validation) {
    const host = $('compare-result');
    const { header, rows } = ir.blocks[0];
    const changes = report.changed + report.added + report.removed;

    const title = element('h2', changes ? '대비표를 만들었습니다' : '바뀐 곳이 없습니다');
    title.tabIndex = -1;
    const summary = element('p', `${report.unit} 단위로 비교: 고침 ${report.changed} · 신설 ${report.added} · 삭제 ${report.removed} · 그대로 ${report.same}`
        + (report.renumbered ? ` (번호만 밀린 곳 포함 ${report.renumbered})` : ''));
    summary.id = 'compare-summary';
    host.replaceChildren(title, summary);

    const warnings = [];
    if (!validation.pass) warnings.push(`파일 구조 검사에서 문제가 나왔습니다: ${validation.issues.slice(0, 3).join(' / ')}`);
    if (report.degraded) warnings.push('글이 너무 길어 순서대로만 짝지었습니다. 짝이 맞는지 꼭 확인하세요.');
    if (report.tables) warnings.push('문서 안의 표는 칸까지 비교하지 못해 "[표 N행]"으로 적었습니다. 표가 바뀌었는지는 직접 확인하세요.');
    for (const message of warnings) host.append(element('p', message, 'compare-warning'));

    downloadUrl = URL.createObjectURL(blob);
    const download = element('button', 'HWPX 내려받기', 'history-new-button');
    download.type = 'button';
    download.id = 'compare-download';
    download.addEventListener('click', () => callbacks.download(downloadUrl, fileName));
    host.append(download);

    const scroll = element('div', '', 'compare-preview');
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', '대비표 미리보기');
    const table = element('table');
    const head = element('thead');
    const headRow = element('tr');
    headRow.append(...header.map(cell => Object.assign(cellNode('th', cell), { scope: 'col' })));
    head.append(headRow);
    const body = element('tbody');
    for (const row of rows.slice(0, PREVIEW_ROWS)) {
        const line = element('tr');
        line.append(...row.map(cell => cellNode('td', cell)));
        body.append(line);
    }
    table.append(head, body);
    scroll.append(table);
    host.append(scroll);
    if (rows.length > PREVIEW_ROWS) host.append(element('p', `미리보기는 ${PREVIEW_ROWS}행까지 보여 줍니다. 파일에는 ${rows.length}행이 모두 들어 있습니다.`));
    host.hidden = false;
    title.focus();
}

async function run() {
    const button = $('compare-run');
    clearResult();
    button.disabled = true;
    setStatus('대비표를 만드는 중입니다.');
    const turns = { ...generation };
    try {
        await new Promise(resolve => setTimeout(resolve));   // 안내 문구를 먼저 그린다
        const pick = side => sources[side]?.ir ?? $(`compare-${side}-text`).value;
        const result = buildComparisonTable(pick('old'), pick('new'), {
            title: $('compare-title').value.trim(),
            includeUnchanged: !$('compare-changed-only').checked,
        });
        const { blob, validation } = await callbacks.render(result.ir);
        // 만드는 사이에 입력을 바꿨으면 옛 결과를 새 입력의 결과처럼 보여 주지 않는다.
        if (turns.old !== generation.old || turns.new !== generation.new) return setStatus('');
        setStatus('');
        renderResult(result, blob, `${callbacks.safeName(result.ir.title) || '신구조문대비표'}.hwpx`, validation);
    } catch (error) {
        setStatus(`대비표를 만들지 못했습니다. ${error.message}`, true);
    } finally { syncSide('old'); }
}

function clearSide(side) {
    generation[side]++;
    sources[side] = null;
    $(`compare-${side}-file`).value = '';
    clearResult();
    setStatus('');
    syncSide(side);
}

/** 상단의 초기화 버튼이 부른다. */
export function resetComparePage() {
    for (const side of Object.keys(SIDES)) { $(`compare-${side}-text`).value = ''; clearSide(side); }
    $('compare-title').value = '';
    $('compare-changed-only').checked = false;
}

export function initComparePage(options) {
    callbacks = options;
    for (const side of Object.keys(SIDES)) {
        const input = $(`compare-${side}-file`);
        const card = $(`compare-${side}`);
        $(`compare-${side}-pick`).addEventListener('click', () => input.click());
        input.addEventListener('change', () => { openFile(side, input.files[0]); input.value = ''; });
        $(`compare-${side}-clear`).addEventListener('click', () => { clearSide(side); $(`compare-${side}-pick`).focus(); });
        $(`compare-${side}-text`).addEventListener('input', () => { generation[side]++; clearResult(); syncSide(side); });
        card.addEventListener('dragover', event => { event.preventDefault(); card.classList.add('is-over'); });
        card.addEventListener('dragleave', () => card.classList.remove('is-over'));
        card.addEventListener('drop', event => {
            event.preventDefault();
            card.classList.remove('is-over');
            openFile(side, event.dataTransfer.files[0]);
        });
        syncSide(side);
    }
    for (const id of ['compare-title', 'compare-changed-only']) $(id).addEventListener('input', clearResult);
    $('compare-run').addEventListener('click', run);
}
