'use strict';

const { EventEmitter } = require('events');

/**
 * Driver contract. The control plane only ever talks to a driver through this
 * interface. Every control route is tested against this contract.
 *
 * Lifecycle:  start() -> status running -> stop() -> status stopped
 * Frames:     driver emits 'frame' with { jpeg: Buffer, width, height, rotation }
 * Events:     'state' (status changed), 'log' (string), 'frame'
 */
class BaseDriver extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.kind = 'base';
    this.realDevice = false; // true only for an actual Android instance
    this.status = 'stopped'; // stopped | starting | running | stopping | error
    this.rotation = 0; // 0 portrait, 90/270 landscape
    this.width = 1080;
    this.height = 2400;
    this.persistent = false;
    this.lastError = null;
    this.startedAt = null;
    this.labels = { name: 'Unknown', android: '-', image: '-' };
  }

  setStatus(status, error = null) {
    if (this.status === status && !error) return;
    this.status = status;
    if (error !== null) this.lastError = error;
    if (status === 'running') this.startedAt = this.startedAt || Date.now();
    if (status === 'running') this.lastError = null;
    this.emit('state', this.snapshot());
  }

  log(line) {
    this.emit('log', String(line).replace(/\s+$/, ''));
  }

  snapshot() {
    return {
      kind: this.kind,
      realDevice: this.realDevice,
      status: this.status,
      rotation: this.rotation,
      width: this.width,
      height: this.height,
      persistent: this.persistent,
      startedAt: this.startedAt,
      uptimeMs: this.startedAt && this.status === 'running' ? Date.now() - this.startedAt : 0,
      lastError: this.lastError,
      labels: this.labels,
    };
  }

  /* eslint-disable no-unused-vars */
  async start() { throw new Error('start() not implemented'); }
  async stop() { throw new Error('stop() not implemented'); }
  async tap(x, y) { throw new Error('tap() not implemented'); }
  async swipe(x1, y1, x2, y2, ms = 240) { throw new Error('swipe() not implemented'); }
  async key(name) { throw new Error('key() not implemented'); }
  async text(value) { throw new Error('text() not implemented'); }
  async setRotation(deg) { throw new Error('setRotation() not implemented'); }
  async screenshotJpeg() { throw new Error('screenshotJpeg() not implemented'); }
  async installs() { return null; }
  /* eslint-enable no-unused-vars */

  /** True when a lightweight health probe succeeds. */
  async health() {
    return this.status === 'running';
  }
}

module.exports = { BaseDriver };
