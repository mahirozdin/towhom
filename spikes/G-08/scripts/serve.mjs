// SPDX-License-Identifier: AGPL-3.0-only
// Serves spikes/G-08/web on loopback with a CSP that allows only the page's own files (no request can leave the
// machine). Used by the click-through test and by the MV-02 facilitator: `npm --prefix spikes/G-08 run serve [port]`.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8' };
export const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

export function startServer(port = 0) {
  const server = createServer(async (req, res) => {
    const path = normalize(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const type = TYPES[extname(path)];
    if (!type || path.includes('..')) { res.writeHead(404).end(); return; }
    try {
      const body = await readFile(join(WEB, path));
      res.writeHead(200, { 'content-type': type, 'content-security-policy': CSP, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
    resolve({ url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((r) => server.close(r)) });
  }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { url } = await startServer(Number(process.argv[2] ?? 8088));
  console.log(`G-08 flow: ${url} (English) · ${url}?lang=tr (Turkish) — Ctrl+C to stop`);
}
