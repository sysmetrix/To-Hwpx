/* ===================================================================
 * [form-page.js] 양식의 누름틀 채우기 화면
 * ===================================================================
 * 읽기와 채우기는 template.js가 한다. 명령줄·MCP와 같은 함수다.
 * 이 파일은 화면만 맡는다. 양식과 적은 글은 저장하지 않는다.
 * ===================================================================*/

'use strict';

const $ = id => document.getElementById(id);

// 한 번에 만들 수 있는 양. 브라우저 메모리에 다 들고 있어야 ZIP으로 묶을 수 있다.
const MAX_COPIES = 500;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;

let form = null;          // {name, bytes, fields, inputs: Map<누름틀 이름, textarea>}
let roster = null;        // {name, sheet, headers, columns, entries, typed: Map<누름틀 이름, 명단을 넣기 전 글>}
let generation = 0;       // 파일이나 글이 바뀌면 올라간다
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
    $('form-result').hidden = true;
    $('form-result').replaceChildren();
}

function setStatus(message, isError = false, id = 'form-status') {
    $(id).textContent = message;
    $(id).classList.toggle('is-error', isError);
}
const setRosterStatus = (message, isError) => setStatus(message, isError, 'form-roster-status');

/** 양식에 원래 있던 글과 달라진 칸만 모은다. 명단이 채우는 칸은 뺀다. */
function changedValues() {
    const values = Object.create(null);
    for (const field of form?.fields || []) {
        const input = form.inputs.get(field.name);
        if (input && !roster?.columns.has(field.name) && input.value !== field.value) values[field.name] = input.value;
    }
    return values;
}

function sync() {
    $('form-name').textContent = form ? form.name : '';
    $('form-clear').hidden = !form;
    $('form-fields').hidden = !form?.inputs.size;
    $('form-run').hidden = !form?.inputs.size;
    $('form-run').disabled = !form || (!roster && !Object.keys(changedValues()).length);
    $('form-run').textContent = roster ? `${roster.entries.length}장 만들기` : '채운 양식 만들기';
    $('form-roster-clear').hidden = !roster;
    $('form-roster-output').hidden = !roster;
    $('form-roster-naming').hidden = !roster || $('form-roster-bundle').value === 'single';
    $('form-roster-notes').hidden = !$('form-roster-notes').childElementCount;
}

function renderFields() {
    const host = $('form-field-list');
    host.replaceChildren();
    form.fields.filter(field => field.fillable).forEach((field, index) => {
        const row = element('div', '', 'form-field');
        const label = element('label', field.name || '(이름 없는 누름틀)');
        label.htmlFor = `form-field-${index}`;
        if (field.count > 1) label.append(element('small', `${field.count}곳에 같이 들어감`));
        const input = element('textarea', '', 'paste-textarea');
        input.id = label.htmlFor;
        input.rows = field.value.includes('\n') ? 3 : 1;
        input.value = field.value;
        row.append(label);
        if (field.guide && field.guide !== field.name) {
            const guide = element('p', field.guide);
            guide.id = `${input.id}-guide`;
            input.setAttribute('aria-describedby', guide.id);
            row.append(guide);
        }
        input.addEventListener('input', () => { generation++; clearResult(); setStatus(''); sync(); });
        row.append(input);
        form.inputs.set(field.name, input);
        host.append(row);
    });
    const locked = form.fields.filter(field => !field.fillable).map(field => field.name);
    $('form-locked').textContent = locked.length ? `표나 여러 문단이 들어 있어 여기서 채울 수 없는 누름틀: ${locked.join(', ')}` : '';
}

/** 명단을 빼고, 명단이 채우던 칸에 전에 적은 글을 되돌린다. */
function removeRoster() {
    for (const [name, text] of roster?.typed || []) {
        const input = form?.inputs.get(name);
        if (input) { input.value = text; input.disabled = false; }
    }
    roster = null;
    $('form-roster-notes').replaceChildren();
    $('form-roster-name').replaceChildren();
    setRosterStatus('');
}

