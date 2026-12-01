// /api/_auth.js
// Session auth for the marketplace analytics app. Underscore prefix keeps Vercel
// from exposing this file as a route.
//
// Session cookie:  ma_session=<base64url(payload)>.<base64url(hmac-sha256)>
// payload = { email, exp }
//
// Access model
//   viewer     -- any signed-in address in ALLOWED_EMAIL_DOMAIN. Read-only.
//   admin      -- address listed in ADMIN_EMAILS. Additionally may run the
//                 ad-hoc SQL console and browse the Databricks catalog.
//
// Gating rule (important): the app is open in demo mode so it can be deployed
// and reviewed immediately, but the moment Databricks credentials are present
// -- i.e. the moment real business data is reachable -- a signed-in session is
// mandatory. If OAuth has not been configured by then, requests are refused
// rather than served.

const crypto = require('crypto');
const basicAuth = require('./_basicAuth.js');
const clerk = require('./_clerk.js');

const SESSION_COOKIE = 'ma_session';
const SESSION_TTL_SECONDS = 30 * 24 * 3600;
// A session minted from a Clerk token (the CM dashboard embed). Short on purpose:
// the CM page re-sends a fresh token every minute or so, and access should lapse
// soon after someone leaves CM rather than lingering for a month.
const EMBED_SESSION_TTL_SECONDS = 3600;

