// SPDX-License-Identifier: AGPL-3.0-only
// Minimal static server for dist/ on 127.0.0.1 (browser shell). Prints "G01_SERVE <url>" once
// listening. Usage: node scripts/serve.mjs [dir] [port]   (port 0 = any free port)
// P1.04: a POST to /g02-report (the page's G-02 store report, ?report=1) is printed as "G02_REPORT <json>".
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const dir = resolve(process.argv[2] ?? 'dist');
const port = Number(process.argv[3] ?? 0);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm' };

const server = createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/g02-report') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      console.log('G02_REPORT ' + body.replace(/\s*\n\s*/g, ' '));
      res.writeHead(204).end();
    });
    return;
  }
  const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  const file = normalize(join(dir, path === '/' ? 'index.html' : path));
  if (!file.startsWith(dir + sep)) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`G01_SERVE http://127.0.0.1:${server.address().port}/`);
});