function showRoster(name, found, emptyFormulas) {
    roster = { name, ...found, typed: new Map() };
    const first = roster.entries[0];
    for (const [field, column] of roster.columns) {
        const input = form.inputs.get(field);
        roster.typed.set(field, input.value);
        input.value = first[column];
        input.disabled = true;
    }
    const picker = $('form-roster-name');
    roster.headers.forEach((text, column) => {
        if (text) picker.append(new Option(text, String(column)));
    });
    const used = [...roster.columns.values()];
    picker.value = String(used.find(column => /이름|성명|성함/.test(roster.headers[column])) ?? used[0]);

    setRosterStatus(`${roster.name}${roster.sheet ? ` '${roster.sheet}' 시트` : ''}에서 ${roster.entries.length}줄을 찾았습니다. 아래 칸에는 첫 줄의 글이 보입니다.`);
    const values = roster.entries.flatMap(row => used.map(column => row[column]));
    const blanks = values.filter(value => !value).length;
    const broken = values.filter(value => /^-?\d(\.\d+)?E\+\d+$|^#+$|^#(REF|N\/A|VALUE|DIV\/0|NAME|NULL|NUM)[!?]?$/i.test(value));
    const rest = [...form.inputs.keys()].filter(field => !roster.columns.has(field));
    const notes = [
        `명단에서 채우는 칸: ${[...roster.columns.keys()].join(', ')}`,
        rest.length && `명단에 없는 칸: ${rest.join(', ')}`,
        roster.unused.length && `쓰지 않는 열: ${roster.unused.join(', ')}`,
        roster.repeated.length && `이름이 같은 열이 여럿이라 첫 열만 씁니다: ${roster.repeated.join(', ')}`,
        blanks && `명단의 빈칸 ${blanks}개는 빈칸으로 둡니다.`,
        broken.length && `엑셀에서 숫자가 줄었거나 오류인 칸이 ${broken.length}개 있습니다(예: ${broken[0]}). 엑셀에서 글자로 바꾼 뒤 다시 넣어 주세요.`,
        emptyFormulas && `계산값이 없는 수식 칸이 ${emptyFormulas}개 있습니다. 엑셀에서 열어 저장한 뒤 다시 넣어 주세요.`,
    ].filter(Boolean);
    $('form-roster-notes').replaceChildren(...notes.map(text => element('li', text)));
}

async function openRoster(file) {
    if (!file || !form) return;
    const turn = ++generation;
    removeRoster();
    clearResult();
    setStatus('');
    setRosterStatus('명단을 읽는 중입니다.');
    sync();
    try {
        const [{ sheets, emptyFormulas }, { matchRoster }] = await Promise.all([callbacks.readRoster(file), import('./template.js')]);
        if (turn !== generation) return;
        const names = [...form.inputs.keys()];
        const found = matchRoster(sheets, names);
        if (!found) throw new Error(`칸 이름과 같은 열이 없습니다. 열 이름을 이렇게 적어 주세요: ${names.join(', ')}`);
        const count = found.entries.length;
        if (!count) throw new Error('열 이름 아래에 채울 줄이 없습니다.');
        if (count > MAX_COPIES) throw new Error(`한 번에 ${MAX_COPIES}장까지 만들 수 있습니다. 명단이 ${count}줄이니 나누어 넣어 주세요.`);
        if (count * form.bytes.length > MAX_TOTAL_BYTES) throw new Error(`양식이 커서 한 번에 ${Math.floor(MAX_TOTAL_BYTES / form.bytes.length)}장까지 만들 수 있습니다. 명단을 나누어 넣어 주세요.`);
        showRoster(file.name, found, emptyFormulas);
    } catch (error) {
        if (turn !== generation) return;
        setRosterStatus(`명단을 쓰지 못했습니다. ${error.message}`, true);
    }
    sync();
}

/** 칸 이름만 적힌 CSV. 엑셀이 한글을 바로 읽도록 앞에 BOM을 붙인다. */
function downloadRosterSample() {
    const cell = text => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
    const url = URL.createObjectURL(new Blob([`\uFEFF${[...form.inputs.keys()].map(cell).join(',')}\r\n`], { type: 'text/csv;charset=utf-8' }));
    callbacks.download(url, `${baseName()}_명단.csv`);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const baseName = () => callbacks.safeName(form.name.replace(/\.hwpx$/i, '')) || '양식';

async function openFile(file) {
    if (!file) return;
    const turn = ++generation;
    removeRoster();
    form = null;
    clearResult();
    sync();
    setStatus('양식을 읽는 중입니다.');
    try {
        const bytes = await callbacks.readFile(file);
        const { listFields } = await import('./template.js');
        const fields = await listFields(bytes);
        if (turn !== generation) return;   // 그사이 다른 파일을 골랐거나 비웠다
        form = { name: file.name, bytes, fields, inputs: new Map() };
        renderFields();
        setStatus(!fields.length ? '이 양식에는 누름틀이 없습니다. 한글의 [입력 → 필드 입력]으로 누름틀을 만든 양식만 채울 수 있습니다.'
            : form.inputs.size ? `누름틀 ${form.inputs.size}개를 찾았습니다. 채울 칸에 글을 적으세요.`
                : '여기서 채울 수 있는 누름틀이 없습니다. 표나 여러 문단이 든 누름틀은 한글에서 채워 주세요.', !form.inputs.size);
    } catch (error) {
        if (turn !== generation) return;
        setStatus(`양식을 읽지 못했습니다. ${error.message}`, true);
    }
    sync();
}

function renderResult({ heading, label, blob, fileName, newIssues }) {
    const host = $('form-result');
    const title = element('h2', heading);
    title.tabIndex = -1;
    host.replaceChildren(title);
    const blank = form.fields.filter(field => field.fillable && !roster?.columns.has(field.name) && !form.inputs.get(field.name).value.trim()).map(field => field.name);
    if (blank.length) host.append(element('p', `비워 둔 칸: ${blank.join(', ')}`, 'compare-warning'));
    if (newIssues.length) host.append(element('p', `파일 구조 검사에서 문제가 나왔습니다: ${newIssues.slice(0, 3).join(' / ')}`, 'compare-warning'));
    host.append(element('p', '채운 칸 말고는 원본 양식 그대로입니다. 글이 칸보다 길면 줄이 늘 수 있으니 한글에서 확인하세요.'));
    downloadUrl = URL.createObjectURL(blob);
    const download = element('button', label, 'history-new-button');
    download.type = 'button';
    download.id = 'form-download';
    download.addEventListener('click', () => callbacks.download(downloadUrl, fileName));
    host.append(download);
    host.hidden = false;
    title.focus();
}

/** 명단 한 줄의 글. 명단에 없는 칸은 화면에 적은 글을 쓴다. */
function rowValues(row, typed) {
    const values = Object.assign(Object.create(null), typed);
    for (const [field, column] of roster.columns) values[field] = row[column];
    return values;
}

/** 명단 전체를 한 문서로 잇는다. */
async function fillTogether(typed, before) {
    const { fillCopies } = await import('./template.js');
    const { entries } = roster;
    const { bytes } = await fillCopies(form.bytes, entries.map(row => rowValues(row, typed)));
    return {
        heading: `${entries.length}장을 한 문서로 만들었습니다`, label: 'HWPX 내려받기', blob: callbacks.toBlob(bytes),
        fileName: `${baseName()}_${entries.length}장.hwpx`,
        newIssues: (await callbacks.validate(bytes)).issues.filter(issue => !before.has(issue)),
    };
}

/** 명단 한 줄에 한 장씩 만들어 ZIP으로 묶는다. 그사이 칸이나 파일이 바뀌면 멈춘다. */
async function fillRoster(fill, typed, turn) {
    const { requireZip } = await import('./core/runtime.js');
    const zip = new (requireZip())();
    const { entries } = roster;
    const nameColumn = Number($('form-roster-name').value);
    const digits = Math.max(2, String(entries.length).length);
    const newIssues = [];
    for (const [index, row] of entries.entries()) {
        if (turn !== generation) return null;
        setStatus(`${entries.length}장 가운데 ${index + 1}번째를 만드는 중입니다.`);
        const result = await fill(rowValues(row, typed));
        const label = callbacks.safeName(row[nameColumn].replace(/\s+/g, ' ')).slice(0, 60);
        const fileName = `${String(index + 1).padStart(digits, '0')}${label ? `_${label}` : ''}.hwpx`;
        zip.file(fileName, result.bytes);
        newIssues.push(...result.newIssues.map(issue => `${fileName} ${issue}`));
    }
    // HWPX는 이미 압축돼 있어 다시 줄이지 않는다.
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    return { heading: `${entries.length}장을 만들었습니다`, label: 'ZIP 내려받기', blob, fileName: `${baseName()}_${entries.length}장.zip`, newIssues };
}

async function run() {
    clearResult();
    const turn = generation;
    $('form-run').disabled = true;
    setStatus('양식을 채우는 중입니다.');
    try {
        const { fillFields } = await import('./template.js');
        const typed = changedValues();
        // 양식에 원래 있던 문제는 채우기 탓이 아니다. 새로 생긴 것만 알린다.
        const before = new Set((await callbacks.validate(form.bytes)).issues);
        const fill = async values => {
            const result = await fillFields(form.bytes, values);
            return { ...result, newIssues: (await callbacks.validate(result.bytes)).issues.filter(issue => !before.has(issue)) };
        };
        const single = roster && $('form-roster-bundle').value === 'single';
        const done = single ? await fillTogether(typed, before) : roster ? await fillRoster(fill, typed, turn) : await fill(typed).then(result => ({
            heading: `누름틀 ${result.filled.length}개를 채웠습니다`, label: 'HWPX 내려받기',
            blob: callbacks.toBlob(result.bytes), fileName: `${baseName()}_작성.hwpx`, newIssues: result.newIssues,
        }));
        if (!done || turn !== generation) return;
        setStatus('');
        renderResult(done);
    } catch (error) {
        if (turn === generation) setStatus(`양식을 채우지 못했습니다. ${error.message}`, true);
    } finally { sync(); }
}

/** 상단의 초기화 버튼도 부른다. */
export function resetFormPage() {
    generation++;
    removeRoster();
    form = null;
    $('form-file').value = '';
    $('form-field-list').replaceChildren();
    $('form-locked').textContent = '';
    clearResult();
    setStatus('');
    sync();
}

export function initFormPage(options) {
    callbacks = options;
    const input = $('form-file');
    const card = $('form-source');
    $('form-pick').addEventListener('click', () => input.click());
    input.addEventListener('change', () => { openFile(input.files[0]); input.value = ''; });
    $('form-clear').addEventListener('click', () => { resetFormPage(); $('form-pick').focus(); });
    card.addEventListener('dragover', event => { event.preventDefault(); card.classList.add('is-over'); });
    card.addEventListener('dragleave', () => card.classList.remove('is-over'));
    card.addEventListener('drop', event => {
        event.preventDefault();
        card.classList.remove('is-over');
        openFile(event.dataTransfer.files[0]);
    });
    const rosterInput = $('form-roster-file');
    $('form-roster-pick').addEventListener('click', () => rosterInput.click());
    $('form-roster-sample').addEventListener('click', downloadRosterSample);
    rosterInput.addEventListener('change', () => { openRoster(rosterInput.files[0]); rosterInput.value = ''; });
    $('form-roster-clear').addEventListener('click', () => {
        generation++;
        removeRoster();
        clearResult();
        setStatus('');
        sync();
        $('form-roster-pick').focus();
    });
    for (const id of ['form-roster-name', 'form-roster-bundle']) {
        $(id).addEventListener('change', () => { generation++; clearResult(); setStatus(''); sync(); });
    }
    $('form-run').addEventListener('click', run);
    sync();
}
