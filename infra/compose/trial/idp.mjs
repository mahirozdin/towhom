// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in of the owner's trial (P23.04, infra/compose/trial/): an OpenID Connect identity provider with one user and one
// passphrase, derived from infra/compose/e2e/idp.mjs. It signs nobody in without the passphrase. No part of the product
// images; a permanent installation uses a real identity provider.
//
// HTTPS only, on a network that only the API and the proxy share. The proxy shows a browser /authorize and nothing else.
//   GET  /authorize  a valid authorization-code request (registered client and redirect URI, nonce, PKCE S256) → the
//                    passphrase page
//   POST /authorize  the passphrase → 303 to the redirect URI with a one-time code; wrong → 401; after 5 wrong ones within
//                    15 minutes → 429, also for the right one, until the oldest is 15 minutes old
//   POST /token      the code with the PKCE verifier → an ES256-signed ID token; a code is redeemed once
//   GET  /jwks, GET /health
// The limit is one for everybody: there is one user, and behind the proxy no address can be trusted. So whoever reaches the
// page can also make the owner wait. It lives in memory; a restart of the container clears it.
//
// Configuration: IDP_ISSUER, IDP_CLIENT_ID, IDP_REDIRECT_URI, IDP_CERT_FILE, IDP_KEY_FILE, IDP_PORT (default 8443) and
// IDP_PASSPHRASE_FILE: `scrypt$N$r$p$salt$key` (base64url), written by trial.sh from the NFKC form of the passphrase.
// Without a usable one the process ends. Nothing a visitor typed is logged.
import { createHash, generateKeyPairSync, randomBytes, scrypt, sign, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`${name} is required`);
  return v;
};
const ISSUER = env('IDP_ISSUER');
const CLIENT_ID = env('IDP_CLIENT_ID');
const REDIRECT_URI = env('IDP_REDIRECT_URI');
const PORT = Number(env('IDP_PORT', '8443'));
const SUBJECT = 'trial-owner';

const MAX_WRONG = 5;
const WINDOW_MS = 15 * 60_000;
const CODE_TTL_MS = 120_000;
const MAX_BODY = 16_384;

const stored = /^scrypt\$(\d{5,7})\$(\d{1,2})\$(\d{1,2})\$([\w-]{22})\$([\w-]{43})$/.exec(readFileSync(env('IDP_PASSPHRASE_FILE'), 'utf8').trim());
if (!stored) throw new Error('IDP_PASSPHRASE_FILE holds no passphrase hash');
const [N, r, p] = stored.slice(1, 4).map(Number);
const salt = Buffer.from(stored[4], 'base64url');
const key = Buffer.from(stored[5], 'base64url');

const derive = (passphrase) =>
  new Promise((resolve, reject) => {
    const done = (error, derived) => (error ? reject(error) : resolve(derived));
    scrypt(passphrase.normalize('NFKC'), salt, key.length, { N, r, p, maxmem: 256 * N * r }, done);
  });
await derive(''); // costs this Node cannot compute end the process here, not at the first sign-in

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KID = randomBytes(8).toString('hex');
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };
const b64url = (b) => Buffer.from(b).toString('base64url');

/** One-time codes: code → { nonce, challenge, authTime, at }. */
const codes = new Map();
/** Attempts that were wrong or are still being checked, oldest first (monotonic time). */
const attempts = [];

/** Milliseconds until another attempt is allowed; 0 = now. */
function waitMs() {
  const now = performance.now();
  while (attempts.length && now - attempts[0].at >= WINDOW_MS) attempts.shift();
  return attempts.length < MAX_WRONG ? 0 : attempts[0].at + WINDOW_MS - now;
}

/** Counted before the slow hash, so that parallel requests cannot pass the limit; a right one is taken off again. */
async function isRight(passphrase) {
  const attempt = { at: performance.now() };
  attempts.push(attempt);
  const right = timingSafeEqual(await derive(passphrase), key);
  if (right && attempts.includes(attempt)) attempts.splice(attempts.indexOf(attempt), 1);
  return right;
}

const TEXT = {
  en: {
    title: 'ToWhom trial',
    label: 'Passphrase',
    hint: 'The one chosen on the machine that runs this trial. It is not your mailbox password.',
    button: 'Sign in',
    wrong: 'That passphrase is not right.',
    wait: (minutes) => `Too many wrong attempts. Try again in ${minutes} min.`,
  },
  tr: {
    title: 'ToWhom denemesi',
    label: 'Parola cümlesi',
    hint: 'Bu denemeyi çalıştıran makinede seçilen parola cümlesi. Posta kutunuzun parolası değildir.',
    button: 'Giriş yap',
    wrong: 'Parola cümlesi doğru değil.',
    wait: (minutes) => `Çok fazla yanlış deneme oldu. ${minutes} dk sonra yeniden deneyin.`,
  },
};
const STYLE =
  ':root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:22rem;margin:15vh auto;padding:0 1rem}' +
  'label,input,button{display:block;width:100%;box-sizing:border-box}label{font-weight:600}' +
  'input,button{font:inherit;padding:.7rem;margin:.4rem 0 1rem}[role=alert]{font-weight:600}';
