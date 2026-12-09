'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const { Auth, parseCookies } = require('./auth');

const COOKIE_NAME = 'cloudphone_sid';

/**
 * Builds the Express app. Exported separately from server.js so tests can boot
 * it on an ephemeral port without the WebSocket layer.
 */
function createApp({ config, control, auth, publicDir, version = '0.1.0' }) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  app.use(express.json({ limit: '64kb' }));

  // Security headers. No inline scripts are used by the UI.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; " +
        "script-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'none'; form-action 'self'"
    );
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    next();
  });

  const requireAuth = (req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const session = auth.parseCookie(cookies[COOKIE_NAME]);
    if (!session) return res.status(401).json({ error: 'not_authenticated' });
    req.session = session;
    next();
  };

  const requireCsrf = (req, res, next) => {
    const token = req.get('x-csrf-token');
    if (!token || token !== req.session.csrf) {
      return res.status(403).json({ error: 'bad_csrf_token' });
    }
    next();
  };

  const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // ---- Public ----
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, version, uptimeSec: Math.round(process.uptime()) });
  });

  app.get('/api/session', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const session = auth.parseCookie(cookies[COOKIE_NAME]);
    if (!session) return res.json({ authenticated: false });
    res.json({
      authenticated: true,
      csrf: session.csrf,
      mode: config.mode,
      version,
      publicOrigin: config.publicOrigin || null,
    });
  });

  app.post(
    '/api/login',
    asyncRoute(async (req, res) => {
      const ip = req.ip || 'unknown';
      if (!auth.allowAttempt(ip)) {
        return res.status(429).json({ error: 'too_many_attempts', retryAfterSec: Math.ceil(config.loginWindowMs / 1000) });
      }
      const { password } = req.body || {};
      if (!auth.verifyPassword(password)) {
        await new Promise((r) => setTimeout(r, 350)); // slow down guesses
        return res.status(401).json({ error: 'invalid_credentials' });
      }
      auth.resetAttempts(ip);
      const session = auth.createSession();
      const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
      res.cookie(COOKIE_NAME, session.cookie, {
        httpOnly: true,
        sameSite: 'lax',
        secure,
        maxAge: config.sessionTtlHours * 3600 * 1000,
        path: '/',
      });
      res.json({ authenticated: true, csrf: session.csrf });
    })
  );

  app.post('/api/logout', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const session = auth.parseCookie(cookies[COOKIE_NAME]);
    if (session) auth.destroySession(session.sid);
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  // ---- Authenticated, read-only ----
  app.get('/api/state', requireAuth, (req, res) => {
    res.json(control.snapshot());
  });

  app.get('/api/logs', requireAuth, (req, res) => {
    res.json({ logs: control.recentLogs() });
  });

  app.get(
    '/api/screenshot',
    requireAuth,
    asyncRoute(async (req, res) => {
      const type = req.query.type === 'png' ? 'png' : 'jpeg';
      const buf = await control.driver.screenshotJpeg(type);
      res.setHeader('Content-Type', type === 'png' ? 'image/png' : 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(buf);
    })
  );

  // ---- Authenticated, control actions (CSRF required) ----
  app.post(
    '/api/vm/start',
    requireAuth,
    requireCsrf,
    asyncRoute(async (req, res) => {
      const state = await control.start({ reason: `user:${req.ip}` });
      res.json(state);
    })
  );

  app.post(
    '/api/vm/stop',
    requireAuth,
    requireCsrf,
    asyncRoute(async (req, res) => {
      const state = await control.stop({ reason: `user:${req.ip}` });
      res.json(state);
    })
  );

  app.post(
    '/api/vm/restart',
    requireAuth,
    requireCsrf,
    asyncRoute(async (req, res) => {
      const state = await control.restart({ reason: `user:${req.ip}` });
      res.json(state);
    })
  );

  app.post(
    '/api/vm/input/tap',
    requireAuth,
    requireCsrf,
    validateInput,
    asyncRoute(async (req, res) => {
      const { x, y } = req.body;
      res.json(await control.driver.tap(x, y));
    })
  );

  app.post(
    '/api/vm/input/swipe',
    requireAuth,
    requireCsrf,
    validateInput,
    asyncRoute(async (req, res) => {
      const { x1, y1, x2, y2, ms } = req.body;
      res.json(await control.driver.swipe(x1, y1, x2, y2, ms));
    })
  );

  app.post(
    '/api/vm/input/rotate',
    requireAuth,
    requireCsrf,
    validateInput,
    asyncRoute(async (req, res) => {
      const { rotation } = req.body;
      res.json(await control.driver.setRotation(rotation));
    })
  );

  // ---- App install (APK upload → real adb install on the VM) ----
  // Multipart is parsed by hand so the project keeps its small dependency set.
  app.post(
    '/api/vm/install',
    requireAuth,
    requireCsrf,
    asyncRoute(async (req, res) => {
      if (typeof control.driver.installApk !== 'function') {
        return res.status(501).json({ error: 'install_not_supported', message: 'driver cannot install packages' });
      }
      const contentType = req.get('content-type') || '';
      if (!contentType.startsWith('multipart/form-data')) {
        return res.status(415).json({ error: 'unsupported_media_type' });
      }
      const upload = await readMultipartApk(req, { maxBytes: MAX_APK_BYTES, dataDir: control.dataDir });
      if (!upload.ok) return res.status(upload.status).json({ error: upload.error, message: upload.message });
      const result = await control.driver.installApk(upload.path, upload.filename);
      res.json(result);
    })
  );

  // ---- Static UI ----
  const indexFile = path.join(publicDir, 'index.html');
  app.get('/', (req, res) => res.sendFile(indexFile));
  app.use(
    express.static(publicDir, {
      index: false,
      etag: true,
      maxAge: '5m',
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    })
  );
  app.get('/viewer', (req, res) => res.sendFile(indexFile));

  app.use((req, res) => res.status(404).json({ error: 'not_found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.statusCode || (err.message === 'device is not running' ? 409 : 500);
    if (status >= 500) console.error('api error:', err);
    res.status(status).json({ error: err.code || 'error', message: process.env.NODE_ENV === 'production' && status >= 500 ? 'internal_error' : err.message });
  });

  return { app, COOKIE_NAME, requireAuth };
}

const MAX_APK_BYTES = 400 * 1024 * 1024;

/**
 * Minimal multipart/form-data reader for a single file field. Streams to a temp
 * file, enforces the size cap, and verifies the ZIP/APK magic bytes.
 */
function readMultipartApk(req, { maxBytes, dataDir }) {
  return new Promise((resolve) => {
    const contentType = req.get('content-type') || '';
    const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!match) return resolve({ ok: false, status: 400, error: 'bad_multipart', message: 'missing multipart boundary' });
    const boundary = Buffer.from(`--${match[1] || match[2]}`);
    const chunks = [];
    let size = 0;
    let tooBig = false;

    req.on('data', (chunk) => {
      if (tooBig) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooBig = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => resolve({ ok: false, status: 400, error: 'upload_failed', message: 'upload aborted' }));
    req.on('end', async () => {
      if (tooBig) {
        return resolve({ ok: false, status: 413, error: 'file_too_large', message: `APK must be <= ${maxBytes} bytes` });
      }
      try {
        const body = Buffer.concat(chunks);
        const parts = splitMultipart(body, boundary);
        const filePart = parts.find((p) => p.filename && p.data.length);
        if (!filePart) return resolve({ ok: false, status: 400, error: 'no_file', message: 'attach the .apk as "file"' });
        // APK is a ZIP: PK\x03\x04
        if (!(filePart.data[0] === 0x50 && filePart.data[1] === 0x4b && filePart.data[2] === 0x03 && filePart.data[3] === 0x04)) {
          return resolve({ ok: false, status: 400, error: 'not_an_apk', message: 'file is not a valid APK (ZIP) archive' });
        }
        const safeName = path.basename(filePart.filename).replace(/[^\w.\-]+/g, '_').slice(-80) || 'upload.apk';
        const dir = path.join(dataDir, 'uploads');
        fs.mkdirSync(dir, { recursive: true });
        const target = path.join(dir, `${Date.now()}-${safeName}`);
        fs.writeFileSync(target, filePart.data);
        resolve({ ok: true, path: target, filename: safeName });
      } catch (err) {
        resolve({ ok: false, status: 400, error: 'bad_multipart', message: err.message });
      }
    });
  });
}

function splitMultipart(body, boundary) {
  const parts = [];
  let index = body.indexOf(boundary);
  while (index !== -1) {
    const start = index + boundary.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // closing boundary
    const next = body.indexOf(boundary, start);
    if (next === -1) break;
    const raw = body.subarray(start + 2, next - 2); // strip CRLF around the part
    const headerEnd = raw.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = raw.subarray(0, headerEnd).toString('utf8');
      const data = raw.subarray(headerEnd + 4);
      const nameMatch = /name="([^"]*)"/i.exec(headers);
      const fileMatch = /filename="([^"]*)"/i.exec(headers);
      parts.push({ name: nameMatch?.[1] || '', filename: fileMatch?.[1] || null, data });
    }
    index = next;
  }
  return parts;
}

