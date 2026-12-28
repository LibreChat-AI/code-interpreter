#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
run_id=$(node -e 'console.log(require("node:crypto").randomUUID())')
project="extraction-test-$run_id"
image="librechat-extraction-test:$run_id"
export EXTRACTION_IMAGE="librechat-extraction:$run_id"
compose=(docker compose -p "$project" -f packages/extraction/compose.yaml)
cleanup() {
  "${compose[@]}" down -v --remove-orphans >/dev/null
  docker image rm "$image" "$EXTRACTION_IMAGE" >/dev/null 2>&1 || true
}
trap cleanup EXIT
"${compose[@]}" build extraction
docker build --target qualification -t "$image" -f packages/extraction/Dockerfile .
"${compose[@]}" up -d --scale extraction=2 --wait --wait-timeout 60 extraction
mapfile -t ids < <("${compose[@]}" ps -q extraction)
[ "${#ids[@]}" -eq 2 ]
tokens="type=volume,src=${project}_extraction-token,dst=/run/extraction,readonly"
network="${project}_extraction"
hardened=(--rm --cap-drop ALL --security-opt no-new-privileges)
docker network inspect "$network" | jq -e '.[0].Internal' >/dev/null
for id in "${ids[@]}"; do
  # The recipe as it is shipped, not a variant for this test.
  docker inspect "$id" | jq -e '.[0] |
    .HostConfig.ReadonlyRootfs and (.HostConfig.Privileged | not) and (.HostConfig.Init != true)
    and .HostConfig.CapDrop == ["ALL"] and .HostConfig.PidsLimit == 256
    and .HostConfig.Memory == 2147483648 and .HostConfig.NanoCpus == 2000000000
    and (.HostConfig.SecurityOpt | index("no-new-privileges:true") != null)
    and .Config.User == "10001:10001"
    and .Config.Entrypoint == ["/opt/extraction/native/gateway"]
    and (.NetworkSettings.Networks | length) == 1 and (.HostConfig.PortBindings // {}) == {}
    and [.Mounts[] | [.Destination, .RW]] == [["/run/extraction-verifier", false]]
    and (.HostConfig.Tmpfs | keys) == ["/jobs"]
    and (.HostConfig.Tmpfs["/jobs"] | contains("noexec,nosuid,nodev,size=256m"))' >/dev/null
  docker exec "$id" /opt/extraction/native/gateway node dist/health.js
done
log=$("${compose[@]}" logs extraction)
grep 'Extraction service ready: Landlock' <<<"$log"
printf 'Shipped mounts, network, limits and security options verified\n'

# The token stays the same when the project starts again, and any user of a client can read it.
credential() {
  docker run "${hardened[@]}" --user 12345:12345 --network none --mount "$tokens" "$image" \
    node --input-type=module -e 'import {readSecret, tokenFile} from "/opt/extraction/dist/credential.js"; console.log(await readSecret(tokenFile()))' | sha256sum
}
before=$(credential)
"${compose[@]}" run --rm --no-deps extraction-init
[ "$before" = "$(credential)" ]

docker run "${hardened[@]}" --network "$network" --mount "$tokens" "$image" node /tests/client.mjs
for id in "${ids[@]}"; do
  [ -z "$(docker exec "$id" ls -A /jobs)" ]
done

# A job that runs its own machine code, on this kernel and on one without Landlock.
service=("${hardened[@]}" --network none --read-only --memory 2g --cpus 2 --pids-limit 256
  --tmpfs /jobs:rw,noexec,nosuid,nodev,size=256m,uid=10001,gid=10001,mode=0700
  --mount "type=volume,src=${project}_extraction-verifier,dst=/run/extraction-verifier,readonly")
docker run "${service[@]}" "$image" node /tests/isolation.mjs
docker run "${service[@]}" "$image" /tests/block landlock node /tests/isolation.mjs without-landlock

# The whole service without Landlock.
fallback="extraction-fallback-$run_id"
docker run -d --name "$fallback" "${service[@]/#none/$network}" "$image" /tests/block landlock node dist/main.js >/dev/null
trap 'docker rm -f "$fallback" >/dev/null 2>&1 || true; cleanup' EXIT
for _ in $(seq 60); do
  docker exec "$fallback" /opt/extraction/native/gateway node dist/health.js && break
  sleep 0.5
done
docker run "${hardened[@]}" --network "$network" --mount "$tokens" -e EXTRACTION_HOST="$fallback" "$image" node /tests/client.mjs
log=$(docker logs "$fallback" 2>&1)
grep 'one file at a time' <<<"$log"
docker rm -f "$fallback" >/dev/null

# The service does not start when what was asked for is missing.
refused() {
  local expected=$1 status=0
  shift
  "$@" >/dev/null 2>&1 || status=$?
  [ "$status" -eq "$expected" ] || { printf 'Exit %s instead of %s: %s\n' "$status" "$expected" "$*" >&2; exit 1; }
}
refused 1 docker run "${service[@]}" -e EXTRACTION_REQUIRE_LANDLOCK=true "$image" /tests/block landlock node dist/main.js
refused 125 docker run "${service[@]}" --entrypoint /tests/block "$image" prctl /opt/extraction/native/gateway node dist/main.js

# The gateway, with sockets as standard input and output.
docker run "${service[@]}" "$image" /tests/gateway
docker run "${service[@]}" --entrypoint node "$image" -e '
  const { status, stderr } = require("node:child_process").spawnSync("/opt/extraction/native/gateway", ["/tests/gateway"]);
  if (status !== 0) throw new Error(String(stderr));'

for id in "${ids[@]}"; do docker kill -s KILL "$id" >/dev/null; done
"${compose[@]}" up -d --scale extraction=2 --wait --wait-timeout 60 extraction
[ "$before" = "$(credential)" ]
printf 'Two replicas read files, survive a restart and keep their token\n'
