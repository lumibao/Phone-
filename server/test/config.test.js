'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config');

function base(overrides = {}) {
  return {
    adminPassword: 'a-very-unique-password-1',
    sessionSecret: 'x'.repeat(64),
    mode: 'emulator',
    port: 8080,
    publicOrigin: '',
    androidSdkRoot: '',
    adbPath: '',
    ...overrides,
  };
}

describe('config validation', () => {
  test('accepts a complete configuration', () => {
    const r = config.validate(base());
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  });

  test('refuses to start without an admin password', () => {
    const r = config.validate(base({ adminPassword: '' }));
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), /PHONE_ADMIN_PASSWORD is not set/);
  });

  test('rejects short admin passwords', () => {
    const r = config.validate(base({ adminPassword: 'short' }));
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), /at least 12/);
  });

  test('rejects well-known weak passwords', () => {
    const r = config.validate(base({ adminPassword: 'changeme' }));
    assert.equal(r.ok, false);
  });

  test('rejects a short session secret', () => {
    const r = config.validate(base({ sessionSecret: 'tooshort' }));
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), /PHONE_SESSION_SECRET/);
  });

  test('warns when the session secret is absent', () => {
    const r = config.validate(base({ sessionSecret: '' }));
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(' '), /random secret/);
  });

  test('rejects an unknown mode', () => {
    const r = config.validate(base({ mode: 'kubernetes' }));
    assert.equal(r.ok, false);
  });

  test('rejects removed demo mode explicitly', () => {
    const r = config.validate(base({ mode: 'demo' }));
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), /real Android Emulator/);
  });

  test('rejects a malformed public origin', () => {
    const r = config.validate(base({ publicOrigin: 'phone.example.com' }));
    assert.equal(r.ok, false);
  });
});
