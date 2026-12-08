// SPDX-License-Identifier: AGPL-3.0-only
// Minimal static server for dist/ on 127.0.0.1 (browser shell). Prints "G01_SERVE <url>" once
// listening. Usage: node scripts/serve.mjs [dir] [port] [host]   (port 0 = any free port; host default 127.0.0.1)
// P1.04: a POST to /g02-report (the page's G-02 store report, ?report=1) is printed as "G02_REPORT <json>".
// P1.06: a POST to /g03-report is printed as "G03_REPORT <json>"; any request under /g03-beacon/ (a G-03 escape
// probe or corpus remote resource that got through) is printed as "G03_BEACON <path>" and answered 204.
// P1.07: the same for G-04 — POST /g04-report → "G04_REPORT <json>", /g04-beacon/... → "G04_BEACON <path>".
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const dir = resolve(process.argv[2] ?? 'dist');
const port = Number(process.argv[3] ?? 0);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm' };

const server = createServer(async (req, res) => {
  const reportTag = { '/g02-report': 'G02', '/g03-report': 'G03', '/g04-report': 'G04' }[req.url ?? ''];
  if (req.method === 'POST' && reportTag) {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      console.log(`${reportTag}_REPORT ` + body.replace(/\s*\n\s*/g, ' '));
      res.writeHead(204).end();
    });
    return;
  }
  const beacon = /^\/(g03|g04)-beacon\//.exec(req.url ?? '');
  if (beacon) {
    console.log(`${beacon[1].toUpperCase()}_BEACON ` + req.url);
    res.writeHead(204, { 'cache-control': 'no-store' }).end();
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
const host = process.argv[4] ?? '127.0.0.1';
server.listen(port, host, () => {
  console.log(`G01_SERVE http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}/`);
});
