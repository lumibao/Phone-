#!/usr/bin/env bash
# End-to-end smoke verification against a running dashboard.
# Usage: PHONE_ADMIN_PASSWORD=... ./scripts/verify.sh [http://127.0.0.1:8080]
set -uo pipefail
BASE="${1:-http://127.0.0.1:${PHONE_PORT:-8080}}"
PASS="${PHONE_ADMIN_PASSWORD:?set PHONE_ADMIN_PASSWORD}"
JAR="$(mktemp)"
fail=0
say() { printf '  %-52s %s\n' "$1" "$2"; }

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/health")
[ "$code" = 200 ] && say "health endpoint" "PASS" || { say "health endpoint" "FAIL ($code)"; fail=1; }

code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/state")
[ "$code" = 401 ] && say "unauthenticated /api/state blocked" "PASS" || { say "unauthenticated /api/state blocked" "FAIL ($code)"; fail=1; }

code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{"password":"wrong"}' "$BASE/api/login")
[ "$code" = 401 ] && say "wrong password rejected" "PASS" || { say "wrong password rejected" "FAIL ($code)"; fail=1; }

LOGIN=$(curl -s -c "$JAR" -H 'content-type: application/json' -d "{\"password\":\"$PASS\"}" "$BASE/api/login")
CSRF=$(printf '%s' "$LOGIN" | sed -n 's/.*"csrf":"\([^"]*\)".*/\1/p')
[ -n "$CSRF" ] && say "login + CSRF token" "PASS" || { say "login + CSRF token" "FAIL ($LOGIN)"; fail=1; }

code=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" "$BASE/api/state")
[ "$code" = 200 ] && say "authenticated /api/state" "PASS" || { say "authenticated /api/state" "FAIL ($code)"; fail=1; }

code=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -X POST -H 'content-type: application/json' -d '{}' "$BASE/api/vm/start")
[ "$code" = 403 ] && say "control without CSRF blocked" "PASS" || { say "control without CSRF blocked" "FAIL ($code)"; fail=1; }

code=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -X POST -H "x-csrf-token: $CSRF" -H 'content-type: application/json' -d '{"x":-5,"y":1e12}' "$BASE/api/vm/input/tap")
[ "$code" = 400 ] && say "out-of-range tap rejected" "PASS" || { say "out-of-range tap rejected" "FAIL ($code)"; fail=1; }

curl -s -b "$JAR" -X POST -H "x-csrf-token: $CSRF" -H 'content-type: application/json' -d '{}' "$BASE/api/vm/start" >/dev/null
sleep 2
STATE=$(curl -s -b "$JAR" "$BASE/api/state")
echo "$STATE" | grep -q '"status":"running"' && say "VM starts" "PASS" || { say "VM starts" "FAIL ($STATE)"; fail=1; }

code=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" "$BASE/api/screenshot")
[ "$code" = 200 ] && say "screenshot endpoint" "PASS" || { say "screenshot endpoint" "FAIL ($code)"; fail=1; }

curl -s -b "$JAR" -X POST -H "x-csrf-token: $CSRF" -H 'content-type: application/json' -d '{}' "$BASE/api/vm/stop" >/dev/null
sleep 1
STATE=$(curl -s -b "$JAR" "$BASE/api/state")
echo "$STATE" | grep -q '"status":"stopped"' && say "VM stops" "PASS" || { say "VM stops" "FAIL ($STATE)"; fail=1; }

rm -f "$JAR"
echo
if [ "$fail" = 0 ]; then echo "All verification checks passed."; else echo "Some checks FAILED."; fi
exit "$fail"
