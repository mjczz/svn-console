import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createService, relative } from '../server/svn.mjs';
import { createApp, toolDirectory } from '../server/app.mjs';

import { makeXlsx } from './xlsx-fixture.mjs';
import { compareWorkbooks } from '../server/xlsx.mjs';
import { ProjectRegistry } from '../server/projects.mjs';

let temporary, workspace, root, service, registry, projectId, app, base, cookie, csrf;
const scoped = endpoint => `${endpoint}?project=${projectId}`;
const svn = (...args) => execFileSync('svn', [...args, '--non-interactive'], { encoding: 'utf8' });
before(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), 'svn-console-test-'));
  const repo = path.join(temporary, 'repo'); workspace = path.join(temporary, 'wc');
  execFileSync('svnadmin', ['create', repo]); root = pathToFileURL(repo).href;
  svn('mkdir', `${root}/trunk`, `${root}/branches`, `${root}/tags`, '-m', 'Initialize repository');
  svn('checkout', `${root}/trunk`, workspace);
  await writeFile(path.join(workspace, 'hello.txt'), 'original\n');
  await writeFile(path.join(workspace, '中文 & 文件.txt'), '中文\n');
  svn('add', path.join(workspace, 'hello.txt'), path.join(workspace, '中文 & 文件.txt'));
  svn('commit', workspace, '-m', 'Initial files');
  svn('copy', `${root}/trunk`, `${root}/branches/release`, '-m', 'Create release');
  svn('checkout', `${root}/branches/release`, path.join(temporary, 'wc-release'));
  registry = new ProjectRegistry(temporary, toolDirectory, workspace);
  const projects = await registry.list();
  projectId = projects.defaultId;
  service = registry.resolve(projectId);
  app = createApp(registry);
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.address().port}`;
  const response = await fetch(base);
  cookie = response.headers.get('set-cookie')?.split(';')[0];
  const session = await fetch(`${base}/api/session`, { headers: { Cookie: cookie } });
  csrf = (await session.json()).csrfToken;
});
after(async () => {
  if (app) { app.closeAllConnections(); await new Promise(resolve => app.close(resolve)); }
  if (temporary) await rm(temporary, { recursive: true, force: true });
});
test('parallel instances have independent browser session cookies', async () => {
  const other = createApp(registry);
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
  try {
    const otherBase = `http://127.0.0.1:${other.address().port}`;
    const response = await fetch(otherBase);
    const otherCookie = response.headers.get('set-cookie').split(';')[0];
    assert.notEqual(cookie.split('=')[0], otherCookie.split('=')[0]);
    const combinedCookies = `${cookie}; ${otherCookie}`;
    assert.equal((await fetch(`${base}${scoped('/api/info')}`, { headers: { Cookie: combinedCookies } })).status, 200);
    assert.equal((await fetch(`${otherBase}${scoped('/api/info')}`, { headers: { Cookie: combinedCookies } })).status, 200);
  } finally {
    other.closeAllConnections();
    await new Promise(resolve => other.close(resolve));
  }
});

const operation = body => service.operation({ ...body, confirmed: true });

test('local metadata, repository list, log and Unicode paths', async () => {
  const info = await service.info();
  assert.equal(info.relativeUrl, '^/trunk'); assert.equal(info.root, root);
  const branches = await service.branches();
  assert.equal(branches.entries[0].path, 'trunk'); assert.deepEqual(branches.warnings, []);
  const logs = await service.log('trunk');
  assert.equal(logs.entries[0].message, 'Initial files');
  assert.ok(logs.entries[0].paths.some(p => p.path.includes('中文 & 文件.txt')));
  assert.match((await service.diff('', 'trunk')).diff, /hello.txt/);
});

