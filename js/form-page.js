/* ===================================================================
 * [form-page.js] 양식의 누름틀 채우기 화면
 * ===================================================================
 * 읽기와 채우기는 template.js가 한다. 명령줄·MCP와 같은 함수다.
 * 이 파일은 화면만 맡는다. 양식과 적은 글은 저장하지 않는다.
 * ===================================================================*/

'use strict';

const $ = id => document.getElementById(id);

let form = null;          // {name, bytes, fields, inputs: Map<누름틀 이름, textarea>}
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

function setStatus(message, isError = false) {
    $('form-status').textContent = message;
    $('form-status').classList.toggle('is-error', isError);
}

/** 양식에 원래 있던 글과 달라진 칸만 모은다. */
function changedValues() {
    const values = Object.create(null);
    for (const field of form?.fields || []) {
        const input = form.inputs.get(field.name);
        if (input && input.value !== field.value) values[field.name] = input.value;
    }
    return values;
}

function sync() {
    $('form-name').textContent = form ? form.name : '';
    $('form-clear').hidden = !form;
    $('form-fields').hidden = !form?.inputs.size;
    $('form-run').hidden = !form?.inputs.size;
    $('form-run').disabled = !form || !Object.keys(changedValues()).length;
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

async function openFile(file) {
    if (!file) return;
    const turn = ++generation;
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

function renderResult(result, blob, newIssues) {
    const host = $('form-result');
    const title = element('h2', `누름틀 ${result.filled.length}개를 채웠습니다`);
    title.tabIndex = -1;
    host.replaceChildren(title);
    const blank = form.fields.filter(field => field.fillable && !form.inputs.get(field.name).value.trim()).map(field => field.name);
    if (blank.length) host.append(element('p', `비워 둔 칸: ${blank.join(', ')}`, 'compare-warning'));
    if (newIssues.length) host.append(element('p', `파일 구조 검사에서 문제가 나왔습니다: ${newIssues.slice(0, 3).join(' / ')}`, 'compare-warning'));
    host.append(element('p', '채운 칸 말고는 원본 양식 그대로입니다. 글이 칸보다 길면 줄이 늘 수 있으니 한글에서 확인하세요.'));
    downloadUrl = URL.createObjectURL(blob);
    const fileName = `${callbacks.safeName(form.name.replace(/\.hwpx$/i, '')) || '양식'}_작성.hwpx`;
    const download = element('button', 'HWPX 내려받기', 'history-new-button');
    download.type = 'button';
    download.id = 'form-download';
    download.addEventListener('click', () => callbacks.download(downloadUrl, fileName));
    host.append(download);
    host.hidden = false;
    title.focus();
}

async function run() {
    clearResult();
    const turn = generation;
    $('form-run').disabled = true;
    setStatus('양식을 채우는 중입니다.');
    try {
        const { fillFields } = await import('./template.js');
        const result = await fillFields(form.bytes, changedValues());
        // 양식에 원래 있던 문제는 채우기 탓이 아니다. 새로 생긴 것만 알린다.
        const before = new Set((await callbacks.validate(form.bytes)).issues);
        const newIssues = (await callbacks.validate(result.bytes)).issues.filter(issue => !before.has(issue));
        if (turn !== generation) return;
        setStatus('');
        renderResult(result, callbacks.toBlob(result.bytes), newIssues);
    } catch (error) {
        if (turn === generation) setStatus(`양식을 채우지 못했습니다. ${error.message}`, true);
    } finally { sync(); }
}

/** 상단의 초기화 버튼도 부른다. */
export function resetFormPage() {
    generation++;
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
    $('form-run').addEventListener('click', run);
    sync();
}
