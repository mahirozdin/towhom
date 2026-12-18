// SPDX-License-Identifier: AGPL-3.0-only
// Test OpenID Connect identity provider of the fresh self-host e2e (P16.04, infra/compose/e2e/compose.e2e.yaml). Never
// part of a deployment: it signs every visitor in as one synthetic user without a login form.
//
// HTTPS only (certificate from the run's test CA, IDP_CERT_FILE / IDP_KEY_FILE). Endpoints:
//   GET  /authorize  authorization-code request (response_type=code, the registered client and redirect URI, state,
//                    nonce, PKCE S256) → 302 to the redirect URI with a one-time code and the state
//   POST /token      the code with the PKCE verifier → an ES256-signed ID token (iss, sub, aud, exp, iat, nonce,
//                    auth_time, email); a code is redeemed once
//   GET  /jwks       the signing key
//   GET  /health     200
// Configuration: IDP_ISSUER, IDP_CLIENT_ID, IDP_REDIRECT_URI (the backend's TOWHOM_OIDC_REDIRECT_URI), IDP_SUBJECT,
// IDP_EMAIL, IDP_PORT (default 8443).
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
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
const SUBJECT = env('IDP_SUBJECT', 'selfhost-e2e-user');
const EMAIL = env('IDP_EMAIL', 'alice@towhom.test');
const PORT = Number(env('IDP_PORT', '8443'));

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KID = randomBytes(8).toString('hex');
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };
const b64url = (b) => Buffer.from(b).toString('base64url');

/** One-time codes: code → { nonce, challenge, at }. */
const codes = new Map();
const CODE_TTL_MS = 120_000;

function idToken(nonce) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: KID }));
  const claims = b64url(JSON.stringify({
    iss: ISSUER, sub: SUBJECT, aud: CLIENT_ID, iat: now, exp: now + 300, auth_time: now, nonce, email: EMAIL,
    email_verified: true,
  }));
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${claims}.${b64url(signature)}`;
}

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function authorize(url, res) {
  const q = url.searchParams;
  const redirect = q.get('redirect_uri');
  // A wrong client or redirect URI is answered here, never redirected (RFC 6749 §4.1.2.1).
  if (q.get('client_id') !== CLIENT_ID || redirect !== REDIRECT_URI) return json(res, 400, { error: 'invalid_request' });
  const back = new URL(redirect);
  const state = q.get('state');
  if (state) back.searchParams.set('state', state);
  const nonce = q.get('nonce');
  const challenge = q.get('code_challenge');
  if (q.get('response_type') !== 'code' || !nonce || !challenge || q.get('code_challenge_method') !== 'S256') {
    back.searchParams.set('error', 'invalid_request');
  } else {
    const code = randomBytes(24).toString('base64url');
    codes.set(code, { nonce, challenge, at: Date.now() });
    back.searchParams.set('code', code);
  }
  res.writeHead(302, { Location: back.href, 'Cache-Control': 'no-store' });
  res.end();
}

function token(body, res) {
  const form = new URLSearchParams(body);
  const code = form.get('code') ?? '';
  const entry = codes.get(code);
  codes.delete(code);
  if (form.get('grant_type') !== 'authorization_code' || !entry || Date.now() - entry.at > CODE_TTL_MS) {
    return json(res, 400, { error: 'invalid_grant' });
  }
  if (form.get('client_id') !== CLIENT_ID || form.get('redirect_uri') !== REDIRECT_URI) {
    return json(res, 400, { error: 'invalid_grant' });
  }
  const verifier = form.get('code_verifier') ?? '';
  if (b64url(createHash('sha256').update(verifier).digest()) !== entry.challenge) {
    return json(res, 400, { error: 'invalid_grant' });
  }
  return json(res, 200, { access_token: randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: idToken(entry.nonce) });
}

const server = createServer({ cert: readFileSync(env('IDP_CERT_FILE')), key: readFileSync(env('IDP_KEY_FILE')) }, (req, res) => {
  const url = new URL(req.url ?? '/', 'https://idp.invalid');
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { status: 'ok' });
  if (req.method === 'GET' && url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
  if (req.method === 'GET' && url.pathname === '/authorize') return authorize(url, res);
  if (req.method === 'POST' && url.pathname === '/token') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => {
      body += d;
      if (body.length > 16_384) req.destroy();
    });
    req.on('end', () => token(body, res));
    return undefined;
  }
  return json(res, 404, { error: 'not_found' });
});
server.listen(PORT, '0.0.0.0', () => console.log(`test identity provider on :${PORT} (issuer ${ISSUER})`));
