#!/usr/bin/env bash
# Install a packed worker with Bun and run it where Node does not exist.
# Usage: scripts/smoke-code-package-bun.sh <tarball> [bun binary]
set -euo pipefail

tarball="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
bun="$(command -v "${2:-bun}")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/home" "$work/project"
ln -s "$bun" "$work/bin/bun"
for tool in sh bash env uname; do ln -s "$(command -v "$tool")" "$work/bin/$tool"; done

clean() {
  (cd "$work/project" && env -i HOME="$work/home" BUN_INSTALL="$work/home/.bun" \
    PATH="$work/home/.bun/bin:$work/bin" "$@")
}
fail() { echo "smoke-code-package-bun: $1" >&2; exit 1; }

if clean sh -c 'command -v node'; then fail 'Node must be absent for this check'; fi
clean bun add -g "$tarball"

# A project's Bun configuration must never run inside the worker.
echo 'preload = ["./preload.js"]' > "$work/project/bunfig.toml"
echo 'console.log("PROJECT_CODE_RAN")' > "$work/project/preload.js"
for name in lc-code librechat-code; do
  help="$(clean "$name" --help)"
  [[ "$help" == *'Usage: lc-code <command>'* ]] || fail "$name --help did not start"
  [[ "$help" != *PROJECT_CODE_RAN* ]] || fail "$name loaded bunfig.toml from the working directory"
  if clean "$name" unknown-command 2> "$work/error"; then fail "$name accepted an unknown command"; fi
  grep -q 'Unknown command: unknown-command' "$work/error" || fail "$name lost its error output"
done
# Bun on Linux links installed files to its cache, which other projects share.
shared="$(find "$work/home/.bun/install/global/node_modules" -type f -links +1 | head -5)"
[[ -z "$shared" ]] || fail "the started worker still shares files with the package cache: $shared"
echo "ok: lc-code and librechat-code start on Bun $(clean bun --version) without Node"
