// Vercel Edge Middleware — HTTP Basic Auth for the whole deployment (static
// pages and API). Enabled only when BASIC_AUTH_USER and BASIC_AUTH_PASSWORD
// are both set in the project environment.
//
// Exempt: /api/health (probes) and /api/sync with Authorization: Bearer
// <CRON_SECRET> (schedulers).
//
// Embed route (CM dashboard): when CLERK_ISSUER is set, a request that carries a
// valid Clerk session token, or an ma_session cookie issued from one, skips the
// Basic Auth prompt. With CLERK_ISSUER unset none of that runs and the gate is
// exactly what it was. This only decides whether to show the prompt: every API
// still checks credentials itself (api/_auth.js), and the cookie/token checks
// below repeat api/_clerk.js with Web Crypto because the Edge runtime has no
// Node crypto.

export const config = {
  matcher: '/:path*'
};

const REALM = 'Marketplace Analytics';

function configured() {
  return Boolean(process.env.BASIC_AUTH_USER && process.env.BASIC_AUTH_PASSWORD);
}

function timingSafeEqualString(a, b) {
  const aa = String(a);
  const bb = String(b);
  if (aa.length !== bb.length) return false;
  let out = 0;
  for (let i = 0; i < aa.length; i++) out |= aa.charCodeAt(i) ^ bb.charCodeAt(i);
  return out === 0;
}