test('revision details preserve historical add, edit, delete, properties and binary changes', async () => {
  for (const value of [null, '', '0', '-1', 'HEAD', '1:2', '1 --xml', '1.2', '9007199254740992']) await assert.rejects(service.revisionDetails(value), /修订号/);
  const initial = await service.revisionDetails('2');
  assert.equal(initial.message, 'Initial files');
  assert.match(initial.diff, /\+original/);
  assert.ok(initial.paths.some(entry => entry.action === 'A' && entry.path === '/trunk/中文 & 文件.txt'));
  const copy = await service.revisionDetails('3');
  assert.equal(copy.paths[0].copyFromPath, '/trunk');
  assert.equal(copy.paths[0].copyFromRevision, '2');

  const file = path.join(workspace, 'detail-test.txt'), binary = path.join(workspace, 'detail-test.bin');
  await writeFile(file, '<script>literal & safe</script>\n');
  await writeFile(binary, Buffer.from([0, 1, 2, 255]));
  svn('add', file, binary);
  svn('propset', 'svn:mime-type', 'application/octet-stream', binary);
  svn('commit', workspace, '-m', 'Add detail fixtures');
  const addedRevision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  await writeFile(file, 'new detail line\n');
  svn('propset', 'detail-property', 'changed', file);
  svn('commit', file, '-m', 'Modify text and property');
  const editedRevision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  svn('delete', file);
  svn('commit', workspace, '-m', 'Delete fixture');
  const deletedRevision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  const added = await service.revisionDetails(addedRevision);
  assert.match(added.diff, /\+<script>literal & safe<\/script>/);
  assert.match(added.diff, /application\/octet-stream/);
  const edited = await service.revisionDetails(editedRevision);
  assert.match(edited.diff, /\+new detail line/);
  assert.match(edited.diff, /detail-property/);
  const deleted = await service.revisionDetails(deletedRevision);
  assert.ok(deleted.paths.some(entry => entry.action === 'D' && entry.path === '/trunk/detail-test.txt'));
  assert.match(deleted.diff, /-new detail line/);
  const response = await fetch(`${base}/api/revision?project=${projectId}&revision=${addedRevision}`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).revision, addedRevision);
  assert.equal((await fetch(`${base}/api/revision?project=${projectId}&revision=HEAD`, { headers: { Cookie: cookie } })).status, 400);
  svn('delete', binary);
  svn('commit', workspace, '-m', 'Remove binary fixture');
});

test('XLSX revision comparison shows cell values, formulas, worksheets and deleted history', async () => {
  const file = path.join(workspace, '数值 & 配置.xlsx');
  const before = makeXlsx([{ name: '配置', cells: { A1: '编号', A2: 1001, B2: '旧内容', C2: { formula: 'A2+1', result: 1002 } } }, { name: '旧空表' }]);
  const after = makeXlsx([{ name: '配置', cells: { A1: '编号', A2: 1001, B2: '<script>新内容 & safe</script>', C2: { formula: 'A2+2', result: 1003 }, D2: '新增值' } }, { name: '新空表' }]);
  await writeFile(file, before); svn('add', file); svn('commit', workspace, '-m', 'Add spreadsheet');
  const addedRevision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  await writeFile(file, after); svn('commit', file, '-m', 'Change spreadsheet values');
  const revision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  const result = await service.xlsxDetails(revision, '/trunk/数值 & 配置.xlsx');
  const sheet = result.sheets.find(entry => entry.name === '配置');
  assert.equal(result.totalChanges, 3);
  assert.equal(sheet.changes.find(cell => cell.address === 'B2').before, '旧内容');
  assert.equal(sheet.changes.find(cell => cell.address === 'B2').after, '<script>新内容 & safe</script>');
  assert.match(sheet.changes.find(cell => cell.address === 'C2').after, /A2\+2/);
  assert.ok(result.sheets.some(entry => entry.name === '旧空表' && entry.status === 'deleted'));
  assert.ok(result.sheets.some(entry => entry.name === '新空表' && entry.status === 'added'));
  const response = await fetch(`${base}/api/xlsx-diff?${new URLSearchParams({ project: projectId, revision, path: '/trunk/数值 & 配置.xlsx' })}`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200); assert.equal((await response.json()).totalChanges, 3);
  await assert.rejects(service.xlsxDetails(revision, '/trunk/not-changed.xlsx'), /变更清单/);
  await assert.rejects(service.xlsxDetails(revision, '/trunk/hello.txt'), /XLSX/);
  const initial = await service.xlsxDetails(addedRevision, '/trunk/数值 & 配置.xlsx');
  assert.equal(initial.before, null);
  svn('copy', file, path.join(workspace, 'copied.xlsx')); svn('commit', workspace, '-m', 'Copy spreadsheet');
  const copiedRevision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  assert.equal((await service.xlsxDetails(copiedRevision, '/trunk/copied.xlsx')).totalChanges, 0);
  svn('delete', file, path.join(workspace, 'copied.xlsx')); svn('commit', workspace, '-m', 'Delete spreadsheets');
  const deletedRevision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  const deleted = await service.xlsxDetails(deletedRevision, '/trunk/数值 & 配置.xlsx');
  assert.equal(deleted.after, null); assert.ok(deleted.totalChanges > 0);
  assert.equal((await service.xlsxDetails(revision, '/trunk/数值 & 配置.xlsx')).totalChanges, 3);
  await assert.rejects(compareWorkbooks(null, Buffer.from('not a workbook')), /解析|表格|有效/);
  const long = await compareWorkbooks(null, makeXlsx([{ name: 'Long', cells: { A1: 'x'.repeat(2500) } }]));
  assert.equal(long.valuesTruncated, true);
  const many = await compareWorkbooks(null, makeXlsx([{ name: 'Many', cells: Object.fromEntries(Array.from({ length: 10001 }, (_, i) => [`A${i + 1}`, i + 1])) }]));
  assert.equal(many.totalChanges, 10001);
  assert.equal(many.returnedChanges, 10000);
  assert.equal(many.truncated, true);
});

