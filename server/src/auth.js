'use strict';

const crypto = require('crypto');

/**
 * Stateless-ish session handling:
 *  - a random session id is issued on login and tracked in memory,
 *  - the cookie value is `sid.signature` (HMAC-SHA256 with the session secret),
 *  - cookies are HttpOnly, SameSite=Lax, Secure when the request is HTTPS.
 *
 * Control actions additionally require a CSRF token bound to the session and
 * sent in the `x-csrf-token` header, so a cross-site form post cannot trigger
 * Start/Stop/Restart.
 */

function hmac(secret, value) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

class Auth {
  constructor({ password, secret, ttlHours = 168, maxAttempts = 8, windowMs = 600000 }) {
    this.secret = secret;
    this.ttlMs = ttlHours * 3600 * 1000;
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    // scrypt hash of the admin password; the plaintext is never stored.
    this.salt = crypto.randomBytes(16).toString('hex');
    this.hash = crypto.scryptSync(password, this.salt, 32).toString('hex');
    this.sessions = new Map(); // sid -> { expiresAt, csrf }
    this.attempts = new Map(); // ip -> { count, resetAt }
  }

  verifyPassword(password) {
    if (typeof password !== 'string' || password.length === 0) return false;
    const candidate = crypto.scryptSync(password, this.salt, 32).toString('hex');
    return safeEqual(candidate, this.hash);
  }

  /** Sliding-window brute force protection. Returns true when allowed. */
  allowAttempt(ip) {
    const now = Date.now();
    const rec = this.attempts.get(ip);
    if (!rec || now > rec.resetAt) {
      this.attempts.set(ip, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    rec.count += 1;
    return rec.count <= this.maxAttempts;
  }

  resetAttempts(ip) {
    this.attempts.delete(ip);
  }

  createSession() {
    const sid = crypto.randomBytes(24).toString('base64url');
    const csrf = crypto.randomBytes(24).toString('base64url');
    this.sessions.set(sid, { expiresAt: Date.now() + this.ttlMs, csrf });
    this.gc();
    return { sid, csrf, cookie: `${sid}.${hmac(this.secret, sid)}` };
  }

  parseCookie(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) return null;
    const sid = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    if (!safeEqual(hmac(this.secret, sid), sig)) return null;
    const rec = this.sessions.get(sid);
    if (!rec) return null;
    if (Date.now() > rec.expiresAt) {
      this.sessions.delete(sid);
      return null;
    }
    // Sliding expiry
    rec.expiresAt = Date.now() + this.ttlMs;
    return { sid, csrf: rec.csrf };
  }

  destroySession(sid) {
    if (sid) this.sessions.delete(sid);
  }

  gc() {
    const now = Date.now();
    for (const [sid, rec] of this.sessions) if (now > rec.expiresAt) this.sessions.delete(sid);
    for (const [ip, rec] of this.attempts) if (now > rec.resetAt) this.attempts.delete(ip);
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

module.exports = { Auth, parseCookies, hmac, safeEqual };
