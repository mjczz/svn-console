import { createWorkbookViewer } from './workbook-viewer.js';

const $ = (selector, root = document) => root.querySelector(selector);
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const h = escapeHTML;
const kindLabels = { trunk: '主干', branch: '分支', tag: '标签' };
const actionLabels = { update: '更新工作副本', cleanup: '清理工作副本锁', 'vacuum-pristines': '清理旧基线缓存', switch: '切换分支', commit: '提交文件', add: '添加文件', revert: '还原文件', create: '创建分支 / 标签', delete: '删除分支 / 标签', 'merge-preview': '合并预演' };
const itemLabels = { modified: '已修改', unversioned: '未版本化', conflicted: '冲突', added: '待添加', deleted: '待删除', missing: '本地缺失', replaced: '已替换', normal: '正常', external: '外部引用', ignored: '已忽略', incomplete: '不完整', obstructed: '受阻', none: '无状态' };
const views = new Set(['branches', 'workspace', 'logs', 'history']);
let savedLayout = {};
try { savedLayout = JSON.parse(localStorage.getItem('svn-console-layout') || '{}') || {}; } catch { /* Storage may be unavailable. */ }
const state = {
  view: views.has(location.hash.slice(1)) ? location.hash.slice(1) : 'branches',
  projectId: '', projects: [],
  csrfToken: '', info: null, branches: [], warnings: [], status: null, logs: [], history: [],
  errors: {}, loading: new Set(), generations: {}, busy: false, refreshing: false,
  selectedBranch: '', selectedPaths: new Set(), filter: 'all', search: '', logTarget: '',
  layout: { branches: typeof savedLayout.branches === 'string' ? savedLayout.branches : 'branches', tags: typeof savedLayout.tags === 'string' ? savedLayout.tags : 'tags' },
};
const main = $('#main');
const dialog = $('#dialog');
let dialogAction = null;
let dialogOrigin = null;
let dialogGeneration = 0;

