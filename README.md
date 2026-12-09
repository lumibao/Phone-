# Cloud Phone — self-hosted 24/7 Android VM

A real Android virtual phone you run on **your own server**: a headless Android
Emulator (KVM-accelerated, official Android SDK image) with an authenticated
browser dashboard, a live screen viewer with tap/swipe/keyboard input,
**fullscreen / exit fullscreen**, **portrait ↔ landscape**, and **Start / Stop /
Restart** controls that survive reboots.

There is **no simulated device and no demo mode**. If the host cannot run a real
emulator, the server refuses to start and tells you why.

| Piece | What it is |
|---|---|
| `server/` | Node.js control plane + dashboard (Express + `ws`), auth, CSRF, rate limits |
| `server/src/drivers/emulator.js` | Real driver: `emulator` process + ADB over loopback |
| `android/` | Optional native Android **client app** (APK) for your phone |
| `scripts/` | Preflight, one-command provisioning, AVD creation, verification |
| `systemd/`, `deploy/` | 24/7 service + Caddy HTTPS reverse proxy |

---

## 1. What server do I need? (read this first)

You need an **always-on x86_64 Ubuntu 22.04/24.04 machine with `/dev/kvm`**.

| Requirement | Minimum | Recommended |
|---|---|---|
| CPU | 2 vCPU x86_64 **with VT-x/AMD-V exposed** | 4 vCPU |
| RAM | 4 GB | 8 GB |
| Disk | 25 GB free (AVD ~10 GB) | 40 GB SSD |
| Network | Public IPv4 + a domain for HTTPS | + backups |
| OS | Ubuntu 22.04 / 24.04 LTS | 24.04 |

**This cannot run on GitHub Actions.** GitHub hosts the code and builds the APK;
it does not give you a persistent VM. The 24/7 device must be a server you keep.

**Most cheap VPS plans will not work.** OpenVZ/LXC containers hide KVM, and many
KVM plans disable nested virtualization. Before paying, ask the provider or run
`node scripts/preflight.js` on the box. Expect roughly **$6–20/month** for a
KVM-capable VPS (or use your own bare-metal box with virtualization enabled in
BIOS). I cannot create or rent a server for you — you have to own the account.

---

## 2. Deploy (5 steps)

```bash
# 1. On the server, as a user with sudo:
git clone https://github.com/lumibao/Phone-.git cloudphone
cd cloudphone

# 2. Check the host really can run it (fails fast with a reason)
node scripts/preflight.js

# 3. Provision everything: JDK, Android SDK, emulator + Android 15 image, AVD,
#    Caddy, systemd service, secrets. Safe to re-run.
sudo PHONE_DOMAIN=phone.example.com ./scripts/bootstrap-server.sh
#    (drops a generated admin password into .env, chmod 600)

# 4. Point your domain's A record at the server IP, then open:
#       https://phone.example.com

# 5. Verify end-to-end (auth, CSRF, start/stop, screenshot)
PHONE_ADMIN_PASSWORD='<from .env>' ./scripts/verify.sh https://phone.example.com
```

Manual path (if you prefer doing each step yourself):

```bash
cp .env.example .env && chmod 600 .env      # fill in password + secret
openssl rand -hex 32                        # PHONE_SESSION_SECRET
./scripts/create-avd.sh 15                  # SDK + AVD
npm ci && npm start                         # dashboard on :8080
sudo PHONE_SERVICE_USER=$USER ./scripts/install-service.sh
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

The emulator boots **cold the first time** and takes 2–5 minutes. The dashboard
shows `Starting…` with the live log; then frames appear.

---

## 3. Using it

* **Start / Stop / Restart** — the VM keeps running when you close the browser.
  `Stop` means stopped: after a host reboot it stays stopped until you press
  Start. Your intent is stored in `data/desired-state.json`.
* **Fullscreen** — press `⛶ Fullscreen`, `F`, or double-click the screen.
  **Exit** with the button, `Esc`, or the browser's own fullscreen exit.
  On iPhone Safari (which has no element fullscreen) an overlay fallback is
  used, so fullscreen still works.
* **Portrait ↔ Landscape** — the `⟳ Rotate` button, the Portrait/Landscape
  toggle, or `R`. This rotates the *Android VM* (`settings put system
  user_rotation`), and the viewer reshapes itself to match. Works both ways.
* **Input** — tap, drag (swipe), and the Back/Home/Recents keys. `H` = Home.
* **Install an app** — use *Install an app* on the dashboard (upload `.apk`,
  the server runs `adb install -r -g` on the VM), or `adb connect`/`adb install`
  from inside the host only.
* **Keyboard** — the on-screen Android keyboard appears for text fields; use
  `input text` from the API/WebSocket for scripted typing.

Keys: `F` fullscreen, `Esc` exit fullscreen / Android Back, `R` rotate,
`H` Home, double-click the screen to go fullscreen.

---

## 4. The Android app (APK)

`android/` is a small native client for **your** dashboard:

* real immersive **fullscreen / exit fullscreen** (hides status + nav bars),
* real **landscape / portrait** via Activity orientation lock,
* the dashboard's JPEG stream rendered in a WebView,
* APK downloads → `DownloadManager` → system installer.

A locally built APK is not committed (no toolchain in CI sandbox), and I have no
Android SDK in this environment, so **I have not compiled the APK here**. The
GitHub Actions workflow does it for you:

1. push this repo to GitHub, open **Actions → CI → Android APK**,
2. download the `cloud-phone-apk` artifact, or build locally:

```bash
cd android
./gradlew assembleDebug -PcloudPhoneUrl=https://phone.example.com
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The APK is a **remote control for your server-side VM**. It does not contain a
VM, and it cannot turn a phone into a VM.

