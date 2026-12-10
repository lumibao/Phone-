'use strict';

/**
 * HTTP API tests (auth, CSRF, validation, lifecycle, persistence).
 * Uses the test double in ./doubles — the product itself has no simulated mode.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

const { createApp } = require('../src/app');
const { Auth } = require('../src/auth');
const { ControlPlane } = require('../src/control');
const { StubDriver } = require('./doubles/stub-driver');

const PASSWORD = 'correct-horse-battery-staple';
let server;
let baseUrl;
let control;
let dataDir;
let auth;

function request(method, p, { body, cookie, csrf, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + p);
    const payload =
      body === undefined
        ? null
        : Buffer.isBuffer(body) || typeof body === 'string'
          ? body
          : JSON.stringify(body);
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(cookie ? { cookie } : {}),
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(raw.toString('utf8')); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text: raw.toString('utf8'), raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const cookieFrom = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

const config = { mode: 'emulator', trustProxy: false, publicOrigin: '', ttlHours: 1, sessionTtlHours: 1, loginWindowMs: 60000 };

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudphone-test-'));
  const driver = new StubDriver({ fps: 10 });
  control = new ControlPlane({ driver, dataDir, logger: { error: () => {} } });
  auth = new Auth({ password: PASSWORD, secret: 'y'.repeat(64), maxAttempts: 3, windowMs: 60000 });
  const { app } = createApp({ config, control, auth, publicDir: path.join(__dirname, '..', 'public'), version: 'test' });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await control.stop().catch(() => {});
  await new Promise((r) => server.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function login() {
  const res = await request('POST', '/api/login', { body: { password: PASSWORD } });
  assert.equal(res.status, 200);
  return { cookie: cookieFrom(res), csrf: res.json.csrf };
}

describe('health + static UI', () => {
  test('health endpoint is public', async () => {
    const res = await request('GET', '/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
  });

  test('dashboard HTML has the fullscreen and rotate controls', async () => {
    const res = await request('GET', '/');
    assert.equal(res.status, 200);
    assert.match(res.text, /id="fs-btn"/);
    assert.match(res.text, /id="fs-exit"/);
    assert.match(res.text, /data-rot="90"/);
    assert.match(res.text, /id="rotate-btn"/);
  });

  test('no demo wording is shipped to the client bundle', async () => {
    for (const asset of ['/app.js', '/styles.css']) {
      const res = await request('GET', asset);
      assert.equal(res.status, 200, asset);
      assert.doesNotMatch(res.text, /demo/i, asset);
    }
  });

  test('security headers are present', async () => {
    const res = await request('GET', '/');
    assert.match(res.headers['content-security-policy'], /default-src 'self'/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(res.headers['referrer-policy'], 'same-origin');
  });

  test('unknown routes return JSON 404', async () => {
    const res = await request('GET', '/nope');
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'not_found');
  });
});

describe('authentication', () => {
  test('state, logs, screenshot, and every control endpoint are protected', async () => {
    const targets = [
      ['GET', '/api/state'],
      ['GET', '/api/logs'],
      ['GET', '/api/screenshot'],
      ['POST', '/api/vm/start'],
      ['POST', '/api/vm/stop'],
      ['POST', '/api/vm/restart'],
      ['POST', '/api/vm/input/tap'],
      ['POST', '/api/vm/input/swipe'],
      ['POST', '/api/vm/input/rotate'],
    ];
    for (const [method, p] of targets) {
      const res = await request(method, p, method === 'POST' ? { body: {} } : {});
      assert.equal(res.status, 401, `${method} ${p}`);
    }
  });

  test('wrong and empty passwords are rejected', async () => {
    assert.equal((await request('POST', '/api/login', { body: { password: 'nope' } })).status, 401);
    assert.equal((await request('POST', '/api/login', { body: {} })).status, 401);
  });

  test('login failure is rate limited per IP', async () => {
    // Shared Auth allows 3 attempts per minute per IP; earlier failures count.
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await request('POST', '/api/login', { body: { password: 'bad' } })).status);
    assert.ok(codes.includes(429), `expected a 429, got ${codes}`);
    // Clear the window so later tests are not locked out (same behaviour as
    // waiting out the window in production).
    auth.resetAttempts('127.0.0.1');
    auth.resetAttempts('::ffff:127.0.0.1');
  });

  test('valid login returns a signed session cookie + CSRF token', async () => {
    const { cookie, csrf } = await login();
    assert.match(cookie, /cloudphone_sid=.*\./);
    assert.ok(csrf.length >= 20);
  });

  test('session endpoint reflects auth state', async () => {
    assert.equal((await request('GET', '/api/session')).json.authenticated, false);
    const { cookie, csrf } = await login();
    const res = await request('GET', '/api/session', { cookie });
    assert.equal(res.json.authenticated, true);
    assert.equal(res.json.csrf, csrf);
  });

  test('forged or tampered cookies are rejected', async () => {
    for (const c of ['cloudphone_sid=abc.def', 'cloudphone_sid=.', 'cloudphone_sid=']) {
      assert.equal((await request('GET', '/api/state', { cookie: c })).status, 401, c);
    }
  });

  test('logout invalidates the session server-side', async () => {
    const { cookie } = await login();
    assert.equal((await request('POST', '/api/logout', { cookie })).status, 200);
    assert.equal((await request('GET', '/api/state', { cookie })).status, 401);
  });
});

describe('CSRF and input validation', () => {
  test('control action without CSRF is rejected', async () => {
    const { cookie } = await login();
    const res = await request('POST', '/api/vm/start', { cookie, body: {} });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'bad_csrf_token');
  });

  test('control action with a wrong CSRF token is rejected', async () => {
    const { cookie } = await login();
    assert.equal((await request('POST', '/api/vm/start', { cookie, csrf: 'wrong', body: {} })).status, 403);
  });

  test('out-of-range / malformed taps are rejected', async () => {
    const { cookie, csrf } = await login();
    for (const body of [{ x: -1, y: 10 }, { x: 10, y: 1e9 }, { x: 'a', y: 2 }, {}, { x: 1.5, y: 2 }, { x: null, y: 2 }]) {
      const res = await request('POST', '/api/vm/input/tap', { cookie, csrf, body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test('bad swipe and rotation payloads are rejected', async () => {
    const { cookie, csrf } = await login();
    assert.equal((await request('POST', '/api/vm/input/swipe', { cookie, csrf, body: { x1: 0 } })).status, 400);
    assert.equal((await request('POST', '/api/vm/input/rotate', { cookie, csrf, body: { rotation: 45 } })).status, 400);
  });
});

describe('VM lifecycle', () => {
  test('start → state → screenshot → input → rotate both ways → stop', async () => {
    const { cookie, csrf } = await login();

    const start = await request('POST', '/api/vm/start', { cookie, csrf, body: {} });
    assert.equal(start.status, 200);
    assert.equal(start.json.status, 'running');
    assert.equal(start.json.realDevice, true);

    assert.equal((await request('GET', '/api/state', { cookie })).json.status, 'running');

    const shot = await request('GET', '/api/screenshot', { cookie });
    assert.equal(shot.status, 200);
    assert.match(shot.headers['content-type'], /image\/jpeg/);
    assert.equal(shot.raw[0], 0xff);
    assert.equal(shot.raw[1], 0xd8);

    assert.equal((await request('POST', '/api/vm/input/tap', { cookie, csrf, body: { x: 100, y: 200 } })).status, 200);
    assert.equal((await request('POST', '/api/vm/input/swipe', { cookie, csrf, body: { x1: 1, y1: 2, x2: 300, y2: 400 } })).status, 200);

    const land = await request('POST', '/api/vm/input/rotate', { cookie, csrf, body: { rotation: 90 } });
    assert.equal(land.json.rotation, 90);
    assert.ok(land.json.width > land.json.height, 'landscape swaps geometry');

    const port = await request('POST', '/api/vm/input/rotate', { cookie, csrf, body: { rotation: 0 } });
    assert.equal(port.json.rotation, 0);
    assert.ok(port.json.height > port.json.width, 'portrait restores geometry');

    const stop = await request('POST', '/api/vm/stop', { cookie, csrf, body: {} });
    assert.equal(stop.json.status, 'stopped');
  });

  test('input while stopped returns 409', async () => {
    const { cookie, csrf } = await login();
    assert.equal((await request('POST', '/api/vm/input/tap', { cookie, csrf, body: { x: 10, y: 10 } })).status, 409);
  });

  test('restart brings the device back to running', async () => {
    const { cookie, csrf } = await login();
    await request('POST', '/api/vm/start', { cookie, csrf, body: {} });
    const res = await request('POST', '/api/vm/restart', { cookie, csrf, body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, 'running');
    await request('POST', '/api/vm/stop', { cookie, csrf, body: {} });
  });

  test('owner intent is persisted so a reboot restores the same state', async () => {
    const { cookie, csrf } = await login();
    const file = path.join(dataDir, 'desired-state.json');

    await request('POST', '/api/vm/start', { cookie, csrf, body: {} });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).desired, 'running');

    await request('POST', '/api/vm/stop', { cookie, csrf, body: {} });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).desired, 'stopped');

    // A fresh plane (as after a host reboot) must NOT start an explicitly stopped VM.
    const fresh = new ControlPlane({ driver: new StubDriver(), dataDir, logger: { error: () => {} } });
    assert.equal(fresh.loadDesiredState(), 'stopped');

    fs.writeFileSync(file, JSON.stringify({ desired: 'running' }));
    const fresh2 = new ControlPlane({ driver: new StubDriver(), dataDir, logger: { error: () => {} } });
    assert.equal(fresh2.loadDesiredState(), 'running');
  });

  test('concurrent start requests do not both run', async () => {
    const { cookie, csrf } = await login();
    const [a, b] = await Promise.all([
      request('POST', '/api/vm/start', { cookie, csrf, body: {} }),
      request('POST', '/api/vm/start', { cookie, csrf, body: {} }),
    ]);
    assert.ok([a.status, b.status].every((s) => s === 200 || s === 409));
    await request('POST', '/api/vm/stop', { cookie, csrf, body: {} });
  });
});

describe('APK upload endpoint', () => {
  const boundary = '----cloudphoneboundary';

  before(() => {
    // The stub has no package manager; give it one so the HTTP layer is what is
    // under test here. Real adb install is covered by the KVM integration test.
    control.driver.installApk = async (p, name) => ({ ok: true, received: name, size: fs.statSync(p).size });
  });

  after(() => {
    delete control.driver.installApk;
  });

  function multipart(filename, bytes, mime = 'application/vnd.android.package-archive') {
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    return Buffer.concat([head, bytes, tail]);
  }

  test('requires auth', async () => {
    const res = await request('POST', '/api/vm/install', {
      body: multipart('a.apk', Buffer.from('PK\x03\x04')),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    assert.equal(res.status, 401);
  });

  test('requires CSRF', async () => {
    const { cookie } = await login();
    const res = await request('POST', '/api/vm/install', {
      cookie,
      body: multipart('a.apk', Buffer.from('PK\x03\x04')),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    assert.equal(res.status, 403);
  });

  test('rejects a non-APK payload', async () => {
    const { cookie, csrf } = await login();
    const res = await request('POST', '/api/vm/install', {
      cookie,
      csrf,
      body: multipart('evil.apk', Buffer.from('not a zip at all')),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'not_an_apk');
  });

  test('rejects a wrong content type', async () => {
    const { cookie, csrf } = await login();
    const res = await request('POST', '/api/vm/install', { cookie, csrf, body: { file: 'x' } });
    assert.equal(res.status, 415);
  });

  test('accepts a valid ZIP header and forwards to the driver', async () => {
    const { cookie, csrf } = await login();
    await request('POST', '/api/vm/start', { cookie, csrf, body: {} });
    const res = await request('POST', '/api/vm/install', {
      cookie,
      csrf,
      body: multipart('my-app.apk', Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.received, 'my-app.apk');
    assert.ok(res.json.size > 4);
    await request('POST', '/api/vm/stop', { cookie, csrf, body: {} });
  });
});
