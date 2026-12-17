// SPDX-License-Identifier: AGPL-3.0-only
// P12.14 — support for the Android journeys of `verify:smoke mobile` (ADR-0023; e2e/journeys-android.spec.ts):
//   - adb on the chosen device (SMOKE_ANDROID_SERIAL, from apps/shell-capacitor/scripts/smoke-android.cjs preflight);
//   - the debug-only Capacitor variant built around a journey test build (smoke-android.cjs build);
//   - the fake backends served on a host loopback port, which the device reaches over `adb reverse`: the same
//     ProductBackend / E2EBackend handlers the other surfaces answer through request routing, behind a small HTTP
//     adapter with the CORS answers a cross-origin backend gives the app's https://localhost origin.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Route } from '@playwright/test';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SHELL = join(HERE, '..', '..', 'shell-capacitor');
export const SMOKE_PKG = 'app.towhom.client.smoke';
/** The page origin of the Capacitor app on Android (server.androidScheme https, hostname localhost). */
export const APP_ORIGIN = 'https://localhost';

const sdk = process.env['ANDROID_HOME'] ?? join(homedir(), 'Android', 'Sdk');
export const ADB = existsSync(join(sdk, 'platform-tools', 'adb')) ? join(sdk, 'platform-tools', 'adb') : 'adb';

/** Runs adb against `serial`; throws with its output on a non-zero exit unless `allowFail`. */
export function adb(serial: string, args: string[], allowFail = false): string {
  const r = spawnSync(ADB, ['-s', serial, ...args], { encoding: 'utf8', timeout: 180_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (!allowFail && r.status !== 0) throw new Error(`adb ${args.join(' ')} failed (${r.status}): ${out}`);
  return out;
}

/** The device serial of this run: SMOKE_ANDROID_SERIAL, else the preflight's pick; throws its FAIL reason. */
export function deviceSerial(): string {
  const env = process.env['SMOKE_ANDROID_SERIAL'];
  if (env) return env;
  const r = spawnSync(process.execPath, [join(SHELL, 'scripts', 'smoke-android.cjs'), 'preflight'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr.trim() || 'smoke mobile preflight failed');
  return r.stdout.trim();
}

/** Builds the debug-only smoke variant around the web build in `dist`; returns the APK path. */
export function buildSmokeApk(dist: string, work: string): string {
  const r = spawnSync(process.execPath, [join(SHELL, 'scripts', 'smoke-android.cjs'), 'build', '--dist', dist, '--work', work],
    { encoding: 'utf8', timeout: 900_000 });
  const apk = /^APK (.+)$/m.exec(r.stdout ?? '')?.[1];
  if (r.status !== 0 || !apk) throw new Error(`smoke variant build failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  return apk;
}

type Handler = (route: Route) => Promise<void>;

/** One recorded request in the shape the fake handlers read from a Playwright route. */
function routeOf(req: IncomingMessage, body: Buffer, res: ServerResponse, origin: string): Route {
  const url = `${origin}${req.url ?? '/'}`;
  const text = body.toString('utf8');
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v ?? '']));
  const request = {
    url: () => url,
    method: () => req.method ?? 'GET',
    headers: () => headers,
    postData: () => (text ? text : null),
    postDataJSON: () => (text ? JSON.parse(text) : null),
  };
  const route = {
    request: () => request,
    fulfill: async (o: { status?: number; contentType?: string; headers?: Record<string, string>; body?: string }) => {
      res.writeHead(o.status ?? 200, { ...cors(), ...(o.contentType ? { 'Content-Type': o.contentType } : {}), ...(o.headers ?? {}) });
      res.end(o.body ?? '');
    },
    // a dropped connection, as the routed fakes' abort() is for the browser surfaces
    abort: async () => {
      res.socket?.destroy();
    },
  };
  return route as unknown as Route;
}

const cors = () => ({
  'Access-Control-Allow-Origin': APP_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, idempotency-key, x-towhom-api-version, x-request-id, if-match',
  'Access-Control-Expose-Headers': 'etag, x-request-id, retry-after',
  'Access-Control-Max-Age': '600',
  Vary: 'Origin',
});

/** The fake backend on 127.0.0.1:`port`; `handler()` names the fake that answers now (switched per journey). */
export async function serveFakes(port: number, handler: () => Handler): Promise<Server> {
  const origin = `http://127.0.0.1:${port}`;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'OPTIONS') {
        // whatever headers the app's network layer sends (Authorization, Idempotency-Key, X-Organization-Id, …)
        const asked = req.headers['access-control-request-headers'];
        res.writeHead(204, { ...cors(), ...(asked ? { 'Access-Control-Allow-Headers': String(asked) } : {}) });
        res.end();
        return;
      }
      handler()(routeOf(req, Buffer.concat(chunks), res, origin)).catch((e: unknown) => {
        res.writeHead(500, cors());
        res.end(String(e));
      });
    });
  });
  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(port, '127.0.0.1', ok);
  });
  return server;
}

/** A free loopback port on the host (also used on the device through `adb reverse`). */
export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((ok) => s.close(() => ok()));
  return port;
}