---

## 5. Security model

* One admin password from `.env` (`PHONE_ADMIN_PASSWORD`); no default is shipped.
  It is compared against a scrypt hash, never stored in plaintext at runtime.
* Sessions are `HttpOnly`, `SameSite=Lax`, `Secure`-when-HTTPS signed cookies.
* **Every** control action needs a per-session CSRF token (`x-csrf-token`).
* Login rate-limits per IP; WebSocket control messages are token-bucketed.
* ADB/emulator ports bind to **loopback only** — never exposed publicly.
* HTTPS/WSS through Caddy (`deploy/Caddyfile`), strict CSP, no inline scripts.
* Uploads are size-capped, magic-byte checked, and written outside the web root.
* TLS certificate errors in the app are **never** bypassed.

The screen can contain private information. You are responsible for the host,
its SSH access, backups (`data/` + `~/.android/avd/`), and the accounts you sign
into on the VM.

---

## 6. Tests — what actually ran

```bash
npm test          # unit + API + WebSocket + fail-fast  (56 tests)
npm run test:kvm  # opt-in, needs /dev/kvm + SDK: real boot, screenshot,
                  # rotation, input, persistence across restart
```

| Suite | Covers | Result here |
|---|---|---|
| `config.test.js` | required secrets, weak password, mode, origin | ✅ pass |
| `api.test.js` | auth walls, CSRF, validation, lifecycle, persistence, APK upload | ✅ pass |
| `ws.test.js` | WS auth, origin check, frames, control messages, rate limits | ✅ pass |
| `failfast.test.js` | no KVM → exit non-zero, `PHONE_MODE=demo` refused | ✅ pass |
| `emulator.driver.test.js` | adb args, sanitisation, rotation mapping, boot/timeout parsing | ✅ pass |
| `emulator.integration.test.js` | real emulator boot + persistence | ⏭ **skipped**: this sandbox has no `/dev/kvm` |

The integration suite **skips** rather than pretending to pass. On a KVM host
with the SDK installed, `npm run test:kvm` runs it for real.

---

## 7. Troubleshooting

**"refusing to start: /dev/kvm is missing"** → the host has no hardware
virtualization. Use a KVM plan or bare metal; enable VT-x/AMD-V in BIOS;
`sudo modprobe kvm_intel` (or `kvm_amd`); `sudo usermod -aG kvm $USER`.

**`PHONE_MODE=demo` is rejected** → by design. There is no simulated device.

**Emulator exits immediately** → check `journalctl -u cloud-phone -f`; usually
a missing system image (`sdkmanager "system-images;android-15;google_apis;x86_64"`),
a RAM shortage, or an AVD created for another image.

**Boot never completes** → raise `PHONE_BOOT_TIMEOUT_MS` (default 300000). First
cold boot is slow; later boots reuse the snapshot-enabled userdata.

**Black screen but status "running"** → install `ffmpeg` (the driver transcodes
screencap PNG→JPEG); without it frames fall back to PNG.

**Apps misbehave in the VM** → some apps detect emulators or require Google Play
services/ARM. A `google_apis` image is used by default; `google_apis_playstore`
images exist but are licensed for Play-certified devices — read Google's terms.
Respect each app's ToS.

**Backups** → stop the VM, then archive `data/` and
`/var/lib/cloudphone/avd/`; restore both to recover the exact device state.

---

## 8. Layout

```
server/src/server.js          HTTP + WSS bootstrap, readiness gate, supervisor
server/src/app.js             routes, CSP, multipart APK upload, validation
server/src/control.js         start/stop/restart, desired-state, auto-recovery
server/src/drivers/emulator.js  real emulator + ADB driver
server/public/                dashboard (fullscreen, rotate, input, install)
android/                      native client APK (Gradle, Kotlin)
scripts/                      preflight, bootstrap, create-avd, verify
systemd/, deploy/             udev-free 24/7 service + Caddy
```

Licence: MIT (see `LICENSE`).
