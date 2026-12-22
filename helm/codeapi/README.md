# Code Interpreter API Helm Chart

Deploy the horizontally-scalable Code Interpreter API stack to Kubernetes.

## Prerequisites

- Docker Desktop with Kubernetes enabled, OR
- Minikube installed (`brew install minikube` / `choco install minikube`)
- Helm >= 3.8 (`brew install helm` / `choco install kubernetes-helm`) — the
  redis subchart is pulled from an OCI registry, which older Helm releases only
  support behind an experimental flag
- kubectl (`brew install kubectl` / `choco install kubernetes-cli`)

## Execution manifest signing keys (required)

The service-worker signs every sandbox execute request with an Ed25519 private
key; sandbox-runner only receives the public verifier, so a runner compromise
cannot mint new manifests. The chart ships **no default keypair** —
`executionManifest.privateKey` and `executionManifest.publicKey` are empty in
`values.yaml`, and `helm install`/`helm upgrade` fails fast when
`workerSandbox.enabled=true` (the default) and either value is unset.

Generate a keypair and pass it as base64-encoded DER (or PEM with escaped
newlines):

```bash
# Generate the Ed25519 private key (PEM)
openssl genpkey -algorithm ed25519 -out manifest-signing.pem

# Extract the public key (PEM)
openssl pkey -in manifest-signing.pem -pubout -out manifest-signing.pub.pem

# base64-encoded DER values for the chart
PRIVATE_KEY=$(openssl pkey -in manifest-signing.pem -outform DER | base64)
PUBLIC_KEY=$(openssl pkey -in manifest-signing.pem -pubout -outform DER | base64)

helm install codeapi . \
  --set executionManifest.privateKey="$PRIVATE_KEY" \
  --set executionManifest.publicKey="$PUBLIC_KEY"
```

For production, prefer external secrets management (Vault, AWS Secrets
Manager, Sealed Secrets) or deploy-time `--set` over committing key material
to a values file.

`values-local.yaml` carries a **test-only keypair** for minikube local dev. It
is publicly known (the same keypair is hardcoded in the unit tests), so never
use it outside local development.

## Production deployment notes

**Runner shutdown.** Set `workerSandbox.sandboxRunner.gracefulDrain.enabled=true`
to stop accepting executions before termination. Readiness fails during drain;
liveness keeps the existing workspace, file-descriptor, and guest-clock checks.
The preStop hook and SIGTERM share one drain deadline. Defaults are a 5-second
minimum wait, a 45-second execution deadline, and a 60-second pod grace period.
Use the `gracefulDrain` settings rather than environment overrides; the chart
requires the grace period to exceed the drain deadline by more than 5 seconds.
The worker retries only a `503` with `error: runner_draining`, at most twice;
network failures and ambiguous execution results are not retried.
The advertised retry delay covers the propagation floor; both settings must
fit the worker's 5-second maximum delay. With defaults, `Retry-After` is 5.
The preStop exec hook signs a request with a per-pod Ed25519 private key on the
host. Only its public verifier enters the guest. Remote requests without that
signature, including signatures from another pod, cannot activate drain.

Validate first in a development cluster: start an execution with a known result,
terminate its runner while it is active, and confirm the result arrives once,
readiness fails, new work reaches a ready runner, and the old pod exits within
its grace period. Repeat with an execution exceeding the drain deadline to
verify bounded shutdown. Promote to staging, repeat these checks, then promote
to production. A successful health check alone does not validate active drain.

This chart deploys the full service stack on a single cluster and is the
supported path for self-hosting. A few things are intentionally left to your
platform rather than templated here: external ingress/service mesh, KEDA-style
queue-depth autoscaling, and cloud-IAM secret delivery (the env hooks below
cover all of them).

