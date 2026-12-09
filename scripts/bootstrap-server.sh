#!/usr/bin/env bash
# Provision an Ubuntu 22.04/24.04 x86_64 host to run the Cloud Phone 24/7.
#
#   sudo ./scripts/bootstrap-server.sh
#
# It installs the JDK, Android SDK, emulator + system image, creates the AVD,
# installs Caddy, and enables the systemd service. It refuses to continue if
# /dev/kvm is not available — it will not install a slow software emulator.
#
# Re-running is safe: each step checks before acting.

set -euo pipefail

ANDROID_VERSION="${PHONE_ANDROID_VERSION:-15}"
AVD_NAME="${PHONE_AVD_NAME:-cloudphone}"
SDK="${ANDROID_SDK_ROOT:-/opt/android-sdk}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_USER="${PHONE_SERVICE_USER:-${SUDO_USER:-root}}"

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[x] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run with sudo."

# ---------------------------------------------------------------------------
# 0. Hard requirements
# ---------------------------------------------------------------------------
log "Checking host"
[ "$(uname -m)" = "x86_64" ] || die "x86_64 is required (found $(uname -m)). ARM needs a different system image and is much slower."
[ -r /dev/kvm ] || die "/dev/kvm is missing. This host cannot run a hardware-accelerated Android emulator.
    Use a KVM-enabled VPS plan or bare metal with VT-x/AMD-V enabled in BIOS.
    (See README → 'Server requirements'.) No software-emulation fallback is provided."
[ "$(free -g | awk '/^Mem:/{print $2}')" -ge 3 ] || warn "Less than 4 GB RAM: the emulator will be very tight."
df -h / | awk 'NR==2{exit !($4+0>20000000)}' || warn "Under 20 GB free disk; the AVD alone wants ~10 GB."

# ---------------------------------------------------------------------------
# 1. Packages
# ---------------------------------------------------------------------------
log "Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends \
  curl ca-certificates unzip git openssl \
  openjdk-17-jre-headless \
  ffmpeg \
  caddy \
  cpu-checker \
  libpulse0 libx11-6 libxcb1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxtst6 \
  libglu1-mesa libnss3 libasound2t64 2>/dev/null || \
apt-get install -y --no-install-recommends \
  curl ca-certificates unzip git openssl openjdk-17-jre-headless ffmpeg caddy cpu-checker \
  libpulse0 libx11-6 libxcb1 libxdamage1 libxext6 libxfixes3 libxrandr2 libxtst6 \
  libglu1-mesa libnss3 libasound2

kvm-ok >/dev/null 2>&1 || warn "kvm-ok reports a problem; continuing because /dev/kvm is accessible."

# ---------------------------------------------------------------------------
# 2. Node.js 20 (if missing or too old)
# ---------------------------------------------------------------------------
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  log "Installing Node.js 20"
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

# ---------------------------------------------------------------------------
# 3. Android SDK (cmdline-tools, platform-tools, emulator, system image)
# ---------------------------------------------------------------------------
log "Installing Android SDK into $SDK"
mkdir -p "$SDK/cmdline-tools"
if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/tools.zip" https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip \
    || die "Could not download Android command-line tools (outbound HTTPS to dl.google.com is required)."
  unzip -q "$tmp/tools.zip" -d "$tmp"
  rm -rf "$SDK/cmdline-tools/latest"
  mv "$tmp/cmdline-tools" "$SDK/cmdline-tools/latest"
  rm -rf "$tmp"
fi

export ANDROID_SDK_ROOT="$SDK"
export ANDROID_HOME="$SDK"
export PATH="$SDK/cmdline-tools/latest/bin:$SDK/platform-tools:$SDK/emulator:$PATH"

log "Accepting SDK licences and installing components (Android $ANDROID_VERSION)"
yes | sdkmanager --licenses >/dev/null
sdkmanager --install "platform-tools" "emulator" \
  "system-images;android-${ANDROID_VERSION};google_apis;x86_64" >/dev/null

# ---------------------------------------------------------------------------
# 4. AVD on persistent storage
# ---------------------------------------------------------------------------
log "Creating AVD $AVD_NAME"
export ANDROID_AVD_HOME="/var/lib/cloudphone/avd"
mkdir -p "$ANDROID_AVD_HOME"
chown -R "$SERVICE_USER":"$SERVICE_USER" "$ANDROID_AVD_HOME"

