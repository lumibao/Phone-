# Architecture

```
        Browser (desktop / phone)            Native Android app (optional)
                 │  HTTPS + WSS                     │ WebView + JS bridge
                 ▼                                  ▼
        ┌──────────────────────────────────────────────────┐
        │ Caddy  (TLS, HTTP/2, WebSocket upgrade, HSTS)    │
        └───────────────────────┬──────────────────────────┘
                                ▼ 127.0.0.1:8080
        ┌──────────────────────────────────────────────────┐
        │ Node control plane                               │
        │  • auth (scrypt hash + signed HttpOnly cookie)    │
        │  • CSRF token per session, rate limits            │
        │  • POST /api/vm/{start,stop,restart}              │
        │  • POST /api/vm/input/{tap,swipe,rotate}          │
        │  • POST /api/vm/install (APK → adb install)       │
        │  • WS /ws  → frames out, validated input in       │
        │  • desired-state.json, auto-recovery w/ backoff   │
        └───────────────────────┬──────────────────────────┘
                                ▼ loopback ADB only
        ┌──────────────────────────────────────────────────┐
        │ Android Emulator (KVM, headless)                 │
        │  AVD userdata on /var/lib/cloudphone/avd         │
        └──────────────────────────────────────────────────┘
```

## Why this shape

* **Node owns the device, ADB stays private.** The emulator and `adb` are bound
  to loopback. Only Node speaks to them, and only authenticated, CSRF-checked,
  validated requests reach it. Never expose port 5555.
* **Frames are pull-based server-side, push-based client-side.** The driver runs
  `adb exec-out screencap -p` at `PHONE_STREAM_FPS`, transcodes to JPEG with
  `ffmpeg`, and broadcasts base64 frames to WS clients. Throttling lives on the
  server, so ten viewers do not spawn ten screencaps.
* **Desired state, not process state.** `Start`/`Stop` persist the owner's
  intent. systemd `Restart=always` keeps the *dashboard* alive; the *device* is
  only running if the owner wanted it running. That is what makes "stopped stays
  stopped across reboots" true.
* **The demo driver does not exist.** The readiness gate checks `/dev/kvm`, `adb`
  and `emulator` at boot and exits non-zero with remediation steps otherwise.
  Tests that need a device use a stub under `server/test/doubles/`, which is not
  reachable from configuration.
* **Fullscreen and rotation are first class.** The web client uses the
  Fullscreen API with an overlay fallback (iOS) and a native bridge (APK). The
  rotate control calls the VM's own rotation, so the *device* changes
  orientation, not just the page.
