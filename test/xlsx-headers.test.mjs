import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareWorkbooks } from '../server/xlsx.mjs';
import { makeXlsx } from './xlsx-fixture.mjs';

const compare = (before, after) => compareWorkbooks(before ? makeXlsx(before) : null, after ? makeXlsx(after) : null);
test('Luban field, description and type are read from each version', async () => {
  const base = { A1: '##var', J1: 'type', A2: '##type', J2: 'GeneralCountType', A3: '##group', J3: 'c,s', A4: '##', J4: '计数类型', J5: 2 };
  const result = await compare([{ name: '配置', cells: base }], [{ name: '配置', cells: { ...base, J1: 'new_type', J4: '<script>新计数类型</script>', J5: 3 } }]);
  const sheet = result.sheets[0];
  assert.deepEqual(sheet.columns[10].before, { field: 'type', description: '计数类型', type: 'GeneralCountType' });
  assert.deepEqual(sheet.columns[10].after, { field: 'new_type', description: '<script>新计数类型</script>', type: 'GeneralCountType' });
  assert.equal(sheet.headerContext.after.source, 'luban');
  assert.deepEqual(sheet.headerContext.after.rows, [1, 2, 3, 4]);
  assert.equal(sheet.changes.find(cell => cell.address === 'J5').before, '2');
});
test('Luban description uses header marker, not later commented data rows', async () => {
  const cells = { A1: '##var', J1: 'act_point', A2: '##type', J2: 'int', A3: '##group', J3: 'c,s', A4: '##', J4: '活跃度', J5: 10, A31: '##', J31: 15 };
  const sheet = (await compare([{ name: '任务', cells }], [{ name: '任务', cells: { ...cells, J5: 15 } }])).sheets[0];
  assert.equal(sheet.columns[10].after.description, '活跃度');
  assert.deepEqual(sheet.headerContext.after.rows, [1, 2, 3, 4]);
});

test('ordinary sheets explicitly infer first nonempty row and handle missing column names', async () => {
  const before = [{ name: '普通表', cells: { A2: '编号', B2: '标题', A3: 10, B3: '旧值', C3: '无表头列' } }];
  const after = [{ name: '普通表', cells: { A2: '编号', B2: '标题', A3: 10, B3: '新值', C3: '新无表头值' } }];
  const sheet = (await compare(before, after)).sheets[0];
  assert.equal(sheet.columns[2].after.field, '标题');
  assert.equal(sheet.columns[3].after, null);
  assert.deepEqual(sheet.headerContext.after, { source: 'first-row', rows: [2] });
});
test('added and deleted sheets retain the available header context', async () => {
  const sheets = [{ name: '配置', cells: { A1: '##var', B1: 'id', A4: '##', B4: '唯一ID', B5: 42 } }];
  const added = (await compare(null, sheets)).sheets[0];
  assert.equal(added.columns[2].before, null);
  assert.equal(added.columns[2].after.description, '唯一ID');
  const deleted = (await compare(sheets, null)).sheets[0];
  assert.equal(deleted.columns[2].before.field, 'id');
  assert.equal(deleted.columns[2].after, null);
});
