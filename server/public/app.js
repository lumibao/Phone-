/* Cloud Phone dashboard client.
   No frameworks: plain DOM + WebSocket. All state that touches the device goes
   through the authenticated WebSocket (CSRF token required per message). */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const el = {
    loginView: $('#login-view'),
    loginForm: $('#login-form'),
    password: $('#password'),
    loginBtn: $('#login-btn'),
    loginError: $('#login-error'),
    appView: $('#app-view'),
    logoutBtn: $('#logout-btn'),
    modeBadge: $('#mode-badge'),
    conn: $('#conn'),
    statusPill: $('#status-pill'),
    deviceName: $('#device-name'),
    deviceGeometry: $('#device-geometry'),
    deviceFps: $('#device-fps'),
    stage: $('#stage'),
    frame: $('#device-frame'),
    screen: $('#screen'),
    placeholder: $('#screen-placeholder'),
    spinner: $('#spinner'),
    placeholderTitle: $('#placeholder-title'),
    placeholderSub: $('#placeholder-sub'),
    touchLayer: $('#touch-layer'),
    startBtn: $('#start-btn'),
    stopBtn: $('#stop-btn'),
    restartBtn: $('#restart-btn'),
    rotateBtn: $('#rotate-btn'),
    fsBtn: $('#fs-btn'),
    fsBar: $('#fs-bar'),
    fsExit: $('#fs-exit'),
    fsRotate: $('#fs-rotate'),
    uptime: $('#uptime'),
    desired: $('#desired'),
    persistent: $('#persistent'),
    android: $('#android'),
    log: $('#log'),
    toast: $('#toast'),
    apkFile: $('#apk-file'),
    apkUpload: $('#apk-upload'),
    apkStatus: $('#apk-status'),
    fitToggle: $('#fit-toggle'),
    touchToggle: $('#touch-toggle'),
    segBtns: Array.from(document.querySelectorAll('.seg-btn')),
  };

  // True when running inside the Cloud Phone Android app (see android/), which
  // exposes window.CloudPhoneNative and can do real immersive fullscreen and
  // real device rotation. Falls back to the standard web APIs otherwise.
  const NATIVE = Boolean(window.CloudPhoneNative);

  function notifyNative(kind, detail) {
    if (!NATIVE) return;
    try {
      if (kind === 'fullscreen') window.CloudPhoneNative.setFullscreen(Boolean(detail));
      else if (kind === 'rotate') window.CloudPhoneNative.lockOrientation(Boolean(detail));
      else if (kind === 'unlock') window.CloudPhoneNative.unlockOrientation();
    } catch (_) { /* bridge unavailable */ }
  }

  const state = {
    csrf: null,
    authenticated: false,
    ws: null,
    wsRetry: 0,
    vm: null,
    lastFrameAt: 0,
    frameCount: 0,
    fpsWindow: [],
    fullscreen: false,
    pseudoFullscreen: false,
  };

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */
  function toast(msg, ms = 2200) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (el.toast.hidden = true), ms);
  }

  function api(path, { method = 'GET', body, csrf = false } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (csrf && state.csrf) headers['x-csrf-token'] = state.csrf;
    return fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (res) => {
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
      if (!res.ok) {
        const err = new Error(data.message || data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.code = data.error;
        throw err;
      }
      return data;
    });
  }

  function fmtUptime(ms) {
    if (!ms || ms < 1000) return '—';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${sec}s`;
    return `${sec}s`;
  }

  function logLine(text) {
    const line = document.createElement('div');
    const t = new Date().toLocaleTimeString([], { hour12: false });
    line.textContent = `${t}  ${text}`;
    el.log.appendChild(line);
    while (el.log.childElementCount > 200) el.log.removeChild(el.log.firstChild);
    el.log.scrollTop = el.log.scrollHeight;
  }

  /* ------------------------------------------------------------------ */
  /* Auth                                                                */
  /* ------------------------------------------------------------------ */
  async function boot() {
    try {
      const s = await api('/api/session');
      if (s.authenticated) {
        state.authenticated = true;
        state.csrf = s.csrf;
        showApp();
      } else {
        showLogin();
      }
    } catch {
      showLogin();
    }
  }

  function showLogin() {
    el.appView.hidden = true;
    el.loginView.hidden = false;
    el.password.focus();
  }

  async function showApp() {
    el.loginView.hidden = true;
    el.appView.hidden = false;
    connect();
    refreshState();
    setInterval(refreshState, 5000);
    setInterval(updateFps, 1000);
  }

  el.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    el.loginError.hidden = true;
    el.loginBtn.disabled = true;
    try {
      const res = await api('/api/login', { method: 'POST', body: { password: el.password.value } });
      state.csrf = res.csrf;
      state.authenticated = true;
      state.wsRetry = 0;
      el.password.value = '';
      showApp();
    } catch (err) {
      el.loginError.textContent =
        err.code === 'too_many_attempts'
          ? 'Too many attempts. Wait a few minutes and try again.'
          : err.code === 'invalid_credentials'
            ? 'Incorrect password.'
            : err.message;
      el.loginError.hidden = false;
    } finally {
      el.loginBtn.disabled = false;
    }
  });

  el.logoutBtn.addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch {}
    if (state.ws) state.ws.close();
    state.authenticated = false;
    state.csrf = null;
    showLogin();
  });

  /* ------------------------------------------------------------------ */
  /* WebSocket                                                           */
  /* ------------------------------------------------------------------ */
  function connect() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    state.ws = ws;
    setConn('connecting');

    ws.addEventListener('open', () => {
      state.wsRetry = 0;
      setConn('live');
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleMessage(msg);
    });
    ws.addEventListener('close', () => {
      setConn('down');
      if (!state.authenticated) return;
      // Exponential backoff, capped.
      const delay = Math.min(1000 * 2 ** state.wsRetry, 15000);
      state.wsRetry += 1;
      setTimeout(connect, delay);
    });
    ws.addEventListener('error', () => setConn('down'));
  }

  function setConn(kind) {
    el.conn.className = `conn ${kind === 'live' ? 'live' : kind === 'down' ? 'down' : ''}`;
    el.conn.querySelector('span').textContent =
      kind === 'live' ? 'live' : kind === 'down' ? 'reconnecting' : 'connecting';
  }

  function send(payload) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      toast('Not connected — retrying…');
      connect();
      return false;
    }
    state.ws.send(JSON.stringify({ ...payload, csrf: state.csrf }));
    return true;
  }

  function handleMessage(msg) {
    if (msg.type === 'hello') {
      applyState(msg.state);
      (msg.logs || []).forEach((l) => appendLogLine(l));
    } else if (msg.type === 'state') {
      applyState(msg.state);
    } else if (msg.type === 'frame') {
      drawFrame(msg);
    } else if (msg.type === 'log') {
      appendLogLine(msg);
    } else if (msg.type === 'error') {
      if (msg.error === 'rate_limited') toast('Slow down a moment');
      else if (msg.error === 'action_failed') toast(msg.message || 'Action failed');
      else if (msg.error !== 'invalid_message') logLine(`error: ${msg.error} ${msg.message || ''}`);
    }
  }

  function appendLogLine(l) {
    const line = document.createElement('div');
    const d = new Date(l.at || Date.now());
    line.textContent = `${d.toLocaleTimeString([], { hour12: false })}  ${l.line}`;
    el.log.appendChild(line);
    while (el.log.childElementCount > 200) el.log.removeChild(el.log.firstChild);
    el.log.scrollTop = el.log.scrollHeight;
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */
  let pendingFrame = null;
  let rafPending = false;

  function drawFrame(msg) {
    pendingFrame = msg;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const f = pendingFrame;
      pendingFrame = null;
      if (!f) return;
      const bin = atob(f.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: f.mime || 'image/jpeg' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        el.screen.src = url;
        el.screen.classList.add('ready');
        el.placeholder.hidden = true;
        state.deviceW = f.width;
        state.deviceH = f.height;
        URL.revokeObjectURL(prevUrl || '');
        prevUrl = url;
        state.lastFrameAt = Date.now();
        state.fpsWindow.push(state.lastFrameAt);
      };
      img.onerror = () => URL.revokeObjectURL(url);
      img.src = url;
      if (f.rotation !== undefined && f.rotation !== state.vm?.rotation) {
        if (state.vm) state.vm.rotation = f.rotation;
        applyOrientation(f.rotation);
      }
    });
  }
  let prevUrl = null;

  function updateFps() {
    const cutoff = Date.now() - 3000;
    state.fpsWindow = state.fpsWindow.filter((t) => t > cutoff);
    const fps = state.fpsWindow.length / 3;
    const size = state.vm ? `${state.vm.width}×${state.vm.height}` : '—';
    el.deviceFps.textContent = fps > 0.2 ? `${fps.toFixed(1)} fps` : 'no frames';
    el.deviceGeometry.textContent = size;
    if (state.vm) el.uptime.textContent = fmtUptime(state.vm.uptimeMs);
  }

  function applyState(vm) {
    if (!vm) return;
    state.vm = vm;

    // Status pill
    const pill = el.statusPill;
    pill.className = `status-pill ${vm.status}`;
    pill.querySelector('span').textContent =
      vm.busy ? `${vm.busy}…` : vm.status.charAt(0).toUpperCase() + vm.status.slice(1);

    // Device badge
    el.modeBadge.textContent = vm.realDevice ? `Android ${vm.labels?.android || ''}`.trim() : 'Unavailable';
    el.modeBadge.className = `badge ${vm.realDevice ? 'real' : 'error'}`;
    el.modeBadge.title = vm.realDevice
      ? `${vm.labels?.name || 'Android emulator'} — ${vm.labels?.image || ''}`
      : 'No real Android emulator attached.';

    el.deviceName.textContent = vm.labels?.name || '—';
    el.android.textContent = vm.labels?.android || '—';
    el.desired.textContent = vm.desired || '—';
    el.persistent.textContent = vm.persistent ? 'yes (host volume)' : 'no';
    el.uptime.textContent = fmtUptime(vm.uptimeMs);
    el.deviceGeometry.textContent = `${vm.width}×${vm.height}`;

    // Power buttons
    const busy = Boolean(vm.busy);
    el.startBtn.disabled = busy || vm.status === 'running' || vm.status === 'starting';
    el.stopBtn.disabled = busy || vm.status === 'stopped';
    el.restartBtn.disabled = busy || vm.status !== 'running';

    // Placeholder
    if (vm.status === 'running') {
      el.placeholder.hidden = el.screen.classList.contains('ready');
    } else {
      el.placeholder.hidden = false;
      el.screen.classList.remove('ready');
      el.spinner.classList.toggle('idle', vm.status !== 'starting' && vm.status !== 'stopping');
      el.placeholderTitle.textContent =
        vm.status === 'starting' ? 'Booting…' :
        vm.status === 'stopping' ? 'Shutting down…' :
        vm.status === 'error' ? 'Device error' : 'Device stopped';
      el.placeholderSub.textContent =
        vm.status === 'starting' ? 'Warming up the virtual device' :
        vm.status === 'error' ? (vm.lastError || 'Check the log below') :
        vm.status === 'stopped' ? 'Press Start to boot the phone' : '';
    }

    applyOrientation(vm.rotation || 0);
  }

  function applyOrientation(rotation) {
    const landscape = rotation === 90 || rotation === 270;
    el.frame.classList.toggle('landscape', landscape);
    el.frame.classList.toggle('portrait', !landscape);
    el.segBtns.forEach((b) => {
      const want = landscape ? '90' : '0';
      b.classList.toggle('active', b.dataset.rot === want);
    });
  }

  async function refreshState() {
    try {
      const vm = await api('/api/state');
      applyState(vm);
    } catch (err) {
      if (err.status === 401) {
        state.authenticated = false;
        showLogin();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Power controls                                                      */
  /* ------------------------------------------------------------------ */
  async function power(action) {
    const btn = { start: el.startBtn, stop: el.stopBtn, restart: el.restartBtn }[action];
    const labels = { start: 'Start', stop: 'Stop', restart: 'Restart' };
    if (btn) {
      btn.dataset.label = btn.dataset.label || btn.textContent;
      btn.disabled = true;
      btn.textContent = `${labels[action]}…`;
    }
    try {
      const vm = await api(`/api/vm/${action}`, { method: 'POST', csrf: true });
      applyState(vm);
      toast(`${labels[action]} requested`);
    } catch (err) {
      toast(err.message || `${labels[action]} failed`);
      logLine(`power ${action} failed: ${err.message}`);
    } finally {
      if (btn) {
        btn.textContent = labels[action];
        btn.disabled = false;
      }
      refreshState();
    }
  }

  el.startBtn.addEventListener('click', () => power('start'));
  el.stopBtn.addEventListener('click', () => power('stop'));
  el.restartBtn.addEventListener('click', () => power('restart'));

  /* ------------------------------------------------------------------ */
  /* Keys / rotate                                                       */
  /* ------------------------------------------------------------------ */
  const keyBtns = Array.from(document.querySelectorAll('[data-key]'));
  keyBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      send({ type: 'key', key: btn.dataset.key });
      if (btn.closest('.fs-bar')) flashFsBar();
    });
  });

  function rotateDevice() {
    const current = state.vm?.rotation || 0;
    const next = current === 90 || current === 270 ? 0 : 90;
    // Optimistic UI: swap the frame shape immediately so it feels instant.
    applyOrientation(next);
    send({ type: 'rotate', rotation: next });
    toast(next === 90 ? 'Landscape' : 'Portrait', 1200);
  }

  el.rotateBtn.addEventListener('click', rotateDevice);
  el.fsRotate.addEventListener('click', () => {
    rotateDevice();
    flashFsBar();
  });
  el.segBtns.forEach((b) =>
    b.addEventListener('click', () => {
      const rot = Number(b.dataset.rot);
      applyOrientation(rot);
      send({ type: 'rotate', rotation: rot });
    })
  );

  /* ------------------------------------------------------------------ */
  /* Fullscreen — works for both real Fullscreen API and the iOS fallback */
  /* ------------------------------------------------------------------ */
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement;

  function supportsRealFullscreen(target) {
    return Boolean(
      target.requestFullscreen || target.webkitRequestFullscreen || target.webkitRequestFullScreen || target.msRequestFullscreen
    );
  }

  async function enterFullscreen() {
    if (NATIVE) {
      // Real Android immersive mode (hides status + navigation bars).
      notifyNative('fullscreen', true);
      setFullscreenUI(true, false);
      el.stage.classList.add('native-fs');
      return;
    }
    const target = el.stage;
    try {
      if (target.requestFullscreen) {
        await target.requestFullscreen({ navigationUI: 'hide' });
      } else if (target.webkitRequestFullscreen) {
        target.webkitRequestFullscreen();
      } else if (target.webkitRequestFullScreen) {
        target.webkitRequestFullScreen();
      } else if (target.msRequestFullscreen) {
        target.msRequestFullscreen();
      } else {
        throw new Error('unsupported');
      }
      setFullscreenUI(true, false);
    } catch (err) {
      // iOS Safari (iPhone) has no element fullscreen: use a fixed overlay.
      enterPseudoFullscreen();
    }
  }

  function enterPseudoFullscreen() {
    state.pseudoFullscreen = true;
    document.body.classList.add('pseudo-fs');
    el.stage.classList.add('pseudo-fs-stage');
    setFullscreenUI(true, true);
  }

  function exitPseudoFullscreen() {
    state.pseudoFullscreen = false;
    document.body.classList.remove('pseudo-fs');
    el.stage.classList.remove('pseudo-fs-stage');
    setFullscreenUI(false, false);
  }

  async function exitFullscreen() {
    if (NATIVE) {
      notifyNative('fullscreen', false);
      setFullscreenUI(false, false);
      el.stage.classList.remove('native-fs');
      return;
    }
    if (state.pseudoFullscreen) {
      exitPseudoFullscreen();
      return;
    }
    try {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      else if (document.webkitCancelFullScreen) document.webkitCancelFullScreen();
      else if (document.msExitFullscreen) document.msExitFullscreen();
    } catch {
      /* ignore — the change handler below resets the UI */
    }
    setFullscreenUI(false, false);
  }

  function setFullscreenUI(on, pseudo) {
    state.fullscreen = on;
    el.fsBar.hidden = !on;
    el.fsBtn.textContent = on ? '⛶ Exit fullscreen' : '⛶ Fullscreen';
    el.fsBtn.setAttribute('aria-pressed', String(on));
    document.body.classList.toggle('is-fullscreen', on);
    if (pseudo) document.body.classList.add('fs-pseudo');
    else document.body.classList.remove('fs-pseudo');
    if (on) {
      flashFsBar();
      logLine(pseudo ? 'fullscreen: overlay mode (browser API unavailable)' : 'fullscreen: entered');
    } else {
      logLine('fullscreen: exited');
    }
  }

  function flashFsBar() {
    document.body.classList.remove('fs-clean');
    clearTimeout(flashFsBar._t);
    flashFsBar._t = setTimeout(() => {
      if (state.fullscreen) document.body.classList.add('fs-clean');
    }, 2600);
  }

  el.fsBtn.addEventListener('click', () => (state.fullscreen ? exitFullscreen() : enterFullscreen()));
  el.fsExit.addEventListener('click', () => exitFullscreen());
  el.stage.addEventListener('dblclick', () => (state.fullscreen ? exitFullscreen() : enterFullscreen()));

  // Keep the UI in sync when the user leaves fullscreen with Esc / browser UI.
  ['fullscreenchange', 'webkitfullscreenchange', 'msfullscreenchange'].forEach((evt) =>
    document.addEventListener(evt, () => {
      const on = Boolean(fsEl());
      if (on) setFullscreenUI(true, false);
      else if (!state.pseudoFullscreen) setFullscreenUI(false, false);
    })
  );

  // Try to lock orientation with the requested device rotation (best effort;
  // iOS and some browsers refuse, which is fine — we still rotate the device).
  async function tryLockOrientation(rotation) {
    if (NATIVE) {
      notifyNative('rotate', rotation === 90 || rotation === 270);
      return;
    }
    try {
      if (!screen.orientation || !screen.orientation.lock) return;
      if (state.fullscreen) {
        const landscape = rotation === 90 || rotation === 270;
        await screen.orientation.lock(landscape ? 'landscape' : 'portrait');
      } else if (screen.orientation.unlock) {
        screen.orientation.unlock();
      }
    } catch { /* not supported / requires fullscreen; ignore */ }
  }

  const originalRotate = rotateDevice;
  rotateDevice = function () {
    const current = state.vm?.rotation || 0;
    const next = current === 90 || current === 270 ? 0 : 90;
    originalRotate();
    tryLockOrientation(next);
  };

  /* ------------------------------------------------------------------ */
  /* Touch input                                                         */
  /* ------------------------------------------------------------------ */
  let drag = null;

  function devicePoint(ev) {
    const rect = el.touchLayer.getBoundingClientRect();
    const vw = state.deviceW || (state.vm?.width ?? 1080);
    const vh = state.deviceH || (state.vm?.height ?? 2400);
    const x = ((ev.clientX - rect.left) / rect.width) * vw;
    const y = ((ev.clientY - rect.top) / rect.height) * vh;
    return { x: Math.max(0, Math.min(vw, x)), y: Math.max(0, Math.min(vh, y)) };
  }

  el.touchLayer.addEventListener('pointerdown', (ev) => {
    if (!el.touchToggle.checked) return;
    if (!state.vm || state.vm.status !== 'running') return;
    el.touchLayer.setPointerCapture(ev.pointerId);
    drag = { ...devicePoint(ev), startAt: Date.now(), moved: false, pointerId: ev.pointerId };
  });

  el.touchLayer.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const p = devicePoint(ev);
    if (Math.hypot(p.x - drag.x, p.y - drag.y) > 12) drag.moved = true;
  });

  el.touchLayer.addEventListener('pointerup', (ev) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const p = devicePoint(ev);
    const d = drag;
    drag = null;
    if (!d.moved) {
      send({ type: 'tap', x: Math.round(p.x), y: Math.round(p.y) });
    } else {
      send({ type: 'swipe', x1: Math.round(d.x), y1: Math.round(d.y), x2: Math.round(p.x), y2: Math.round(p.y), ms: Math.min(Math.max(Date.now() - d.startAt, 80), 1200) });
    }
  });

  el.touchLayer.addEventListener('pointercancel', () => (drag = null));
  el.touchLayer.addEventListener('contextmenu', (e) => e.preventDefault());

  /* ------------------------------------------------------------------ */
  /* Keyboard shortcuts                                                  */
  /* ------------------------------------------------------------------ */
  document.addEventListener('keydown', (e) => {
    if (el.appView.hidden) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag)) return;

    switch (e.key) {
      case 'Escape':
        if (state.fullscreen) {
          e.preventDefault();
          exitFullscreen();
        } else {
          send({ type: 'key', key: 'BACK' });
        }
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        state.fullscreen ? exitFullscreen() : enterFullscreen();
        break;
      case 'r':
      case 'R':
        e.preventDefault();
        rotateDevice();
        break;
      case 'h':
      case 'H':
        send({ type: 'key', key: 'HOME' });
        break;
      default:
        break;
    }
  });

  /* ------------------------------------------------------------------ */
  /* APK install                                                         */
  /* ------------------------------------------------------------------ */
  el.apkUpload.addEventListener('click', async () => {
    const file = el.apkFile.files && el.apkFile.files[0];
    if (!file) {
      toast('Choose an .apk file first');
      return;
    }
    if (!/^application\/(vnd\.android\.package-archive|octet-stream)$/.test(file.type) && !file.name.endsWith('.apk')) {
      toast('That does not look like an APK');
      return;
    }
    const form = new FormData();
    form.append('file', file, file.name);
    el.apkUpload.disabled = true;
    el.apkStatus.textContent = `Uploading ${file.name}…`;
    try {
      const res = await fetch('/api/vm/install', {
        method: 'POST',
        headers: { 'x-csrf-token': state.csrf },
        credentials: 'same-origin',
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
      el.apkStatus.textContent = `Installed ${file.name}`;
      toast('APK installed on the VM');
      logLine(`install ok: ${file.name}`);
    } catch (err) {
      el.apkStatus.textContent = `Failed: ${err.message}`;
      toast(err.message, 4000);
    } finally {
      el.apkUpload.disabled = false;
      el.apkFile.value = '';
    }
  });

  /* Fit toggle: native size vs. fit */
  el.fitToggle.addEventListener('change', () => {
    el.frame.classList.toggle('native-size', !el.fitToggle.checked);
  });

  /* ------------------------------------------------------------------ */
  boot();
})();
