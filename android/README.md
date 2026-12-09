# Cloud Phone client APK

A native Android shell for **your own** Cloud Phone dashboard (the one in this
repository). It is the remote control + viewer; it does **not** contain a VM.

## What it does

| Feature | How |
|---|---|
| View the VM | Authenticated WebView → your server's dashboard (JPEG frame stream over WSS) |
| **Fullscreen** | Bridged to real Android immersive mode (hides status + nav bars) |
| **Exit fullscreen** | Back button, Esc, the in-app button, or swipe bars |
| **Landscape / portrait** | Activity orientation lock + the VM's own rotation command |
| Install an app on the VM | Dashboard download links → DownloadManager → system installer |
| Persistence | Server session cookie inside the WebView; server URL saved in prefs |

## Build

Requirements: JDK 17, Android SDK (platform 34, build-tools 34).

```bash
cd android
# put your server in the build, or type it in the app on first run
./gradlew assembleDebug -PcloudPhoneUrl=https://phone.example.com
# → app/build/outputs/apk/debug/app-debug.apk
```

Install on your phone:

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## Notes and limits

* `usesCleartextTraffic=false`: the dashboard must be HTTPS (Caddy handles it).
  Loopback (`localhost`, `127.0.0.1`, `10.0.2.2`) is the only http exception,
  for local testing.
* TLS errors are never bypassed.
* A debug APK is signed with the standard debug key. For distribution, generate
  your own keystore and configure `signingConfigs` — never commit keystores.
* Some Android WebView versions ship without `WebSocket` for `wss://` on very old
  devices; minSdk 24 with an updated WebView covers it.
