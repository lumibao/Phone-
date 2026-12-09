'use strict';

const jpeg = require('jpeg-js');
const { BaseDriver } = require('../../src/drivers/base');

/**
 * TEST DOUBLE ONLY.
 *
 * This is never loaded by the server (nothing under src/ imports it) and cannot
 * be enabled by configuration — the product has no simulated device mode. It
 * exists so the auth/control/WebSocket layers can be unit-tested without a
 * 2-minute Android cold boot on a KVM host.
 */
class StubDriver extends BaseDriver {
  constructor(opts = {}) {
    super();
    this.kind = 'emulator';
    this.realDevice = true;
    this.persistent = true;
    this.width = 420;
    this.height = 880;
    this.fps = opts.fps || 10;
    this.labels = { name: 'stub', android: 'test', image: 'stub' };
    this.calls = [];
    this.timer = null;
  }

  async start() {
    if (this.status === 'running') return;
    this.setStatus('starting');
    await new Promise((r) => setTimeout(r, 20));
    this.setStatus('running');
    this.startedAt = Date.now();
    this.timer = setInterval(() => {
      const buf = jpeg.encode({ data: new Uint8Array(this.width * this.height * 3), width: this.width, height: this.height }, 60).data;
      this.emit('frame', { jpeg: buf, width: this.width, height: this.height, rotation: this.rotation });
    }, 1000 / this.fps);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.status === 'stopped') return;
    this.setStatus('stopping');
    await new Promise((r) => setTimeout(r, 10));
    this.setStatus('stopped');
    this.startedAt = null;
  }

  _assert() {
    if (this.status !== 'running') throw Object.assign(new Error('device is not running'), { statusCode: 409 });
  }

  async tap(x, y) { this._assert(); this.calls.push(['tap', x, y]); return { ok: true }; }
  async swipe(x1, y1, x2, y2, ms) { this._assert(); this.calls.push(['swipe', x1, y1, x2, y2, ms]); return { ok: true }; }
  async key(name) { this._assert(); this.calls.push(['key', name]); return { ok: true }; }
  async text(t) { this._assert(); this.calls.push(['text', t]); return { ok: true }; }
  async setRotation(deg) {
    this._assert();
    this.rotation = deg;
    if (deg === 90 || deg === 270) { this.width = 880; this.height = 420; } else { this.width = 420; this.height = 880; }
    return { ok: true, rotation: deg, width: this.width, height: this.height };
  }
  async screenshotJpeg() {
    return jpeg.encode({ data: new Uint8Array(this.width * this.height * 3), width: this.width, height: this.height }, 80).data;
  }
}

module.exports = { StubDriver };
