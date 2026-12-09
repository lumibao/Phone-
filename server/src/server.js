'use strict';

const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');

const config = require('./config');
const { createApp, validateControlMessage } = require('./app');
const { Auth, parseCookies, hmac, safeEqual } = require('./auth');
const { ControlPlane } = require('./control');
const { EmulatorDriver, run } = require('./drivers/emulator');

const { COOKIE_NAME } = require('./app');

/**
 * Production readiness probes. The server REFUSES to start if the real Android
 * emulator cannot run here — it never falls back to a simulated device.
 */
function kvmInfo() {
  const fs = require('fs');
  const info = { present: false, readable: false, writable: false, module: null, cpuFlags: null };
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK);
    info.present = true;
    info.readable = true;
  } catch {
    return info;
  }
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    info.writable = true;
  } catch {}
  try {
    const mods = fs.readFileSync('/proc/modules', 'utf8');
    info.module = /\bkvm_intel\b/.test(mods) ? 'kvm_intel' : /\bkvm_amd\b/.test(mods) ? 'kvm_amd' : /\bkvm\b/.test(mods) ? 'kvm' : null;
  } catch {}
  try {
    const cpu = fs.readFileSync('/proc/cpuinfo', 'utf8');
    info.cpuFlags = /\bvmx\b/.test(cpu) ? 'vmx' : /\bsvm\b/.test(cpu) ? 'svm' : null;
  } catch {}
  return info;
}

async function checkEmulatorAvailable(cfg) {
  const problems = [];
  const kvm = kvmInfo();
  if (!kvm.present) problems.push('/dev/kvm is missing (no hardware virtualization exposed to this machine)');
  else if (!kvm.writable) problems.push('/dev/kvm exists but this user cannot read/write it (add the service user to the "kvm" group)');
  else if (!kvm.cpuFlags) problems.push('CPU reports no vmx/svm virtualization flag (VT-x/AMD-V disabled in BIOS or hidden by the hypervisor)');

  const adb = await run(cfg.adbBin, ['version'], { timeout: 8000 });
  if (adb.code !== 0) problems.push(`adb not usable ("${cfg.adbBin}"): ${adb.error || adb.stderr.trim() || 'not found'}`);

  const emu = await run(cfg.emulatorBin, ['-version'], { timeout: 15000 });
  if (emu.code !== 0) {
    problems.push(`Android emulator not usable ("${cfg.emulatorBin}"): ${emu.error || emu.stderr.trim() || 'not found'}`);
  }

  return { ok: problems.length === 0, problems, kvm };
}

function explainNotReady(problems) {
  console.error('\n[refusing to start] no real Android device can run here:');
  for (const p of problems) console.error(`  - ${p}`);
  console.error(`
This project deliberately has NO simulated/demo fallback. To run a real Android
VM you need:

  * x86_64 Ubuntu 22.04/24.04 with hardware virtualization exposed (/dev/kvm).
    Most shared VPS plans hide it (OpenVZ/LXC do not expose KVM at all); you
    need a KVM-enabled plan or bare metal with VT-x/AMD-V on in the BIOS.
  * The Android SDK: cmdline-tools, platform-tools, emulator, and an x86_64
    system image. See README "Install".
  * The service user in the "kvm" group:  sudo usermod -aG kvm <user>

Run:  node scripts/preflight.js   for a full report.
`);
}

function buildDriver(cfg) {
  return new EmulatorDriver({
    adbBin: cfg.adbBin,
    emulatorBin: cfg.emulatorBin,
    avdName: cfg.avdName,
    androidVersion: cfg.androidVersion,
    adbPort: cfg.adbPort,
    dataDir: path.join(cfg.dataDir, 'avd'),
    bootTimeoutMs: cfg.bootTimeoutMs,
    fps: cfg.streamFps,
    quality: cfg.streamQuality,
    extraArgs: cfg.emulatorExtraArgs,
  });
}

/**
 * Attaches the authenticated WebSocket layer (screen frames + control input).
 * Exported so the test-suite exercises the exact same code path the server runs.
 */