function parseBasic(header) {
  if (!header) return null;
  const match = /^Basic\s+(\S+)$/i.exec(header.trim());
  if (!match) return null;
  try {
    const decoded = atob(match[1]);
    const i = decoded.indexOf(':');
    if (i < 0) return null;
    return { user: decoded.slice(0, i), pass: decoded.slice(i + 1) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Embed credentials
// ---------------------------------------------------------------------------

const SESSION_COOKIE = 'ma_session';
const MAX_TOKEN_CHARS = 8192;
const LEEWAY_SECONDS = 5;
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_RETRY_MS = 30 * 1000;
const JWKS_TIMEOUT_MS = 5000;

const encoder = new TextEncoder();

function b64urlBytes(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson(s) {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
}

function clerkIssuer() {
  const raw = String(process.env.CLERK_ISSUER || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  if (!/^https:\/\/[^\s/]+$/i.test(raw) && !/^http:\/\/localhost(:\d+)?$/i.test(raw)) return null;
  return raw;
}

function allowedDomain() {
  return String(process.env.ALLOWED_EMAIL_DOMAIN || 'freighttiger.com')
    .trim().toLowerCase().replace(/^@/, '');
}

// `problem` records why the signing keys could not be loaded, so a refusal can say
// so. A successful fetch clears it.
let jwks = { issuer: null, keys: new Map(), fetchedAt: 0, lastAttempt: 0, problem: null };

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

async function refreshJwks(iss) {
  jwks.lastAttempt = Date.now();
  try {
    const res = await fetch(`${iss}/.well-known/jwks.json`, { signal: timeoutSignal(JWKS_TIMEOUT_MS) });
    if (!res.ok) { jwks.problem = `jwks-http-${res.status}`; return; }
    const body = await res.json();
    const keys = new Map();
    let rejected = 0;
    for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
      if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
      if (jwk.use && jwk.use !== 'sig') continue;
      try {
        keys.set(jwk.kid, await crypto.subtle.importKey(
          'jwk',
          { kty: 'RSA', n: jwk.n, e: jwk.e },
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['verify']
        ));
      } catch { rejected++; }
    }
    if (keys.size) { jwks.keys = keys; jwks.fetchedAt = Date.now(); jwks.problem = null; }
    else jwks.problem = rejected ? 'jwks-key-import-failed' : 'jwks-no-usable-keys';
  } catch { jwks.problem = 'jwks-fetch-failed'; }
}

async function jwksKey(kid, iss) {
  if (jwks.issuer !== iss) jwks = { issuer: iss, keys: new Map(), fetchedAt: 0, lastAttempt: 0, problem: null };
  const fresh = Date.now() - jwks.fetchedAt < JWKS_TTL_MS;
  if (fresh && jwks.keys.has(kid)) return jwks.keys.get(kid);
  if (Date.now() - jwks.lastAttempt >= JWKS_RETRY_MS) await refreshJwks(iss);
  return jwks.keys.get(kid) || null;
}

const refuse = reason => ({ ok: false, reason });

// Same checks as diagnoseClerkToken in api/_clerk.js, with the same reason codes.
// A reason is a short fixed code: never the token, the email or the issuer.
async function clerkTokenCheck(token) {
  const iss = clerkIssuer();
  if (!iss) return refuse('issuer-not-configured');
  if (typeof token !== 'string' || token.length < 20 || token.length > MAX_TOKEN_CHARS) return refuse('malformed-token');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !p)) return refuse('malformed-token');

  let header, claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch { return refuse('malformed-token'); }
  if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object') return refuse('malformed-token');
  if (header.alg !== 'RS256') return refuse('unsupported-algorithm');
  if (typeof header.kid !== 'string') return refuse('missing-key-id');

  const key = await jwksKey(header.kid, iss);
  if (!key) return refuse(jwks.problem || 'unknown-key-id');
  let signed = false;
  try {
    signed = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`));
  } catch { return refuse('bad-signature'); }
  if (!signed) return refuse('bad-signature');

  if (String(claims.iss || '').replace(/\/+$/, '') !== iss) return refuse('wrong-issuer');
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number') return refuse('missing-expiry');
  if (now > claims.exp + LEEWAY_SECONDS) return refuse('expired');
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || now + LEEWAY_SECONDS < claims.nbf)) return refuse('not-yet-valid');
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return refuse('no-email-claim');
  if (!email.endsWith('@' + allowedDomain())) return refuse('email-domain-not-allowed');
  return { ok: true };
}

// An ma_session cookie that this app signed AND that was issued from a Clerk
// token. A Google-OAuth session carries no clerk flag and never skips the prompt.
async function embedSessionValid(request) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) return false;
  const header = request.headers.get('cookie') || '';
  let value = null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) { value = part.slice(i + 1).trim(); break; }
  }
  if (!value || !value.includes('.')) return false;
  const [body, sig] = value.split('.');
  if (!body || !sig) return false;
  try {
    const key = await crypto.subtle.importKey(
      'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('HMAC', key, b64urlBytes(sig), encoder.encode(body));
    if (!ok) return false;
    const payload = b64urlJson(body);
    return payload.clerk === true && typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

// Whether this request may skip the Basic prompt, and when it may not, why --
// but only for requests that look like an embed attempt (embed=1, a clerkToken in
// the URL or Referer, or a JWT-shaped Bearer). Anything else, a plain visit to the
// site included, gets the same bare 401 as before. Off entirely unless
// CLERK_ISSUER is set.
async function embedDecision(request, url) {
  const issuerRaw = String(process.env.CLERK_ISSUER || '').trim();
  const auth = request.headers.get('authorization') || '';
  const bearerMatch = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  const bearer = bearerMatch ? bearerMatch[1] : null;

  // A token in the URL counts for plain page and asset fetches, and for the one
  // POST that trades a token for a session (a backup for when Authorization does
  // not arrive). The Referer of the scripts and styles the embedded page then
  // loads counts for page and asset fetches only.
  const pageFetch = request.method === 'GET' || request.method === 'HEAD';
  const sessionExchange = request.method === 'POST' && url.pathname === '/api/auth/clerk-embed';
  const queryEligible = pageFetch || sessionExchange;
  const queryToken = queryEligible ? url.searchParams.get('clerkToken') : null;
  let refererToken = null;
  if (pageFetch) {
    const referer = request.headers.get('referer');
    if (referer) {
      try {
        const ref = new URL(referer);
        if (ref.host === url.host) refererToken = ref.searchParams.get('clerkToken');
      } catch { /* malformed Referer: ignore */ }
    }
  }

  const attempted = url.searchParams.get('embed') === '1' || url.searchParams.has('clerkToken')
    || Boolean(refererToken) || Boolean(bearer && bearer.split('.').length === 3);

  if (!clerkIssuer()) {
    return { allowed: false, reason: attempted ? (issuerRaw ? 'issuer-invalid' : 'issuer-not-configured') : null };
  }
  if (await embedSessionValid(request)) return { allowed: true };

  let reason = null;
  for (const token of [bearer, queryToken, refererToken]) {
    if (!token) continue;
    const result = await clerkTokenCheck(token);
    if (result.ok) return { allowed: true };
    reason = reason || result.reason;
  }
  if (!reason && url.searchParams.has('clerkToken') && !queryEligible) reason = 'token-not-accepted-here';
  return { allowed: false, reason: attempted ? (reason || 'no-token') : null };
}

function unauthorized(reason, request, pathname) {
  const headers = {
    'WWW-Authenticate': `Basic realm="${REALM}"`,
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8'
  };
  if (reason) {
    headers['X-Embed-Auth-Reason'] = reason;
    // Shows in the Vercel runtime logs: which request, which check. Never the token.
    console.warn(`[embed-auth] refused: ${reason} (${request.method} ${pathname})`);
  }
  return new Response('Authentication required', { status: 401, headers });
}

export default async function middleware(request) {
  if (!configured()) return;

  const url = new URL(request.url);
  const { pathname } = url;
  const auth = request.headers.get('authorization') || '';

  if (pathname === '/api/health') return;

  if (pathname === '/api/sync') {
    const secret = process.env.CRON_SECRET;
    if (secret && auth === `Bearer ${secret}`) return;
  }

  const decision = await embedDecision(request, url);
  if (decision.allowed) return;

  const creds = parseBasic(auth);
  const userOk = creds && timingSafeEqualString(creds.user, process.env.BASIC_AUTH_USER);
  const passOk = creds && timingSafeEqualString(creds.pass, process.env.BASIC_AUTH_PASSWORD);
  if (userOk && passOk) return;

  return unauthorized(decision.reason, request, pathname);
}