**Prometheus scraping.** With `metrics.enabled=true` and
`workerSandbox.enabled=true`, separate PodMonitors scrape the service-worker's `health` port and the sandbox-runner's
`sandbox` port at `/metrics`. Only the latter exports
`codeapi_sandbox_post_cleanup_*` metrics. Both inherit `metrics.interval` and
`metrics.scrapeTimeout`. Install the Prometheus Operator PodMonitor CRD and
configure Prometheus to discover this release's PodMonitors and namespace.

The default NetworkPolicy allows runner ingress only from service-worker pods.
To permit scraping with `networkPolicy.enabled=true`, explicitly match your
trusted Prometheus namespace **and** pod labels in one peer, for example:

```yaml
metrics:
  enabled: true
  sandboxRunner:
    ingressFrom:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: observability
        podSelector:
          matchLabels:
            app.kubernetes.io/name: prometheus
```

Replace the example labels with those of your scraper. The default empty list
adds no access, even when metrics are enabled. This rule is rendered only while
metrics and the worker/sandbox tier are enabled. It uses the configured runner
port and does not change sandbox egress. Any policies on the Prometheus side
must also allow the scrape connection. When chart network policies are disabled,
allow scraping through your platform's policies instead.

NetworkPolicy cannot restrict access to an HTTP path. These peers can reach the
runner's execution endpoint as well, so do not use unrestricted peers such as
`{}` or disable execution-manifest verification to enable scraping. No extra
Service or externally exposed port is created. Chart upgrades do not modify
runner images or require changes to stored session state for this scrape wiring.

**Pairing-fence rollbacks.** Do not use a direct `helm rollback` from a chart
revision containing the bridge pairing fence to an older revision. Helm runs
rollback hooks from the target revision, so a pre-fence target cannot stop its
own old and new API replicas from overlapping. Use the chart's fail-closed
helper instead:

```bash
helm/codeapi/scripts/safe-pairing-rollback.sh RELEASE REVISION NAMESPACE
```

The helper records an out-of-band rollback epoch, deletes the API HPA, scales
the live fenced API deployment to zero, verifies that the Deployment and every
matching pod have converged to zero, and only then invokes `helm rollback`.
When a fenced revision is deployed again, the epoch forces one fresh cleanup of
legacy pairing codes even if the original migration window has expired. This
causes an API outage by design. If rollback fails, the helper repeats the drain
after re-discovering every API Deployment and explicitly deletes any remaining
API pods, so a partially applied rollback cannot leave a mixed-version API
running. The operator running it needs permission to read/scale Deployments,
delete HPAs and pods, and create or update the rollback ConfigMap.
Pass the intended cluster context to both `kubectl` and `helm` before invoking
the helper; it rejects forwarded kubeconfig, context, identity, API-server, and
namespace flags and Helm-specific target environment overrides so the drain and
rollback cannot target different clusters. Termination signals during Helm
also trigger a final recovery drain before the helper exits.

**Execution profile.** By default this chart leaves
`CODEAPI_EXECUTION_PROFILE` unset. Its bundled HTTP/stateless configuration is
inferred as the AWS-free `default` profile and retains the existing
`python-queue` / `other-queue` BullMQ names. Set `executionProfile: default`
explicitly when deploying it beside a stateful stack. A separate stateful
Lambda MicroVM deployment must use `executionProfile: stateful`; it then
consumes `stateful-python-queue` / `stateful-other-queue`, so both stacks may
safely share Redis without consuming each other's jobs. Do not mix API and
worker profile values within one deployment.

The chart does not provision Lambda MicroVM infrastructure. Supply its
runtime settings to both the API and worker (and AWS credentials or workload
identity to the worker) through the existing environment hooks, for example:

