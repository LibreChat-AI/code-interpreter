#!/usr/bin/env bash
# The object storage must keep the names and labels that existing installs have.
# With other names, an upgrade deletes the claim or runs two servers on it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -r "$TMP_DIR"' EXIT
cp -R "$ROOT/helm/codeapi" "$TMP_DIR/chart"
rm -rf "$TMP_DIR/chart/charts" "$TMP_DIR/chart/Chart.lock"
awk '/^dependencies:/{exit} {print}' "$ROOT/helm/codeapi/Chart.yaml" > "$TMP_DIR/chart/Chart.yaml"

render() {
    local release="$1"
    shift
    helm template "$release" "$TMP_DIR/chart" --set workerSandbox.enabled=false "$@"
}
fail() {
    echo "FAIL: $1" >&2
    exit 1
}
has() {
    grep -qF -- "$2" <<< "$1" || fail "$3"
}
# Prints the manifest of one kind from the object storage template.
storage() {
    local kind="$1"
    shift
    render "$@" --show-only templates/minio-simple.yaml | awk -v kind="kind: $kind" '
        /^---$/ { if (found) printf "%s", doc; doc = ""; found = 0; next }
        { doc = doc $0 "\n"; if ($0 == kind) found = 1 }
        END { if (found) printf "%s", doc }'
}

# release name, extra settings -> name of the former subchart
while read -r release name settings; do
    # shellcheck disable=SC2086
    claim="$(storage PersistentVolumeClaim "$release" $settings)"
    has "$claim" "  name: $name" "claim of release $release must be $name"
    has "$claim" 'helm.sh/resource-policy: keep' 'the claim must outlive the release'
    # shellcheck disable=SC2086
    server="$(storage Deployment "$release" $settings)"
    has "$server" "  name: $name" "server of release $release must be $name"
    has "$server" "claimName: $name" "server of release $release must use its claim"
    has "$server" 'type: Recreate' 'two servers must never share the volume'
    # shellcheck disable=SC2086
    render "$release" $settings --show-only templates/file-server-deployment.yaml |
        grep -A 1 'name: MINIO_ENDPOINT' | grep -q "value: $name\$" ||
        fail "file server of release $release must connect to $name"
done <<'CASES'
codeapi codeapi-minio
demo demo-minio
my-minio my-minio
demo files --set minio.fullnameOverride=files
CASES
[[ "$(storage Deployment codeapi | sed -n '/matchLabels:/,/template:/p' | grep -c 'app.kubernetes.io/')" == 4 ]] ||
    fail 'the selector must keep the four labels of the former subchart'

[[ -z "$(storage PersistentVolumeClaim codeapi --set minio.persistence.existingClaim=mine)" ]] ||
    fail 'an existing claim must not be created again'
has "$(storage Deployment codeapi --set minio.persistence.existingClaim=mine)" 'claimName: mine' \
    'an existing claim must be mounted'

local_values="$(render codeapi -f "$ROOT/helm/codeapi/values-local.yaml" --show-only templates/minio-simple.yaml)"
grep -q PersistentVolumeClaim <<< "$local_values" && fail 'local values must not need a volume'
has "$local_values" 'emptyDir: {}' 'local values must keep files in the pod'

external="$(render codeapi --set minio.enabled=false --set fileServer.s3.enabled=true --set fileServer.s3.bucket=files)"
grep -q 'silo' <<< "$external" && fail 'external S3 must not start a server'

if render codeapi --set minio.mode=distributed > /dev/null 2> "$TMP_DIR/error"; then
    fail 'a distributed install must not be replaced by an empty server'
fi
grep -q 'minio.mode=distributed is no longer supported' "$TMP_DIR/error" || fail 'the distributed error must be clear'

password() {
    render codeapi "$@" --show-only templates/secrets.yaml | sed -n 's/^  minio-secret-key: "\(.*\)"$/\1/p'
}
[[ "$(password)" =~ ^[A-Za-z0-9]{32}$ ]] || fail 'a missing root password must be generated'
[[ "$(password --set minio.auth.rootPassword=own-password)" == own-password ]] || fail 'an own root password must be used'
[[ "$(render codeapi | grep 'checksum/minio-credentials' | sort -u | wc -l)" == 1 ]] ||
    fail 'server and file server must get the same generated password'
echo 'PASS: object storage keeps its claim, names and credentials'
