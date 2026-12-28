#!/bin/bash
#
# Installs the artifact build program into the folder of a Bun runtime:
#
#   install.sh /pkgs/bun/<version>
#
# The folder is already mounted in the sandbox and on the PATH of its Bash
# scripts, so they can run `artifact-build <input.json> <output.json>`.
# Does nothing when the same version is installed.

set -euo pipefail

SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME="$(cd "$1" && pwd)"
TARGET="${RUNTIME}/artifact"
LAUNCHER="${RUNTIME}/artifact-build"
FILES=(package.json bun.lock bunfig.toml build.ts theme.css components lib)

cd "$SOURCE"
VERSION="$(find "${FILES[@]}" install.sh -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d ' ' -f 1)"
if [ -x "$LAUNCHER" ] && [ "$(cat "${TARGET}/.installed" 2>/dev/null || true)" = "$VERSION" ]; then
    exit 0
fi

echo "Installing the artifact build program into ${RUNTIME}"
# The running version stays in place until the new one is complete.
STAGE="$(mktemp -d "${RUNTIME}/.artifact.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
cp -R "${FILES[@]}" "$STAGE/"
cd "$STAGE"
BUN_CONFIG_MAX_HTTP_REQUESTS="${BUN_CONFIG_MAX_HTTP_REQUESTS:-8}" "${RUNTIME}/bun" install --frozen-lockfile --ignore-scripts
# Nothing reads them while a page is built, and they are a third of the size.
find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete

cat > artifact-build << 'EOF'
#!/bin/bash
if [ "$#" -ne 2 ]; then
    echo "Usage: artifact-build <input.json> <output.json>" >&2
    exit 2
fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT="$(realpath -m -- "$1")"
OUTPUT="$(realpath -m -- "$2")"
# Bun reads settings from the current folder, and that one holds files of the user.
cd "${SCRIPT_DIR}/artifact" || exit 1
exec env -u NODE_PATH -u BUN_OPTIONS "${SCRIPT_DIR}/bun" --no-env-file build.ts "$INPUT" "$OUTPUT"
EOF
chmod 0755 artifact-build
printf '%s\n' "$VERSION" > .installed
chmod -R a+rX "$STAGE"

rm -rf "$TARGET"
mv artifact-build "${RUNTIME}/.artifact-build"
mv "$STAGE" "$TARGET"
mv -f "${RUNTIME}/.artifact-build" "$LAUNCHER"
