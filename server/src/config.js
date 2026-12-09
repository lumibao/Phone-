'use strict';

/**
 * Central configuration. Everything is read from environment variables so that
 * secrets never live in source control (see .env.example).
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');

function loadDotEnv(file) {
  // Minimal .env loader (no dependency). Existing environment wins.
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(path.join(ROOT, '.env'));

const env = process.env;

function bool(name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function num(name, fallback) {
  const v = Number(env[name]);
  return Number.isFinite(v) ? v : fallback;
}

const config = {
  root: ROOT,
  // Only a real Android Emulator is supported. Kept as a config knob so a
  // typo in .env fails loudly instead of silently changing behaviour.
  mode: (env.PHONE_MODE || 'emulator').toLowerCase(),
  host: env.PHONE_HOST || '0.0.0.0',
  port: num('PHONE_PORT', 8080),
  publicOrigin: env.PHONE_PUBLIC_ORIGIN || '', // e.g. https://phone.example.com
  trustProxy: bool('PHONE_TRUST_PROXY', true),
  adminPassword: env.PHONE_ADMIN_PASSWORD || '',
  sessionSecret: env.PHONE_SESSION_SECRET || '',
  sessionTtlHours: num('PHONE_SESSION_TTL_HOURS', 168),
  dataDir: path.resolve(ROOT, env.PHONE_DATA_DIR || './data'),
  avdName: env.PHONE_AVD_NAME || 'cloudphone',
  androidVersion: env.PHONE_ANDROID_VERSION || '15',
  bootTimeoutMs: num('PHONE_BOOT_TIMEOUT_MS', 300000),
  // Screen streaming
  streamFps: Math.min(Math.max(num('PHONE_STREAM_FPS', 8), 1), 20),
  streamQuality: Math.min(Math.max(num('PHONE_STREAM_QUALITY', 70), 30), 95),
  streamMaxWidth: Math.min(Math.max(num('PHONE_STREAM_WIDTH', 432), 240), 1280),
  // Rate limiting
  loginMaxAttempts: num('PHONE_LOGIN_MAX_ATTEMPTS', 8),
  loginWindowMs: num('PHONE_LOGIN_WINDOW_MS', 10 * 60 * 1000),
  // Emulator tooling
  androidSdkRoot: env.ANDROID_SDK_ROOT || env.ANDROID_HOME || '',
  adbPath: env.PHONE_ADB || '',
  emulatorPath: env.PHONE_EMULATOR || '',
  adbPort: num('PHONE_ADB_PORT', 5555),
  emulatorExtraArgs: (env.PHONE_EMULATOR_ARGS || '').trim()
    ? env.PHONE_EMULATOR_ARGS.trim().split(/\s+/)
    : [],
  // systemd integration (production)
  systemdUnit: env.PHONE_SYSTEMD_UNIT || 'android-vm.service',
};

config.sessionSecret = config.sessionSecret || '';
config.dataDir = path.resolve(config.dataDir);

function resolveSdkTool(name, explicit) {
  if (explicit) return explicit;
  if (config.androidSdkRoot) {
    const p = path.join(config.androidSdkRoot, 'platform-tools', name);
    if (name === 'emulator') {
      const e = path.join(config.androidSdkRoot, 'emulator', 'emulator');
      if (fs.existsSync(e)) return e;
    }
    if (fs.existsSync(p)) return p;
  }
  // Fall back to PATH lookup (resolved lazily by execFile).
  return name;
}

config.adbBin = resolveSdkTool('adb', config.adbPath);
config.emulatorBin = resolveSdkTool('emulator', config.emulatorPath);

/**
 * Validate configuration that the server cannot safely invent.
 * Returns { ok, errors[], warnings[] }.
 */
function validate(cfg = config) {
  const errors = [];
  const warnings = [];

  if (!cfg.adminPassword) {
    errors.push(
      'PHONE_ADMIN_PASSWORD is not set. Refusing to start without an admin password (no default is shipped).'
    );
  } else if (cfg.adminPassword.length < 12) {
    errors.push('PHONE_ADMIN_PASSWORD must be at least 12 characters.');
  } else if (/^(password|admin|changeme|letmein)$/i.test(cfg.adminPassword)) {
    errors.push('PHONE_ADMIN_PASSWORD is a known-weak password. Choose a unique one.');
  }

  if (!cfg.sessionSecret) {
    warnings.push(
      'PHONE_SESSION_SECRET not set; a random secret will be generated for this process. ' +
        'Sessions will be invalidated on restart — set it in .env for production.'
    );
  } else if (cfg.sessionSecret.length < 32) {
    errors.push('PHONE_SESSION_SECRET must be at least 32 characters (e.g. `openssl rand -hex 32`).');
  }

  if (cfg.mode !== 'emulator') {
    errors.push(
      `PHONE_MODE must be "emulator" (got "${cfg.mode}"). This project only runs a real ` +
        'Android Emulator; there is no simulated/demo device to fall back to.'
    );
  }

  if (cfg.port < 1 || cfg.port > 65535) errors.push('PHONE_PORT is out of range.');

  if (cfg.publicOrigin && !/^https?:\/\/[^\s]+$/.test(cfg.publicOrigin)) {
    errors.push('PHONE_PUBLIC_ORIGIN must look like https://phone.example.com');
  }

  if (cfg.mode === 'emulator' && !cfg.androidSdkRoot && !cfg.adbPath) {
    warnings.push(
      'ANDROID_SDK_ROOT is not set and no PHONE_ADB path was given; will try PATH lookups for adb/emulator.'
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}

if (!config.sessionSecret) {
  // Ephemeral but strong secret; documented in README/validate().
  config.sessionSecret = crypto.randomBytes(32).toString('hex');
  config.sessionSecretEphemeral = true;
}

module.exports = config;
module.exports.validate = validate;
module.exports.loadDotEnv = loadDotEnv;