```yaml
executionProfile: stateful
api:
  extraEnv:
    - name: CODEAPI_RUNTIME_SESSION_MODE
      value: affinity
workerSandbox:
  extraEnv:
    - name: CODEAPI_SANDBOX_BACKEND
      value: lambda-microvm
    - name: CODEAPI_RUNTIME_SESSION_MODE
      value: affinity
    - name: LAMBDA_MICROVM_IMAGE_ARN
      value: arn:aws:lambda:REGION:ACCOUNT:microvm-image:NAME
    - name: LAMBDA_MICROVM_IMAGE_VERSION
      value: "VERSION"
```

The worker also needs the remaining Lambda networking, checkpoint-store, and
hardening variables documented in `docs/lambda-microvm/README.md`. This chart
still renders its bundled sandbox-runner, though a Lambda worker does not call
it; a platform-specific stateful deployment may omit that component.

Resident hosted apps are an opt-in capability of that stateful deployment.
Configure `CODEAPI_HOSTED_APPS_ENABLED`, the preview origin, and both hosted-app
keys through `api.extraEnv`; configure only the feature flag and credential key
on `workerSandbox.extraEnv`, along with the dedicated app image settings.
Wildcard DNS and TLS for the preview origin must route to the API service
separately from the normal CodeAPI host. See “Hosted-app control plane and preview gateway” in
`docs/lambda-microvm/README.md`; do not serve previews beneath the privileged
LibreChat/CodeAPI origin.

For an existing affinity/strict deployment from before execution profiles,
first roll the new binary to API and worker pods with
`CODEAPI_EXECUTION_PROFILE` still unset. The inferred stateful compatibility
mode deliberately retains the legacy queues, so old and new binaries can
overlap. Then create a replacement deployment with the profile explicitly set
to `stateful`, verify its API and workers together, switch the stateful ingress,
and drain the legacy deployment. Roll back by switching ingress to the legacy
deployment before removing the replacement. Never share Redis between the
inferred compatibility deployment and a default deployment: both consume the
legacy queues.

**Authentication.** Outside local mode the API verifies JWTs. Configure the
verifier through environment variables on the api component, e.g.:

```yaml
api:
  extraEnv:
    - name: CODEAPI_AUTH_PROVIDER
      value: librechat-jwt
    - name: CODEAPI_JWT_PUBLIC_KEY     # single PEM/base64-DER verifier key
      valueFrom:
        secretKeyRef:
          name: codeapi-jwt-verifier
          key: public-key
    - name: CODEAPI_JWT_KID
      value: my-key-id
```

`CODEAPI_JWT_PUBLIC_KEYS_DIR` (a mounted directory of PEM files) and
`CODEAPI_JWT_JWKS_JSON` (inline JWKS) are also supported for key rotation.
For development only, `LOCAL_MODE=true` bypasses authentication — see
`values-local.yaml`.

**TLS to Redis.** Set `REDIS_TLS=true` via `extraEnv` on each component when
your Redis (e.g. a managed cache) requires TLS.

**Package delivery.** KVM deployments default to
`workerSandbox.packages.source=image`. Build and publish the baked runner target
under the existing `workerSandbox.sandboxImage` repository and tag:

```bash
docker build \
  --target sandbox-runner-baked \
  -t codeapi-sandbox-runner:latest \
  -f api/Dockerfile .
```

That image boots the guest and its `/pkgs` tree from a read-only ext4 block
image. It intentionally does not expose `/host-packages` through virtio-fs,
which prevents package imports from pinning host-side launcher file
descriptors. Set `workerSandbox.packages.source=pvc` only for compatibility with
runtime package rebuilds; Kubernetes will then use the FD-aware liveness probe
to recycle the runner before descriptor exhaustion.

When upgrading from chart 0.2.x, rebuild the configured `sandboxImage` from the
baked target before enabling the 0.3.x default. To keep an existing
directory-root image during migration, set
`workerSandbox.packages.source=pvc`; the established image repository/tag
override remains unchanged in either mode.

## Object storage

