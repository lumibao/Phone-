#!/usr/bin/env bash
# Creates (or re-uses) the persistent AVD used by the cloud phone.
# Usage: ./scripts/create-avd.sh [android-version]
set -euo pipefail

ANDROID_VERSION="${1:-${PHONE_ANDROID_VERSION:-15}}"
AVD_NAME="${PHONE_AVD_NAME:-cloudphone}"
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-/opt/android-sdk}}"
IMAGE="system-images;android-${ANDROID_VERSION};google_apis;x86_64"

echo "==> SDK: $SDK"
echo "==> AVD: $AVD_NAME (Android $ANDROID_VERSION, $IMAGE)"

command -v java >/dev/null || { echo "java is required (openjdk-17-jre-headless)"; exit 1; }
[ -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ] || {
  echo "sdkmanager not found. Install Android command-line tools into $SDK first (see README)."; exit 1;
}

export ANDROID_SDK_ROOT="$SDK"
export ANDROID_HOME="$SDK"
export PATH="$SDK/cmdline-tools/latest/bin:$SDK/platform-tools:$SDK/emulator:$PATH"

echo "==> Accepting licenses for the components we install"
yes | sdkmanager --licenses >/dev/null || true

echo "==> Installing platform-tools, emulator, system image"
sdkmanager "platform-tools" "emulator" "$IMAGE"

if avdmanager list avd -c | grep -qx "$AVD_NAME"; then
  echo "==> AVD $AVD_NAME already exists — keeping its data"
else
  echo "==> Creating AVD $AVD_NAME"
  echo "no" | avdmanager create avd -n "$AVD_NAME" -k "$IMAGE" --device "pixel_6" --force
fi

AVD_HOME_DEFAULT="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
echo "==> AVD files: ${AVD_HOME_DEFAULT}/${AVD_NAME}.avd"

# Put the writable userdata on the persistent data volume and make the hardware
# profile sane for a 24/7 headless device.
CFG="${AVD_HOME_DEFAULT}/${AVD_NAME}.avd/config.ini"
DATA_DIR="${PHONE_DATA_DIR:-./data}"
mkdir -p "$DATA_DIR/avd"

if ! grep -q '^hw.ramSize=' "$CFG" 2>/dev/null; then echo "hw.ramSize=3072" >> "$CFG"; fi
if ! grep -q '^hw.gpu.mode=' "$CFG" 2>/dev/null; then echo "hw.gpu.mode=swiftshader_indirect" >> "$CFG"; fi
if ! grep -q '^disk.dataPartition.size=' "$CFG" 2>/dev/null; then echo "disk.dataPartition.size=6G" >> "$CFG"; fi
if ! grep -q '^hw.keyboard=' "$CFG" 2>/dev/null; then echo "hw.keyboard=yes" >> "$CFG"; fi

# Symlink userdata onto the persistent volume so the VM keeps its state.
LINK="$DATA_DIR/avd/${AVD_NAME}.avd"
if [ ! -e "$LINK" ]; then
  ln -s "${AVD_HOME_DEFAULT}/${AVD_NAME}.avd" "$LINK"
fi

echo "==> Done. Start the dashboard, then press Start."
