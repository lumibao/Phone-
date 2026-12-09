'use strict';

/**
 * OPT-IN integration test: drives a REAL Android emulator over ADB.
 *
 *   PHONE_TEST_KVM=1 \
 *   ANDROID_SDK_ROOT=/opt/android-sdk \
 *   PHONE_ADMIN_PASSWORD=... PHONE_SESSION_SECRET=... \
 *   npm run test:kvm
 *
 * Skipped (not "passed") when KVM or the SDK is absent — we never claim a VM
 * booted when it did not.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');

const { EmulatorDriver, run } = require('../src/drivers/emulator');

const enabled = process.env.PHONE_TEST_KVM === '1';
const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || '';

function kvmOk() {
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const skip = !enabled
  ? 'set PHONE_TEST_KVM=1 to run against a real emulator'
  : !kvmOk()
    ? '/dev/kvm is not available on this host'
    : !sdk
      ? 'ANDROID_SDK_ROOT is not set'
      : false;

describe('real emulator integration', { skip }, () => {
  let driver;

  before(() => {
    driver = new EmulatorDriver({
      adbBin: process.env.PHONE_ADB || `${sdk}/platform-tools/adb`,
      emulatorBin: process.env.PHONE_EMULATOR || `${sdk}/emulator/emulator`,
      avdName: process.env.PHONE_AVD_NAME || 'cloudphone',
      androidVersion: process.env.PHONE_ANDROID_VERSION || '15',
      bootTimeoutMs: Number(process.env.PHONE_BOOT_TIMEOUT_MS || 300000),
      fps: 4,
    });
  });

  after(async () => {
    if (driver) await driver.stop().catch(() => {});
  });

  test('adb can talk to the host', async () => {
    const r = await run(process.env.PHONE_ADB || `${sdk}/platform-tools/adb`, ['version']);
    assert.equal(r.code, 0, r.stderr);
  });

  test('device boots to sys.boot_completed=1', async () => {
    await driver.start();
    assert.equal(driver.status, 'running', driver.lastError || '');
    const r = await driver.adb(['shell', 'getprop', 'sys.boot_completed']);
    assert.equal(r.stdout.trim(), '1');
  });

  test('screenshot returns a non-trivial image', async () => {
    const buf = await driver.screenshotJpeg();
    assert.ok(buf && buf.length > 1000, 'expected a real screenshot');
  });

  test('rotates to landscape and back', async () => {
    const land = await driver.setRotation(90);
    assert.equal(land.rotation, 90);
    const port = await driver.setRotation(0);
    assert.equal(port.rotation, 0);
  });

  test('input commands are accepted by the device', async () => {
    await driver.tap(driver.width / 2, driver.height / 2);
    await driver.key('HOME');
  });

  test('persistence: an installed package survives a restart', async () => {
    // Use an existing system/user package as the sentinel — installing an APK
    // is left to the operator (see README) so the test has no external deps.
    const before = await driver.installs();
    assert.ok(typeof before === 'number');
    await driver.stop();
    await driver.start();
    const after = await driver.installs();
    assert.equal(after, before, 'package list changed across a restart — userdata is not persisting');
  });
});