test('working copy diff and selected-file revert', async () => {
  await writeFile(path.join(workspace, 'hello.txt'), 'changed\n');
  const status = await service.status();
  assert.equal(status.counts.modified, 1);
  assert.match((await service.diff('hello.txt')).diff, /\+changed/);
  await operation({ action: 'revert', paths: ['hello.txt'] });
  assert.equal(await readFile(path.join(workspace, 'hello.txt'), 'utf8'), 'original\n');
});

test('create, switch, merge preview, tags, delete and history', async () => {
  await operation({ action: 'create', source: 'trunk', target: 'branches/feature-中文', message: 'Create feature' });
  const branches = await service.branches();
  assert.ok(branches.entries.some(e => e.path === 'branches/feature-中文'));
  await operation({ action: 'switch', target: 'branches/feature-中文' });
  assert.equal((await service.info()).relativeUrl, '^/branches/feature-中文');
  await assert.rejects(operation({ action: 'delete', target: 'branches/feature-中文', message: 'Unsafe delete' }), /当前工作副本/);
  await operation({ action: 'merge-preview', source: 'trunk' });
  await operation({ action: 'switch', target: 'trunk' });
  await operation({ action: 'create', source: 'trunk', target: 'tags/v1', message: 'Tag v1' });
  await operation({ action: 'delete', target: 'branches/feature-中文', message: 'Remove feature' });
  assert.equal((await service.branches()).entries.filter(e => e.kind === 'tag').length, 1);
  assert.ok(service.history.some(e => e.success === false));
});

test('add and commit only selected files, update and cleanup', async () => {
  await writeFile(path.join(workspace, 'new.txt'), 'new\n');
  await operation({ action: 'add', paths: ['new.txt'] });
  await writeFile(path.join(workspace, 'hello.txt'), 'keep local\n');
  await assert.rejects(operation({ action: 'switch', target: 'tags/v1' }), /切换前/);
  await operation({ action: 'commit', paths: ['new.txt'], message: 'Add selected file' });
  assert.match((await service.log()).entries[0].message, /Add selected file/);
  assert.ok((await service.status()).entries.some(e => e.path === 'hello.txt' && e.item === 'modified'));
  await operation({ action: 'revert', paths: ['hello.txt'] });
  await operation({ action: 'update' });
  const headRevision = svn('info', '--show-item', 'revision', `${root}/trunk`).trim();
  assert.equal((await service.info()).revision, headRevision);
  await operation({ action: 'cleanup' });
});