const CSP =
  `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; ` +
  // browsers apply form-action to the redirects after the form too: the callback, then the web client or the desktop app
  "form-action 'self' towhom:; frame-ancestors 'none'; base-uri 'none'";

function page(req, res, status, problem, headers = {}) {
  const wanted = (req.headers['accept-language'] ?? '').split(',').map((l) => l.trim().slice(0, 2).toLowerCase());
  const lang = wanted.find((l) => Object.hasOwn(TEXT, l)) ?? 'en';
  const t = TEXT[lang];
  const alert = problem ? `<p role="alert">${problem(t)}</p>` : '';
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CSP,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  // no action: the form goes back to this address, with the authorization request in its query
  res.end(
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${t.title}</title><style>${STYLE}</style></head><body><main><h1>${t.title}</h1>${alert}<form method="post">` +
      `<label for="passphrase">${t.label}</label><input id="passphrase" name="passphrase" type="password" ` +
      `autocomplete="current-password" aria-describedby="hint" required autofocus><p id="hint">${t.hint}</p>` +
      `<button>${t.button}</button></form></main></body></html>`,
  );
}

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function form(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY) throw new Error('body too large');
    parts.push(part);
  }
  return new URLSearchParams(Buffer.concat(parts).toString('utf8'));
}

async function authorize(req, url, res) {
  const q = url.searchParams;
  // A wrong client or redirect URI is answered here, never redirected (RFC 6749 §4.1.2.1).
  if (q.get('client_id') !== CLIENT_ID || q.get('redirect_uri') !== REDIRECT_URI) return json(res, 400, { error: 'invalid_request' });
  const back = (params) => {
    const to = new URL(REDIRECT_URI);
    const state = q.get('state');
    for (const [k, v] of Object.entries({ ...params, ...(state ? { state } : {}), iss: ISSUER })) to.searchParams.set(k, v);
    res.writeHead(303, { Location: to.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end();
  };
  const nonce = q.get('nonce');
  const challenge = q.get('code_challenge');
  if (q.get('response_type') !== 'code' || !nonce || !challenge || q.get('code_challenge_method') !== 'S256') {
    return back({ error: 'invalid_request' });
  }
  if ((q.get('prompt') ?? '').split(' ').includes('none')) return back({ error: 'login_required' });
  if (req.method === 'GET') return page(req, res, 200);

  // Another page must not use up the owner's attempts. Browsers send this header; without it there is no browser to misuse.
  if ((req.headers['sec-fetch-site'] ?? 'same-origin') !== 'same-origin') return json(res, 403, { error: 'cross_site' });
  const passphrase = (await form(req)).get('passphrase') ?? '';
  const wait = waitMs(); // nothing is awaited between this and the count in isRight
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    return page(req, res, 429, (t) => t.wait(Math.ceil(seconds / 60)), { 'Retry-After': String(seconds) });
  }
  if (!(await isRight(passphrase))) {
    console.log(`sign-in refused: ${attempts.length} wrong or open attempt(s) in the window`);
    return page(req, res, 401, (t) => t.wrong);
  }
  for (const [code, entry] of codes) if (performance.now() - entry.at > CODE_TTL_MS) codes.delete(code);
  const code = randomBytes(32).toString('base64url');
  codes.set(code, { nonce, challenge, authTime: Math.floor(Date.now() / 1000), at: performance.now() });
  console.log('sign-in accepted');
  return back({ code });
}

function idToken({ nonce, authTime }) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: KID }));
  const claims = b64url(JSON.stringify({ iss: ISSUER, sub: SUBJECT, aud: CLIENT_ID, iat: now, exp: now + 300, auth_time: authTime, nonce }));
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${claims}.${b64url(signature)}`;
}

async function token(req, res) {
  const f = await form(req);
  const code = f.get('code') ?? '';
  const entry = codes.get(code);
  codes.delete(code);
  const verifier = createHash('sha256').update(f.get('code_verifier') ?? '').digest();
  const valid =
    entry !== undefined &&
    performance.now() - entry.at <= CODE_TTL_MS &&
    f.get('grant_type') === 'authorization_code' &&
    f.get('client_id') === CLIENT_ID &&
    f.get('redirect_uri') === REDIRECT_URI &&
    b64url(verifier) === entry.challenge;
  if (!valid) return json(res, 400, { error: 'invalid_grant' });
  return json(res, 200, { access_token: randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: idToken(entry) });
}

async function answer(req, res) {
  const url = new URL(req.url ?? '/', 'https://idp.invalid');
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { status: 'ok' });
  if (req.method === 'GET' && url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
  if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/authorize') return authorize(req, url, res);
  if (req.method === 'POST' && url.pathname === '/token') return token(req, res);
  return json(res, 404, { error: 'not_found' });
}

const server = createServer({ cert: readFileSync(env('IDP_CERT_FILE')), key: readFileSync(env('IDP_KEY_FILE')) }, (req, res) => {
  // a request that breaks (cut off, too large, malformed) ends alone; it never signs in and never ends the service
  answer(req, res).catch(() => (res.headersSent ? res.destroy() : json(res, 400, { error: 'invalid_request' })));
});
server.listen(PORT, '0.0.0.0', () => console.log(`trial sign-in on :${PORT}`));
