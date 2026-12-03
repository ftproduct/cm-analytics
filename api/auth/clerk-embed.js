// /api/auth/clerk-embed.js — exchanges a Clerk session token for an ma_session
// cookie, so the embedded dashboard keeps working across page loads and for the
// middleware's Basic Auth bypass.
//
//   POST /api/auth/clerk-embed?embed=1   body: { "token": "<clerk jwt>", "embed": true }
//
// With embed set the cookie is SameSite=None; Secure, which a browser needs in
// order to send it from an iframe on another site. The API also accepts the same
// token as a Bearer header, so a browser that blocks third-party cookies still
// works -- the cookie only saves re-sending it.
const { makeEmbedSessionCookie, EMBED_SESSION_TTL_SECONDS } = require('../_auth.js');
const clerk = require('../_clerk.js');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }

  if (!clerk.isConfigured()) {
    res.status(501).json({ error: 'Embedded sign-in is not configured on this deployment.' });
    return;
  }
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    res.status(503).json({ error: 'SESSION_SECRET is not configured, so a session cannot be issued.' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  // The token may arrive in the body, as a Bearer header, or in the query string.
  const token =
    (typeof body?.token === 'string' && body.token.trim()) ||
    clerk.bearerToken(req) ||
    (typeof req.query?.clerkToken === 'string' ? req.query.clerkToken.trim() : '') ||
    null;
  const { identity, reason } = await clerk.diagnoseClerkToken(token);
  if (!identity) {
    // The reason is a short fixed code: it names the failed check, never a value.
    res.setHeader('X-Embed-Auth-Reason', reason);
    res.status(401).json({ error: 'Invalid or expired token.', reason });
    return;
  }

  const embed = body?.embed === true || req.query?.embed === '1';
  res.setHeader('Set-Cookie', makeEmbedSessionCookie(identity.email, secret, { crossSite: embed }));
  res.status(200).json({ ok: true, email: identity.email, expiresIn: EMBED_SESSION_TTL_SECONDS });
};
