import { Worker } from 'node:worker_threads';
import { AppError } from './svn.mjs';

let active = 0;
export async function compareWorkbooks(before, after, gridOptions = {}) {
  const options = { sheet: 0, rowOffset: 0, columnOffset: null, rows: 'changed', ...gridOptions };
  for (const key of ['sheet', 'rowOffset', 'columnOffset']) {
    if (key === 'columnOffset' && options[key] === null) continue;
    if (!Number.isSafeInteger(options[key]) || options[key] < 0) throw new AppError('表格分页参数必须是非负整数。');
  }
  if (!['changed', 'all'].includes(options.rows)) throw new AppError('表格行范围无效。');
  if (active >= 2) throw new AppError('正在比较其他表格，请稍后重试。', 429);
  active++;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./xlsx-worker.mjs', import.meta.url), {
        workerData: { before, after, options }, resourceLimits: { maxOldGenerationSizeMb: 256 },
      });
      const timer = setTimeout(() => { worker.terminate(); reject(new AppError('表格过大或过于复杂，比较超过 30 秒。请在 Excel 中检查。', 422)); }, 30000);
      worker.once('message', result => {
        clearTimeout(timer); worker.terminate();
        if (result.error) reject(new AppError(result.error, 422)); else resolve(result);
      });
      worker.once('error', () => { clearTimeout(timer); reject(new AppError('表格无法解析或超过内存限制，请检查文件是否损坏或过大。', 422)); });
      worker.once('exit', code => { if (code !== 0) { clearTimeout(timer); reject(new AppError('表格比较已停止，可能超过资源限制。', 422)); } });
    });
  } finally { active--; }
}