By default the chart runs one [Silo](https://github.com/pgsty/silo) server, a
maintained fork of the MinIO server, with a persistent volume. All settings are
under `minio` in `values.yaml`. There is one replica, and an update stops the old
pod before it starts the new one, so two servers never use the volume together.

| Goal | Values |
|---|---|
| Change the volume | `minio.persistence.size`, `minio.persistence.storageClass` |
| Use a claim you created | `minio.persistence.existingClaim` |
| No volume, for local use | `minio.persistence.enabled=false` |
| Pull from a mirror | `minio.siloImage` |
| Use external S3 | `minio.enabled=false` and `fileServer.s3.enabled=true` |

**Volume.** `helm uninstall` keeps the claim, and an install with the same release
name and namespace uses it again (with Helm 4, use a current version: 4.0.0 fails
here). To delete the files, delete the claim:
`kubectl delete pvc codeapi-minio`.

**Password.** `minio.auth.rootPassword` is empty by default. The chart then
generates a password on the first install and keeps it on upgrades. To read it:

```bash
kubectl get secret codeapi-secrets -o jsonpath='{.data.minio-secret-key}' | base64 -d
```

**Argo CD and `helm template`.** These render the chart without access to the
cluster. Set `minio.auth.rootPassword` yourself, otherwise every render generates
a new one. The upgrade checks below cannot run either, so go through them by hand.

### Upgrade from the Bitnami MinIO subchart (chart 0.3.x)

Back up the volume first. Then run `helm upgrade` with your usual values. The
server, service and claim keep their names, the new server reads the existing
files, and an existing password stays as it is. Storage is unavailable for a
short time while the pod is replaced.

The upgrade stops before it changes anything in these cases:

- **`minio.mode=distributed`:** the files are spread over several volumes, which
  one server cannot read. Move them by hand, see below.
- **No volume before (`minio.persistence.enabled=false`):** the files are inside
  the pod. Keep that setting, or copy the files and delete the Deployment.
- **The claim is no longer part of the release**, for example when you change to
  external S3: Helm would delete it. Keep it with
  `kubectl annotate pvc codeapi-minio helm.sh/resource-policy=keep`.
- **Installed with Helm 4:** it cannot change the update strategy of the running
  server by itself. The message contains the `kubectl patch` command to run first.
  It does not restart anything.

To move the files by hand, install this chart under another release name, forward
a local port to each of the two storage services, and copy the bucket with the
[MinIO client](https://github.com/minio/mc). Remove the old release after you have
checked the copy:

```bash
mc alias set old http://127.0.0.1:9000 OLD_USER OLD_PASSWORD
mc alias set new http://127.0.0.1:9100 NEW_USER NEW_PASSWORD
mc mirror --preserve old/codeapi-files new/codeapi-files
```

Other settings of the Bitnami subchart, such as `minio.image`, `minio.ingress` or
`minio.metrics`, no longer have an effect. The web console is now on port 9001 of
the storage service.

## Quick Start (Local Development)

### 1. Start Minikube
```bash
minikube start --cpus=4 --memory=8192
```

### 2. Build Images Inside Minikube
```bash
# Point docker to minikube's daemon
eval $(minikube docker-env)

# Build all images, from the codeapi root
docker build -t codeapi-api:latest -f service/Dockerfile.api .
docker build -t codeapi-worker:latest -f service/Dockerfile.worker .
docker build --target sandbox-runner -t codeapi-sandbox-runner:latest -f api/Dockerfile .
docker build -t codeapi-file-server:latest -f service/Dockerfile --target production .
docker build -t codeapi-tool-call-server:latest -f service/Dockerfile.tool-call-server --target production .
docker build -t codeapi-package-init:latest -f docker/Dockerfile.package-init .
```

### 3. Install Dependencies & Deploy
```bash
cd helm/codeapi

# Download chart dependencies (Redis)
helm dependency update

# Deploy! Override internalServiceAuth.token for any shared/prod cluster.
# values-local.yaml supplies a TEST-ONLY executionManifest keypair; without it
# (or your own keypair) the install fails fast — see "Execution manifest
# signing keys" above.
helm install codeapi . -f values-local.yaml
```

### 4. Language Packages (Local PVC Mode)

`values-local.yaml` disables KVM and selects the legacy PVC package source. In
that mode the chart includes a **package-init Job** that runs as a Helm
`pre-install` hook. It compiles Python, downloads Node/Bun, installs offline
package sets, and registers Bash into the packages PVC before the worker pods
start.

This happens automatically on `helm install`. To force a rebuild:

```bash
helm upgrade codeapi . --set workerSandbox.packages.initJob.forceRebuild=true
```

To check init job status:

```bash
kubectl get jobs -l app.kubernetes.io/component=package-init
kubectl logs job/codeapi-package-init
```

When deploying the `/pkgs` package-root migration, update sandbox env values to
`SANDBOX_PACKAGES_DIRECTORY=/pkgs` and force a package rebuild on the first rollout
so generated Python/Node/Bun paths are recreated under `/pkgs`:

```bash
helm upgrade codeapi . --set workerSandbox.packages.initJob.forceRebuild=true
```

To manually populate packages instead (e.g., from a pre-built directory):

```bash
kubectl run pvc-populator --image=alpine --command -- sleep 3600 \
  --overrides='{"spec":{"containers":[{"name":"pvc-populator","image":"alpine","command":["sleep","3600"],"volumeMounts":[{"name":"packages","mountPath":"/packages"}]}],"volumes":[{"name":"packages","persistentVolumeClaim":{"claimName":"codeapi-packages"}}]}}'

kubectl wait --for=condition=ready pod/pvc-populator --timeout=60s
kubectl cp ./data/pkgs/. pvc-populator:/packages/
kubectl delete pod pvc-populator
kubectl rollout restart deployment/codeapi-sandbox-runner
```

### 5. Access the API
```bash
# Port forward (in another terminal)
kubectl port-forward svc/codeapi-api 3112:3112

# Test
curl http://localhost:3112/v1/health
```

---

## Commands Reference

### Startup
```bash
# Start minikube
minikube start

# Deploy local direct mode (package-init job runs automatically)
helm install codeapi ./helm/codeapi -f ./helm/codeapi/values-local.yaml

# Port forward
kubectl port-forward svc/codeapi-api 3112:3112
```

### Check Status
```bash
# View all pods
kubectl get pods

# View logs
kubectl logs deployment/codeapi-api
kubectl logs deployment/codeapi-service-worker
kubectl logs deployment/codeapi-sandbox-runner

# Describe pod (for debugging)
kubectl describe pod <pod-name>
```

### Scaling
```bash
# Scale the sandbox execution tier
kubectl scale deployment/codeapi-sandbox-runner --replicas=10

# Or via Helm upgrade
helm upgrade codeapi ./helm/codeapi -f ./helm/codeapi/values-local.yaml \
  --set workerSandbox.sandboxRunner.replicaCount=10
```

### Update After Code Changes
```bash
# Rebuild images (must be in minikube docker env)
eval $(minikube docker-env)
docker build -t codeapi-worker:latest -f service/Dockerfile.worker .
docker build --target sandbox-runner -t codeapi-sandbox-runner:latest -f api/Dockerfile .

# Restart deployments to pick up new images
kubectl rollout restart deployment/codeapi-service-worker
kubectl rollout restart deployment/codeapi-sandbox-runner
```

### Teardown
```bash
# Uninstall the Helm release (removes all K8s resources)
helm uninstall codeapi

# Stop minikube (preserves state for next time)
minikube stop

# OR: Delete minikube entirely (full reset)
minikube delete
```

---

## Testing

### Health Check
```bash
curl http://localhost:3112/v1/health
# Expected: OK
```

### Execute Python Code
```bash
curl -X POST http://localhost:3112/v1/exec \
  -H "Content-Type: application/json" \
  -H "X-API-Key: test-key" \
  -d '{"lang": "py", "code": "print(\"Hello from K8s!\")"}'
```

### Verify Horizontal Scaling
```bash
# Check which service-worker processed the job
kubectl logs deployment/codeapi-service-worker --tail=5

# Each pod has a unique ID - jobs are distributed across all workers
```

---

## Architecture

```
+---------------------------------------------------------------------+
|                         Kubernetes Cluster                           |
|                                                                      |
|  +--------------+                                                    |
|  |  API Pod     |  <-- Scale independently for HTTP traffic          |
|  |  (HTTP)      |                                                    |
|  +------+-------+                                                    |
|         |                                                            |
|         v                                                            |
|   +-----------+                                                      |
|   |   Redis   |  <-- Global shared job queue                         |
|   |  (queue)  |                                                      |
|   +-----+-----+                                                      |
|         |                                                            |
|         +----------------+----------------+                          |
|         v                v                v                          |
|  +--------------+  +--------------+  +--------------+                |
|  | Worker-      |  | Worker-      |  | Worker-      |  <-- Scale by  |
|  | Sandbox 1    |  | Sandbox 2    |  | Sandbox 3    |     queue depth |
|  | +----------+ |  | +----------+ |  | +----------+ |                |
|  | | Worker   | |  | | Worker   | |  | | Worker   | |                |
|  | | (conc:1) | |  | | (conc:1) | |  | | (conc:1) | |                |
|  | +----+-----+ |  | +----+-----+ |  | +----+-----+ |                |
|  |      |        |  |      |        |  |      |        |                |
|  | +----v-----+ |  | +----v-----+ |  | +----v-----+ |                |
|  | | Sandbox  | |  | | Sandbox  | |  | | Sandbox  | |                |
|  | | (NsJail) | |  | | (NsJail) | |  | | (NsJail) | |                |
|  | +----------+ |  | +----------+ |  | +----------+ |                |
|  +--------------+  +--------------+  +--------------+                |
|                                                                      |
|  +---------------------------------------------------------------+   |
|  |                 Package delivery                               |   |
|  |  KVM default: /pkgs in each baked ext4 block-root image        |   |
|  |  Direct mode: shared package PVC populated by package-init     |   |
|  +---------------------------------------------------------------+   |
|                                                                      |
|  Total sandbox capacity: 3 pods x 8 concurrent jobs = 24 jobs        |
+----------------------------------------------------------------------+
```

---

## Troubleshooting

### Pod stuck in `ErrImageNeverPull`
```bash
# Images must be built inside minikube's docker
eval $(minikube docker-env)
docker build -t <image-name>:latest ...
kubectl rollout restart deployment/<deployment-name>
```

### Pod stuck in `CrashLoopBackOff`
```bash
# Check logs
kubectl logs <pod-name> --previous
kubectl describe pod <pod-name>
```

### "runtime is unknown" error
```bash
# In source=pvc mode, check whether the package-init job populated the PVC:
kubectl get jobs -l app.kubernetes.io/component=package-init
kubectl logs job/codeapi-package-init

# Force a rebuild:
helm upgrade codeapi . --set workerSandbox.packages.initJob.forceRebuild=true

# Then restart sandbox-runner pods
kubectl rollout restart deployment/codeapi-sandbox-runner
```

In the default `source=image` mode, rebuild and publish
`workerSandbox.sandboxImage` from the `sandbox-runner-baked` target instead; no
package-init Job or packages PVC is rendered.

### Connection refused on port 3112
```bash
# Make sure port-forward is running
kubectl port-forward svc/codeapi-api 3112:3112
```

### An upgrade stops with a message about MinIO
The upgrade would have deleted stored files or left them behind. Nothing was
changed. See [Object storage](#object-storage).

---

## AWS / Cloud Deployment

For production AWS deployment, see the section below.
