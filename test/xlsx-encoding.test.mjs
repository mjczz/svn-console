import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { makeXlsx } from './xlsx-fixture.mjs';
import { compareWorkbooks } from '../server/xlsx.mjs';
import { workbookGrid } from '../public/workbook.js';

function encodeXmlCharacters(workbook, hexadecimal = false) {
  const files = unzipSync(workbook);
  for (const [name, bytes] of Object.entries(files)) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    files[name] = strToU8(strFromU8(bytes).replace(/[^\x00-\x7f]/gu, char => hexadecimal ? `&#x${char.codePointAt(0).toString(16)};` : `&#${char.codePointAt(0)};`));
  }
  return Buffer.from(zipSync(files));
}

test('decimal and hexadecimal numeric references do not create false cell or sheet changes', async () => {
  const workbook = makeXlsx([{ name: '科目表', cells: { A1: '科目名称', A2: '数学', B2: '😀' } }]);
  for (const hexadecimal of [false, true]) {
    const result = await compareWorkbooks(encodeXmlCharacters(workbook, hexadecimal), workbook);
    assert.equal(result.totalChanges, 0);
    assert.deepEqual(result.sheets, []);
  }
});

test('encoded old content is decoded before comparing and rendering a real change', async () => {
  const before = encodeXmlCharacters(makeXlsx([{ name: '科目表', cells: { A1: '科目名称', A2: '数学' } }]));
  const after = makeXlsx([{ name: '科目表', cells: { A1: '科目名称', A2: '语文' } }]);
  const result = await compareWorkbooks(before, after);
  assert.equal(result.totalChanges, 1);
  assert.deepEqual([result.sheets[0].changes[0].before, result.sheets[0].changes[0].after], ['数学', '语文']);
  assert.equal(result.grid.headerRows[0].cells[0].before, '科目名称');
});

test('shared strings and rich text numeric references are decoded', async () => {
  const files = unzipSync(makeXlsx([{ name: '科目表', cells: { A1: 'placeholder', A2: 'placeholder' } }]));
  files['xl/worksheets/sheet1.xml'] = strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>');
  files['xl/sharedStrings.xml'] = strToU8('<sst><si><t>&#31185;&#30446;&#21517;&#31216;</t></si><si><r><t>&#x6570;</t></r><r><t>&#x5b66;</t></r></si></sst>');
  const before = Buffer.from(zipSync(files));
  const after = makeXlsx([{ name: '科目表', cells: { A1: '科目名称', A2: '数学' } }]);
  assert.equal((await compareWorkbooks(before, after)).totalChanges, 0);
});

test('literal references are not decoded twice and markup stays escaped in the browser grid', async () => {
  const before = makeXlsx([{ name: '表', cells: { A1: '标题', A2: '&#31185;', B2: '&lt;script&gt;' } }]);
  const after = makeXlsx([{ name: '表', cells: { A1: '标题', A2: '科', B2: '<script>alert(1)</script>' } }]);
  const result = await compareWorkbooks(before, after);
  assert.equal(result.totalChanges, 2);
  assert.equal(result.sheets[0].changes[0].before, '&#31185;');
  const html = workbookGrid(result);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&amp;#31185;/);
  assert.match(html, /&lt;script&gt;alert/);
});
