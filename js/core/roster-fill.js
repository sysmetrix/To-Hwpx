/* ===================================================================
 * [core/roster-fill.js]  명단으로 양식 여러 장 채우기 — 명령줄과 MCP가 함께 쓴다
 * ===================================================================
 * 짝짓기·안내·파일 이름은 웹 화면과 같은 js/template.js를 쓴다.
 * 하나라도 쓸 수 없는 결과 파일이 있으면 아무것도 만들지 않는다.
 * ===================================================================*/

'use strict';

import fs from 'node:fs';
import path from 'node:path';

await import('./node-input.js');   // 엑셀 읽기를 준비한다
const { readRows } = await import('../parsers.js');
const { verifyHwpx } = await import('./index.js');
const { readInputFile, writeOutput, LIMITS } = await import('./prepare-ir.js');
const { listFields, fillFields, fillCopies, readRoster, copyFileName } = await import('../template.js');

export const ROSTER_EXTENSIONS = Object.freeze(['.xlsx', '.xls', '.csv', '.tsv']);

/**
 * outputPath를 주면 한 문서로 잇고, outputDir을 주면 줄마다 파일 하나를 만든다.
 * values는 명단에 없는 칸에 모든 장이 함께 쓸 글이다.
 * @returns {Promise<{copies:number, files:string[], notes:string[], issues:string[]}>}
 */
export async function fillFromRoster({ formPath, rosterPath, values = {}, outputPath, outputDir, nameColumn, overwrite = false, how }) {
    if (!outputPath === !outputDir) throw new Error('한 문서로 받을 파일과 장마다 받을 폴더 가운데 하나만 지정하세요.');
    const ext = path.extname(rosterPath).toLowerCase();
    if (!ROSTER_EXTENSIONS.includes(ext)) throw new Error(`명단은 ${ROSTER_EXTENSIONS.join(' ')} 파일만 읽습니다: ${rosterPath}`);
    const form = readInputFile(formPath);
    const fields = await listFields(form);
    const names = fields.filter(field => field.fillable).map(field => field.name);
    if (!names.length) throw new Error('이 양식에는 채울 수 있는 누름틀이 없습니다.');
    const { sheets, emptyFormulas } = await readRows(ext.slice(1), new Uint8Array(readInputFile(rosterPath, LIMITS.textBytes)).buffer);
    const roster = readRoster(sheets, names, { emptyFormulas, formSize: form.length, given: Object.keys(values) });
    const { entries, columns, notes } = roster;

    const typed = Object.create(null);
    for (const [name, value] of Object.entries(values)) {
        if (columns.has(name)) notes.push(`명단에 있어 따로 준 글을 쓰지 않은 칸: ${name}`);
        else if (names.includes(name)) typed[name] = value;
        else notes.push(`${fields.some(field => field.name === name) ? '표나 여러 문단이 들어 있어 채우지 않은 칸' : '양식에 없는 이름'}: ${name}`);
    }
    let labelColumn = roster.nameColumn;
    if (nameColumn != null) {
        labelColumn = roster.headers.indexOf(String(nameColumn).replace(/\s+/g, ' ').trim());
        if (labelColumn < 0) throw new Error(`명단에 '${nameColumn}' 열이 없습니다. 열 이름: ${roster.headers.filter(Boolean).join(', ')}`);
    }

    const files = outputPath ? [path.resolve(outputPath)]
        : entries.map((row, index) => path.join(path.resolve(outputDir), copyFileName(row[labelColumn], index, entries.length)));
    for (const file of files) {
        if ([formPath, rosterPath].some(source => path.resolve(source).toLowerCase() === file.toLowerCase())) throw new Error(`결과 파일이 양식이나 명단과 같습니다: ${file}`);
        if (!overwrite && fs.existsSync(file)) throw new Error(`이미 있는 파일이라 아무것도 만들지 않았습니다: ${file} (덮어쓰려면 ${how})`);
    }

    const rows = entries.map(row => {
        const filled = Object.assign(Object.create(null), typed);
        for (const [name, column] of columns) filled[name] = row[column];
        return filled;
    });
    const before = new Set((await verifyHwpx(form)).issues);   // 양식에 원래 있던 문제는 채우기 탓이 아니다
    const issues = [];
    for (const [index, file] of files.entries()) {
        const { bytes } = outputPath ? await fillCopies(form, rows) : await fillFields(form, rows[index]);
        issues.push(...(await verifyHwpx(bytes)).issues.filter(issue => !before.has(issue)).map(issue => `${path.basename(file)}: ${issue}`));
        writeOutput(file, bytes, overwrite, how);
    }
    return { copies: entries.length, files, notes, issues };
}
