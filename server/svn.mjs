import { spawn } from 'node:child_process';
import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { compareWorkbooks } from './xlsx.mjs';
import { XMLParser } from 'fast-xml-parser';

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false, processEntities: true });
const array = value => value == null ? [] : Array.isArray(value) ? value : [value];
const text = value => typeof value === 'object' ? value?.['#text'] || '' : value || '';
export class AppError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = message => { throw new AppError(message); };
export function relative(value, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > 1500 || (!value && !allowEmpty) || /[\x00-\x1f\x7f\\@?#%]/.test(value) || path.posix.isAbsolute(value) || value.split('/').some(p => p === '..' || p === '.' || p.toLowerCase() === '.svn') || value.startsWith('-')) fail('路径无效：请使用不含 ..、@、控制字符的相对路径。');
  return value.replace(/\/$/, '');
}

export class SvnService {
  constructor(workspace, toolDirectory) {
    this.workspace = workspace;
    this.toolDirectory = toolDirectory;
    this.history = [];
    this.writing = false;
    this.active = 0;
  }
  async run(args, { binary = false, maxBytes = 8 * 1024 * 1024 } = {}) {
    if (this.active >= 8) throw new AppError('正在处理较多请求，请稍后重试。', 429);
    this.active++;
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn('svn', [args[0], '--non-interactive', '--no-auth-cache', ...args.slice(1)], { cwd: this.workspace, shell: false, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
        if (!binary) child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        const chunks = [];
        let stdout = '', stderr = '', bytes = 0, stopped = false;
        const timer = setTimeout(() => { stopped = true; child.kill('SIGTERM'); }, 120000);
        const collect = stream => chunk => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > maxBytes) { stopped = true; child.kill('SIGTERM'); return; }
          if (stream === 'out') { if (binary) chunks.push(chunk); else stdout += chunk; } else stderr += chunk;
        };
        child.stdout.on('data', collect('out')); child.stderr.on('data', collect('err'));
        child.on('error', error => { clearTimeout(timer); reject(new AppError(error.code === 'ENOENT' ? '未找到 svn，请先安装 Subversion 命令行工具。' : '无法启动 SVN。', 500)); });
        child.on('close', code => {
          clearTimeout(timer);
          if (stopped) reject(new AppError('SVN 超时或输出超过限制。操作可能已部分完成，请刷新状态并检查日志；不要直接重复提交。', 504));
          else if (code !== 0) reject(new AppError(stderr.trim() || `SVN 执行失败 (${code})`, 422));
          else resolve(binary ? Buffer.concat(chunks) : stdout);
        });
      });
    } finally { this.active--; }
  }
  async xml(args) { return parser.parse(await this.run([args[0], '--xml', ...args.slice(1)])); }
  async info() {
    const entry = (await this.xml(['info', '--', '.@'])).info.entry;
    if (!entry['wc-info']) fail('指定目录不是 SVN 工作副本。');
    const root = entry.repository.root;
    this.root = root;
    return { workspace: this.workspace, url: entry.url, relativeUrl: decodeURI(entry['relative-url']), root, revision: entry.revision, author: entry.commit?.author || '', date: entry.commit?.date || '', name: path.basename(new URL(root).pathname) || 'SVN' };
  }
  async url(target) {
    relative(target, true);
    if (!this.root) await this.info();
    return `${this.root}${target ? '/' + target.split('/').map(encodeURIComponent).join('/') : ''}`;
  }
  async local(target) {
    relative(target);
    const absolute = path.resolve(this.workspace, target);
    const inside = (root, value) => value === root || value.startsWith(root + path.sep);
    if (!inside(this.workspace, absolute) || inside(this.toolDirectory, absolute)) fail('不能操作工作副本外或管理工具自身的文件。');
    let current = this.workspace;
    for (const segment of target.split('/')) {
      current = path.join(current, segment);
      try {
        if ((await lstat(current)).isSymbolicLink()) fail('为保护工作区，不支持操作符号链接路径。');
        if (inside(this.toolDirectory, await realpath(current))) fail('不能操作管理工具自身的文件。');
      }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return target;
  }
  async branches(branches = 'branches', tags = 'tags') {
    relative(branches); relative(tags);
    const entries = [], warnings = [];
    const inspect = async (target, kind) => {
      try {
        const data = (await this.xml(['info', '--', `${await this.url(target)}@`])).info.entry;
        if (data.kind !== 'dir') return;
        entries.push({ name: target.split('/').at(-1), path: target, url: data.url, kind, revision: data.commit?.revision || data.revision, author: data.commit?.author || '', date: data.commit?.date || '' });
      } catch (e) { warnings.push(`${target}: ${e.message}`); }
    };
    await inspect('trunk', 'trunk');
    for (const [folder, kind] of [[branches, 'branch'], [tags, 'tag']]) {
      try {
        const data = await this.xml(['list', '--', `${await this.url(folder)}@`]);
        for (const entry of array(data.lists?.list?.entry)) {
          if (entry.kind !== 'dir') continue;
          const target = `${folder}/${entry.name}`;
          entries.push({ name: entry.name, path: target, url: await this.url(target), kind, revision: entry.commit?.revision || '', author: entry.commit?.author || '', date: entry.commit?.date || '' });
        }
      } catch (e) { warnings.push(`${folder}: ${e.message}`); }
    }
    return { entries, warnings };
  }
  async status() {
    const data = await this.xml(['status', '--ignore-externals', '--', '.@']);
    const toolRelative = path.relative(this.workspace, this.toolDirectory);
    const entries = array(data.status?.target?.entry).filter(e => e.path !== toolRelative && !e.path.startsWith(toolRelative + '/')).map(e => {
      const s = e['wc-status'];
      return { path: e.path, item: s.item, props: s.props, revision: s.revision || '', copied: s.copied === 'true', treeConflict: s['tree-conflicted'] === 'true' };
    });
    return { entries, counts: { modified: entries.filter(e => !['unversioned', 'ignored', 'external', 'normal'].includes(e.item) || e.props === 'modified').length, unversioned: entries.filter(e => e.item === 'unversioned').length, conflicted: entries.filter(e => e.item === 'conflicted' || e.props === 'conflicted' || e.treeConflict).length } };
  }
  async log(target = '', limit = 40) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('日志数量必须在 1 到 100 之间。');
    const destination = target ? `${await this.url(target)}@` : `${(await this.info()).url}@`;
    const data = await this.xml(['log', '--verbose', '--limit', String(limit), '--', destination]);
    return { entries: array(data.log?.logentry).map(e => ({ revision: e.revision, author: e.author || '', date: e.date || '', message: text(e.msg), paths: array(e.paths?.path).map(p => ({ action: p.action, path: text(p) })) })) };
  }
  async revisionDetails(value, includeDiff = true) {
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) fail('修订号必须是有效的正整数。');
    const destination = `${await this.url('')}@${value}`;
    const data = await this.xml(['log', '--verbose', '-r', value, '--', destination]);
    const entry = array(data.log?.logentry)[0];
    if (!entry) throw new AppError('此修订不存在或当前账号没有查看权限。', 404);
    const diff = includeDiff ? await this.run(['diff', '-c', value, '--', destination]) : '';
    return {
      revision: entry.revision, author: entry.author || '', date: entry.date || '', message: text(entry.msg),
      paths: array(entry.paths?.path).map(p => ({ action: p.action, path: text(p), kind: p.kind || '', copyFromPath: p['copyfrom-path'] || '', copyFromRevision: p['copyfrom-rev'] || '' })),
      diff,
    };
  }
  async xlsxDetails(revision, repoPath, gridOptions = {}) {
    if (typeof repoPath !== 'string' || !repoPath.startsWith('/') || !/\.xlsx$/i.test(repoPath)) fail('请选择本次提交中的 XLSX 文件。');
    const details = await this.revisionDetails(revision, false);
    const entry = details.paths.find(item => item.path === repoPath);
    if (!entry || entry.kind === 'dir') fail('此文件不在选中修订的变更清单中。');
    let beforePath = repoPath, beforeRevision = String(Number(revision) - 1);
    let hasBefore = entry.action !== 'A';
    if (entry.action === 'A' && entry.copyFromPath) { beforePath = entry.copyFromPath; beforeRevision = entry.copyFromRevision; hasBefore = true; }
    const cat = async (file, rev) => {
      if (!this.root) await this.info();
      const url = this.root + '/' + file.slice(1).split('/').map(encodeURIComponent).join('/');
      return this.run(['cat', '-r', rev, '--', `${url}@${rev}`], { binary: true, maxBytes: 24 * 1024 * 1024 });
    };
    const before = hasBefore ? await cat(beforePath, beforeRevision) : null;
    const after = entry.action !== 'D' ? await cat(repoPath, revision) : null;
    const comparison = await compareWorkbooks(before, after, gridOptions);
    return { ...comparison, revision, path: repoPath, before: hasBefore ? { path: beforePath, revision: beforeRevision } : null, after: after ? { path: repoPath, revision } : null };
  }
  async diff(localPath = '', target = '') {
    if (target) {
      const url = `${await this.url(target)}@`;
      const data = (await this.xml(['info', '--', url])).info.entry;
      const revision = Number(data.commit?.revision);
      return { diff: revision > 0 ? await this.run(['diff', '--ignore-properties', '-c', String(revision), '--', url]) : '' };
    }
    if (!localPath) fail('请选择具体文件查看差异。');
    return { diff: await this.run(['diff', '--', await this.local(localPath)]) };
  }
  async operation(body) {
    if (body.confirmed !== true) fail('请先确认此操作。');
    if (this.writing) throw new AppError('已有 SVN 操作正在执行，请等待完成。', 409);
    this.writing = true;
    const record = { id: crypto.randomUUID(), action: body.action, startedAt: new Date().toISOString() };
    this.history.unshift(record); this.history.splice(50);
    try {
      const args = await this.operationArgs(body);
      const output = await this.run(args);
      record.success = true; record.output = output || (body.action === 'vacuum-pristines' ? '旧基线缓存清理完成。实际释放空间取决于未引用缓存数量；本地修改和未版本化文件不会被删除。' : '操作完成。');
      return { output: record.output };
    } catch (e) { record.success = false; record.output = e.message; throw e; }
    finally { record.finishedAt = new Date().toISOString(); this.writing = false; }
  }
  async operationArgs(body) {
    const { action } = body;
    const message = () => {
      if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > 5000 || body.message.includes('\0')) fail('请填写 1–5000 字的提交说明。');
      return body.message.trim();
    };
    const paths = async () => {
      if (!Array.isArray(body.paths) || !body.paths.length || body.paths.length > 200) fail('请选择 1–200 个文件。');
      const values = await Promise.all([...new Set(body.paths)].map(p => this.local(p)));
      return values;
    };
    if (action === 'cleanup') return ['cleanup', '--', '.'];
    if (action === 'vacuum-pristines') return ['cleanup', '--vacuum-pristines', '--', '.'];
    if (action === 'update') {
      if ((await this.status()).counts.conflicted) fail('工作区有冲突，请先在 SVN 客户端解决冲突。');
      return ['update', '--ignore-externals', '--accept', 'postpone', '--', '.'];
    }
    if (action === 'switch') {
      if ((await this.status()).entries.some(e => !['unversioned', 'ignored', 'external'].includes(e.item))) fail('切换前请提交或还原所有已版本化变更。未版本化文件也可能阻止切换，请先备份。');
      return ['switch', '--ignore-externals', '--accept', 'postpone', '--', `${await this.url(relative(body.target))}@`, '.'];
    }
    if (action === 'commit') return ['commit', '--depth', 'empty', '-m', message(), '--', ...await paths()];
    if (action === 'add') return ['add', '--depth', 'empty', '--', ...await paths()];
    if (action === 'revert') {
      for (const p of body.paths || []) {
        try { if ((await lstat(path.resolve(this.workspace, await this.local(p)))).isDirectory()) fail('界面仅支持逐文件还原，不允许还原目录。'); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      return ['revert', '--depth', 'empty', '--', ...await paths()];
    }
    if (action === 'create') {
      const source = relative(body.source), target = relative(body.target);
      if (!target.includes('/')) fail('请在分支/标签容器下创建，例如 branches/feature-x。');
      if (target === source || target === 'trunk' || target.startsWith('trunk/')) fail('不能覆盖主干或源路径。');
      return ['copy', '-m', message(), '--', `${await this.url(source)}@`, await this.url(target)];
    }
    if (action === 'delete') {
      const target = relative(body.target);
      if (!target.includes('/') || target === 'trunk' || target.startsWith('trunk/')) fail('不能删除仓库根目录、主干或顶级容器。');
      const entry = (await this.xml(['info', '--', `${await this.url(target)}@`])).info.entry;
      if (entry.kind !== 'dir') fail('此操作仅用于删除分支或标签目录。');
      const info = await this.info();
      if (info.url === entry.url || info.url.startsWith(entry.url + '/')) fail('不能删除当前工作副本所在分支。');
      return ['delete', '-m', message(), '--', `${await this.url(target)}@`];
    }
    if (action === 'merge-preview') return ['merge', '--dry-run', '--accept', 'postpone', '--', `${await this.url(relative(body.source))}@`, '.'];
    fail('不支持的 SVN 操作。');
  }
}

export async function createService(workspace, toolDirectory) {
  return new SvnService(await realpath(workspace), await realpath(toolDirectory));
}
