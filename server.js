// 零依赖静态服务 + 可控通知延迟，行为对齐附件 lab.py
// - 静态资源 no-store，保证冷开每次都走完整渲染路径
// - /data/old.json 延迟 330ms、/data/current.json 延迟 40ms，
//   因此并行重连时第 41 版（released）先到、第 40 版（active）后到，
//   用于复验“逆序通知不得回退已确认状态”。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, 'public');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// 与附件 dist/lab.json 相同的延迟语义（毫秒）
const DELAY_MS = {
  '/data/old.json': 330,
  '/data/current.json': 40,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = createServer(async (req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);

  if (pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const delay = DELAY_MS[pathname];
  if (delay) await sleep(delay);

  let relative = pathname === '/' ? '/index.html' : pathname;
  const safe = normalize(relative).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(ROOT, safe);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }

  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`席位管理服务已启动: http://${HOST}:${PORT}`);
});
