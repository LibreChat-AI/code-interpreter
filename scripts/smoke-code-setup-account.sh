#!/usr/bin/env bash
# Give a new account nothing but the package and one runtime, and set the worker up there.
# It follows the fixes setup itself prints, so a wrong instruction fails this check.
# For a disposable Ubuntu machine: it creates an account and installs system packages.
# Usage: scripts/smoke-code-setup-account.sh <tarball> <bun | node>
set -euo pipefail

scripts="$(cd "$(dirname "$0")" && pwd)"
account=lcsmoke
home="/home/$account"
runtime="$(command -v "$2")"
fail() { echo "smoke-code-setup-account: $1" >&2; exit 1; }

sudo useradd --create-home --shell /bin/bash "$account"
sudo loginctl enable-linger "$account"
shared="$(mktemp -d)"
cp "$1" "$shared/package.tgz"
cp "$scripts/smoke-code-setup.sh" "$shared/"
install -m 0755 "$(readlink -f "$runtime")" "$shared/$2"
chmod 755 "$shared"

as_account() {
  sudo -u "$account" env -i HOME="$home" USER="$account" LANG=C.UTF-8 \
    XDG_RUNTIME_DIR="/run/user/$(id -u "$account")" \
    PATH="$home/runtime:$home/.bun/bin:$home/.local/bin:/usr/bin:/bin" "$@"
}
as_account mkdir -p "$home/runtime"
as_account cp "$shared/$2" "$home/runtime/$2"
if [[ "$2" == bun ]]; then
  as_account bun add -g "$shared/package.tgz"
  lc="$home/.bun/bin/lc-code"
else
  # npm is itself a Node program; the account gets the result of its global install.
  sudo env PATH="$PATH" npm install --global --prefix "$home/.local" "$shared/package.tgz"
  sudo chown -R "$account:" "$home/.local"
  lc="$home/.local/bin/lc-code"
fi
for other in node bun; do
  if [[ "$other" != "$2" ]] && as_account sh -c "command -v $other"; then fail "$other must be absent here"; fi
done

# An Ubuntu login leaves folders like this one writable by the account's own group.
as_account mkdir -p "$home/.local"
as_account chmod 775 "$home/.local"

# Before the tools are there, setup must stop without pairing and say what to run.
setup() {
  printf 'one-time-code-0123456789' | as_account "$lc" setup --no-telemetry --non-interactive --code-stdin --access run \
    --url http://127.0.0.1:9/v1 --worker-id absent --default-workspace 2>&1 || true
}
for attempt in 1 2 3 4; do
  output="$(setup)"
  fix="$(grep -E '^  (sudo|printf|chmod) ' <<< "$output" || true)"
  [[ -n "$fix" ]] || break
  echo "setup asked for: $fix"
  [[ "$attempt" != 4 ]] || fail 'the printed fixes did not help'
  if [[ "$fix" == *chmod* ]]; then as_account bash -c "$fix"; continue; fi
  bash -c "${fix/apt-get install -y/apt-get install -y -qq}"
done
grep -q 'ok       sandbox test' <<< "$output" || fail "the tool check never passed: $output"

node "$scripts/mock-code-api.mjs" "$shared/port" "$shared/registered" &
trap 'kill %1 2> /dev/null || true' EXIT
for _ in $(seq 1 20); do [[ -s "$shared/port" ]] && break; sleep 0.5; done
touch "$shared/registered"
chmod 644 "$shared/port" "$shared/registered"
cd "$home" 2> /dev/null || cd /
as_account bash "$shared/smoke-code-setup.sh" "$lc" "$shared/port" "$shared/registered"
