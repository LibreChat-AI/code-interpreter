#!/usr/bin/env bash
# Set up, connect, change, and remove an installed worker with this account's real login
# service. Everything it makes has its own profile, so an existing setup is not touched.
# Usage: scripts/smoke-code-setup.sh <lc-code> <port file> <registration file>
set -euo pipefail

lc="$1"
port="$(cat "$2")"
registered="$3"
settings="$HOME/.config/lc-smoke-$$"
profile="$settings/profile.json"
folder="$(mktemp -d)"
mkdir -p -m 700 "$settings"

fail() {
  echo "smoke-code-setup: $1" >&2
  "$lc" status --profile "$profile" >&2 || true
  if command -v journalctl > /dev/null; then journalctl --user -n 40 --no-pager >&2 || true; fi
  tail -n 40 "$HOME"/Library/Logs/librechat-code-*.log >&2 2> /dev/null || true
  "$lc" uninstall --yes --profile "$profile" > /dev/null 2>&1 || true
  exit 1
}
# The service registers again after each change, so wait for the state rather than a time.
registers() {
  for _ in $(seq 1 60); do
    if grep -q "$1" "$registered" 2> /dev/null; then return 0; fi
    sleep 1
  done
  fail "never registered with $1"
}

printf 'one-time-code-0123456789' | "$lc" setup --no-telemetry --non-interactive --code-stdin --service --access run \
  --url "http://127.0.0.1:$port/v1" --worker-id "smoke-$$" --worker-dir "$folder" \
  --profile "$profile" --identity "$settings/key.json" | tee "$settings/setup.log" || fail 'setup failed'
grep -q '^Connected\.' "$settings/setup.log" || fail 'setup did not report a connection'
registers '"sandboxProfile":"anthropic-srt"'
[[ "$("$lc" status --profile "$profile")" == 'Status:   Connected since'* ]] || fail 'status is not connected'

"$lc" access full --yes --profile "$profile" || fail 'access failed'
registers '"sandboxProfile":"anthropic-srt:full"'
"$lc" access read --profile "$profile" || fail 'access failed'
for _ in $(seq 1 60); do
  if ! grep -q execute_command "$registered"; then break; fi
  sleep 1
done
if grep -q execute_command "$registered"; then fail 'commands stayed on after access read'; fi

"$lc" uninstall --yes --profile "$profile" || fail 'uninstall failed'
left="$(find "$settings" -type f ! -name setup.log; grep -rls "$profile" "$HOME/.config/systemd" "$HOME/Library/LaunchAgents" 2> /dev/null || true)"
[[ -z "$left" ]] || fail "uninstall left: $left"
if pgrep -f -- "run --profile $profile" > /dev/null; then fail 'a worker is still running'; fi
rm -r "$settings" "$folder"
echo 'ok: set up, connected, changed access twice, and removed'
