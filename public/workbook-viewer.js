import { workbookGrid } from './workbook.js';

export function createWorkbookViewer({ dialog, openDialog, api, generation, escapeHTML }) {
  const h = escapeHTML, $ = selector => dialog.querySelector(selector);
  let view = null, requestId = 0;
  async function show(revision, path) {
    view = { revision, path, sheet: 0, rowOffset: 0, columnOffset: null, rows: 'changed', mode: 'compare', result: null };
    openDialog(`r${revision} · 表格内容变更`, `<div class="dialog-body workbook-body"><p class="mono diff-path">${h(path)}</p><p class="form-help">原始行列与多行表头保持原位；高亮单元格有内容变化。“仅变化行”会省略未变行，左侧保留原始行号；也可选择全部行。不复刻格式/合并，不按业务 ID 对齐。日期显示存储原始值，公式不执行。</p><div id="xlsx-content"></div></div><div class="dialog-footer"><button class="button button-secondary" data-action="revision-detail" data-revision="${h(revision)}">返回提交详情</button><button class="button button-primary" data-action="close-dialog" autofocus>关闭</button></div>`, { wide: true });
    dialog.classList.add('dialog-workbook');
    await load();
  }
  async function load() {
    const current = view, version = generation(), request = ++requestId;
    const container = $('#xlsx-content');
    container.innerHTML = '<p role="status">正在读取原表网格与前后内容…</p>';
    const params = { revision: current.revision, path: current.path, sheet: String(current.sheet), rowOffset: String(current.rowOffset), rows: current.rows };
    if (current.columnOffset !== null) params.columnOffset = String(current.columnOffset);
    try {
      const result = await api(`/api/xlsx-diff?${new URLSearchParams(params)}`);
      if (generation() !== version || requestId !== request || !dialog.open) return;
      current.result = result;
      if (result.grid) Object.assign(current, { sheet: result.grid.sheet, rowOffset: result.grid.rowOffset, columnOffset: result.grid.columnOffset });
      render();
    } catch (error) {
      if (generation() !== version || requestId !== request || !dialog.open) return;
      current.result = null;
      container.innerHTML = `<p class="form-error" role="alert">${h(error.message)}</p><button class="button button-secondary" data-action="xlsx-retry">重新读取</button>`;
    }
  }
  function render() {
    const { result, mode } = view;
    $('#xlsx-content').innerHTML = `<div class="workbook-summary"><span>${result.before ? `修改前 r${h(result.before.revision)}` : '新增文件（无旧版本）'} → ${result.after ? `修改后 r${h(result.after.revision)}` : '文件已删除'}</span><span>${result.totalChanges} 个单元格变化 · ${result.sheets.length} 个变化工作表</span></div>${result.valuesTruncated ? '<p class="inline-warning">部分内容超过 2,000 字，展示已截断；比较使用完整值。</p>' : ''}${workbookGrid(result, mode)}`;
  }
  async function action(button) {
    if (!view || !dialog.classList.contains('dialog-workbook')) return;
    const action = button.dataset.action;
    if (action === 'xlsx-retry') { await load(); return; }
    if (!view.result?.grid) return;
    if (action === 'xlsx-cell') {
      const grid = view.result.grid;
      const cell = [...grid.headerRows, ...grid.rows].flatMap(row => row.cells).find(cell => cell.address === button.dataset.address);
      if (!cell) return;
      dialog.querySelectorAll('.workbook-cell.is-selected').forEach(element => element.classList.remove('is-selected'));
      button.classList.add('is-selected');
      $('#workbook-address').textContent = cell.address;
      $('#workbook-value').textContent = view.mode === 'before' ? cell.before || '（空）' : view.mode === 'after' ? cell.after || '（空）' : `修改前：${cell.before || '（空）'}\n修改后：${cell.after || '（空）'}`;
      return;
    }
    if (action === 'xlsx-mode') { view.mode = button.dataset.mode; render(); return; }
    if (action === 'xlsx-sheet') Object.assign(view, { sheet: Number(button.dataset.sheet), rowOffset: 0, columnOffset: null });
    if (action === 'xlsx-rows') Object.assign(view, { rows: button.dataset.rows, rowOffset: 0 });
    if (action === 'xlsx-page') {
      const page = button.dataset.page;
      if (page.startsWith('row-')) view.rowOffset = Math.max(0, view.rowOffset + (page === 'row-next' ? 40 : -40));
      else view.columnOffset = page === 'column-first' ? 0 : Math.max(0, view.columnOffset + (page === 'column-next' ? 16 : -16));
    }
    await load();
  }
  return { show, action };
}

