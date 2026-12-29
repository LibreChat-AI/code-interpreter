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

# A Node.js or Bun archive that fails its check ends the install as failed:
# nothing is unpacked, and a folder left by an earlier run does not count as
# installed. Each install block runs here with a download of other content.
failed_install() {
    local name="$1" variable="$2" next="$3"
    mkdir -p "$TMP_DIR/pkgs/$name/9.9.9" "$TMP_DIR/work"
    touch "$TMP_DIR/pkgs/$name/9.9.9/.package-installed" "$TMP_DIR/pkgs/$name/9.9.9/earlier"
    sed -n "/^${variable}_DEST=/,/^# Install ${next}\$/p" "$ROOT/docker/package-init.sh" \
        | sed -e "s#/pkgs/#$TMP_DIR/pkgs/#g" -e "s#cd /tmp#cd $TMP_DIR/work#" > "$TMP_DIR/$name-block.sh"
    grep -q 'verify_download "' "$TMP_DIR/$name-block.sh" || fail "the $name install block was not found"
    (
        curl() { printf 'other content\n' > "${!#}"; }
        tar() { echo "UNPACKED"; }
        unzip() { echo "UNPACKED"; }
        NODE_VERSION=9.9.9
        BUN_VERSION=9.9.9
        INSTALL_FAILED=false
        printf '%s  node-v9.9.9-linux-x64.tar.xz  https://example.test/a\n%s  node-v9.9.9-linux-arm64.tar.xz  https://example.test/b\n' "$good" "$good" > "$RUNTIME_CHECKSUMS"
        printf '%s  bun-v9.9.9-linux-x64.zip  https://example.test/c\n%s  bun-v9.9.9-linux-aarch64.zip  https://example.test/d\n' "$good" "$good" >> "$RUNTIME_CHECKSUMS"
        # shellcheck disable=SC1090
        . "$TMP_DIR/$name-block.sh"
        installed="${variable}_INSTALLED"
        echo "RESULT failed=$INSTALL_FAILED installed=${!installed}"
    ) > "$TMP_DIR/$name.out" 2>&1 || fail "the $name install block stops the script instead of marking the install as failed"
    grep -q '^RESULT failed=true installed=false$' "$TMP_DIR/$name.out" \
        || fail "a $name archive with other content than listed marks the install as failed"
    grep -q 'does not have the SHA-256' "$TMP_DIR/$name.out" || fail "the $name refusal is printed"
    ! grep -q '^UNPACKED$' "$TMP_DIR/$name.out" || fail "a refused $name archive is not unpacked"
    [ ! -e "$TMP_DIR/pkgs/$name/9.9.9/.package-installed" ] \
        || fail "a $name folder from an earlier run does not count as installed after a refused archive"
}
REQUIRE_RUNTIME_CHECKSUMS=false
failed_install node NODE "JavaScript packages for Node.js"
failed_install bun BUN "JavaScript packages for Bun"
# A failed install ends the script before the marker that says everything is installed.
gate="$(grep -n '^if \[ "\$INSTALL_FAILED" = true \]; then$' "$ROOT/docker/package-init.sh" | tail -n 1 | cut -d: -f1)"
marker="$(grep -n '^cat > "\$MARKER_FILE"' "$ROOT/docker/package-init.sh" | cut -d: -f1)"
[ -n "$gate" ] && [ -n "$marker" ] && [ "$gate" -lt "$marker" ] \
    && sed -n "${gate},${marker}p" "$ROOT/docker/package-init.sh" | grep -q '^    exit 1$' \
    || fail "a failed install exits before the initialization marker is written"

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
