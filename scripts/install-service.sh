#!/usr/bin/env bash
# Installs the systemd unit that keeps the dashboard (and VM) alive 24/7
# across crashes and host reboots.
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_USER="${PHONE_SERVICE_USER:-$(id -un)}"
UNIT=/etc/systemd/system/cloud-phone.service

if [ "$(id -u)" -ne 0 ]; then echo "Run as root: sudo $0"; exit 1; fi
[ -f "$APP_DIR/.env" ] || { echo "Missing $APP_DIR/.env — copy .env.example and fill it in."; exit 1; }

sed -e "s|__APP_DIR__|$APP_DIR|g" -e "s|__USER__|$SERVICE_USER|g" \
  "$APP_DIR/systemd/cloud-phone.service" > "$UNIT"

systemctl daemon-reload
systemctl enable --now cloud-phone.service
systemctl --no-pager status cloud-phone.service | head -20
echo
echo "Installed $UNIT (user: $SERVICE_USER)."
echo "Logs: journalctl -u cloud-phone -f"
