#!/usr/bin/env bash
# Runtime archives are checked against docker/runtime-checksums.txt before they
# are unpacked. Without arguments this runs offline. With --fetch it downloads
# every archive in the list and checks it, which proves each listed SHA-256.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIST="$ROOT/docker/runtime-checksums.txt"
TMP_DIR="$(mktemp -d)"
trap 'rm -r "$TMP_DIR"' EXIT

entries() {
    grep -Ev '^[[:space:]]*(#|$)' "$LIST"
}

if [ "${1:-}" = "--fetch" ]; then
    while read -r expected name url; do
        curl -fsSL --retry 3 "$url" -o "$TMP_DIR/archive"
        echo "${expected}  $TMP_DIR/archive" | sha256sum -c - >/dev/null \
            || { echo "FAIL: $name from $url does not have the listed SHA-256"; exit 1; }
        echo "ok: $name"
        rm "$TMP_DIR/archive"
    done < <(entries)
    exit 0
fi

fail() {
    echo "FAIL: $1"
    exit 1
}

# Every line is a SHA-256, a name and an https address that ends in the fetched file.
while read -r expected name url rest; do
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || fail "not a SHA-256: $expected"
    [[ "$url" == https://* ]] || fail "not an https address: $url"
    [ -z "${rest:-}" ] || fail "more than three columns for $name"
done < <(entries)

# The default version of every runtime has a line for both CPU types, under the
# names the two scripts ask for.
default_version() {
    sed -nE "s/^$1=\"\\$\\{$1:-([^}]+)\\}\"/\\1/p" "$ROOT/$2" | head -n 1
}
for script in docker/package-init.sh build-packages.sh; do
    python_version="$(default_version PYTHON_VERSION "$script")"
    node_version="$(default_version NODE_VERSION "$script")"
    bun_version="$(default_version BUN_VERSION "$script")"
    [ -n "$python_version" ] && [ -n "$node_version" ] && [ -n "$bun_version" ] \
        || fail "could not read the default versions from $script"
    for name in \
        "Python-${python_version}.tar.xz" \
        "node-v${node_version}-linux-x64.tar.xz" "node-v${node_version}-linux-arm64.tar.xz" \
        "bun-v${bun_version}-linux-x64.zip" "bun-v${bun_version}-linux-aarch64.zip"; do
        entries | awk -v name="$name" '$2 == name { found = 1 } END { exit !found }' \
            || fail "$script installs $name by default, and the list has no line for it"
    done
done

# The check itself, taken from the installer.
sed -n '/^verify_download() {$/,/^}$/p' "$ROOT/docker/package-init.sh" > "$TMP_DIR/verify.sh"
grep -q 'sha256sum -c' "$TMP_DIR/verify.sh" || fail "verify_download not found in docker/package-init.sh"
# shellcheck disable=SC1091
. "$TMP_DIR/verify.sh"

printf 'runtime archive\n' > "$TMP_DIR/good.tar.xz"
printf 'something else\n' > "$TMP_DIR/other.tar.xz"
good="$(sha256sum "$TMP_DIR/good.tar.xz" | cut -d' ' -f1)"
RUNTIME_CHECKSUMS="$TMP_DIR/list.txt"
printf '# comment\n%s  good.tar.xz  https://example.test/good.tar.xz\n' "$good" > "$RUNTIME_CHECKSUMS"

REQUIRE_RUNTIME_CHECKSUMS=false
verify_download good.tar.xz "$TMP_DIR/good.tar.xz" | grep -q '^Checked the SHA-256 of good.tar.xz$' \
    || fail "a listed archive with the listed content is accepted"
if out="$(verify_download good.tar.xz "$TMP_DIR/other.tar.xz")"; then
    fail "an archive with other content than listed is refused"
fi
grep -q '^ERROR: good.tar.xz does not have the SHA-256' <<<"$out" || fail "the refusal names the archive"

verify_download unknown.tar.xz "$TMP_DIR/other.tar.xz" | grep -q '^WARNING: No SHA-256 is known for unknown.tar.xz' \
    || fail "an archive that is not listed is unpacked with a warning"
REQUIRE_RUNTIME_CHECKSUMS=true
if verify_download unknown.tar.xz "$TMP_DIR/other.tar.xz" >/dev/null; then
    fail "REQUIRE_RUNTIME_CHECKSUMS=true refuses an archive that is not listed"
fi

# A SHA-256 given by the operator is used for a version the list does not hold,
# and takes the place of the listed one.
other="$(sha256sum "$TMP_DIR/other.tar.xz" | cut -d' ' -f1)"
verify_download unknown.tar.xz "$TMP_DIR/other.tar.xz" "$other" >/dev/null \
    || fail "an operator's SHA-256 is accepted for an archive that is not listed"
if verify_download unknown.tar.xz "$TMP_DIR/good.tar.xz" "$other" >/dev/null; then
    fail "an operator's SHA-256 that does not match is refused"
fi

# Both scripts check each of their three downloads before unpacking it.
[ "$(grep -c 'verify_download "' "$ROOT/docker/package-init.sh")" -eq 3 ] \
    || fail "docker/package-init.sh checks its three downloads"
[ "$(grep -c '\$(checksum_step "' "$ROOT/build-packages.sh")" -eq 3 ] \
    || fail "build-packages.sh checks its three downloads"
for dockerfile in api/Dockerfile docker/Dockerfile.package-init docker/Dockerfile.worker-sandbox; do
    grep -q '^COPY docker/runtime-checksums.txt /runtime-checksums.txt' "$ROOT/$dockerfile" \
        || fail "$dockerfile copies the list next to the installer"
done

echo "runtime checksums: ok"