test('vacuum removes unused pristines and preserves local files and repository', async () => {
  assert.deepEqual(await service.operationArgs({ action: 'vacuum-pristines' }), ['cleanup', '--vacuum-pristines', '--', '.']);
  await assert.rejects(service.operation({ action: 'vacuum-pristines' }), /确认/);
  service.writing = true;
  try { await assert.rejects(operation({ action: 'vacuum-pristines' }), /已有 SVN 操作/); }
  finally { service.writing = false; }

  const pristineContent = 'original\n';
  const checksum = createHash('sha1').update(pristineContent).digest('hex');
  const unusedPristine = path.join(workspace, '.svn', 'pristine', checksum.slice(0, 2), `${checksum}.svn-base`);
  await writeFile(path.join(workspace, 'hello.txt'), 'new base\n');
  svn('commit', path.join(workspace, 'hello.txt'), '-m', 'Replace old base');
  assert.equal(await readFile(unusedPristine, 'utf8'), pristineContent);
  await writeFile(path.join(workspace, 'hello.txt'), 'keep uncommitted\n');
  await writeFile(path.join(workspace, 'vacuum-unversioned.txt'), 'keep unversioned\n');
  await writeFile(path.join(workspace, 'vacuum-ignored.txt'), 'keep ignored\n');
  svn('propset', 'svn:ignore', 'vacuum-ignored.txt', workspace);
  const remoteRevision = svn('info', '--show-item', 'revision', root).trim();
  const response = await fetch(`${base}${scoped('/api/operation')}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify({ action: 'vacuum-pristines', workspace: service.workspace, confirmed: true }),
  });
  assert.equal(response.status, 200);
  assert.ok((await response.json()).output);
  await assert.rejects(readFile(unusedPristine), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(workspace, 'hello.txt'), 'utf8'), 'keep uncommitted\n');
  assert.equal(await readFile(path.join(workspace, 'vacuum-unversioned.txt'), 'utf8'), 'keep unversioned\n');
  assert.equal(await readFile(path.join(workspace, 'vacuum-ignored.txt'), 'utf8'), 'keep ignored\n');
  assert.match(svn('propget', 'svn:ignore', workspace), /vacuum-ignored.txt/);
  assert.equal(svn('info', '--show-item', 'revision', root).trim(), remoteRevision);
  assert.equal(service.history[0].action, 'vacuum-pristines');
  assert.equal(service.history[0].success, true);
  await operation({ action: 'revert', paths: ['hello.txt'] });
  svn('propdel', 'svn:ignore', workspace);
  await rm(path.join(workspace, 'vacuum-unversioned.txt'));
  await rm(path.join(workspace, 'vacuum-ignored.txt'));
});

test('input boundaries and dangerous operation guards', async () => {
  for (const target of ['../secret', '/tmp/test', 'a/../b', '.svn/entries', '-x', 'a@HEAD', 'a\\b', 'a\0b']) assert.throws(() => relative(target));
  await assert.rejects(service.operation({ action: 'update' }), /确认/);
  await assert.rejects(operation({ action: 'delete', target: 'trunk', message: 'No' }), /不能删除/);
  await assert.rejects(operation({ action: 'delete', target: 'branches', message: 'No' }), /不能删除/);
  await assert.rejects(operation({ action: 'commit', paths: ['hello.txt'], message: '' }), /提交说明/);
  await assert.rejects(operation({ action: 'revert', paths: ['.'] }), /路径无效/);
  await mkdir(path.join(workspace, 'directory'));
  await assert.rejects(operation({ action: 'revert', paths: ['directory'] }), /不允许还原目录/);
  await symlink(temporary, path.join(workspace, 'link'));
  await assert.rejects(service.local('link/repo'), /符号链接/);
  await assert.rejects(service.log('', 10000), /日志数量/);
  const ownService = await createService(path.dirname(toolDirectory), toolDirectory);
  await assert.rejects(ownService.local('svn-console/package.json'), /管理工具自身/);
  service.writing = true;
  await assert.rejects(operation({ action: 'update' }), /已有 SVN 操作/);
  service.writing = false;
});

test('project discovery, per-request routing and stale confirmations', async () => {
  await symlink(workspace, path.join(temporary, 'linked-project'));
  const [first, second] = await Promise.all([registry.list(), registry.list()]);
  const { entries } = first;
  assert.deepEqual(first, second);
  assert.equal(registry.resolve(projectId), service);
  assert.deepEqual(entries.map(project => project.name), ['wc', 'wc-release']);
  const release = entries.find(project => project.name === 'wc-release');
  const headers = { Cookie: cookie };
  const response = await fetch(`${base}/api/projects`, { headers });
  assert.equal((await response.json()).entries.length, 2);
  assert.equal((await fetch(`${base}/api/info`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/api/info?project=../../etc`, { headers })).status, 404);
  const info = await fetch(`${base}/api/info?project=${release.id}`, { headers });
  assert.equal((await info.json()).relativeUrl, '^/branches/release');
  await writeFile(path.join(workspace, 'only-trunk.txt'), 'local only\n');
  const releaseStatus = await fetch(`${base}/api/status?project=${release.id}`, { headers });
  assert.ok(!(await releaseStatus.json()).entries.some(entry => entry.path === 'only-trunk.txt'));
  const wrongTarget = await fetch(`${base}/api/operation?project=${release.id}`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify({ action: 'cleanup', confirmed: true, workspace: service.workspace }),
  });
  assert.equal(wrongTarget.status, 409);
  assert.equal(registry.resolve(release.id).history.length, 0);
  await rm(path.join(workspace, 'only-trunk.txt'));
});

test('HTTP session, CSRF, host/origin and static allowlist', async () => {
  assert.equal((await fetch(`${base}${scoped('/api/info')}`)).status, 401);
  assert.equal((await fetch(`${base}${scoped('/api/info')}`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}${scoped('/api/info')}`, { headers: { Cookie: cookie, Origin: 'https://evil.example' } })).status, 403);
  const badHostStatus = await new Promise((resolve, reject) => {
    http.get(`${base}${scoped('/api/info')}`, { headers: { Cookie: cookie, Host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
  });
  assert.equal(badHostStatus, 403);
  assert.equal((await fetch(`${base}${scoped('/api/operation')}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{"action":"cleanup","confirmed":true}' })).status, 403);
  assert.equal((await fetch(`${base}${scoped('/api/operation')}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: '{broken' })).status, 400);
  assert.equal((await fetch(`${base}${scoped('/api/operation')}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ action: 'cleanup', confirmed: true, workspace: service.workspace }) })).status, 200);
  assert.equal((await fetch(`${base}/server/svn.mjs`)).status, 404);
  assert.match((await fetch(base)).headers.get('content-security-policy'), /frame-ancestors 'none'/);
});
