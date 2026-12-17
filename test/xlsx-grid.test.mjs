import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeXlsx } from './xlsx-fixture.mjs';
import { compareWorkbooks } from '../server/xlsx.mjs';
import { workbookGrid } from '../public/workbook.js';

const cells = { A1: '##var', B1: 'id', J1: 'type', A2: '##type', B2: 'int', J2: 'int', A3: '##group', B3: 'c,s', J3: 'c,s', A4: '##', B4: '唯一ID', J4: '计数类型', B5: 123, E5: '未修改名称', J5: 2, B6: 124, J6: 4 };
test('worksheet grid includes original header rows and unchanged row context', async () => {
  const result = await compareWorkbooks(makeXlsx([{ name: '配置', cells }]), makeXlsx([{ name: '配置', cells: { ...cells, J5: 3 } }]));
  assert.deepEqual(result.grid.headerRows.map(row => row.number), [1, 2, 3, 4]);
  assert.deepEqual(result.grid.rows.map(row => row.number), [5]);
  assert.equal(result.grid.rows[0].cells.find(cell => cell.address === 'B5').after, '123');
  assert.equal(result.grid.rows[0].cells.find(cell => cell.address === 'E5').changed, false);
  const changed = result.grid.rows[0].cells.find(cell => cell.address === 'J5');
  assert.deepEqual([changed.before, changed.after, changed.changed], ['2', '3', true]);
  const html = workbookGrid(result);
  assert.match(html, /计数类型/); assert.match(html, /未修改名称/); assert.match(html, /workbook-changed/);
  assert.match(html, /scope="col">J/);
});
test('grid has column and row paging, all-row mode, sheet switching and bounds validation', async () => {
  const beforeCells = { A1: '##var', Q1: 'value', A4: '##', Q4: '数值' };
  const afterCells = { ...beforeCells };
  for (let i = 5; i <= 54; i++) { beforeCells[`Q${i}`] = i; afterCells[`Q${i}`] = i + 1; }
  const before = makeXlsx([{ name: '宽表', cells: beforeCells }, { name: '另表', cells: { A1: '标题', A2: '旧' } }]);
  const after = makeXlsx([{ name: '宽表', cells: afterCells }, { name: '另表', cells: { A1: '标题', A2: '<script>新</script>' } }]);
  const first = await compareWorkbooks(before, after);
  assert.equal(first.grid.columnOffset, 16); assert.equal(first.grid.columns[0].label, 'Q');
  assert.equal(first.grid.rows.length, 40); assert.equal(first.grid.totalRows, 50);
  const next = await compareWorkbooks(before, after, { rowOffset: 40, columnOffset: 0 });
  assert.equal(next.grid.rows[0].number, 45); assert.equal(next.grid.rows.length, 10);
  assert.equal(next.grid.columns[0].label, 'A');
  const all = await compareWorkbooks(before, after, { rows: 'all' });
  assert.equal(all.grid.rows[0].number, 2);
  const other = await compareWorkbooks(before, after, { sheet: 1 });
  assert.equal(other.grid.sheet, 1);
  assert.match(workbookGrid(other), /&lt;script&gt;/);
  assert.doesNotMatch(workbookGrid(other), /<script>/);
  for (const options of [{ sheet: -1 }, { rowOffset: 1.5 }, { columnOffset: '0' }, { rows: 'unsafe' }, { sheet: 100 }]) await assert.rejects(compareWorkbooks(before, after, options), /参数|范围/);
});
