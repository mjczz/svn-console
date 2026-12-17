import { readdir, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AppError, createService } from './svn.mjs';

const projectId = workspace => createHash('sha256').update(workspace).digest('hex').slice(0, 24);

export class ProjectRegistry {
  constructor(parentDirectory, toolDirectory, preferredWorkspace) {
    this.parentDirectory = parentDirectory;
    this.toolDirectory = toolDirectory;
    this.preferredWorkspace = preferredWorkspace;
    this.services = new Map();
    this.projects = [];
    this.defaultId = '';
  }
  async list() {
    if (!this.discovering) this.discovering = this.discover().finally(() => { this.discovering = null; });
    return this.discovering;
  }
  async discover() {
    const directories = await readdir(this.parentDirectory, { withFileTypes: true });
    const candidates = directories.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => path.join(this.parentDirectory, entry.name));
    if (this.preferredWorkspace) candidates.unshift(path.resolve(this.preferredWorkspace));
    const projects = [], seen = new Set();
    for (const candidate of candidates) {
      try {
        const stats = await lstat(candidate);
        if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
        const workspace = await realpath(candidate);
        if (workspace === this.toolDirectory || seen.has(workspace)) continue;
        const metadata = await lstat(path.join(workspace, '.svn'));
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) continue;
        seen.add(workspace);
        const id = projectId(workspace);
        projects.push({ id, name: path.basename(workspace), workspace });
        if (!this.services.has(id)) this.services.set(id, await createService(workspace, this.toolDirectory));
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
      }
    }
    projects.sort((a, b) => a.name.localeCompare(b.name));
    const preferred = this.preferredWorkspace ? await realpath(this.preferredWorkspace).catch(() => '') : '';
    this.defaultId = projects.find(project => project.workspace === preferred)?.id || projects.find(project => project.name === 'svn-utopia')?.id || projects[0]?.id || '';
    this.projects = projects;
    return { entries: projects, defaultId: this.defaultId };
  }
  resolve(id) {
    if (!id) throw new AppError('请先选择要管理的本地项目。', 400);
    if (!this.projects.some(project => project.id === id)) throw new AppError('项目不存在或未在允许的工作副本列表中，请刷新项目列表。', 404);
    return this.services.get(id);
  }
}
