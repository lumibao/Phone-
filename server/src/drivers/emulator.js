'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { BaseDriver } = require('./base');

function run(bin, args, { timeout = 20000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      { timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (err.code === undefined ? 1 : err.code) : 0,
          stdout: stdout ? stdout.toString('utf8') : '',
          stderr: stderr ? stderr.toString('utf8') : '',
          error: err ? err.message : null,
        });
      }
    );
    if (input) child.stdin.end(input);
  });
}

/**
 * REAL ANDROID DRIVER (Android Emulator + ADB).
 *
 * The emulator is launched headless (`-no-window -no-audio -gpu swiftshader_indirect`)
 * with a durable AVD data partition on the host volume. We talk to it only over
 * loopback ADB (`adb -s emulator-5554`), which is never exposed publicly; the
 * browser talks HTTPS/WSS to Node, and Node talks to ADB.
 *
 * Frames: `adb exec-out screencap -p` → PNG, transcoded to JPEG here so the
 * WebSocket payload is small. PNG decoding uses the system `ffmpeg` when
 * available (documented dependency) and otherwise falls back to sending the
 * raw PNG bytes marked as `png` for the browser to display.
 */
class EmulatorDriver extends BaseDriver {
  constructor(opts = {}) {
    super(opts);
    this.kind = 'emulator';
    this.realDevice = true;
    this.persistent = true;
    this.adbBin = opts.adbBin || 'adb';
    this.emulatorBin = opts.emulatorBin || 'emulator';
    this.avdName = opts.avdName || 'cloudphone';
    this.adbPort = opts.adbPort || 5555;
    this.serial = `emulator-${this.adbPort - 5554}`;
    this.dataDir = opts.dataDir;
    this.bootTimeoutMs = opts.bootTimeoutMs || 300000;
    this.bootPollMs = opts.bootPollMs || 5000;
    this.fps = opts.fps || 6;
    this.quality = opts.quality || 70;
    this.extraArgs = opts.extraArgs || [];
    this.proc = null;
    this.timer = null;
    this.rotation = 0;
    this.width = 1080;
    this.height = 2400;
    this.ffmpeg = null;
    this._busy = false;
    this._stopping = false;
    this.labels = {
      name: `Android emulator (AVD ${this.avdName})`,
      android: opts.androidVersion || '15',
      image: `system-images;android-${opts.androidVersion || '15'};google_apis;x86_64`,
    };
  }

  adb(args, opts) {
    return run(this.adbBin, ['-s', this.serial, ...args], opts);
  }

  async _detectFfmpeg() {
    const r = await run('ffmpeg', ['-version'], { timeout: 5000 });
    this.ffmpeg = r.code === 0 ? 'ffmpeg' : null;
    if (!this.ffmpeg) {
      this.log('warning: ffmpeg not found — screenshots will be streamed as PNG (heavier). Install ffmpeg.');
    }
  }

  async start() {
    if (['starting', 'running'].includes(this.status)) return;
    this._stopping = false;
    this.setStatus('starting');
    await this._detectFfmpeg();

    // Refuse to double-boot if an emulator for this AVD is already alive.
    const list = await run(this.adbBin, ['devices'], { timeout: 8000 });
    if (list.stdout.includes(this.serial)) {
      this.log(`adb: ${this.serial} already present — attaching`);
    } else {
      const args = [
        '-avd', this.avdName,
        '-no-window',
        '-no-audio',
        '-no-boot-anim',
        '-gpu', 'swiftshader_indirect',
        '-accel', 'on',
        '-port', String(this.adbPort - 5554),
        '-no-snapshot-save',
        ...this.extraArgs,
      ];
      this.log(`spawn: ${this.emulatorBin} ${args.join(' ')}`);
      this.proc = spawn(this.emulatorBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        env: { ...process.env },
      });
      this.proc.stdout.on('data', (d) => this._pumpLog(d));
      this.proc.stderr.on('data', (d) => this._pumpLog(d));
      this.proc.on('exit', (code, signal) => {
        this.log(`emulator exited code=${code} signal=${signal}`);
        this.proc = null;
        if (this.status === 'running' || this.status === 'starting') {
          this.setStatus('error', `emulator exited unexpectedly (code ${code})`);
        }
      });
      this.proc.on('error', (err) => {
        this.setStatus('error', `failed to spawn emulator: ${err.message}`);
      });
    }

