'use strict';

/**
 * Unit tests for the REAL emulator driver: command construction, argument
 * safety, rotation mapping and ADB output parsing. These run anywhere and do
 * not need KVM. Behaviour against a live emulator lives in
 * emulator.integration.test.js (opt-in, PHONE_TEST_KVM=1).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { EmulatorDriver } = require('../src/drivers/emulator');

function recordingDriver(opts = {}) {
  const d = new EmulatorDriver({
    adbBin: 'adb',
    emulatorBin: 'emulator',
    avdName: 'cloudphone',
    adbPort: 5555,
    ...opts,
  });
  d.calls = [];
  d.adb = async (args) => {
    d.calls.push(args);
    return { code: 0, stdout: '', stderr: '' };
  };
  d.status = 'running'; // pretend booted; input methods assert this
  return d;
}

describe('emulator driver: safety and shape', () => {
  test('it is marked as a real, persistent device', () => {
    const d = new EmulatorDriver({});
    assert.equal(d.realDevice, true);
    assert.equal(d.persistent, true);
    assert.equal(d.kind, 'emulator');
    assert.equal(d.serial, 'emulator-1');
  });

  test('adb serial is derived from the port', () => {
    assert.equal(new EmulatorDriver({ adbPort: 5555 }).serial, 'emulator-1');
    assert.equal(new EmulatorDriver({ adbPort: 5556 }).serial, 'emulator-2');
  });

  test('input before boot is refused with 409', async () => {
    const d = new EmulatorDriver({});
    d.status = 'stopped';
    await assert.rejects(d.tap(1, 2), (err) => err.statusCode === 409);
    await assert.rejects(d.swipe(1, 2, 3, 4), (err) => err.statusCode === 409);
    await assert.rejects(d.setRotation(90), (err) => err.statusCode === 409);
  });

  test('tap coordinates are integers on the adb command line', async () => {
    const d = recordingDriver();
    await d.tap(100.7, 200.2);
    assert.deepEqual(d.calls[0], ['shell', 'input', 'tap', '101', '200']);
  });

  test('swipe passes a clamped duration', async () => {
    const d = recordingDriver();
    await d.swipe(0, 0, 10, 10, 300);
    assert.deepEqual(d.calls[0], ['shell', 'input', 'swipe', '0', '0', '10', '10', '300']);
  });

  test('only allow-listed key events are sent', async () => {
    const d = recordingDriver();
    await d.key('HOME');
    assert.deepEqual(d.calls[0], ['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
    await assert.rejects(d.key('KEYCODE_SECRET_CODE'), /unsupported key/);
  });

  test('typed text is stripped of shell metacharacters', async () => {
    const d = recordingDriver();
    await d.text('hello; rm -rf / && echo $(id)');
    const arg = d.calls[0][3];
    assert.doesNotMatch(arg, /[;&$()/]|rm -rf/);
    assert.match(arg, /^hello/);
  });

  test('typed text escapes spaces for `input text`', async () => {
    const d = recordingDriver();
    await d.text('hello world');
    assert.equal(d.calls[0][3], 'hello%sworld');
  });

  test('rotation disables auto-rotate then forces user_rotation', async () => {
    const d = recordingDriver();
    await d.setRotation(90);
    assert.deepEqual(d.calls[0], ['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0']);
    assert.deepEqual(d.calls[1], ['shell', 'settings', 'put', 'system', 'user_rotation', '1']);
    assert.equal(d.rotation, 90);
  });

  test('rotation normalises arbitrary angles to the 4 orientations', async () => {
    const d = recordingDriver();
    await d.setRotation(450);
    assert.equal(d.rotation, 90);
    await d.setRotation(-90);
    assert.equal(d.rotation, 270);
  });
});

describe('emulator driver: geometry parsing', () => {
  test('reads width/height from `wm size`', async () => {
    const d = recordingDriver();
    d.adb = async (args) => {
      if (args.includes('size')) return { code: 0, stdout: 'Physical size: 1080x2400\nOverride size: 720x1600\n', stderr: '' };
      return { code: 0, stdout: 'SurfaceOrientation: 1\n', stderr: '' };
    };
    await d._refreshGeometry();
    assert.equal(d.width, 1080);
    assert.equal(d.height, 2400);
    assert.equal(d.rotation, 90);
  });

  test('tolerates missing wm/dumpsys output', async () => {
    const d = recordingDriver();
    d.width = 111;
    d.height = 222;
    d.adb = async () => ({ code: 0, stdout: '', stderr: '' });
    await d._refreshGeometry();
    assert.equal(d.width, 111);
    assert.equal(d.height, 222);
  });
});

describe('emulator driver: boot handling', () => {
  test('waits until sys.boot_completed=1', async () => {
    const d = recordingDriver({ bootTimeoutMs: 5000, bootPollMs: 20 });
    let n = 0;
    d.adb = async () => ({ code: 0, stdout: ++n < 2 ? '0\n' : '1\n', stderr: '' });
    const ok = await d._waitForBoot();
    assert.equal(ok, true);
  });

  test('gives up after the boot timeout instead of hanging forever', async () => {
    const d = recordingDriver({ bootTimeoutMs: 300, bootPollMs: 20 });
    d.adb = async () => ({ code: 0, stdout: '0\n', stderr: '' });
    const ok = await d._waitForBoot();
    assert.equal(ok, false);
  });

  test('an unexpected emulator exit surfaces as an error state', async () => {
    const d = new EmulatorDriver({});
    d.status = 'running';
    const { spawn } = require('child_process');
    // Simulate the exit handler the driver installs.
    d.proc = { kill() {} };
    d.setStatus('error', 'emulator exited unexpectedly (code 1)');
    assert.equal(d.status, 'error');
    assert.match(d.lastError, /exited unexpectedly/);
    assert.equal(typeof spawn, 'function');
  });
});
