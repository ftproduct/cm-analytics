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

let jwks = { issuer: null, keys: new Map(), fetchedAt: 0, lastAttempt: 0 };

async function refreshJwks(iss) {
  jwks.lastAttempt = Date.now();
  try {
    const res = await fetch(`${iss}/.well-known/jwks.json`, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) });
    if (!res.ok) return;
    const body = await res.json();
    const keys = new Map();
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
      } catch { /* skip a malformed key, keep the rest */ }
    }
    if (keys.size) { jwks.keys = keys; jwks.fetchedAt = Date.now(); }
  } catch { /* unreachable issuer: no key, so the token is rejected */ }
}

async function jwksKey(kid, iss) {
  if (jwks.issuer !== iss) jwks = { issuer: iss, keys: new Map(), fetchedAt: 0, lastAttempt: 0 };
  const fresh = Date.now() - jwks.fetchedAt < JWKS_TTL_MS;
  if (fresh && jwks.keys.has(kid)) return jwks.keys.get(kid);
  if (Date.now() - jwks.lastAttempt >= JWKS_RETRY_MS) await refreshJwks(iss);
  return jwks.keys.get(kid) || null;
}

// Same checks as verifyClerkToken in api/_clerk.js.
async function clerkTokenValid(token) {
  const iss = clerkIssuer();
  if (!iss) return false;
  if (typeof token !== 'string' || token.length < 20 || token.length > MAX_TOKEN_CHARS) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !p)) return false;
  try {
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') return false;
    if (!claims || typeof claims !== 'object') return false;

    const key = await jwksKey(header.kid, iss);
    if (!key) return false;
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return false;

    if (String(claims.iss || '').replace(/\/+$/, '') !== iss) return false;
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || now > claims.exp + LEEWAY_SECONDS) return false;
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || now + LEEWAY_SECONDS < claims.nbf)) return false;
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    return /^[^@\s]+@[^@\s]+$/.test(email) && email.endsWith('@' + allowedDomain());
  } catch {
    return false;
  }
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

// Off entirely unless CLERK_ISSUER is set.
async function embedAllowed(request, url) {
  if (!clerkIssuer()) return false;

  if (await embedSessionValid(request)) return true;

  const auth = request.headers.get('authorization') || '';
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  if (bearer && await clerkTokenValid(bearer[1])) return true;

  // A token in the URL counts for plain page and asset fetches, and for the one
  // POST that trades a token for a session (a backup for when Authorization does
  // not arrive). The Referer of the scripts and styles the embedded page then
  // loads counts for page and asset fetches only.
  const pageFetch = request.method === 'GET' || request.method === 'HEAD';
  const sessionExchange = request.method === 'POST' && url.pathname === '/api/auth/clerk-embed';
  if (pageFetch || sessionExchange) {
    const fromQuery = url.searchParams.get('clerkToken');
    if (fromQuery && await clerkTokenValid(fromQuery)) return true;
  }
  if (pageFetch) {
    const referer = request.headers.get('referer');
    if (referer) {
      try {
        const ref = new URL(referer);
        const fromReferer = ref.host === url.host ? ref.searchParams.get('clerkToken') : null;
        if (fromReferer && await clerkTokenValid(fromReferer)) return true;
      } catch { /* malformed Referer: ignore */ }
    }
  }
  return false;
}

function unauthorized() {
  return new Response('Authentication required', {
    status: 401,
    headers: {
      'WWW-Authenticate': `Basic realm="${REALM}"`,
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8'
    }
  });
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

  if (await embedAllowed(request, url)) return;

  const creds = parseBasic(auth);
  const userOk = creds && timingSafeEqualString(creds.user, process.env.BASIC_AUTH_USER);
  const passOk = creds && timingSafeEqualString(creds.pass, process.env.BASIC_AUTH_PASSWORD);
  if (userOk && passOk) return;

  return unauthorized();
}