    const ok = await this._waitForBoot();
    if (!ok) {
      this.setStatus('error', `emulator did not finish booting within ${Math.round(this.bootTimeoutMs / 1000)}s`);
      return;
    }
    await this._refreshGeometry();
    // Keep screen awake so it streams 24/7.
    await this.adb(['shell', 'svc', 'power', 'stayon', 'true']);
    this.setStatus('running');
    this.startedAt = Date.now();
    this.log('emulator: boot complete, streaming enabled');
    this._loop();
  }

  _pumpLog(buf) {
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (line.trim()) this.log(`emu: ${line}`);
    }
  }

  async _waitForBoot() {
    const deadline = Date.now() + this.bootTimeoutMs;
    let announced = false;
    while (Date.now() < deadline) {
      if (this._stopping) return false;
      const r = await this.adb(['shell', 'getprop', 'sys.boot_completed'], { timeout: 10000 });
      if (r.stdout.trim() === '1') return true;
      if (!announced) {
        this.log('emulator: waiting for sys.boot_completed=1 (cold boots take minutes)');
        announced = true;
      }
      if (this.proc === null && this.status === 'error') return false;
      await new Promise((res) => setTimeout(res, this.bootPollMs));
    }
    return false;
  }

  async _refreshGeometry() {
    const size = await this.adb(['shell', 'wm', 'size'], { timeout: 8000 });
    const m = /(\d+)x(\d+)/.exec(size.stdout);
    if (m) {
      this.width = Number(m[1]);
      this.height = Number(m[2]);
    }
    const rot = await this.adb(['shell', 'dumpsys', 'input'], { timeout: 8000 });
    const rm = /SurfaceOrientation:\s*(\d)/.exec(rot.stdout);
    if (rm) this.rotation = (Number(rm[1]) * 90) % 360;
  }

  _loop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this._tick(), Math.max(1000 / this.fps, 70));
    if (this.timer.unref) this.timer.unref();
  }

  async _tick() {
    if (this.status !== 'running' || this._busy) return;
    this._busy = true;
    try {
      // Streamed as raw bytes (not through the string-based helper) so the PNG
      // is not corrupted by encoding conversion.
      const raw = await this._screencapRaw();
      if (!raw || raw.length < 100) return;
      const frame = await this._toJpeg(raw);
      if (frame) this.emit('frame', { ...frame, rotation: this.rotation });
    } catch (err) {
      this.log(`frame error: ${err.message}`);
    } finally {
      this._busy = false;
    }
  }

  _screencapRaw() {
    return new Promise((resolve) => {
      const child = spawn(this.adbBin, ['-s', this.serial, 'exec-out', 'screencap', '-p']);
      const chunks = [];
      let done = false;
      const finish = (v) => {
        if (!done) {
          done = true;
          resolve(v);
        }
      };
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        finish(null);
      }, 15000);
      child.stdout.on('data', (c) => chunks.push(c));
      child.on('close', () => {
        clearTimeout(t);
        finish(Buffer.concat(chunks));
      });
      child.on('error', () => {
        clearTimeout(t);
        finish(null);
      });
    });
  }

  async _toJpeg(pngBuffer) {
    if (this.ffmpeg) {
      return new Promise((resolve) => {
        const child = spawn(this.ffmpeg, [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'image2pipe', '-i', 'pipe:0',
          '-vf', `scale='min(432,iw)':-2`,
          '-q:v', String(Math.max(2, Math.round((100 - this.quality) / 4) + 2)),
          '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
        ]);
        const chunks = [];
        const t = setTimeout(() => child.kill('SIGKILL'), 8000);
        child.stdout.on('data', (c) => chunks.push(c));
        child.on('close', () => {
          clearTimeout(t);
          resolve(chunks.length ? { jpeg: Buffer.concat(chunks), width: this.width, height: this.height } : null);
        });
        child.on('error', () => {
          clearTimeout(t);
          resolve(null);
        });
        child.stdin.end(pngBuffer);
      });
    }
    return { png: pngBuffer, width: this.width, height: this.height };
  }

  async stop() {
    this._stopping = true;
    this.setStatus('stopping');
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Graceful AVD shutdown preserves the userdata image.
    await this.adb(['emu', 'kill'], { timeout: 15000 });
    if (this.proc) {
      const p = this.proc;
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            p.kill('SIGTERM');
          } catch {}
          resolve();
        }, 15000);
        p.on('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    this.proc = null;
    this.setStatus('stopped');
    this.log('emulator: stopped (userdata kept on the host volume)');
  }

  async tap(x, y) {
    this._assertRunning();
    const r = await this.adb(['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]);
    if (r.code !== 0) throw new Error(r.stderr || 'adb tap failed');
    return { ok: true };
  }

  async swipe(x1, y1, x2, y2, ms = 240) {
    this._assertRunning();
    const r = await this.adb([
      'shell', 'input', 'swipe',
      String(Math.round(x1)), String(Math.round(y1)),
      String(Math.round(x2)), String(Math.round(y2)),
      String(Math.round(ms)),
    ]);
    if (r.code !== 0) throw new Error(r.stderr || 'adb swipe failed');
    return { ok: true };
  }

  async key(name) {
    this._assertRunning();
    const map = {
      HOME: ['input', 'keyevent', 'KEYCODE_HOME'],
      BACK: ['input', 'keyevent', 'KEYCODE_BACK'],
      APP_SWITCH: ['input', 'keyevent', 'KEYCODE_APP_SWITCH'],
      POWER: ['input', 'keyevent', 'KEYCODE_POWER'],
      WAKEUP: ['input', 'keyevent', 'KEYCODE_WAKEUP'],
      ENTER: ['input', 'keyevent', 'KEYCODE_ENTER'],
      VOLUME_UP: ['input', 'keyevent', 'KEYCODE_VOLUME_UP'],
      VOLUME_DOWN: ['input', 'keyevent', 'KEYCODE_VOLUME_DOWN'],
    };
    const seq = map[name];
    if (!seq) throw Object.assign(new Error(`unsupported key: ${name}`), { statusCode: 400 });
    const r = await this.adb(['shell', ...seq]);
    if (r.code !== 0) throw new Error(r.stderr || 'adb keyevent failed');
    return { ok: true };
  }

  async text(value) {
    this._assertRunning();
    // `input text` treats spaces specially; escape them.
    const safe = String(value).replace(/[^\w\s@.\-_]/g, '').replace(/ /g, '%s').slice(0, 500);
    const r = await this.adb(['shell', 'input', 'text', safe]);
    if (r.code !== 0) throw new Error(r.stderr || 'adb input text failed');
    return { ok: true };
  }

  async setRotation(deg) {
    this._assertRunning();
    const d = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
    // Disable auto-rotate first, then force the orientation.
    await this.adb(['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0']);
    const r = await this.adb(['shell', 'settings', 'put', 'system', 'user_rotation', String(d / 90)]);
    if (r.code !== 0) throw new Error(r.stderr || 'adb set rotation failed');
    this.rotation = d;
    await this._refreshGeometry();
    return { ok: true, rotation: this.rotation, width: this.width, height: this.height };
  }

  async screenshotJpeg() {
    const raw = await this._screencapRaw();
    const frame = await this._toJpeg(raw);
    return frame?.jpeg || frame?.png || Buffer.alloc(0);
  }

  async health() {
    if (this.status !== 'running') return false;
    const r = await this.adb(['shell', 'getprop', 'sys.boot_completed'], { timeout: 8000 });
    return r.stdout.trim() === '1';
  }

  /**
   * Install an APK on the VM with the real package manager.
   * `adb install -r -g` also grants runtime permissions (useful for headless use).
   */
  async installApk(localPath, filename = '') {
    this._assertRunning();
    const fsSync = require('fs');
    if (!fsSync.existsSync(localPath)) throw new Error('uploaded APK not found');
    const r = await run(this.adbBin, ['-s', this.serial, 'install', '-r', '-g', localPath], { timeout: 10 * 60 * 1000 });
    const output = `${r.stdout}\n${r.stderr}`.trim();
    if (r.code !== 0 || /Failure/i.test(output)) {
      throw new Error(`adb install failed: ${output.split('\n').slice(-4).join(' | ')}`);
    }
    this.log(`installed ${filename || localPath}`);
    return { ok: true, output: output.split('\n').slice(-3).join('\n') };
  }

  async installs() {
    const r = await this.adb(['shell', 'pm', 'list', 'packages', '-3'], { timeout: 15000 });
    if (r.code !== 0) return null;
    return r.stdout.split(/\r?\n/).filter((l) => l.startsWith('package:')).length;
  }

  _assertRunning() {
    if (this.status !== 'running') {
      const err = new Error('device is not running');
      err.statusCode = 409;
      throw err;
    }
  }
}

module.exports = { EmulatorDriver, run };
