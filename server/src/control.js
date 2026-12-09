'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

/**
 * Control plane: owns the driver, serialises Start/Stop/Restart, records the
 * owner's *desired* state, and keeps recent logs for the dashboard.
 *
 * Desired state is persisted to <dataDir>/desired-state.json so that after a
 * host reboot the supervisor (systemd) brings the VM back exactly as the owner
 * left it — running stays running, explicitly-stopped stays stopped.
 */

const MAX_LOG_LINES = 400;

class ControlPlane {
  constructor({ driver, dataDir, systemdUnit = '', useSystemd = false, logger = console }) {
    this.driver = driver;
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, 'desired-state.json');
    this.systemdUnit = systemdUnit;
    this.useSystemd = useSystemd;
    this.logger = logger;
    this.logs = [];
    this.busy = null; // 'starting' | 'stopping' | 'restarting' | null
    this.desired = 'stopped';
    this.listeners = new Set();

    this.driver.on('state', (snap) => this._broadcast({ type: 'state', state: snap }));
    this.driver.on('frame', (frame) => this._broadcast({ type: 'frame', frame }));
    this.driver.on('log', (line) => {
      this.logs.push({ at: Date.now(), line });
      if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
      this._broadcast({ type: 'log', at: Date.now(), line });
    });
  }

  loadDesiredState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (['running', 'stopped'].includes(parsed.desired)) this.desired = parsed.desired;
    } catch {
      // First boot: no state file. Honour PHONE_AUTOSTART below.
      this.desired = process.env.PHONE_AUTOSTART === '0' ? 'stopped' : 'running';
    }
    return this.desired;
  }

  saveDesiredState(next) {
    this.desired = next;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ desired: next, at: new Date().toISOString() }, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.logger.error(`control: could not persist desired state: ${err.message}`);
    }
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _broadcast(msg) {
    for (const fn of this.listeners) {
      try {
        fn(msg);
      } catch {
        /* a broken socket must not break the plane */
      }
    }
  }

  snapshot() {
    return {
      ...this.driver.snapshot(),
      busy: this.busy,
      desired: this.desired,
      streaming: this.driver.status === 'running',
      frameIntervalMs: Math.round(1000 / (this.driver.fps || 8)),
    };
  }

  async start({ reason = 'user' } = {}) {
    if (this.busy) throw Object.assign(new Error(`operation in progress (${this.busy})`), { statusCode: 409 });
    if (this.driver.status === 'running') return this.snapshot();
    this.busy = 'starting';
    this.saveDesiredState('running');
    this._broadcast({ type: 'state', state: this.snapshot() });
    this._log(`control: start requested (${reason})`);
    try {
      await this.driver.start();
      return this.snapshot();
    } finally {
      this.busy = null;
      this._broadcast({ type: 'state', state: this.snapshot() });
    }
  }

  async stop({ reason = 'user' } = {}) {
    if (this.busy) throw Object.assign(new Error(`operation in progress (${this.busy})`), { statusCode: 409 });
    if (this.driver.status === 'stopped') {
      this.saveDesiredState('stopped');
      return this.snapshot();
    }
    this.busy = 'stopping';
    this.saveDesiredState('stopped');
    this._broadcast({ type: 'state', state: this.snapshot() });
    this._log(`control: stop requested (${reason})`);
    try {
      await this.driver.stop();
      return this.snapshot();
    } finally {
      this.busy = null;
      this._broadcast({ type: 'state', state: this.snapshot() });
    }
  }

  async restart(opts = {}) {
    if (this.busy) throw Object.assign(new Error(`operation in progress (${this.busy})`), { statusCode: 409 });
    this.busy = 'restarting';
    this._broadcast({ type: 'state', state: this.snapshot() });
    try {
      await this.driver.stop().catch(() => {});
      if (this.useSystemd && this.systemdUnit) await this._systemd('restart');
      await this.driver.start();
      this.saveDesiredState('running');
      return this.snapshot();
    } finally {
      this.busy = null;
      this._broadcast({ type: 'state', state: this.snapshot() });
    }
  }

  /** Unattended recovery loop used when the process sees a crashed device. */
  async autoRecover() {
    if (this.desired !== 'running') return;
    this._log('control: auto-recovery attempt');
    try {
      await this.restart({ reason: 'auto-recovery' });
    } catch (err) {
      this._log(`control: auto-recovery failed: ${err.message}`);
    }
  }

  _systemd(action) {
    return new Promise((resolve, reject) => {
      execFile('systemctl', [action, this.systemdUnit], { timeout: 30000 }, (err, stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message));
        else resolve(stdout);
      });
    });
  }

  _log(line) {
    this.driver.emit('log', line);
  }

  recentLogs() {
    return this.logs.slice(-200);
  }
}

module.exports = { ControlPlane };
