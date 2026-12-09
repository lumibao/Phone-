'use strict';

/**
 * Proves the "no fake device" promise: on a host without /dev/kvm the server
 * must exit non-zero with a clear explanation and must not serve a dashboard.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const hasKvm = (() => {
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
})();

function runServer(env, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

describe('fail-fast behaviour', () => {
  test('refuses to start without PHONE_ADMIN_PASSWORD', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-failfast-'));
    const { code, out } = await runServer({
      PHONE_ADMIN_PASSWORD: '',
      PHONE_SESSION_SECRET: 'x'.repeat(64),
      PHONE_PORT: '0',
      PHONE_DATA_DIR: dataDir,
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.notEqual(code, 0);
    assert.match(out, /PHONE_ADMIN_PASSWORD is not set/);
  });

  test('refuses to start with a short admin password', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-failfast-'));
    const { code, out } = await runServer({
      PHONE_ADMIN_PASSWORD: 'short',
      PHONE_SESSION_SECRET: 'x'.repeat(64),
      PHONE_PORT: '0',
      PHONE_DATA_DIR: dataDir,
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.notEqual(code, 0);
    assert.match(out, /at least 12 characters/);
  });

  test('refuses PHONE_MODE=demo', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-failfast-'));
    const { code, out } = await runServer({
      PHONE_MODE: 'demo',
      PHONE_ADMIN_PASSWORD: 'a-unique-admin-password',
      PHONE_SESSION_SECRET: 'x'.repeat(64),
      PHONE_PORT: '0',
      PHONE_DATA_DIR: dataDir,
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.notEqual(code, 0);
    assert.match(out, /real Android Emulator/);
  });

  test('without KVM: exits non-zero, explains, and serves nothing', { skip: hasKvm && 'host has KVM' }, async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-failfast-'));
    const { code, out } = await runServer({
      PHONE_MODE: 'emulator',
      PHONE_ADMIN_PASSWORD: 'a-unique-admin-password',
      PHONE_SESSION_SECRET: 'x'.repeat(64),
      PHONE_PORT: '18099',
      PHONE_DATA_DIR: dataDir,
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.notEqual(code, 0, 'server must not keep running without a real device');
    assert.match(out, /refusing to start/i);
    assert.match(out, /\/dev\/kvm/);
    assert.doesNotMatch(out, /listening on/);
  });
});