const workbookViewer = createWorkbookViewer({ dialog, openDialog, api, generation: () => dialogGeneration, escapeHTML: h });
function formatDate(value) {
  if (!value) return '未提供时间';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false }).format(date);
}
function relativePath(value) { return String(value || '').replace(/^\^\/?/, '').replace(/^\/+|\/+$/g, ''); }
function currentPath() { return relativePath(state.info?.relativeUrl); }
function errorText(error) { return error instanceof Error ? error.message : String(error); }
function resourceMessage(key, emptyText) {
  if (state.loading.has(key)) return '<div class="empty-state"><span class="loading-ring" aria-hidden="true"></span><strong>正在读取仓库…</strong><p>大型工作副本可能需要一些时间。</p></div>';
  if (state.errors[key]) return `<div class="empty-state error-state"><strong>读取失败</strong><p>${h(state.errors[key])}</p><button class="button button-secondary" data-action="retry" data-resource="${h(key)}">重新读取</button></div>`;
  return `<div class="empty-state"><span class="empty-symbol" aria-hidden="true">—</span><strong>${h(emptyText)}</strong><p>数据来自当前 SVN 仓库，可手动刷新后再查看。</p></div>`;
}
function notify(message, type = 'info') {
  $('#notice').innerHTML = `<div class="notice notice-${h(type)}"><span>${h(message)}</span><button type="button" class="icon-button" data-action="dismiss-notice" aria-label="关闭提示">×</button></div>`;
}
async function api(path, body) {
  const endpoint = new URL(path, location.origin);
  if (!['/api/session', '/api/projects'].includes(endpoint.pathname)) {
    if (!state.projectId) throw new Error('请先选择要管理的本地项目。');
    endpoint.searchParams.set('project', state.projectId);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 125000);
  try {
    const response = await fetch(endpoint, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      headers: body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken } : { Accept: 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let result;
    try { result = await response.json(); } catch { throw new Error(`服务返回了无法读取的响应（HTTP ${response.status}），请检查本机服务。`); }
    if (!response.ok) {
      const detail = typeof result.error === 'string' ? result.error : result.error?.message || result.message;
      throw new Error(detail || `请求失败（HTTP ${response.status}）`);
    }
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('请求超过 120 秒。操作结果可能不确定，请先刷新工作区和操作记录确认；不要直接重复提交。');
    if (error instanceof TypeError) throw new Error('无法连接本机 SVN 服务。请检查服务是否运行；若刚执行写操作，请先核实结果，不要直接重试。');
    throw error;
  } finally { clearTimeout(timeout); }
}
async function ensureSession() {
  if (!state.csrfToken) {
    const session = await api('/api/session');
    if (!session.csrfToken) throw new Error('未获取到安全会话，请刷新页面后重试。');
    state.csrfToken = session.csrfToken;
  }
}
function resetProject(id) {
  state.projectId = id;
  for (const key of Object.keys(state.generations)) state.generations[key] += 1;
  state.loading.clear();
  Object.assign(state, { info: null, branches: [], warnings: [], status: null, logs: [], history: [], errors: {}, selectedBranch: '', selectedPaths: new Set(), filter: 'all', search: '', logTarget: '' });
  closeDialog();
  $('#notice').replaceChildren();
  try { localStorage.setItem('svn-console-project', id); } catch { /* Selection still works without storage. */ }
  render();
}
async function loadProjects() {
  const result = await api('/api/projects');
  state.projects = result.entries;
  let saved = '';
  try { saved = localStorage.getItem('svn-console-project') || ''; } catch { /* Use server default. */ }
  const chosen = [state.projectId, saved, result.defaultId].find(id => state.projects.some(project => project.id === id)) || '';
  $('#project-select').innerHTML = state.projects.length ? state.projects.map(project => `<option value="${h(project.id)}">${h(project.name)}</option>`).join('') : '<option value="">没有可用的 SVN 工作副本</option>';
  if (chosen !== state.projectId) resetProject(chosen);
  $('#project-select').value = chosen;
  if (!chosen) throw new Error('没有发现 SVN 工作副本。请先在 svn-console 同级目录检出项目，再刷新。');
}
function resourceURL(key) {
  if (key === 'branches') return `/api/branches?${new URLSearchParams(state.layout)}`;
  if (key === 'logs') return `/api/log?${new URLSearchParams({ target: state.logTarget || currentPath(), limit: '40' })}`;
  return `/api/${key === 'logs' ? 'log' : key}`;
}
async function load(key) {
  if (!state.projectId) return;
  const generation = (state.generations[key] || 0) + 1;
  state.generations[key] = generation;
  state.loading.add(key);
  delete state.errors[key];
  render();
  try {
    const result = await api(resourceURL(key));
    if (state.generations[key] !== generation) return;
    if (key === 'info') {
      state.info = result;
      renderHeader();
    } else if (key === 'branches') {
      state.branches = Array.isArray(result.entries) ? result.entries : [];
      state.warnings = Array.isArray(result.warnings) ? result.warnings : [];
      if (!state.branches.some((entry) => entry.path === state.selectedBranch)) state.selectedBranch = state.branches.find((entry) => relativePath(entry.path) === currentPath())?.path || state.branches[0]?.path || '';
    } else if (key === 'status') {
      state.status = { entries: Array.isArray(result.entries) ? result.entries : [], counts: result.counts || {} };
      state.selectedPaths.clear();
    } else state[key] = Array.isArray(result.entries) ? result.entries : [];
  } catch (error) {
    if (state.generations[key] !== generation) return;
    state.errors[key] = errorText(error);
    if (key === 'info') renderHeader();
  } finally {
    if (state.generations[key] === generation) { state.loading.delete(key); render(); }
  }
}
async function refresh() {
  if (state.busy || state.refreshing) return;
  state.refreshing = true;
  $('#refresh').disabled = true;
  $('#refresh').textContent = '刷新中…';
  try {
    await ensureSession();
    await loadProjects();
    await load('info');
    const resources = ['branches', 'status'];
    if (state.view === 'logs') resources.push('logs');
    if (state.view === 'history') resources.push('history');
    await Promise.all(resources.map(load));
    $('#refresh-time').textContent = `上次读取 ${new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hour12: false }).format(new Date())} · 仅手动刷新`;
  } catch (error) { notify(errorText(error), 'error'); }
  finally {
    state.refreshing = false;
    $('#refresh').disabled = state.busy;
    $('#refresh').innerHTML = '<span aria-hidden="true">↻</span> 刷新';
    renderHeader();
  }
}
function renderHeader() {
  $('#project-select').disabled = state.busy || state.refreshing || !state.projects.length;
  $('#workspace-name').textContent = state.info ? `${state.info.name} · ${state.info.relativeUrl}` : (state.errors.info ? '工作副本读取失败' : 'SVN 工作副本');
  $('#workspace-path').textContent = state.info?.workspace || state.errors.info || '等待本机服务响应';
  $('#workspace-path').title = $('#workspace-path').textContent;
  $('#connection-state').textContent = state.busy ? '操作执行中' : state.errors.info ? '连接异常' : state.info ? '本机已连接' : '连接中';
  $('#connection-state').classList.toggle('is-connected', !!state.info && !state.errors.info);
}
function pageHeading(eyebrow, title, description, actions = '') {
  return `<div class="page-heading"><div><p class="eyebrow">${h(eyebrow)}</p><h1>${h(title)}</h1><p class="page-description">${h(description)}</p></div><div class="heading-actions">${actions}</div></div>`;
}
function render() {
  for (const nav of document.querySelectorAll('[data-nav]')) {
    const active = nav.dataset.nav === state.view;
    nav.classList.toggle('active', active);
    if (active) nav.setAttribute('aria-current', 'page'); else nav.removeAttribute('aria-current');
  }
  main.setAttribute('aria-busy', String(state.loading.size > 0));
  if (state.view === 'branches') renderBranches();
  if (state.view === 'workspace') renderWorkspace();
  if (state.view === 'logs') renderLogs();
  if (state.view === 'history') renderHistory();
  syncBusy();
}
function filteredBranches() {
  const term = state.search.trim().toLocaleLowerCase();
  return state.branches.filter((entry) => (state.filter === 'all' || entry.kind === state.filter) && `${entry.name} ${entry.path} ${entry.author || ''}`.toLocaleLowerCase().includes(term));
}
function renderBranches() {
  main.innerHTML = pageHeading('REPOSITORY / 仓库目录', '分支管理', '在真实仓库目录中定位分支，保持每一次切换清晰可见。', '<button class="button button-secondary" data-action="layout">布局设置</button><button class="button button-primary" data-action="create">＋ 创建分支 / 标签</button>') + `
    <div class="branch-toolbar"><div class="segmented" role="group" aria-label="目录类型">${[['all', '全部'], ['trunk', '主干'], ['branch', '分支'], ['tag', '标签']].map(([value, label]) => `<button type="button" data-action="filter" data-filter="${value}" aria-pressed="${state.filter === value}" class="${state.filter === value ? 'selected' : ''}">${label}</button>`).join('')}</div><label class="search-field"><span aria-hidden="true">⌕</span><input id="branch-search" type="search" placeholder="搜索名称、路径或作者" aria-label="搜索分支" value="${h(state.search)}" autocomplete="off"><kbd aria-hidden="true">/</kbd></label></div>
    <div id="branch-warnings">${state.warnings.map((warning) => `<div class="inline-warning">${h(typeof warning === 'string' ? warning : warning.message || JSON.stringify(warning))}</div>`).join('')}</div>
    <div class="branch-layout"><section class="panel branch-list-panel" aria-label="仓库分支列表"><div class="panel-caption"><span>仓库目录</span><span id="branch-count"></span></div><div id="branch-list"></div></section><section id="branch-detail" class="panel branch-detail" aria-label="分支详情"></section></div>`;
  renderBranchContents();
}
function renderBranchContents() {
  const entries = filteredBranches();
  $('#branch-count').textContent = `${entries.length} 个目录`;
  $('#branch-list').innerHTML = state.loading.has('branches') || state.errors.branches ? resourceMessage('branches', '') : entries.length ? entries.map((entry) => `<button class="branch-row ${entry.path === state.selectedBranch ? 'is-selected' : ''}" data-action="select-branch" data-path="${h(entry.path)}" aria-pressed="${entry.path === state.selectedBranch}"><span class="branch-symbol ${h(entry.kind)}" aria-hidden="true">${entry.kind === 'tag' ? '◇' : '⑂'}</span><span class="branch-row-main"><span class="branch-row-title">${h(entry.name)}${relativePath(entry.path) === currentPath() ? '<span class="badge badge-current">当前</span>' : ''}</span><span class="branch-row-path mono">^/${h(relativePath(entry.path))}</span><span class="branch-row-meta">${h(entry.author || '未知作者')} <span>·</span> ${h(formatDate(entry.date))}</span></span><span class="branch-row-end"><span class="revision">${entry.revision != null ? `r${h(entry.revision)}` : '—'}</span><span class="kind-label">${h(kindLabels[entry.kind] || '目录')}</span></span></button>`).join('') : resourceMessage('branches', state.search || state.filter !== 'all' ? '没有匹配的目录' : '仓库中没有可显示的目录');
  const entry = entries.find((item) => item.path === state.selectedBranch) || entries[0];
  if (!entry || state.loading.has('branches') || state.errors.branches) {
    $('#branch-detail').innerHTML = '<div class="detail-placeholder"><span class="path-emblem mono" aria-hidden="true">^/</span><h2>从目录开始</h2><p>选择左侧的主干、分支或标签，<br>查看路径与可用操作。</p></div>';
    return;
  }
  state.selectedBranch = entry.path;
  const isCurrent = relativePath(entry.path) === currentPath();
  const disabledDelete = entry.kind === 'trunk' || !relativePath(entry.path) || relativePath(entry.path) === 'trunk';
  $('#branch-detail').innerHTML = `<div class="detail-topline"><span class="eyebrow">${h(kindLabels[entry.kind] || '仓库目录')} / DIRECTORY</span>${isCurrent ? '<span class="badge badge-current">当前工作副本</span>' : '<span class="badge">仓库目录</span>'}</div><h2 class="detail-title">${h(entry.name)}</h2><div class="repository-ribbon"><span class="ribbon-label">仓库相对路径</span><strong class="mono">^/${h(relativePath(entry.path))}</strong><span class="ribbon-note">SVN 以目录组织分支与标签</span></div><dl class="detail-facts"><div><dt>最后修改版本</dt><dd class="mono">${entry.revision != null ? `r${h(entry.revision)}` : '未提供'}</dd></div><div><dt>提交作者</dt><dd>${h(entry.author || '未提供')}</dd></div><div><dt>修改时间</dt><dd>${h(formatDate(entry.date))}</dd></div></dl><div class="url-block"><label for="branch-url">仓库 URL</label><div class="url-copy"><input id="branch-url" class="mono" readonly value="${h(entry.url || '')}"><button class="icon-button" data-action="copy-url" aria-label="复制仓库 URL" ${!entry.url ? 'disabled' : ''}>复制</button></div></div><div class="detail-actions"><button class="button button-primary" data-action="switch" ${isCurrent ? 'disabled' : ''}>${isCurrent ? '已在此目录' : '切换到此目录'}</button><button class="button button-secondary" data-action="merge-preview">合并预演</button><button class="button button-secondary" data-action="branch-diff">最近修订差异</button><button class="button button-secondary" data-action="branch-logs">查看日志 <span aria-hidden="true">↗</span></button></div><div class="detail-note"><span aria-hidden="true">ⓘ</span><p>切换前检查工作区是否干净。合并预演只报告预期变更，不执行实际合并。</p></div><div class="detail-danger"><span>${disabledDelete ? '主干受到保护，不允许删除' : '删除将影响仓库中的此目录'}</span><button class="text-button danger" data-action="delete" ${disabledDelete ? 'disabled' : ''}>删除${entry.kind === 'tag' ? '标签' : '分支'}</button></div>`;
  syncBusy();
}
function statusConflict(entry) { return entry.item === 'conflicted' || entry.props === 'conflicted' || !!entry.treeConflict; }
function canSelect(entry) { return !['external', 'ignored', 'none'].includes(entry.item) && (entry.item !== 'normal' || entry.props === 'modified' || entry.props === 'conflicted' || entry.treeConflict); }
function selectedStatus() { return (state.status?.entries || []).filter((entry) => state.selectedPaths.has(entry.path)); }
function canCommit(entry) { return !statusConflict(entry) && (['modified', 'added', 'deleted', 'replaced'].includes(entry.item) || (entry.item === 'normal' && entry.props === 'modified')); }
function canRevert(entry) { return !['unversioned', 'ignored', 'external', 'none'].includes(entry.item) && canSelect(entry); }
function renderWorkspace() {
  const entries = state.status?.entries || [];
  const selected = selectedStatus();
  const ready = !!state.status && !state.errors.status && !state.loading.has('status');
  const selectable = entries.filter(canSelect);
  main.innerHTML = pageHeading('WORKING COPY / 本地变更', '工作区', '选择要处理的文件；提交、添加和还原只针对所选路径。', '<button class="button button-secondary" data-action="cleanup">清理工作副本锁</button><button class="button button-secondary" data-action="vacuum-pristines">清理旧基线缓存</button><button class="button button-primary" data-action="update">↓ 更新工作副本</button>') + `
    <div class="workspace-strip"><span class="path-prefix mono">^/${h(currentPath())}</span><span class="workspace-summary">${ready ? `${entries.length} 条状态 · ${Number(state.status.counts.modified || 0)} 个修改 · ${Number(state.status.counts.unversioned || 0)} 个未版本化 · ${Number(state.status.counts.conflicted || 0)} 个冲突` : '等待工作副本状态'}</span><button class="text-button" data-action="retry" data-resource="status">重新扫描</button></div><section class="panel"><div class="selection-toolbar"><label class="checkbox-label"><input id="select-all" type="checkbox" ${selectable.length && selectable.every((entry) => state.selectedPaths.has(entry.path)) ? 'checked' : ''} ${!ready || !selectable.length ? 'disabled' : ''}><span>已选 ${selected.length} 项</span></label><div class="selection-actions"><button class="button button-small button-secondary" data-action="add" ${!selected.length || !selected.every((entry) => entry.item === 'unversioned') ? 'disabled' : ''}>添加到版本控制</button><button class="button button-small button-secondary danger" data-action="revert" ${!selected.length || !selected.every(canRevert) ? 'disabled' : ''}>还原所选</button><button class="button button-small button-primary" data-action="commit" ${!selected.length || !selected.every(canCommit) ? 'disabled' : ''}>提交所选</button></div></div>${!ready ? resourceMessage('status', '尚未读取工作区') : !entries.length ? '<div class="empty-state"><span class="clean-symbol" aria-hidden="true">✓</span><strong>工作区干净</strong><p>没有待处理的本地变更。可返回分支页切换目录。</p><a class="button button-secondary" href="#branches">查看分支</a></div>' : `<div class="table-scroll"><table class="status-table"><thead><tr><th scope="col" class="check-column"><span class="sr-only">选择</span></th><th scope="col">文件路径</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead><tbody>${entries.map((entry) => `<tr><td><input type="checkbox" data-path-check="${h(entry.path)}" aria-label="选择 ${h(entry.path)}" ${state.selectedPaths.has(entry.path) ? 'checked' : ''} ${!canSelect(entry) ? 'disabled' : ''}></td><td class="file-cell"><span class="mono">${h(entry.path)}</span>${entry.props && !['none', 'normal'].includes(entry.props) ? `<span class="file-note">属性：${h(itemLabels[entry.props] || entry.props)}</span>` : ''}${entry.copied ? '<span class="file-note">带复制历史</span>' : ''}${entry.treeConflict ? '<span class="file-note danger">树冲突 · 请先在 SVN 客户端解决</span>' : ''}</td><td><span class="status-badge ${statusConflict(entry) ? 'status-conflict' : entry.item === 'unversioned' ? 'status-unversioned' : ''}">${h(itemLabels[entry.item] || entry.item)}</span></td><td class="mono muted">${entry.revision != null && entry.revision !== '' ? `r${h(entry.revision)}` : '—'}</td><td><button class="text-button" data-action="diff" data-path="${h(entry.path)}" ${['unversioned', 'ignored', 'external'].includes(entry.item) ? 'disabled' : ''}>差异</button></td></tr>`).join('')}</tbody></table></div>`}</section><p class="section-help">未版本化文件需先添加，随后才能提交。还原会丢弃所选路径的本地修改；不允许还原目录。</p>`;
  const selectAll = $('#select-all');
  if (selectAll) selectAll.indeterminate = selected.length > 0 && selected.length < selectable.length;
}
function logTargets() {
  const targets = new Map();
  targets.set(state.logTarget || currentPath(), `^/${state.logTarget || currentPath()}`);
  targets.set(currentPath(), `^/${currentPath()}（当前工作副本）`);
  for (const entry of state.branches) targets.set(relativePath(entry.path), `^/${relativePath(entry.path)}`);
  return [...targets];
}
function renderLogs() {
  main.innerHTML = pageHeading('REPOSITORY LOG / 提交历史', '提交日志', '按仓库目录查看最近 40 次提交与涉及的路径。') + `<div class="log-toolbar"><label for="log-target">查看目录</label><select id="log-target" class="mono">${logTargets().map(([path, label]) => `<option value="${h(path)}" ${path === (state.logTarget || currentPath()) ? 'selected' : ''}>${h(label)}</option>`).join('')}</select><button class="button button-secondary" data-action="retry" data-resource="logs">读取日志</button></div><section class="log-list" aria-label="提交列表">${state.loading.has('logs') || state.errors.logs || !state.logs.length ? `<div class="panel">${resourceMessage('logs', '此目录暂无提交记录')}</div>` : state.logs.map((entry) => `<article class="panel log-entry"><div class="log-revision mono">r${h(entry.revision)}</div><div class="log-content"><div class="log-byline"><strong>${h(entry.author || '未知作者')}</strong><time>${h(formatDate(entry.date))}</time></div><p class="log-message">${h(entry.message || '（无提交说明）')}</p><button class="button button-small button-secondary" data-action="revision-detail" data-revision="${h(entry.revision)}" aria-label="查看 r${h(entry.revision)} 的详细变更">查看详细变更</button><details class="changed-paths"><summary>${(entry.paths || []).length} 个变更路径</summary><ul>${(entry.paths || []).map((path) => `<li><span class="change-action mono">${h(path.action)}</span><span class="mono">${h(path.path)}</span></li>`).join('')}</ul></details></div></article>`).join('')}</section>`;
}
function renderHistory() {
  main.innerHTML = pageHeading('SESSION ACTIVITY / 会话记录', '操作记录', '仅保留当前服务会话内的有限记录；重启服务后不会保留。', '<button class="button button-secondary" data-action="retry" data-resource="history">读取记录</button>') + `<section class="history-list" aria-label="操作记录列表">${state.loading.has('history') || state.errors.history || !state.history.length ? `<div class="panel">${resourceMessage('history', '当前会话尚无操作记录')}</div>` : [...state.history].sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt)).map((entry) => `<article class="panel history-entry"><div class="history-topline"><div><span class="status-badge ${entry.success === false ? 'status-conflict' : ''}">${entry.finishedAt ? entry.success ? '成功' : '失败' : '执行中'}</span><h2>${h(actionLabels[entry.action] || entry.action)}</h2></div><time>${h(formatDate(entry.startedAt))}</time></div><div class="history-meta"><span class="mono">${h(entry.id)}</span><span>${entry.finishedAt ? `完成于 ${h(formatDate(entry.finishedAt))}` : '尚未完成，请先检查状态再决定下一步'}</span></div><details ${entry.success === false ? 'open' : ''}><summary>查看操作输出</summary><pre class="output">${h(entry.output || '无输出')}</pre></details></article>`).join('')}</section>`;
}
function syncBusy() {
  const blocked = state.busy;
  for (const button of main.querySelectorAll('button')) {
    if (blocked && !button.disabled) { button.dataset.busyDisabled = 'true'; button.disabled = true; }
    else if (!blocked && button.dataset.busyDisabled) { button.disabled = false; delete button.dataset.busyDisabled; }
  }
  $('#refresh').disabled = state.busy || state.refreshing;
  renderHeader();
}
function openDialog(title, content, { wide = false } = {}) {
  dialogGeneration += 1;
  if (!dialog.open) dialogOrigin = document.activeElement;
  dialogAction = null;
  dialog.classList.remove('dialog-workbook');
  dialog.classList.toggle('dialog-wide', wide);
  $('#dialog-content').innerHTML = `<div class="dialog-header"><h2 id="dialog-title">${h(title)}</h2><button class="icon-button" type="button" data-action="close-dialog" aria-label="关闭对话框">×</button></div>${content}`;
  if (!dialog.open) dialog.showModal();
  requestAnimationFrame(() => { const initial = $('[autofocus]', dialog); if (initial) initial.focus(); });
}
function closeDialog() { if (state.busy) return; dialogGeneration += 1; dialog.close(); }
function dialogError(message) {
  let element = $('#dialog-error');
  if (!element) { element = document.createElement('p'); element.id = 'dialog-error'; element.className = 'form-error'; element.setAttribute('role', 'alert'); $('#dialog-content').append(element); }
  element.textContent = message;
}
function validateRepoPath(value) {
  const path = relativePath(value.trim());
  if (!path || path.split('/').some((part) => !part || part === '.' || part === '..' || part === '.svn') || /[\\@\x00-\x1f\x7f]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path)) throw new Error('请输入仓库内的相对目录，不含 ..、@、反斜杠、控制字符或完整 URL。');
  return path;
}
function selectedBranch() { return state.branches.find((entry) => entry.path === state.selectedBranch); }
function confirmOperation(action, params, description) {
  if (!state.info?.workspace) { notify('工作副本信息尚未读取完成，请刷新后重试。', 'error'); return; }
  const pathList = params.paths || (params.target ? [params.target] : params.source ? [params.source] : []);
  const caution = action === 'vacuum-pristines' ? '请先停止其他正在使用此工作副本的 SVN 操作。仅清理不再被引用的基线缓存；不会删除未版本化或忽略的文件，不会还原本地修改，也不修改远程仓库。实际释放空间不保证。' : action === 'cleanup' ? '请先停止其他正在使用此工作副本的 SVN 操作。清理锁不会回收旧基线缓存，也不会删除未版本化文件。' : action === 'revert' ? '本地修改将被永久丢弃，无法通过本工具撤销。' : action === 'delete' ? '此操作会在仓库中提交目录删除，影响其他使用者。' : action === 'switch' ? '此操作会改变当前工作副本对应的仓库目录。' : action === 'merge-preview' ? '仅进行合并预演，不修改工作副本。' : '此操作会实际调用本机 SVN，请核对目标后继续。';
  openDialog(`确认${actionLabels[action]}`, `<div class="dialog-body"><p class="mono confirm-source">管理项目：${h(state.projects.find(project => project.id === state.projectId)?.name)}<br>${h(state.info.workspace)}</p><p>${h(description)}</p><div class="confirmation-warning ${['delete', 'revert'].includes(action) ? 'is-danger' : ''}">${h(caution)}</div>${pathList.length ? `<div class="confirm-paths"><span class="field-label">${params.paths ? `所选文件 · ${pathList.length} 项` : '目标路径'}</span><ul>${pathList.map((path) => `<li class="mono">${h(path)}</li>`).join('')}</ul></div>` : ''}${params.source && params.target ? `<p class="mono confirm-source">复制来源：^/${h(params.source)}</p>` : ''}${params.message ? `<div class="confirm-message"><span class="field-label">提交说明</span><p>${h(params.message)}</p></div>` : ''}<p class="form-help">操作最长可能需要 120 秒。请勿关闭页面或重复发起操作。</p></div><div class="dialog-footer"><button class="button button-secondary" data-action="close-dialog" autofocus>取消</button><button class="button ${['delete', 'revert'].includes(action) ? 'button-danger' : 'button-primary'}" data-action="execute">确认${h(actionLabels[action])}</button></div>`);
  dialogAction = { action, ...params, workspace: state.info.workspace, confirmed: true };
}
function openOperationForm(action) {
  const entry = selectedBranch();
  const paths = selectedStatus().map((item) => item.path);
  let fields = '';
  if (action === 'create') fields = `<label class="form-field">复制来源（仓库相对路径）<input name="source" value="${h(entry ? relativePath(entry.path) : currentPath() || 'trunk')}" required autofocus placeholder="trunk"></label><label class="form-field">新目录（仓库相对路径）<input name="target" required placeholder="${h(state.layout.branches)}/feature-name"></label><p class="form-help">分支示例：${h(state.layout.branches)}/feature-name；标签示例：${h(state.layout.tags)}/v1.0。将复制仓库中的最新版本，不包含未提交的本地修改。</p>`;
  if (action === 'delete') fields = `<p>删除仓库目录 <strong class="mono">^/${h(entry ? relativePath(entry.path) : '')}</strong>。</p>`;
  if (action === 'commit') fields = `<p>提交所选的 ${paths.length} 个文件。请先检查差异，确认没有凭据或不应提交的文件。</p><ul class="form-paths">${paths.map((path) => `<li class="mono">${h(path)}</li>`).join('')}</ul>`;
  fields += '<label class="form-field">提交说明<textarea name="message" rows="4" maxlength="4000" required placeholder="说明这次修改的目的" ' + (action !== 'create' ? 'autofocus' : '') + '></textarea></label>';
  openDialog(actionLabels[action], `<form id="operation-form" data-operation="${h(action)}"><div class="dialog-body">${fields}<p id="dialog-error" class="form-error" role="alert"></p></div><div class="dialog-footer"><button class="button button-secondary" type="button" data-action="close-dialog">取消</button><button class="button button-primary" type="submit">继续确认</button></div></form>`);
  // Snapshot targets so later list refreshes cannot change the operation being confirmed.
  $('#operation-form').operationContext = { paths, target: entry?.path };
}
function isDirty(entries) {
  return entries.some((entry) => !['normal', 'none', 'ignored', 'external', 'unversioned'].includes(entry.item) || !['normal', 'none', '', undefined, null].includes(entry.props) || entry.treeConflict);
}
async function prepareSwitch() {
  const entry = selectedBranch();
  if (!entry || state.busy) return;
  const target = entry.path;
  openDialog('检查工作区', '<div class="dialog-body"><p role="status">正在读取最新工作区状态，确认没有未提交的变更…</p></div><div class="dialog-footer"><button class="button button-secondary" data-action="close-dialog">取消</button></div>');
  const generation = dialogGeneration;
  try {
    const result = await api('/api/status');
    if (generation !== dialogGeneration || !dialog.open) return;
    if (!Array.isArray(result.entries)) throw new Error('工作区状态格式异常，无法安全切换。');
    if (isDirty(result.entries)) {
      openDialog('暂时不能切换', '<div class="dialog-body"><p>工作区存在已版本化的本地变更或冲突。请先在工作区检查并处理，再切换目录。</p></div><div class="dialog-footer"><button class="button button-secondary" data-action="close-dialog">取消</button><button class="button button-primary" data-action="goto-workspace">查看工作区</button></div>');
      return;
    }
    confirmOperation('switch', { target }, '未发现已版本化的本地变更。未版本化文件不会阻止切换，请先备份重要文件；若与目标分支路径重名，切换可能失败或产生冲突。请确认目标目录。');
  } catch (error) { if (generation === dialogGeneration) dialogError(errorText(error)); }
}
async function executeOperation() {
  if (state.busy || !dialogAction) return;
  const payload = dialogAction;
  state.busy = true;
  dialogAction = null;
  for (const control of dialog.querySelectorAll('button, input, textarea')) control.disabled = true;
  const executeButton = $('[data-action="execute"]', dialog);
  if (executeButton) executeButton.textContent = '正在执行，请稍候…';
  syncBusy();
  let result;
  let failure;
  try { await ensureSession(); result = await api('/api/operation', payload); }
  catch (error) { failure = errorText(error); }
  finally { state.busy = false; syncBusy(); }
  openDialog(failure ? `${actionLabels[payload.action]}未确认成功` : `${actionLabels[payload.action]}完成`, `<div class="dialog-body">${failure ? `<p class="form-error" role="alert">${h(failure)}</p><p>请检查工作区和操作记录后再决定下一步。本工具不会自动重试。</p>` : '<p class="operation-success">操作已完成。以下为 SVN 的实际输出。</p>'}<pre class="output operation-output">${h(result?.output || (failure ? '未收到成功结果。' : '操作成功，无额外输出。'))}</pre></div><div class="dialog-footer"><button class="button button-secondary" data-action="goto-history">查看操作记录</button><button class="button button-primary" data-action="close-dialog" autofocus>完成</button></div>`, { wide: true });
  notify(failure ? '操作结果未确认成功，请先核实状态，不要直接重试。' : `${actionLabels[payload.action]}完成，正在重新读取仓库状态。`, failure ? 'error' : 'success');
  await refresh();
  if (state.view !== 'history') await load('history');
}
function renderDiff(output, value) {
  const fragment = document.createDocumentFragment();
  const lines = String(value || '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const span = document.createElement('span');
    span.className = line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-remove' : line.startsWith('@@') ? 'diff-hunk' : 'diff-line';
    span.textContent = line || ' ';
    fragment.append(span);
  }
  output.replaceChildren(fragment);
}
async function showRevision(revision, raw = false) {
  openDialog(`r${revision} · 详细变更`, `<div class="dialog-body"><p class="form-help">展示该修订在整个仓库中的变更，可能涉及多个分支。只读，不改变本地文件。</p><div id="revision-content"><p role="status">正在读取提交信息和差异…</p></div></div><div class="dialog-footer"><button class="button button-primary" data-action="close-dialog" autofocus>关闭</button></div>`, { wide: true });
  const generation = dialogGeneration;
  try {
    const result = await api(`/api/revision?${new URLSearchParams({ revision, metadata: raw ? '0' : '1' })}`);
    if (generation !== dialogGeneration || !dialog.open) return;
    const labels = { A: '新增', D: '删除', M: '修改', R: '替换' };
    $('#revision-content').innerHTML = `<div class="log-byline"><strong>${h(result.author || '未知作者')}</strong><time>${h(formatDate(result.date))}</time><span class="revision">r${h(result.revision)}</span></div><p class="log-message">${h(result.message || '（无提交说明）')}</p><details class="changed-paths revision-paths" open><summary>${result.paths.length} 个变更路径</summary><ul>${result.paths.map(entry => `<li><span class="change-action mono" title="${h(labels[entry.action] || entry.action)}">${h(entry.action)}</span><span class="revision-file"><span class="mono">${h(entry.path)}</span><span class="file-note">${h(labels[entry.action] || entry.action)}${entry.copyFromPath ? ` · 复制自 ${h(entry.copyFromPath)} @ r${h(entry.copyFromRevision)}` : ''}</span></span>${/\.xlsx$/i.test(entry.path) && entry.kind !== 'dir' ? `<button class="button button-small button-secondary" data-action="xlsx-detail" data-revision="${h(revision)}" data-path="${h(entry.path)}">查看表格变更</button>` : ''}</li>`).join('')}</ul></details><h3 class="revision-diff-heading">具体差异</h3><p class="form-help">${!raw ? 'XLSX 文件请点击上方“查看表格变更”，比较单元格修改前后的内容。其他文件可读取原始差异。' : result.diff ? '＋ 新增 / − 删除；属性变更与二进制差异提示按 SVN 原文显示。目录复制的初始内容可能不逐文件展开，请结合复制来源查看。' : '没有可显示的文本差异。此提交可能只有目录或复制操作，请查看上方路径及复制来源。'}</p>${!raw ? `<button class="button button-secondary" data-action="revision-raw" data-revision="${h(revision)}">读取原始 SVN 差异</button>` : ''}<pre id="revision-diff" class="diff-output" tabindex="0" aria-label="提交修订差异"></pre>`;
    renderDiff($('#revision-diff'), result.diff);
    $('#revision-diff').hidden = !result.diff;
  } catch (error) {
    if (generation !== dialogGeneration || !dialog.open) return;
    $('#revision-content').innerHTML = `<p class="form-error" role="alert">${h(errorText(error))}</p><button class="button button-secondary" data-action="revision-detail" data-revision="${h(revision)}">重新读取</button>`;
  }
}
async function showDiff(path, repository = false) {
  openDialog(repository ? '最近修订差异' : '文件差异', `<div class="dialog-body"><p class="mono diff-path">${repository ? '^/' : ''}${h(path)}</p><p id="diff-status" role="status">正在读取差异…</p><pre id="diff-output" class="diff-output" tabindex="0" aria-label="SVN 文件差异"></pre></div><div class="dialog-footer"><button class="button button-primary" data-action="close-dialog">关闭</button></div>`, { wide: true });
  const generation = dialogGeneration;
  try {
    const result = await api(`/api/diff?${new URLSearchParams(repository ? { target: relativePath(path) } : { path })}`);
    if (generation !== dialogGeneration || !dialog.open) return;
    $('#diff-status').textContent = result.diff ? '只读差异 · ＋ 新增 / − 删除' : '此文件没有可显示的文本差异，可能是二进制文件或仅状态变化。';
    renderDiff($('#diff-output'), result.diff);
  } catch (error) { if (generation === dialogGeneration) dialogError(errorText(error)); }
}
function openLayout() {
  openDialog('仓库布局设置', `<form id="layout-form"><div class="dialog-body"><p>指定分支与标签的父目录。只影响目录列表读取，不创建或移动仓库内容。</p><label class="form-field">分支父目录<input name="branches" value="${h(state.layout.branches)}" required autofocus></label><label class="form-field">标签父目录<input name="tags" value="${h(state.layout.tags)}" required></label><p class="form-help">主干使用 trunk。所有路径相对于仓库根目录，例如 project/branches。布局设置仅保存在此浏览器。</p><p id="dialog-error" class="form-error" role="alert"></p></div><div class="dialog-footer"><button class="button button-secondary" type="button" data-action="close-dialog">取消</button><button class="button button-primary" type="submit">保存并读取</button></div></form>`);
}
async function copyURL() {
  const url = selectedBranch()?.url;
  if (!url) return;
  try { await navigator.clipboard.writeText(url); notify('已复制仓库 URL。', 'success'); }
  catch { const input = $('#branch-url'); input?.focus(); input?.select(); notify('浏览器未允许剪贴板访问。URL 已选中，请按 Ctrl+C 或 ⌘C 复制。'); }
}
async function handleAction(event) {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  if (state.busy && action !== 'dismiss-notice') return;
  if (action === 'dismiss-notice') { $('#notice').replaceChildren(); return; }
  if (action === 'close-dialog') { closeDialog(); return; }
  if (action === 'retry') { await load(button.dataset.resource); return; }
  if (action === 'layout') { openLayout(); return; }
  if (action === 'filter') { state.filter = button.dataset.filter; render(); return; }
  if (action === 'select-branch') { state.selectedBranch = button.dataset.path; renderBranchContents(); return; }
  if (action === 'copy-url') { await copyURL(); return; }
  if (action === 'branch-logs') { state.logTarget = relativePath(selectedBranch()?.path); if (state.view === 'logs') await load('logs'); else location.hash = 'logs'; return; }
  if (action === 'goto-workspace' || action === 'goto-history') { closeDialog(); const view = action === 'goto-workspace' ? 'workspace' : 'history'; if (state.view === view) await load(view === 'workspace' ? 'status' : 'history'); else location.hash = view; return; }
  if (action === 'revision-raw') { await showRevision(button.dataset.revision, true); return; }
  if (['xlsx-mode', 'xlsx-cell', 'xlsx-sheet', 'xlsx-rows', 'xlsx-page', 'xlsx-retry'].includes(action)) { await workbookViewer.action(button); return; }
  if (action === 'xlsx-detail') { await workbookViewer.show(button.dataset.revision, button.dataset.path); return; }
  if (action === 'revision-detail') { await showRevision(button.dataset.revision); return; }
  if (action === 'branch-diff') { const entry = selectedBranch(); if (entry) await showDiff(entry.path, true); return; }
  if (action === 'diff') { await showDiff(button.dataset.path); return; }
  if (action === 'switch') { await prepareSwitch(); return; }
  if (action === 'execute') { await executeOperation(); return; }
  if (['create', 'commit', 'delete'].includes(action)) {
    if (action === 'delete') { const entry = selectedBranch(); if (!entry || entry.kind === 'trunk' || !relativePath(entry.path) || relativePath(entry.path) === 'trunk') return; }
    if (action === 'commit' && (!selectedStatus().length || !selectedStatus().every(canCommit))) return;
    openOperationForm(action); return;
  }
  if (action === 'vacuum-pristines') { confirmOperation(action, {}, '将对当前项目执行 svn cleanup --vacuum-pristines，回收 .svn/pristine 中不再使用的旧基线缓存。只清理本地缓存，不操作服务器分支。'); return; }
  if (['update', 'cleanup'].includes(action)) { confirmOperation(action, {}, action === 'update' ? `将更新当前工作副本 ${state.info?.workspace || ''}。请先检查本地变更；更新可能产生冲突。` : '清理当前工作副本的 SVN 管理锁和未完成的内部操作，不会删除未版本化文件。'); return; }
  if (action === 'merge-preview') { const entry = selectedBranch(); if (entry) confirmOperation(action, { source: entry.path }, `预演从 ^/${relativePath(entry.path)} 合并到当前工作副本 ^/${currentPath()}。`); return; }
  if (action === 'add' || action === 'revert') {
    const selected = selectedStatus();
    if (!selected.length || !selected.every(action === 'add' ? (entry) => entry.item === 'unversioned' : canRevert)) return;
    confirmOperation(action, { paths: selected.map((entry) => entry.path) }, action === 'add' ? '把所选未版本化路径加入版本控制。添加后仍需另行提交。' : '还原所选路径的本地修改，不会自动创建备份。');
  }
}
document.addEventListener('click', (event) => { handleAction(event).catch((error) => notify(errorText(error), 'error')); });
document.addEventListener('input', (event) => {
  if (event.target.id === 'branch-search') { state.search = event.target.value; renderBranchContents(); }
});
document.addEventListener('change', (event) => {
  const element = event.target;
  if (element.matches('[data-path-check]')) { if (element.checked) state.selectedPaths.add(element.dataset.pathCheck); else state.selectedPaths.delete(element.dataset.pathCheck); render(); }
  if (element.id === 'select-all') { state.selectedPaths = element.checked ? new Set((state.status?.entries || []).filter(canSelect).map((entry) => entry.path)) : new Set(); render(); }
  if (element.id === 'log-target') { state.logTarget = element.value; load('logs'); }
});
document.addEventListener('submit', (event) => {
  if (!['layout-form', 'operation-form'].includes(event.target.id)) return;
  event.preventDefault();
  const form = event.target;
  const values = new FormData(form);
  try {
    if (form.id === 'layout-form') {
      const layout = { branches: validateRepoPath(String(values.get('branches'))), tags: validateRepoPath(String(values.get('tags'))) };
      if (layout.branches === layout.tags) throw new Error('分支与标签不能使用同一个父目录。');
      state.layout = layout;
      try { localStorage.setItem('svn-console-layout', JSON.stringify(layout)); } catch { notify('浏览器无法保存设置；当前页面内仍会使用此布局。'); }
      closeDialog(); load('branches'); return;
    }
    const action = form.dataset.operation;
    const message = String(values.get('message') || '').trim();
    if (!message) throw new Error('请填写提交说明，便于其他成员理解这次操作。');
    const params = { message };
    if (action === 'create') {
      params.source = validateRepoPath(String(values.get('source')));
      params.target = validateRepoPath(String(values.get('target')));
      if (params.source === params.target) throw new Error('新目录不能与复制来源相同。');
      if (!params.target.startsWith(`${state.layout.branches}/`) && !params.target.startsWith(`${state.layout.tags}/`)) throw new Error('新目录必须位于布局设置中的分支或标签父目录下。');
    }
    if (action === 'delete') params.target = form.operationContext.target;
    if (action === 'commit') params.paths = form.operationContext.paths;
    confirmOperation(action, params, action === 'create' ? '请核对复制来源、新目录与提交说明。' : action === 'commit' ? '请核对将要提交的文件及说明。' : '请核对将要删除的仓库目录。');
  } catch (error) { dialogError(errorText(error)); }
});
dialog.addEventListener('cancel', (event) => { if (state.busy) event.preventDefault(); else dialogGeneration += 1; });
dialog.addEventListener('close', () => {
  dialogAction = null;
  const origin = dialogOrigin;
  if (origin?.isConnected) origin.focus(); else main.focus({ preventScroll: true });
});
window.addEventListener('hashchange', () => {
  const view = location.hash.slice(1);
  state.view = views.has(view) ? view : 'branches';
  render();
  main.focus({ preventScroll: true });
  if (state.view === 'logs') load('logs');
  if (state.view === 'history') load('history');
  if (state.view === 'workspace' && !state.status && !state.loading.has('status')) load('status');
});
document.addEventListener('keydown', (event) => {
  if (event.key === '/' && state.view === 'branches' && !dialog.open && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest('input, textarea, select, [contenteditable]')) { event.preventDefault(); $('#branch-search')?.focus(); }
});
$('#project-select').addEventListener('change', async (event) => {
  if (state.busy || state.refreshing) { event.target.value = state.projectId; return; }
  resetProject(event.target.value);
  await refresh();
});
$('#refresh').addEventListener('click', refresh);
render();
refresh();
