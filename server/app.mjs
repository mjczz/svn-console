import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './svn.mjs';
import { ProjectRegistry } from './projects.mjs';

export const toolDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = { '/workbook.css': ['workbook.css', 'text/css; charset=utf-8'], '/workbook-viewer.js': ['workbook-viewer.js', 'text/javascript; charset=utf-8'], '/workbook.js': ['workbook.js', 'text/javascript; charset=utf-8'], '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
const equal = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
export function createApp(projects) {
  const session = randomBytes(32).toString('hex'), csrfToken = randomBytes(32).toString('hex');
  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
    try {
      const port = req.socket.localPort;
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!allowedHosts.includes(req.headers.host)) throw new AppError('仅允许从本机地址访问。', 403);
      const origin = `http://${req.headers.host}`;
      if (req.headers.origin && req.headers.origin !== origin) throw new AppError('拒绝跨站请求。', 403);
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new AppError('拒绝跨站请求。', 403);
      const url = new URL(req.url, origin);
      const cookieName = `svn_session_${port}`;
      const cookie = req.headers.cookie?.split(';').map(p => p.trim()).find(p => p.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
      if (req.method === 'GET' && url.pathname === '/') {
        res.setHeader('Set-Cookie', `${cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`);
      }
      if (url.pathname.startsWith('/api/')) {
        if (!equal(cookie, session)) throw new AppError('会话失效，请刷新页面后重试。', 401);
        if (req.method === 'GET' && url.pathname === '/api/session') return json(200, { csrfToken });
        if (req.method === 'GET' && url.pathname === '/api/projects') return json(200, await projects.list());
        const service = projects.resolve(url.searchParams.get('project'));
        if (req.method === 'GET') {
          switch (url.pathname) {
            case '/api/info': return json(200, await service.info());
            case '/api/branches': return json(200, await service.branches(url.searchParams.get('branches') ?? 'branches', url.searchParams.get('tags') ?? 'tags'));
            case '/api/status': return json(200, await service.status());
            case '/api/log': return json(200, await service.log(url.searchParams.get('target') || '', Number(url.searchParams.get('limit') || 40)));
            case '/api/xlsx-diff': {
              const integer = (name, fallback) => {
                const value = url.searchParams.get(name);
                if (value === null) return fallback;
                if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new AppError('表格分页参数必须是非负整数。');
                return Number(value);
              };
              return json(200, await service.xlsxDetails(url.searchParams.get('revision'), url.searchParams.get('path'), {
                sheet: integer('sheet', 0), rowOffset: integer('rowOffset', 0), columnOffset: integer('columnOffset', null), rows: url.searchParams.get('rows') || 'changed',
              }));
            }
            case '/api/revision': return json(200, await service.revisionDetails(url.searchParams.get('revision'), url.searchParams.get('metadata') !== '1'));
            case '/api/diff': return json(200, await service.diff(url.searchParams.get('path') || '', url.searchParams.get('target') || ''));
            case '/api/history': return json(200, { entries: service.history });
            default: throw new AppError('接口不存在。', 404);
          }
        }
        if (req.method !== 'POST' || url.pathname !== '/api/operation') throw new AppError('不支持此请求。', 405);
        if (!equal(req.headers['x-csrf-token'], csrfToken)) throw new AppError('请求校验失败，请刷新页面。', 403);
        if (!req.headers['content-type']?.startsWith('application/json')) throw new AppError('仅接受 JSON 请求。', 415);
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) throw new AppError('请求过大。', 413);
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        let body;
        try { body = JSON.parse(raw); } catch { throw new AppError('JSON 格式无效。'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('请求格式无效。');
        if (body.workspace !== service.workspace) throw new AppError('确认操作对应的工作副本已改变，请重新选择项目并确认。', 409);
        const result = await service.operation(body);
        console.info(`[SVN] ${path.basename(service.workspace)}: ${body.action} completed`);
        return json(200, result);
      }
      if (req.method !== 'GET' || !files[url.pathname]) throw new AppError('页面不存在。', 404);
      const [filename, type] = files[url.pathname];
      const content = await readFile(path.join(toolDirectory, 'public', filename));
      res.writeHead(200, { 'Content-Type': type }); res.end(content);
    } catch (e) {
      const status = e instanceof AppError ? e.status : 500;
      if (status === 500) console.error(e);
      if (req.method === 'POST') console.warn(`[SVN] request failed (${status})`);
      if (!res.headersSent) json(status, { error: status === 500 ? '服务发生错误，请查看终端输出。' : e.message });
      else res.end();
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是 1–65535 的整数。');
  const projects = new ProjectRegistry(path.dirname(toolDirectory), toolDirectory, process.env.SVN_WORKSPACE);
  await projects.list();
  const app = createApp(projects);
  app.requestTimeout = 135000;
  app.on('error', error => { console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，请用 PORT 指定其他端口。` : error.message); process.exitCode = 1; });
  app.listen(port, '127.0.0.1', () => console.info(`\nSVN Console → http://127.0.0.1:${port}\n工作副本目录：${projects.parentDirectory}\n在界面顶部选择项目。\n仅本机访问，按 Ctrl+C 停止。\n`));
}
