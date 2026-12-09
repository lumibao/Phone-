'use strict';

/**
 * WebSocket tests — uses the REAL attachWebSocket() from src/server.js, so the
 * auth, origin check, CSRF check, validation and rate limiting under test are
 * exactly what production runs.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const { createApp, validateControlMessage } = require('../src/app');
const { Auth } = require('../src/auth');
const { ControlPlane } = require('../src/control');
const { attachWebSocket } = require('../src/server');
const { StubDriver } = require('./doubles/stub-driver');

const PASSWORD = 'ws-test-password-12345';
let server;
let baseUrl;
let control;
let auth;
let driver;
let dataDir;

const config = { mode: 'emulator', trustProxy: false, publicOrigin: '', sessionTtlHours: 1, loginWindowMs: 60000 };

function httpJson(method, p, { body, cookie, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const url = new URL(baseUrl + p);
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text) }); }
          catch { resolve({ status: res.statusCode, headers: res.headers, text }); }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openWs({ cookie, origin } = {}) {
  return new Promise((resolve, reject) => {
    const url = baseUrl.replace('http://', 'ws://') + '/ws';
    const ws = new WebSocket(url, { headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) } });
    const messages = [];
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, messages }));
    ws.on('unexpected-response', (req, res) => reject(Object.assign(new Error(`rejected ${res.statusCode}`), { status: res.statusCode })));
    ws.on('error', (err) => reject(err));
  });
}

function waitFor(messages, pred, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const found = messages.find(pred);
      if (found) return resolve(found);
      if (Date.now() - started > timeout) return reject(new Error('timeout waiting for ws message'));
      setTimeout(tick, 30);
    };
    tick();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudphone-ws-'));
  driver = new StubDriver({ fps: 10 });
  control = new ControlPlane({ driver, dataDir, logger: { error: () => {} } });
  auth = new Auth({ password: PASSWORD, secret: 'z'.repeat(64) });
  const { app } = createApp({ config, control, auth, publicDir: path.join(__dirname, '..', 'public'), version: 'test' });
  server = http.createServer(app);
  attachWebSocket({ server, control, auth, config, driver });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await control.stop().catch(() => {});
  await new Promise((r) => server.close(r));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function session() {
  const res = await httpJson('POST', '/api/login', { body: { password: PASSWORD } });
  const cookie = res.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');
  return { cookie, csrf: res.json.csrf };
}

describe('websocket authentication', () => {
  test('no session → rejected', async () => {
    await assert.rejects(openWs({}), /rejected 401/);
  });

  test('bogus or forged cookie → rejected', async () => {
    await assert.rejects(openWs({ cookie: 'cloudphone_sid=fake.sig' }), /rejected 401/);
    await assert.rejects(openWs({ cookie: 'cloudphone_sid=abc.' + 'A'.repeat(43) }), /rejected 401/);
  });

  test('cross-origin upgrade → rejected', async () => {
    const { cookie } = await session();
    await assert.rejects(openWs({ cookie, origin: 'https://evil.example' }), /rejected 403/);
  });

  test('authenticated connection receives hello with device state', async () => {
    const { cookie } = await session();
    const { ws, messages } = await openWs({ cookie });
    const hello = await waitFor(messages, (m) => m.type === 'hello');
    assert.equal(hello.state.kind, 'emulator');
    assert.equal(typeof hello.state.status, 'string');
    ws.close();
  });
});

describe('frame streaming', () => {
  test('running device pushes JPEG frames over the socket', async () => {
    const { cookie, csrf } = await session();
    await httpJson('POST', '/api/vm/start', { cookie, headers: { 'x-csrf-token': csrf } });
    const { ws, messages } = await openWs({ cookie });
    await waitFor(messages, (m) => m.type === 'hello');
    const frame = await waitFor(messages, (m) => m.type === 'frame');
    assert.equal(frame.mime, 'image/jpeg');
    const buf = Buffer.from(frame.data, 'base64');
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8);
    assert.ok(frame.width > 0 && frame.height > 0);
    ws.close();
    await httpJson('POST', '/api/vm/stop', { cookie, headers: { 'x-csrf-token': csrf } });
  });
});

describe('control messages over the socket', () => {
  let cookie;
  let csrf;

  before(async () => {
    const s = await session();
    cookie = s.cookie;
    csrf = s.csrf;
    await httpJson('POST', '/api/vm/start', { cookie, headers: { 'x-csrf-token': csrf } });
  });

  after(async () => {
    await httpJson('POST', '/api/vm/stop', { cookie, headers: { 'x-csrf-token': csrf } });
  });

  test('bad CSRF is refused and the device is not touched', async () => {
    driver.calls.length = 0;
    const { ws, messages } = await openWs({ cookie });
    await waitFor(messages, (m) => m.type === 'hello');
    ws.send(JSON.stringify({ type: 'tap', x: 1, y: 2, csrf: 'nope' }));
    const err = await waitFor(messages, (m) => m.type === 'error');
    assert.equal(err.error, 'bad_csrf_token');
    assert.equal(driver.calls.length, 0);
    ws.close();
  });

  test('valid tap / swipe / key / rotate are applied and acked', async () => {
    driver.calls.length = 0;
    const { ws, messages } = await openWs({ cookie });
    await waitFor(messages, (m) => m.type === 'hello');

    ws.send(JSON.stringify({ type: 'tap', x: 42, y: 84, csrf }));
    assert.equal((await waitFor(messages, (m) => m.type === 'ack' && m.action === 'tap')).action, 'tap');

    ws.send(JSON.stringify({ type: 'swipe', x1: 10, y1: 300, x2: 10, y2: 600, ms: 250, csrf }));
    await waitFor(messages, (m) => m.type === 'ack' && m.action === 'swipe');

    ws.send(JSON.stringify({ type: 'key', key: 'HOME', csrf }));
    await waitFor(messages, (m) => m.type === 'ack' && m.action === 'key');

    ws.send(JSON.stringify({ type: 'rotate', rotation: 90, csrf }));
    await waitFor(messages, (m) => m.type === 'ack' && m.action === 'rotate');

    assert.deepEqual(driver.calls[0], ['tap', 42, 84]);
    assert.equal(driver.rotation, 90);
    ws.close();
  });

  test('malformed messages are rejected without reaching the device', async () => {
    driver.calls.length = 0;
    const { ws, messages } = await openWs({ cookie });
    await waitFor(messages, (m) => m.type === 'hello');

    ws.send('not json at all');
    const e1 = await waitFor(messages, (m) => m.type === 'error' && m.error === 'invalid_json');
    assert.ok(e1);

    ws.send(JSON.stringify({ type: 'exec', cmd: 'rm -rf /', csrf }));
    const e2 = await waitFor(messages, (m) => m.type === 'error' && m.error === 'invalid_message');
    assert.match(e2.message, /unknown message type/);

    ws.send(JSON.stringify({ type: 'tap', x: 1e12, y: 0, csrf }));
    const e3 = await waitFor(messages, (m) => m.type === 'error' && m.message === 'tap out of range');
    assert.ok(e3);

    await sleep(150);
    assert.equal(driver.calls.length, 0);
    ws.close();
  });

  test('ping/pong keeps the client latency honest', async () => {
    const { ws, messages } = await openWs({ cookie });
    await waitFor(messages, (m) => m.type === 'hello');
    ws.send(JSON.stringify({ type: 'ping' }));
    const pong = await waitFor(messages, (m) => m.type === 'pong');
    assert.ok(pong.at > 0);
    ws.close();
  });
});

describe('message validation unit coverage', () => {
  test('rejects malformed payloads', () => {
    const cases = [
      [null, /object/],
      [{ type: 'tap' }, /numeric/],
      [{ type: 'tap', x: -10, y: 5 }, /range/],
      [{ type: 'tap', x: 'a', y: 5 }, /numeric/],
      [{ type: 'swipe', x1: 0, y1: 0 }, /numeric/],
      [{ type: 'key', key: 'rm -rf /' }, /unsupported key/],
      [{ type: 'text', text: 'x'.repeat(501) }, /too long/],
      [{ type: 'rotate', rotation: 45 }, /rotation/],
      [{ type: 'exec', cmd: 'id' }, /unknown/],
    ];
    for (const [msg, re] of cases) {
      const r = validateControlMessage(msg);
      assert.equal(r.ok, false, JSON.stringify(msg));
      assert.match(r.error, re, JSON.stringify(msg));
    }
  });

  test('accepts well-formed payloads and clamps swipe duration', () => {
    for (const msg of [
      { type: 'tap', x: 100, y: 200 },
      { type: 'swipe', x1: 0, y1: 0, x2: 100, y2: 100, ms: 300 },
      { type: 'key', key: 'HOME' },
      { type: 'text', text: 'hello world' },
      { type: 'rotate', rotation: 270 },
    ]) {
      assert.equal(validateControlMessage(msg).ok, true, JSON.stringify(msg));
    }
    assert.equal(validateControlMessage({ type: 'swipe', x1: 0, y1: 0, x2: 1, y2: 1, ms: 999999 }).value.ms, 2000);
    assert.equal(validateControlMessage({ type: 'swipe', x1: 0, y1: 0, x2: 1, y2: 1, ms: 1 }).value.ms, 50);
  });
});