function attachWebSocket({ server, control, auth, config, driver }) {
  // ---- WebSocket: authenticated by the same signed session cookie ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    if (!req.url || !req.url.startsWith('/ws')) {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    // Same-origin enforcement (defence in depth on top of the cookie).
    if (origin) {
      const allowed = new Set();
      if (config.publicOrigin) allowed.add(config.publicOrigin.replace(/\/$/, ''));
      const host = req.headers.host;
      if (host) {
        allowed.add(`http://${host}`);
        allowed.add(`https://${host}`);
      }
      // Also allow the proxied preview host forms.
      const hostNoPort = host ? host.split(':')[0] : '';
      if (hostNoPort) {
        allowed.add(`https://${hostNoPort}`);
        allowed.add(`http://${hostNoPort}`);
      }
      if (!allowed.has(origin)) {
        console.warn(`[ws] rejected origin ${origin}`);
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    const cookies = parseCookies(req.headers.cookie);
    const session = auth.parseCookie(cookies[COOKIE_NAME]);
    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.session = session;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const send = (obj) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    };

    send({ type: 'hello', state: control.snapshot(), logs: control.recentLogs().slice(-40) });

    const unsubscribe = control.onEvent((msg) => {
      if (msg.type === 'frame') {
        // Binary-ish payloads are base64 encoded inside JSON for simplicity and
        // because frames are throttled server-side.
        send({ type: 'frame', mime: msg.frame.jpeg ? 'image/jpeg' : 'image/png', data: (msg.frame.jpeg || msg.frame.png).toString('base64'), width: msg.frame.width, height: msg.frame.height, rotation: msg.frame.rotation });
      } else {
        send(msg);
      }
    });

    // Outbound rate limit for control messages.
    let tokens = 20;
    const refill = setInterval(() => {
      tokens = Math.min(20, tokens + 10);
    }, 1000);
    if (refill.unref) refill.unref();

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send({ type: 'error', error: 'invalid_json' });
      }
      if (msg.type === 'ping') return send({ type: 'pong', at: Date.now() });
      if (tokens <= 0) return send({ type: 'error', error: 'rate_limited' });
      tokens -= 1;
      if (msg.csrf !== ws.session.csrf) return send({ type: 'error', error: 'bad_csrf_token' });

      const check = validateControlMessage(msg);
      if (!check.ok) return send({ type: 'error', error: 'invalid_message', message: check.error });
      const cmd = check.value;
      try {
        if (cmd.type === 'tap') await driver.tap(cmd.x, cmd.y);
        else if (cmd.type === 'swipe') await driver.swipe(cmd.x1, cmd.y1, cmd.x2, cmd.y2, cmd.ms);
        else if (cmd.type === 'key') await driver.key(cmd.key);
        else if (cmd.type === 'text') await driver.text(cmd.text);
        else if (cmd.type === 'rotate') await driver.setRotation(cmd.rotation);
        send({ type: 'ack', action: cmd.type });
      } catch (err) {
        send({ type: 'error', error: 'action_failed', message: err.message });
      }
    });

    ws.on('close', () => {
      clearInterval(refill);
      unsubscribe();
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  if (heartbeat.unref) heartbeat.unref();


    return { wss, heartbeat };
}

async function main() {
  const validation = config.validate();
  for (const w of validation.warnings) console.warn(`[config] warning: ${w}`);
  if (!validation.ok) {
    for (const e of validation.errors) console.error(`[config] error: ${e}`);
    if (process.env.NODE_ENV === 'production') process.exit(1);
    console.error('[config] refusing to start without a valid configuration.');
    process.exit(1);
  }

  const readiness = await checkEmulatorAvailable(config);
  if (!readiness.ok) {
    explainNotReady(readiness.problems);
    process.exit(1);
  }

  const driver = buildDriver(config);
  const useSystemd = process.env.PHONE_USE_SYSTEMD === '1';
  const control = new ControlPlane({
    driver,
    dataDir: config.dataDir,
    systemdUnit: config.systemdUnit,
    useSystemd,
  });

  const auth = new Auth({
    password: config.adminPassword,
    secret: config.sessionSecret,
    ttlHours: config.sessionTtlHours,
    maxAttempts: config.loginMaxAttempts,
    windowMs: config.loginWindowMs,
  });

  const { app } = createApp({
    config,
    control,
    auth,
    publicDir: path.join(config.root, 'server', 'public'),
    version: require('../../package.json').version,
  });

  const server = http.createServer(app);
  const { wss } = attachWebSocket({ server, control, auth, config, driver });

  await new Promise((resolve) => server.listen(config.port, config.host, resolve));
  console.log(`[boot] real Android emulator ready (AVD ${config.avdName}) — dashboard on http://${config.host}:${config.port}`);
  console.log(`[boot] KVM: /dev/kvm ok${readiness.kvm.module ? ` (${readiness.kvm.module})` : ''}, cpu flag ${readiness.kvm.cpuFlags}`);

  // Desired-state restore: bring the VM back up if the owner left it running.
  const desired = control.loadDesiredState();
  if (desired === 'running') {
    console.log('[boot] desired state is "running" — starting VM');
    control.start({ reason: 'boot-restore' }).catch((err) => console.error('[boot] start failed:', err.message));
  }

  // Supervise: if the device dies unexpectedly and the owner wants it running,
  // recover with backoff (bounded, so a broken AVD does not spin forever).
  let recoveries = 0;
  driver.on('state', (snap) => {
    if (snap.status === 'running') {
      recoveries = 0;
      return;
    }
    if (snap.status === 'error' && control.desired === 'running') {
      recoveries += 1;
      if (recoveries <= 3) {
        const delay = Math.min(5000 * 2 ** (recoveries - 1), 60000);
        console.warn(`[supervise] device error, retry ${recoveries}/3 in ${delay}ms`);
        setTimeout(() => control.autoRecover().catch(() => {}), delay);
      } else {
        console.error('[supervise] giving up after 3 recovery attempts; check logs and start manually.');
      }
    }
  });

  const shutdown = async (signal) => {
    console.log(`[shutdown] ${signal} received`);
    try {
      if (process.env.PHONE_STOP_ON_EXIT === '1') await control.stop({ reason: 'shutdown' });
    } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { server, control, driver, auth, mode };
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[fatal]', err);
    process.exit(1);
  });
}

module.exports = { main, kvmInfo, checkEmulatorAvailable, buildDriver, attachWebSocket };