if ! su - "$SERVICE_USER" -c "ANDROID_AVD_HOME=$ANDROID_AVD_HOME ANDROID_SDK_ROOT=$SDK $SDK/cmdline-tools/latest/bin/avdmanager list avd -c" | grep -qx "$AVD_NAME"; then
  echo "no" | su - "$SERVICE_USER" -c \
    "ANDROID_AVD_HOME=$ANDROID_AVD_HOME ANDROID_SDK_ROOT=$SDK $SDK/cmdline-tools/latest/bin/avdmanager create avd -n $AVD_NAME -k 'system-images;android-${ANDROID_VERSION};google_apis;x86_64' --device pixel_6 --force"
fi

CFG="$ANDROID_AVD_HOME/$AVD_NAME.avd/config.ini"
[ -f "$CFG" ] || die "AVD config not found at $CFG"
grep -q '^hw.ramSize=' "$CFG"              || echo "hw.ramSize=3072" >> "$CFG"
grep -q '^hw.gpu.mode=' "$CFG"             || echo "hw.gpu.mode=swiftshader_indirect" >> "$CFG"
grep -q '^disk.dataPartition.size=' "$CFG" || echo "disk.dataPartition.size=8G" >> "$CFG"
grep -q '^hw.keyboard=' "$CFG"             || echo "hw.keyboard=yes" >> "$CFG"
chown -R "$SERVICE_USER":"$SERVICE_USER" "$ANDROID_AVD_HOME"

# ---------------------------------------------------------------------------
# 5. Application
# ---------------------------------------------------------------------------
log "Installing the dashboard into $APP_DIR"
cd "$APP_DIR"
if [ ! -f .env ]; then
  cp .env.example .env
  PASSWORD="$(openssl rand -base64 24 | tr -d '/+=' | head -c 24)"
  SECRET="$(openssl rand -hex 32)"
  sed -i "s|^PHONE_ADMIN_PASSWORD=.*|PHONE_ADMIN_PASSWORD=${PASSWORD}|" .env
  sed -i "s|^PHONE_SESSION_SECRET=.*|PHONE_SESSION_SECRET=${SECRET}|" .env
  sed -i "s|^ANDROID_SDK_ROOT=.*|ANDROID_SDK_ROOT=${SDK}|" .env
  sed -i "s|^PHONE_ADB=.*|PHONE_ADB=${SDK}/platform-tools/adb|" .env
  sed -i "s|^PHONE_EMULATOR=.*|PHONE_EMULATOR=${SDK}/emulator/emulator|" .env
  chmod 600 .env
  GENERATED_PASSWORD="$PASSWORD"
fi
npm ci --omit=dev
mkdir -p data
chown -R "$SERVICE_USER":"$SERVICE_USER" data

# ---------------------------------------------------------------------------
# 6. Service + proxy
# ---------------------------------------------------------------------------
log "Enabling systemd services"
usermod -aG kvm "$SERVICE_USER" || true
PHONE_SERVICE_USER="$SERVICE_USER" ./scripts/install-service.sh

if [ ! -f /etc/caddy/Caddyfile ] || ! grep -q cloud-phone /etc/caddy/Caddyfile; then
  if [ -n "${PHONE_DOMAIN:-}" ]; then
    sed "s|phone.example.com|${PHONE_DOMAIN}|" deploy/Caddyfile > /etc/caddy/Caddyfile
    log "Caddy configured for ${PHONE_DOMAIN}"
  else
    warn "No PHONE_DOMAIN set — Caddy left at its default config."
    warn "Re-run as: sudo PHONE_DOMAIN=phone.example.com ./scripts/bootstrap-server.sh"
  fi
fi
systemctl reload caddy 2>/dev/null || systemctl restart caddy || warn "Caddy not started."

# ---------------------------------------------------------------------------
# 7. Summary
# ---------------------------------------------------------------------------
log "Done"
cat <<EOF

  Dashboard (local):  http://127.0.0.1:8080
  Public (via Caddy): https://${PHONE_DOMAIN:-phone.example.com}

  Admin password:     ${GENERATED_PASSWORD:-${PASSWORD:-see $APP_DIR/.env}}
  Stored in:          $APP_DIR/.env  (chmod 600 — never commit this file)

  AVD data (persistent): $ANDROID_AVD_HOME/$AVD_NAME.avd

  Verify:   cd $APP_DIR && PHONE_ADMIN_PASSWORD=... ./scripts/verify.sh
  Logs:     journalctl -u cloud-phone -f
  Stop VM:  sign in → Stop  (the VM stays down across reboots until you press Start)

EOF
