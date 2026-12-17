import { parentPort, workerData } from 'node:worker_threads';
import { XMLParser } from 'fast-xml-parser';
import path from 'node:path';
import { unzipSync } from 'fflate';

const MAX_CELLS = 250000, MAX_CHANGES = 10000, MAX_VALUE = 2000;
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, processEntities: true, htmlEntities: true, removeNSPrefix: true });
const array = value => value == null ? [] : Array.isArray(value) ? value : [value];
const text = value => typeof value === 'object' ? value?.['#text'] || '' : String(value ?? '');
function richText(value) {
  return value?.t !== undefined ? text(value.t) : array(value?.r).map(run => text(run.t)).join('');
}
function scalar(value, type, shared) {
  const raw = text(value);
  if (type === 's') return shared[Number(raw)] ?? '';
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw;
}
async function load(input) {
  if (!input) return new Map();
  const bytes = Buffer.from(input);
  if (bytes.length > 24 * 1024 * 1024) throw new Error('XLSX 文件超过 24 MiB 限制。');
  let entries = 0, total = 0;
  const contents = unzipSync(bytes, { filter: file => {
    entries++; total += file.originalSize;
    if (entries > 3000 || total > 64 * 1024 * 1024 || file.originalSize > 32 * 1024 * 1024) throw new Error('表格解压体积超过安全限制。');
    return /\.(xml|rels)$/i.test(file.name);
  } });
  for (const data of Object.values(contents)) {
    if (/<!DOCTYPE|<!ENTITY/i.test(Buffer.from(data).toString('utf8'))) throw new Error('不支持包含自定义 XML 实体的表格。');
  }
  if (!contents['xl/workbook.xml']) throw new Error('文件不是有效的 XLSX 工作簿。');
  const xml = name => {
    if (!contents[name]) throw new Error('工作簿缺少必要 XML 文件，格式不受支持。');
    return parser.parse(Buffer.from(contents[name]).toString('utf8'));
  };
  const workbook = xml('xl/workbook.xml').workbook;
  const relationships = new Map(array(xml('xl/_rels/workbook.xml.rels').Relationships?.Relationship).filter(rel => rel['@_TargetMode'] !== 'External').map(rel => [rel['@_Id'], rel['@_Target']]));
  const shared = contents['xl/sharedStrings.xml'] ? array(xml('xl/sharedStrings.xml').sst?.si).map(richText) : [];
  const sheets = new Map();
  let count = 0;
  for (const sheet of array(workbook?.sheets?.sheet)) {
    const target = relationships.get(sheet['@_id']);
    if (!target) throw new Error('工作表引用无效或使用了不支持的外部链接。');
    const filename = path.posix.normalize(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    if (!filename.startsWith('xl/')) throw new Error('工作表路径无效。');
    const data = xml(filename).worksheet;
    if (!data) throw new Error('不支持非标准工作表格式。');
    const cells = new Map(), sharedFormulas = new Map();
    for (const row of array(data.sheetData?.row)) {
      for (const cell of array(row.c)) {
        if (++count > MAX_CELLS) throw new Error('表格非空单元格超过 250,000 个，暂不支持在线比较。');
        const address = cell['@_r'];
        const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(address || '');
        if (!match) throw new Error('单元格地址无效，表格格式不受支持。');
        const column = [...match[1]].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0);
        if (column > 16384 || Number(match[2]) > 1048576) throw new Error('单元格超出有效 XLSX 行列范围。');
        const result = cell['@_t'] === 'inlineStr' ? richText(cell.is) : scalar(cell.v, cell['@_t'], shared);
        let value = result;
        if (cell.f !== undefined) {
          let formula = text(cell.f);
          const sharedId = cell.f?.['@_si'];
          if (sharedId !== undefined) {
            if (formula) sharedFormulas.set(sharedId, { address, formula });
            else { const master = sharedFormulas.get(sharedId); formula = master ? `[共享自 ${master.address}: ${master.formula}]` : `[共享公式 ${sharedId}]`; }
          }
          value = `公式: ${formula}${cell.v !== undefined ? `\n缓存结果: ${result}` : ''}`;
        }
        if (value !== '') cells.set(address, { value: `${cell['@_t'] === 'b' ? '布尔: ' : ''}${value}`, row: Number(match[2]), column });
      }
    }
    sheets.set(sheet['@_name'], cells);
  }
  return sheets;
}
function sheetHeaders(cells) {
  const rows = new Map();
  let firstRow = Infinity;
  for (const cell of cells.values()) {
    firstRow = Math.min(firstRow, cell.row);
    if (cell.column === 1 && cell.row <= 32) {
      const marker = cell.value.trim().toLowerCase();
      if (['##var', '##type', '##group', '##', '##comment', '##desc'].includes(marker) && !rows.has(marker)) rows.set(marker, cell.row);
    }
  }
  const firstMarkerRow = Math.min(...rows.values());
  for (const [marker, row] of rows) {
    if (row > firstMarkerRow + 7) rows.delete(marker);
  }
  const luban = rows.has('##var');
  const fieldRow = luban ? rows.get('##var') : Number.isFinite(firstRow) ? firstRow : null;
  const descriptionRow = luban ? rows.get('##') ?? rows.get('##comment') ?? rows.get('##desc') : null;
  const typeRow = luban ? rows.get('##type') : null;
  const headerRows = luban ? [...rows.values()] : fieldRow ? [fieldRow] : [];
  const columns = new Map();
  for (const cell of cells.values()) {
    if (cell.row !== fieldRow && cell.row !== descriptionRow && cell.row !== typeRow) continue;
    const header = columns.get(cell.column) || { field: '', description: '', type: '' };
    if (cell.row === fieldRow) header.field = cell.value;
    if (cell.row === descriptionRow) header.description = cell.value;
    if (cell.row === typeRow) header.type = cell.value;
    columns.set(cell.column, header);
  }
  return { source: luban ? 'luban' : fieldRow ? 'first-row' : 'none', rows: headerRows, columns };
}
try {
  const before = await load(workerData.before), after = await load(workerData.after);
  const sheets = [];
  const gridSources = [];
  const options = workerData.options;
  let totalChanges = 0, returnedChanges = 0, valuesTruncated = false;
  const display = value => {
    if (value.length > MAX_VALUE) { valuesTruncated = true; return value.slice(0, MAX_VALUE) + '…（内容截断）'; }
    return value;
  };
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const oldCells = before.get(name) || new Map(), newCells = after.get(name) || new Map();
    const status = !before.has(name) ? 'added' : !after.has(name) ? 'deleted' : 'modified';
    const changes = [];
    const changedRows = new Set();
    let firstChangedColumn = Infinity;
    let count = 0;
    for (const address of new Set([...oldCells.keys(), ...newCells.keys()])) {
      const oldCell = oldCells.get(address), newCell = newCells.get(address);
      const oldValue = oldCell?.value || '', newValue = newCell?.value || '';
      if (oldValue === newValue) continue;
      const position = newCell || oldCell;
      changedRows.add(position.row);
      firstChangedColumn = Math.min(firstChangedColumn, position.column);
      count++; totalChanges++;
      if (returnedChanges < MAX_CHANGES) {
        const cell = newCell || oldCell;
        changes.push({ address, row: cell.row, column: cell.column, before: display(oldValue), after: display(newValue), action: oldValue === '' ? 'added' : newValue === '' ? 'deleted' : 'modified' });
        returnedChanges++;
      }
    }
    changes.sort((a, b) => a.row - b.row || a.column - b.column);
    if (count || status !== 'modified') {
      const oldHeaders = sheetHeaders(oldCells), newHeaders = sheetHeaders(newCells);
      const header = (headers, column) => {
        const value = headers.columns.get(column);
        return value ? { field: display(value.field), description: display(value.description), type: display(value.type) } : null;
      };
      const columns = Object.fromEntries([...new Set(changes.map(cell => cell.column))].map(column => [column, { before: header(oldHeaders, column), after: header(newHeaders, column) }]));
      gridSources.push({ oldCells, newCells, oldHeaders, newHeaders, changedRows, firstChangedColumn });
      sheets.push({ name, status, count, changes, columns, headerContext: { before: { source: oldHeaders.source, rows: oldHeaders.rows }, after: { source: newHeaders.source, rows: newHeaders.rows } } });
    }
  }
  let grid = null;
  if (gridSources.length) {
    const source = gridSources[options.sheet];
    if (!source) throw new Error('工作表序号超出有效范围。');
    const { oldCells, newCells, oldHeaders, newHeaders, changedRows, firstChangedColumn } = source;
    let maxRow = 0, maxColumn = 0;
    for (const cells of [oldCells, newCells]) for (const cell of cells.values()) {
      maxRow = Math.max(maxRow, cell.row); maxColumn = Math.max(maxColumn, cell.column);
    }
    const headerRows = [...new Set([...oldHeaders.rows, ...newHeaders.rows])].sort((a, b) => a - b).slice(0, 8);
    const headerSet = new Set(headerRows);
    const rows = options.rows === 'all' ? null : [...changedRows].filter(row => !headerSet.has(row)).sort((a, b) => a - b);
    const totalRows = rows ? rows.length : maxRow - headerRows.filter(row => row <= maxRow).length;
    const rowOffset = Math.min(options.rowOffset, Math.max(0, Math.floor((totalRows - 1) / 40) * 40));
    const columnOffset = Math.min(options.columnOffset ?? (Number.isFinite(firstChangedColumn) ? Math.floor((firstChangedColumn - 1) / 16) * 16 : 0), Math.max(0, Math.floor((maxColumn - 1) / 16) * 16));
    const dataRows = rows ? rows.slice(rowOffset, rowOffset + 40) : [];
    if (!rows) {
      let skipped = 0;
      for (let row = 1; row <= maxRow && dataRows.length < 40; row++) {
        if (headerSet.has(row)) continue;
        if (skipped++ >= rowOffset) dataRows.push(row);
      }
    }
    const letter = column => {
      let value = '';
      for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) value = String.fromCharCode(65 + (n - 1) % 26) + value;
      return value;
    };
    const columns = Array.from({ length: Math.min(16, Math.max(0, maxColumn - columnOffset)) }, (_, index) => ({ number: columnOffset + index + 1, label: letter(columnOffset + index + 1) }));
    const row = (number, header) => ({ number, header, cells: columns.map(column => {
      const address = `${column.label}${number}`;
      const beforeValue = oldCells.get(address)?.value || '', afterValue = newCells.get(address)?.value || '';
      return { address, column: column.number, before: display(beforeValue), after: display(afterValue), changed: beforeValue !== afterValue };
    }) });
    grid = { sheet: options.sheet, maxRow, maxColumn, totalRows, rowOffset, columnOffset, rowMode: options.rows, columns, headerRows: headerRows.map(number => row(number, true)), rows: dataRows.map(number => row(number, false)) };
  }
  parentPort.postMessage({ sheets, grid, totalChanges, returnedChanges, truncated: totalChanges > returnedChanges, valuesTruncated });
} catch (error) {
  const known = /限制|有效|超过|不支持/.test(error.message);
  parentPort.postMessage({ error: known ? error.message : '无法解析 XLSX 文件；文件可能损坏、已加密或格式不受支持。' });
}