function b64url(buf) {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

function sign(payload, secret) {
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  const mac = crypto.createHmac('sha256', secret).update(body).digest();
  return `${body}.${b64url(mac)}`;
}

function verify(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  const provided = b64urlDecode(sig);
  if (expected.length !== provided.length) return null;
  if (!crypto.timingSafeEqual(expected, provided)) return null;
  try {
    const payload = JSON.parse(b64urlDecode(body).toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

function makeSessionCookie(email, secret) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  return `${SESSION_COOKIE}=${sign({ email, exp }, secret)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
}
// Session cookie for the embedded dashboard. `clerk: true` is part of the signed
// payload so middleware.js can tell it from a Google session: only an embed
// session may skip the site's Basic Auth prompt. crossSite sets SameSite=None,
// which the browser needs to send a cookie from inside an iframe on another site.
function makeEmbedSessionCookie(email, secret, { crossSite = true } = {}) {
  const exp = Math.floor(Date.now() / 1000) + EMBED_SESSION_TTL_SECONDS;
  const sameSite = crossSite ? 'None' : 'Lax';
  return `${SESSION_COOKIE}=${sign({ email, exp, clerk: true }, secret)}; HttpOnly; Secure; SameSite=${sameSite}; Path=/; Max-Age=${EMBED_SESSION_TTL_SECONDS}`;
}
function makeClearCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

function parseCookies(req) {
  const header = req.headers?.cookie;
  if (!header) return {};
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function getSession(req) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) return null;
  return verify(parseCookies(req)[SESSION_COOKIE], secret);
}

// Local development escape hatch. Vercel always sets VERCEL=1 in its runtime,
// so this can never be switched on in a deployment however the env is set --
// it exists so `npm run dev` can exercise the live and cached paths without
// standing up Google OAuth first.
function devBypass() {
  if (process.env.VERCEL) return false;
  return String(process.env.MA_DEV_ALLOW_ANONYMOUS || '').toLowerCase() === 'true';
}

// The site counts as protected under either scheme. Basic auth is enforced at
// the edge by middleware.js, but the API functions verify the header
// themselves too: middleware does not run under `npm run dev`, and an API that
// depends on someone else having checked is one routing change from being open.
function oauthConfigured() {
  return Boolean(process.env.SESSION_SECRET && process.env.GOOGLE_OAUTH_CLIENT_ID);
}

function authConfigured() {
  return oauthConfigured() || basicAuth.isConfigured() || clerk.isConfigured();
}

// Verifies the Basic credentials on this request. Returns a principal when they
// match, null otherwise. Everyone holding the shared password is the same
// person as far as the app is concerned -- for per-person identity, configure
// Google OAuth instead.
function basicPrincipal(req) {
  if (!basicAuth.isConfigured()) return null;
  const creds = basicAuth.parseBasicCredentials(req.headers?.authorization);
  if (!creds) return null;
  if (!basicAuth.credentialsMatch(creds.user, creds.pass)) return null;
  return { email: null, basic: true, user: creds.user };
}

// A verified Clerk token in `Authorization: Bearer`, or null. Always null when
// CLERK_ISSUER is not set. Everyone arriving this way holds a Clerk session at
// @ALLOWED_EMAIL_DOMAIN, and is a viewer: admin actions need a signed-in
// session of the kind requireAdmin checks, and embed sessions never get them.
async function clerkPrincipal(req) {
  if (!clerk.isConfigured()) return null;
  const token = clerk.bearerToken(req);
  if (!token) return null;
  const identity = await clerk.verifyClerkToken(token);
  return identity ? { email: identity.email, clerk: true } : null;
}

// True when this request carries credentials that let it past the site's Basic
// Auth prompt on the embed route: a Clerk-issued session cookie, or a valid Clerk
// token in the Authorization header, the query string or a same-origin Referer.
// Used by the local dev server, which has no Edge middleware; middleware.js makes
// the same decision on Vercel.
async function embedCredentialsValid(req, url) {
  try {
    const session = getSession(req);
    if (session && session.clerk) return true;
    if (!clerk.isConfigured()) return false;
    for (const token of clerk.tokensFromRequest(req, url)) {
      if (await clerk.verifyClerkToken(token)) return true;
    }
  } catch { /* fall through to the normal Basic Auth prompt */ }
  return false;
}

// True when real warehouse data is reachable from this deployment.
function hasLiveData() {
  return require('./_databricks.js').isConfigured();
}

function getAdmins() {
  return (process.env.ADMIN_EMAILS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function isAdmin(email) {
  return Boolean(email) && getAdmins().includes(String(email).toLowerCase());
}

function getRole(email) {
  if (!email) return 'anonymous';
  return isAdmin(email) ? 'admin' : 'viewer';
}

// Guard for read endpoints. Returns the session (or a synthetic demo session)
// on pass; sends the error response and returns null on fail.
async function requireAccess(req, res) {
  const session = getSession(req);
  if (session) return session;
  if (devBypass()) return { email: 'dev@localhost', dev: true };

  const basic = basicPrincipal(req);
  if (basic) return basic;

  const embedded = await clerkPrincipal(req);
  if (embedded) return embedded;

  if (hasLiveData()) {
    if (!authConfigured()) {
      res.status(500).json({
        error: 'This deployment is connected to Databricks but has no sign-in configured. ' +
               'Set BASIC_AUTH_USER and BASIC_AUTH_PASSWORD, or SESSION_SECRET and ' +
               'GOOGLE_OAUTH_CLIENT_ID, before serving live data.'
      });
      return null;
    }
    res.status(401).json({ error: 'Not authenticated', login: '/api/auth/login' });
    return null;
  }

  if (authConfigured()) {
    res.status(401).json({ error: 'Not authenticated', login: '/api/auth/login' });
    return null;
  }

  // Demo mode, no auth configured -- open, and clearly labelled as such in the UI.
  return { email: null, demo: true };
}

// Guard for privileged endpoints (SQL console, catalog browser). Admin only,
// and never open -- even in demo mode.
function requireAdmin(req, res) {
  if (devBypass()) return { email: 'dev@localhost', dev: true };

  // With only a shared password configured there is nobody to distinguish, so
  // holding it is admin. Configure Google OAuth and ADMIN_EMAILS when Sync and
  // the SQL console should be limited to named people.
  if (!oauthConfigured()) {
    const basic = basicPrincipal(req);
    if (basic) return basic;
  }

  const session = getSession(req);
  if (!session) {
    res.status(401).json({ error: 'Not authenticated', login: '/api/auth/login' });
    return null;
  }
  // An embed session proves a CM login, not a person the admin list vouches for,
  // and its SameSite=None cookie rides on cross-site requests. Keep it read-only.
  if (session.clerk) {
    res.status(403).json({ error: 'Admin actions are not available in the embedded dashboard. Open the analytics URL directly.' });
    return null;
  }
  if (!isAdmin(session.email)) {
    res.status(403).json({ error: 'Admin access required. Add this address to ADMIN_EMAILS.' });
    return null;
  }
  return session;
}

// The effective identity for this request, whichever scheme authenticated it.
// One place answers this so /api/auth/me -- which decides whether the UI enables
// Sync and the SQL console -- cannot disagree with requireAdmin, which enforces
// them. A greyed-out Sync button and a 401 from the sync endpoint are the same
// bug seen from two sides.
async function resolveIdentity(req) {
  if (devBypass()) return { authenticated: true, email: 'dev@localhost', role: 'admin', dev: true };

  const session = getSession(req);
  if (session) {
    // Same rule requireAdmin applies: an embed session is never admin.
    if (session.clerk) return { authenticated: true, email: session.email, role: 'viewer', clerk: true };
    return { authenticated: true, email: session.email, role: getRole(session.email) };
  }

  // Same rule as requireAdmin: with only a shared password configured there is
  // nobody to distinguish, so holding it is admin. Once OAuth is configured,
  // named sessions decide who is admin and the shared password drops to viewer.
  const basic = basicPrincipal(req);
  if (basic) {
    return { authenticated: true, email: null, role: oauthConfigured() ? 'viewer' : 'admin', basic: true };
  }

  const embedded = await clerkPrincipal(req);
  if (embedded) return { authenticated: true, email: embedded.email, role: 'viewer', clerk: true };

  return { authenticated: false, email: null, role: 'anonymous' };
}

function randomToken(n = 24) {
  return b64url(crypto.randomBytes(n));
}

module.exports = {
  SESSION_COOKIE, SESSION_TTL_SECONDS, EMBED_SESSION_TTL_SECONDS,
  makeSessionCookie, makeEmbedSessionCookie, makeClearCookie, parseCookies,
  getSession, requireAccess, requireAdmin, resolveIdentity, embedCredentialsValid,
  authConfigured, oauthConfigured, hasLiveData, isAdmin, getRole, randomToken, devBypass
};