/** Strict validation of browser control messages (shared with the WS layer). */
function validateControlMessage(msg) {
  if (!msg || typeof msg !== 'object') return { ok: false, error: 'message must be an object' };
  const { type } = msg;
  // Pixel coordinates must be finite integers; floats and NaN are rejected.
  const isNum = (v) => Number.isInteger(v);
  switch (type) {
    case 'tap':
      if (!isNum(msg.x) || !isNum(msg.y)) return { ok: false, error: 'tap needs numeric x,y' };
      if (msg.x < 0 || msg.y < 0 || msg.x > 8000 || msg.y > 8000) return { ok: false, error: 'tap out of range' };
      return { ok: true, value: { type: 'tap', x: Math.round(msg.x), y: Math.round(msg.y) } };
    case 'swipe':
      for (const k of ['x1', 'y1', 'x2', 'y2']) {
        if (!isNum(msg[k])) return { ok: false, error: `swipe needs numeric ${k}` };
      }
      return {
        ok: true,
        value: {
          type: 'swipe',
          x1: Math.round(msg.x1),
          y1: Math.round(msg.y1),
          x2: Math.round(msg.x2),
          y2: Math.round(msg.y2),
          ms: isNum(msg.ms) ? Math.min(Math.max(Math.round(msg.ms), 50), 2000) : 240,
        },
      };
    case 'key':
      if (typeof msg.key !== 'string') return { ok: false, error: 'key needs a string' };
      if (!['HOME', 'BACK', 'APP_SWITCH', 'POWER', 'WAKEUP', 'ENTER', 'VOLUME_UP', 'VOLUME_DOWN'].includes(msg.key)) {
        return { ok: false, error: 'unsupported key' };
      }
      return { ok: true, value: { type: 'key', key: msg.key } };
    case 'text':
      if (typeof msg.text !== 'string') return { ok: false, error: 'text needs a string' };
      if (msg.text.length > 500) return { ok: false, error: 'text too long' };
      return { ok: true, value: { type: 'text', text: msg.text } };
    case 'rotate':
      if (!isNum(msg.rotation) || ![0, 90, 180, 270].includes(msg.rotation)) {
        return { ok: false, error: 'rotation must be 0, 90, 180 or 270' };
      }
      return { ok: true, value: { type: 'rotate', rotation: msg.rotation } };
    default:
      return { ok: false, error: 'unknown message type' };
  }
}

/** Express middleware for the HTTP input routes. */
function validateInput(req, res, next) {
  const result = validateControlMessage({ ...req.body, type: reverseRouteType(req.path) });
  if (!result.ok) return res.status(400).json({ error: 'invalid_input', message: result.error });
  req.body = result.value;
  next();
}

function reverseRouteType(p) {
  if (p.endsWith('/tap')) return 'tap';
  if (p.endsWith('/swipe')) return 'swipe';
  if (p.endsWith('/rotate')) return 'rotate';
  return 'unknown';
}

module.exports = { createApp, validateControlMessage, COOKIE_NAME };
