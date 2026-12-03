// /api/_clerk.js
// Verifies a Clerk session JWT so the dashboard can be embedded in the CM
// dashboard (ft-cm-dashboard) without a second login. Underscore prefix keeps
// Vercel from exposing this file as a route.
//
// Off unless CLERK_ISSUER is set: with it unset every function here answers
// "no" and the rest of the app behaves exactly as it did before.
//
// A token is accepted only when ALL of these hold:
//   - RS256 signature checks out against the issuer's published JWKS
//   - iss equals CLERK_ISSUER
//   - exp has not passed (nbf, if present, has)
//   - an `email` claim ends with @ALLOWED_EMAIL_DOMAIN (default freighttiger.com)
// `azp` is deliberately not required. Clerk's default session token carries no
// email, so the Clerk side must add one -- see .env.example.
//
// The JWKS URL is built from CLERK_ISSUER, never from the token's own `iss`, so
// a forged token cannot point this server at a host of its choosing. middleware.js
// repeats the same checks with Web Crypto because the Edge runtime has no Node
// crypto; scripts/selftest.js drives both against the same tokens.

const crypto = require('crypto');

const MAX_TOKEN_CHARS = 8192;
const LEEWAY_SECONDS = 5;
const JWKS_TTL_MS = 60 * 60 * 1000;
// A token naming a key we do not hold triggers a refetch -- at most this often,
// so junk tokens cannot turn this server into a JWKS hammer.
const JWKS_RETRY_MS = 30 * 1000;
const JWKS_TIMEOUT_MS = 5000;

function b64urlDecode(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

function issuer() {
  const raw = String(process.env.CLERK_ISSUER || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  // https only; plain http is tolerated for a local Clerk stub and nothing else.
  if (!/^https:\/\/[^\s/]+$/i.test(raw) && !/^http:\/\/localhost(:\d+)?$/i.test(raw)) return null;
  return raw;
}

function isConfigured() {
  return Boolean(issuer());
}

function allowedDomain() {
  return String(process.env.ALLOWED_EMAIL_DOMAIN || 'freighttiger.com')
    .trim().toLowerCase().replace(/^@/, '');
}

// ---------------------------------------------------------------------------
// JWKS cache
// ---------------------------------------------------------------------------

// `problem` records why the signing keys could not be loaded, so a refusal can say
// so. A successful fetch clears it.
let cache = { issuer: null, keys: new Map(), fetchedAt: 0, lastAttempt: 0, problem: null };

function resetCache() {
  cache = { issuer: null, keys: new Map(), fetchedAt: 0, lastAttempt: 0, problem: null };
}

async function refreshKeys(iss) {
  cache.lastAttempt = Date.now();
  try {
    const res = await fetch(`${iss}/.well-known/jwks.json`, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) });
    if (!res.ok) { cache.problem = `jwks-http-${res.status}`; return; }
    const body = await res.json();
    const keys = new Map();
    let rejected = 0;
    for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
      if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
      if (jwk.use && jwk.use !== 'sig') continue;
      try {
        keys.set(jwk.kid, crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' }));
      } catch { rejected++; }
    }
    if (keys.size) { cache.keys = keys; cache.fetchedAt = Date.now(); cache.problem = null; }
    else cache.problem = rejected ? 'jwks-key-import-failed' : 'jwks-no-usable-keys';
  } catch { cache.problem = 'jwks-fetch-failed'; }
}

async function keyFor(kid, iss) {
  if (cache.issuer !== iss) { resetCache(); cache.issuer = iss; }
  const fresh = Date.now() - cache.fetchedAt < JWKS_TTL_MS;
  if (fresh && cache.keys.has(kid)) return cache.keys.get(kid);
  if (Date.now() - cache.lastAttempt >= JWKS_RETRY_MS) await refreshKeys(iss);
  return cache.keys.get(kid) || null;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

// Checks a token and says why it fails. Returns { identity: { email, sub, exp } }
// for a good one, { reason } otherwise. A reason is a short fixed code (never the
// token, the email or the issuer), safe to hand back to the caller or to log:
//   issuer-not-configured  CLERK_ISSUER is unset          issuer-invalid       it is set but not https
//   no-token  malformed-token  unsupported-algorithm  missing-key-id
//   jwks-fetch-failed  jwks-http-<status>  jwks-no-usable-keys  jwks-key-import-failed
//   unknown-key-id  bad-signature  wrong-issuer  missing-expiry  expired
//   not-yet-valid  no-email-claim  email-domain-not-allowed
// middleware.js (clerkTokenCheck) reports the same codes from the Edge runtime.
async function diagnoseClerkToken(token) {
  const iss = issuer();
  if (!iss) return { reason: String(process.env.CLERK_ISSUER || '').trim() ? 'issuer-invalid' : 'issuer-not-configured' };
  if (token === undefined || token === null || token === '') return { reason: 'no-token' };
  if (typeof token !== 'string' || token.length < 20 || token.length > MAX_TOKEN_CHARS) return { reason: 'malformed-token' };

  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !p)) return { reason: 'malformed-token' };

  let header, claims;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    claims = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch { return { reason: 'malformed-token' }; }
  if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object') return { reason: 'malformed-token' };
  if (header.alg !== 'RS256') return { reason: 'unsupported-algorithm' };
  if (typeof header.kid !== 'string') return { reason: 'missing-key-id' };

  const key = await keyFor(header.kid, iss);
  if (!key) return { reason: cache.problem || 'unknown-key-id' };
  let signatureOk = false;
  try {
    signatureOk = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64urlDecode(parts[2]));
  } catch { return { reason: 'bad-signature' }; }
  if (!signatureOk) return { reason: 'bad-signature' };

  if (String(claims.iss || '').replace(/\/+$/, '') !== iss) return { reason: 'wrong-issuer' };
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number') return { reason: 'missing-expiry' };
  if (now > claims.exp + LEEWAY_SECONDS) return { reason: 'expired' };
  if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || now + LEEWAY_SECONDS < claims.nbf)) return { reason: 'not-yet-valid' };

  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return { reason: 'no-email-claim' };
  if (!email.endsWith('@' + allowedDomain())) return { reason: 'email-domain-not-allowed' };

  return { identity: { email, sub: typeof claims.sub === 'string' ? claims.sub : null, exp: claims.exp } };
}

// Returns { email, sub, exp } for a good token, null for anything else.
async function verifyClerkToken(token) {
  return (await diagnoseClerkToken(token)).identity || null;
}

// The token from `Authorization: Bearer <jwt>`, if that is what the header holds.
function bearerToken(req) {
  const header = req?.headers?.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

// Every place a Clerk token can reach a request. The document request carries it
// in the query string, its scripts and stylesheets only in the Referer (browsers
// send the full same-origin URL), and API calls in the Authorization header.
function tokensFromRequest(req, url) {
  const out = [];
  const bearer = bearerToken(req);
  if (bearer) out.push(bearer);
  const fromQuery = url?.searchParams?.get('clerkToken');
  if (fromQuery) out.push(fromQuery);
  const referer = req?.headers?.referer;
  if (referer && typeof referer === 'string') {
    try {
      const ref = new URL(referer);
      if (ref.host === req.headers.host) {
        const fromReferer = ref.searchParams.get('clerkToken');
        if (fromReferer) out.push(fromReferer);
      }
    } catch { /* ignore a malformed Referer */ }
  }
  return out;
}

module.exports = {
  isConfigured, verifyClerkToken, diagnoseClerkToken, bearerToken, tokensFromRequest,
  allowedDomain, resetCache
};
