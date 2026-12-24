# Self-hosted worker runbook

This runbook attaches an operator-controlled laptop or VM to a LibreChat Code
API deployment. The worker makes an outbound HTTPS connection; it does not
open an inbound port. The same procedure works for one machine or many
principal-bound machines.

The guide uses a named environment and the native Sandbox Runtime (SRT). It
covers a restricted personal-machine deployment and the `trusted-vm` preset,
where a separate VM boundary is responsible for most host isolation.

## 1. Understand the boundaries

Four independently managed components participate:

1. LibreChat stores the environment record, resolves its principal, applies
   administrator/user policy, and selects the worker for a conversation.
2. Code API authenticates the selection, queues and fences assignments, and
   exposes the outbound bridge.
3. `@librechat/code` runs on the attached machine, owns local workspace
   admission, rotates its bridge credential, and executes tools through SRT.
4. The machine owner controls the OS, workspace, network, credentials, and
   service lifecycle.

Pairing authenticates a worker. It does not make the host trustworthy, attest
the host policy, or replace tool approval. A `trusted-vm` worker is appropriate
only when the VM boundary is already operated as the security boundary.

## 2. Configure LibreChat and Code API

Deploy Code API's remote-bridge profile before pairing a machine. At minimum,
use paired authentication and dynamic routing so one bridge can serve many
principal-bound workers:

```dotenv
CODEAPI_SANDBOX_BACKEND=remote-bridge
CODEAPI_EXECUTION_PROFILE=stateful
CODEAPI_RUNTIME_SESSION_MODE=affinity
CODEAPI_BRIDGE_AUTH_MODE=paired
CODEAPI_BRIDGE_DYNAMIC_WORKERS=true
CODEAPI_BRIDGE_TOKEN=<strong-administrator-bootstrap-secret>
```

The administrator token belongs only on the Code API/control-plane host. Never
put it on an attached machine. Configure Redis and the remaining Code API
settings as described in the [Remote Code Bridge guide](./README.md).

Expose that Code API endpoint to LibreChat and explicitly choose which
state-sharing scopes the deployment permits:

```yaml
endpoints:
    agents:
        capabilities:
            [
                deferred_tools,
                execute_code,
                file_search,
                web_search,
                artifacts,
                subagents,
                actions,
                context,
                skills,
                memory,
                ask_user_question,
                tools,
                chain,
                ocr,
                stateful_code_sessions,
            ]
        statefulCodeSessions:
            allowedEnvironments: [user, agent-user, conversation]
            environments:
                - id: attached-workers
                  name: Attached machines
                  type: attached
                  baseURL: https://code.example.com/v1
                  default: true
```

The example preserves LibreChat's default capabilities and adds the opt-in
`stateful_code_sessions` capability. Adjust the list to the deployment's
policy. Exactly one configured Code environment must be the default. The three
sharing scopes mean:

-   `user`: reuse an environment for the signed-in user;
-   `agent-user`: reuse it for one agent and user; and
-   `conversation`: isolate reuse to one conversation.

These scopes determine session reuse. They do not weaken a worker's filesystem
root or share one user's principal-bound machine with another user.

Enable stateful code sessions on the intended agent and select the attached
environment. Start with file writes and command execution set to `ask`; expose
`allow` or `deny` only when the deployment and machine policy permit them.
Worker capabilities are a ceiling: a conversation setting cannot enable a
command or write that the worker did not advertise.

## 3. Roll out compatible consumers first

Before enabling `--environment` on a worker:

1. Deploy a LibreChat version that accepts named environment descriptors.
2. Deploy the matching Code API API and queue-worker processes.
3. Update `@librechat/code` on the attached machine.
4. Only then restart the worker with `--environment`.

An old worker remains compatible with new consumers until the opt-in flag is
used. An old strict consumer can reject a new worker's environment metadata.
During a rolling deployment, update every API/queue replica before changing
workers.

Record the exact source commit or package version at every tier. Do not infer a
worker's version from the Code API server: the worker is a separate process on
a separate machine.

## 4. Prepare the worker host

Install:

-   Node.js 22.21 or newer (Node.js 24 is supported), or Bun 1.5 or newer;
-   Git;
-   `bubblewrap`, `socat`, and `ripgrep` on Linux;
-   Bash 5.2 or newer and `jq` when Bash Programmatic Tool Calling is enabled;
    and
-   GitHub CLI and Git LFS only when the workflows need them.

For example, install the system dependencies on Ubuntu with:

```bash
sudo apt-get update
sudo apt-get install -y bash bubblewrap git jq ripgrep socat
```

On macOS, install the optional PTC and GitHub tools with:

```bash
brew install bash gh git-lfs jq ripgrep
```

Install Node.js through the host's managed package source or version manager.
`lc-code` runs on Bun when no supported Node.js is on `PATH`. The source build below needs Node.js.

Keep source, application state, environment definitions, and credentials in
separate paths. For example:

```text
/opt/librechat-code/releases/<commit>/   pinned worker source/build
/srv/code-workspaces/                    coding roots
/etc/librechat-code/environments/        operator-owned YAML definitions
~/.config/librechat/code/                paired identity
~/.config/librechat-code/github-app.pem  optional GitHub App key
```

Every ancestor of a definition, identity, key, quarantine file, or workspace
root must be owned by the worker account or root. It must not be writable by
group or other users. Sticky shared directories such as `/tmp` are handled
separately, but should not hold durable configuration.

The workspace remains writable by its owner. For a dedicated service account,
a typical root is:

```bash
sudo install -d -o librechat-code -g librechat-code -m 0750 /srv/code-workspaces
```

Do not register a home directory or another root containing credentials,
shell history, SSH keys, or unrelated projects.

## 5. Install a pinned worker

Use a published version when available. To install from source, keep a pinned
checkout and build only the worker package:

```bash
git clone https://github.com/LibreChat-AI/code-interpreter.git /opt/librechat-code/source
cd /opt/librechat-code/source
git fetch origin main
git checkout --detach <reviewed-commit>
npm ci --prefix packages/code
npm run build --prefix packages/code
cd packages/code
sudo npm link
```

Confirm that `/usr/local/bin/librechat-code` resolves to the intended build.
Do not replace a running release until the new build and its native imports
have succeeded. Keeping releases in commit-named directories makes rollback a
service-path change instead of a rebuild.

## 6. Pair the machine

On a personal computer, `lc-code setup <LibreChat address>` pairs, saves the
choices, and installs the service. The steps below are for a manual setup.

Create a pairing in LibreChat's Code environments UI when available. The
pairing must be bound to the intended deployment, tenant, user, role, or group.
The code is single-use and expires after ten minutes.

Redeem it on the worker machine:

```bash
librechat-code pair https://code.example.com/v1 '<one-time-code>' \
  --worker-id code-example123
```

Run pairing as the same operating-system account that will run the worker. If
the systemd service uses `User=librechat-code`, run the command as that account
or supply an explicit identity path the account can read and replace.

The CLI generates the Ed25519 private key locally and saves the identity under
`~/.config/librechat/code/` with owner-only permissions. Do not transmit or
copy that file through chat. The bridge credential expires after fifteen
minutes, but a running worker rotates it automatically. A normal restart does
not require re-pairing.

For a custom location, use `--identity` during pairing and set
`LIBRECHAT_CODE_IDENTITY_FILE` in the service. Keep the worker ID stable: agent
defaults and conversations refer to the environment record associated with
that identity.

## 7. Define named environments

Store definitions outside every workspace root. A broad, multi-project VM can
preserve an existing `primary` binding without pretending the root is one Git
repository:

```yaml
# /etc/librechat-code/environments/primary.yaml
name: primary
root: /srv/code-workspaces
```

For a single project, descriptive repository metadata and fixed actions may be
useful:

```yaml
name: app-dev
root: /srv/code-workspaces/app
repo: example/app
ref: main
setup:
    command: npm ci
    timeoutMs: 300000
actions:
    - name: typecheck
      command: npm run typecheck
      timeoutMs: 120000
    - name: test
      command: npm test
      timeoutMs: 300000
```

Important semantics:

-   `name` is both the workspace ID and its current display name. Preserve an
    existing ID such as `primary` to preserve agent/conversation bindings.
-   `repo` and `ref` are labels. They do not clone, fetch, or check out anything.
-   `root` must already exist. Relative roots resolve from the definition file.
-   Setup runs before registration on every worker start by default. It must be
    idempotent. Optional `setup.reuse` declares fingerprint inputs and a sandboxed
    readiness check to avoid reinstalling an unchanged, still-ready checkout. See
    [preparation reuse](../../packages/code/README.md#reusing-a-prepared-checkout).
-   A setup failure or timeout prevents registration and leaves a durable
    quarantine marker for operator inspection.
-   Actions are fixed operator commands. The model selects only the action name
    and fingerprint; it cannot inject arguments, a command, or a working
    directory.
-   Actions still pass through LibreChat approval and worker command policy.
-   Up to 32 roots may be declared, and they must not overlap. A broad parent
    environment cannot coexist with child project environments.

Definitions contain policy rather than secrets. A root-owned file may be
readable by the service account, but must not be group/other writable. For
example:

```bash
sudo install -d -o root -g librechat-code -m 0750 /etc/librechat-code/environments
sudo install -o root -g librechat-code -m 0640 primary.yaml \
  /etc/librechat-code/environments/primary.yaml
```

Do not combine `--environment` with `--worker-dir`, `--default-workspace`,
`--workspace`, `--workspace-id`, or `--workspace-name`. Remove the equivalent
`LIBRECHAT_CODE_WORKER_DIR`, `LIBRECHAT_CODE_WORKSPACE_ID`, and
`LIBRECHAT_CODE_WORKSPACE_NAME` settings too.

## 8. Choose a command policy

`lc-code setup` and `lc-code access` choose this for a personal computer: their
`run` level is `restricted`, and `full` is the `full` policy below. The rest of
this section is for workers configured with flags.

For a personal machine, use the default `restricted` policy and explicitly
allow only required network destinations.

On a personal Mac where commands must run a preview server or a headless browser,
use `--command-policy-preset restricted-local`. Outbound traffic stays on the
allowlist, but commands can reach every loopback service on the machine and other
machines may reach their servers. Read
[what it exposes](../SECURITY-MAINTENANCE.md#byom-worker-command-policies) first.
On Linux it adds nothing to `restricted`.

For a separately secured VM whose outer boundary is managed by the operator,
the worker may use:

```text
--allow-workspace-writes
--allow-workspace-commands
--command-policy-preset trusted-vm
```

For a personal computer whose owner wants commands to work as they do in a
terminal, use `--command-policy-preset full`:

-   Commands read the whole disk except the credential locations listed in
    `packages/code/src/host-access.ts`: SSH and GPG keys, cloud, registry and Git
    sign-ins, browser and messaging profiles, keychains, shell histories, other
    coding agents' state, and the worker's own key and settings. A secret kept
    anywhere else, such as a `.env` file in another project, is readable.
-   Commands write only to the workspace and a private temporary directory.
    Package managers get caches there, because the owner's real caches are used
    outside the sandbox. They are deleted when the worker stops.
-   Outbound network is open, except cloud metadata addresses and services on the
    host's own loopback asked for through the proxy. On macOS commands reach
    loopback directly.
    Names are checked before the proxy resolves them again, so a DNS server that
    changes its answer in between can still reach those addresses. On a cloud VM,
    also limit the metadata service itself.
-   Unix sockets stay blocked, except the workspace's own on macOS, so the Docker
    socket and SSH agent are out of reach.
-   A workspace that overlaps a credential location is refused.

Under WSL, every policy except `trusted-vm` also hides the Windows home
directories (`/mnt/<drive>/Users`). A workspace inside one keeps working.

`trusted-vm` is a policy preset, not an unsandboxed execution mode. SRT still
protects the bridge identity, GitHub credentials, worker configuration, and
control sockets. The preset deliberately permits broader workspace and network
behavior because the VM owner accepts responsibility for the host boundary.

LibreChat's tool approval remains independent. Enabling commands on a worker
does not authorize a user or agent to bypass `ask` or `deny` policy.

## 9. Optionally configure a GitHub App

Prefer a GitHub App over a personal token. Install it only on repositories the
agent may use and grant the minimum permissions its workflows require. Git
clone/fetch/push generally needs repository Contents access; API-based pull
request workflows also need Pull requests access.

Store the downloaded private key outside every workspace. Unlike an
environment definition, the key must have no group or other access and must be
readable by the service account:

```bash
install -d -m 0700 ~/.config/librechat-code
install -m 0600 app.private-key.pem ~/.config/librechat-code/github-app.pem
```

Configure the worker, preferably in a separate service drop-in:

```ini
[Service]
Environment=LIBRECHAT_CODE_GITHUB_APP_ID=12345
Environment=LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE=/home/librechat-code/.config/librechat-code/github-app.pem
```

Install the same App separately on every personal account or organization the
worker is allowed to use. By default, the worker binds each admitted workspace
root to its repository at startup, then mints and caches repository-scoped
tokens. Different admitted roots can use different installations without
restarting the worker. For a trusted VM with multiple checkouts under one root,
set `LIBRECHAT_CODE_GITHUB_REPOSITORY_ROUTING=checkout` and use the `trusted-vm`
command policy. This opt-in resolves the local `origin` URL of each command's
current checkout, including linked worktrees. It remains inside the admitted
filesystem root, but anyone able to alter a checkout's remote can select any
repository where the App is installed; keep the App's installation scope narrow.
Pass the checkout as the command working directory; changing directories only
inside the shell cannot change the token chosen before command launch.
For a trusted VM that needs to switch among repositories in the same installed
account or organization inside one command, set
`LIBRECHAT_CODE_GITHUB_TOKEN_SCOPE=installation`. The resolved installation
token covers only repositories and permissions GitHub granted to that App
installation. It refreshes after two minutes so newly approved permissions
become available without a worker restart. The default is `repository`.
Commands spanning different accounts or organizations must start in a checkout
from the target account or organization; a shell `cd` cannot switch the
installation chosen at command launch.
Set `LIBRECHAT_CODE_GITHUB_INSTALLATION_ID` only as a legacy
fixed-installation fallback; it cannot be combined with checkout routing.

Sandboxed commands receive masked Git/`gh` credentials only for the configured
GitHub hosts; the token is not written to the repository, remote URL, or Git
configuration. Git commits receive the App bot's canonical no-reply identity so
GitHub renders the bot profile and avatar.

## 10. Run under systemd

`lc-code setup` installs a user service on Linux and a launch agent on macOS with
the settings below, so a personal computer needs neither this section nor the
next. Use them for a dedicated service account or a flag-based configuration.

Use a dedicated service account in a multi-user deployment. This example keeps
the paired identity in its default location:

```ini
# /etc/systemd/system/librechat-code.service
[Unit]
Description=LibreChat attached code worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=librechat-code
Group=librechat-code
WorkingDirectory=/srv/code-workspaces
Environment=HOME=/home/librechat-code
Environment=NODE_ENV=production
Environment=LIBRECHAT_CODE_WORKER_ID=code-example123
ExecStart=/usr/local/bin/librechat-code run \
  --environment /etc/librechat-code/environments/primary.yaml \
  --allow-workspace-writes \
  --allow-workspace-commands
Restart=always
RestartSec=5s
# Only the worker receives SIGTERM, so it can drain; anything left gets SIGKILL at the timeout.
KillMode=mixed
# Must exceed the drain: at least 335 s (workspace tools), longer for a runtime or
# programmatic job, which runs to JOB_TIMEOUT + 30 s. Use JOB_TIMEOUT + 60 s if served.
TimeoutStopSec=360s
# A command the kernel kills for memory fails on its own instead of stopping the worker.
OOMPolicy=continue
UMask=0077
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```

For a trusted VM, append `--command-policy-preset trusted-vm` to `ExecStart`.
After installing or changing a unit or drop-in, reload it before restart:

```bash
sudo systemd-analyze verify librechat-code.service
sudo systemctl daemon-reload
sudo systemctl enable --now librechat-code.service
```

`systemctl restart` alone does not load a changed unit definition.

#### Stopping without quarantine

The first SIGTERM or SIGINT drains the worker: it stops leasing, lets leased
work finish and settle, and exits. An idle worker exits at once. A second signal,
or the end of the drain without the work settling, aborts the rest as before,
which quarantines any workspace mutation still running. The drain waits at least
335 s, and longer while a leased assignment's own deadline is later: a workspace
tool reaches at most 335 s, and a runtime or programmatic job reaches Code
API's `JOB_TIMEOUT` plus 30 s. `TimeoutStopSec` must exceed the longest of these:
`360s` covers workspace-tool workers, and a worker that serves runtime jobs needs
`JOB_TIMEOUT` + 60 s. To stop at once during a drain, send the second signal to
the worker alone:

```bash
sudo systemctl kill --kill-whom=main --signal=SIGTERM librechat-code.service
```

The worker also raises the OOM scores of its native executor (250) and of the
commands that executor spawns (500), so the kernel kills a runaway command
first, then the executor, and the worker last. With `OOMPolicy=continue` that
command fails as an ordinary result, and its workspace stays usable. A host that
stalls past the 60 s registration while it reclaims memory no longer quarantines
the lanes that were running: the worker registers again and re-sends the
results Code API refused because the registration had expired.

A native executor that stops answering at its command deadline no longer
quarantines its lane by itself on Linux. The executor is a child subreaper, so
every process its commands start stays beneath it, even after `setsid` or a
double fork. The worker stops the executor, kills every live process beneath
it, and settles the command as an ordinary failure once all of them have exited.
When it cannot confirm that within 5 s, for example because a process is stuck
in uninterruptible I/O, and on macOS, the lane is quarantined as before.

An existing unit keeps `TimeoutStopSec=35s`, `KillMode=control-group` and the
default `OOMPolicy=stop` until it is changed. Install
[`librechat-code-drain.conf`](librechat-code-drain.conf) as a drop-in; it takes
effect after a reload, without a restart:

```bash
sudo install -D -m 0644 librechat-code-drain.conf \
  /etc/systemd/system/librechat-code.service.d/drain.conf
sudo systemctl daemon-reload
systemctl show librechat-code.service -p KillMode -p TimeoutStopUSec -p OOMPolicy
```

A container runtime needs the same budget: set the stop grace period, such as
Compose `stop_grace_period: 6m`, above the same drain budget.

## 11. Run under launchd on macOS

Use absolute executable and release paths in the property list. Keep the paired
identity in the logged-in user's private configuration directory:

```xml
<key>ProgramArguments</key>
<array>
  <string>/absolute/path/to/node</string>
  <string>/opt/librechat-code/releases/COMMIT/packages/code/dist/cli.js</string>
  <string>run</string>
  <string>--environment</string>
  <string>/Users/worker/.config/librechat/code/environments/primary.yaml</string>
  <string>--allow-workspace-writes</string>
  <string>--allow-workspace-commands</string>
</array>
<key>EnvironmentVariables</key>
<dict>
  <key>LIBRECHAT_CODE_WORKER_ID</key>
  <string>code-example123</string>
  <key>LIBRECHAT_CODE_IDENTITY_FILE</key>
  <string>/Users/worker/.config/librechat/code/code-example123.json</string>
</dict>
```

Editing the plist does not update launchd's cached job. Reload it:

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/ai.librechat.code.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.librechat.code.plist
```

`launchctl kickstart -k` restarts the already-loaded definition and therefore
continues using stale paths after a plist edit.

## 12. Verify the complete path

Do not stop at “the process is running.” Check:

1. The service command points to the intended version and environment file.
2. The native executor child started.
3. The worker has an established outbound HTTPS connection to Code API.
4. Code API reports the worker `online: true` and `ready: true` with the expected
   workspace IDs and operations.
5. LibreChat lists the environment for the expected principal.
6. A disposable chat can select the workspace, read a file, perform an approved
   write, execute a command, and retain state on the next turn.
7. Stop/cancellation prevents a delayed mutation.
8. A denied action remains denied even when the worker uses `trusted-vm`.

Useful host checks:

```bash
systemctl show librechat-code.service -p ExecStart -p MainPID -p NRestarts
journalctl -u librechat-code.service --since '10 minutes ago'
ss -tpn | grep librechat-code
```

The Code API status endpoint requires its administrator credential. Filter the
response before sharing it; do not expose tokens, pairings, bindings, or host
paths in logs or chat.

## 13. Upgrade and roll back

For each upgrade:

1. Read the release notes and confirm whether LibreChat/Code API consumers must
   land first.
2. Stage and build the new worker beside the current release.
3. Run focused package/native checks.
4. Update the service path or pinned checkout.
5. Reload the service manager definition when it changed.
6. Restart once and verify the complete path above.
7. Retain the previous release until the worker has completed real work.

For source-linked installations, verify both `git rev-parse HEAD` and the
actual executable target. Updating a Code API checkout on another host does not
update this worker.

Rollback by restoring the previous executable/service path and restarting. Do
not roll a new-metadata worker back behind the minimum consumer version while
it still advertises named environments.

## 14. Recover safely

### Expired bridge credential

A running worker refreshes its short-lived credential automatically. With
Code API durable enrollment enabled, a worker that still has its enrolled
private key can request a short-lived challenge and recover a new access
credential without manual re-pairing. The CLI does this when it starts, so a
worker that was offline past its credential's lifetime recovers once its service
restarts it. Durable enrollment needs Code API's public HTTPS origin in
`CODEAPI_BRIDGE_RECOVERY_SERVER_ID`. Without it, or if enrollment is missing or
revoked, use the one-time operator pairing fallback. A new pairing replaces the Code API worker identity and may
require LibreChat environment reauthorization; reusing a worker ID alone does
not guarantee preservation of its LibreChat environment or agent assignments.
Never clear quarantine or workspace fences as part of credential recovery.

### Failed environment setup or uncertain mutation

Inspect or restore the affected workspace first. Then, with the normal worker
stopped, clear the local quarantine using the same identity/deployment context:

```bash
librechat-code clear-workspace-quarantine \
  --worker-dir /srv/code-workspaces/app \
  --workspace-id app-dev
```

If Code API also retains a server-side workspace fence, run the normal worker
configuration once with `--reset-workspace-quarantine app-dev`, wait for it to
exit successfully, and then start the normal service. The reset flag does not
replace the local clear command.

Never clear quarantine merely to make the worker start. It represents a setup,
command, cancellation, or settlement whose effects may be incomplete.

The worker resumes a root or linked-worktree lane by itself in two cases. After
a restart, it resumes a lane whose only markers are mutations an earlier
incarnation left pending. While running, it resumes a lane once no assignment
runs, when every marker belongs to an assignment whose process provably exited
and whose quarantine receipt Code API accepted. In both cases the lane's next
call is answered once with `WORKSPACE_INTERRUPTED` (the change may be partly
applied) and the call after it runs normally. Worktree creation or removal,
environment setup, programmatic execution, and a command whose executor was lost
still need the procedure above. The log names each quarantine and its cause
(`<lane> quarantined (<assignment>): …`) and each live resume (`resumed <lane>
after an interrupted <operation> (…) without a restart`).

### Disk filled by task worktrees

Agents that create one linked worktree per task under `<checkout>/.worktrees/`
leave each one behind with its own dependencies and build output. A worker with
`--linked-worktree-lanes` retires stale ones automatically: two minutes after
startup, hourly on Linux (every six hours elsewhere), and before managed setup would be deferred for low
space. Only verified linked worktrees in writable roots that are idle for seven
days, clean, unlocked, outside any merge or rebase, unquarantined, and whose
`HEAD` is on a remote-tracking ref or already in the default branch by content
(a squash- or rebase-merged branch whose remote branch was deleted) are
removed, with `git worktree remove` without `--force`. Merged content is judged
against the checkout's last fetch of the default branch; the worker never
fetches. Branches are kept; restore one with
`git worktree add .worktrees/<name> <branch>`. The
[worker package guide](../../packages/code/README.md#retiring-stale-linked-worktrees)
lists every condition.

At 85% filesystem usage on Linux, the worker can also reclaim ignored
dependencies and build output from verified, clean, published worktrees idle
for at least 24 hours. It reserves the lane during cleanup and keeps its
checkout and Git history. This can free space before a worktree reaches the
full retirement age.

Each pass logs `worktree retirement: retired N, kept M (reason counts)`. To see
why a particular worktree is kept, restart once with
`LIBRECHAT_CODE_LOG_LEVEL=debug`. Worktrees kept as `dirty` or `unpushed` hold
work nobody has published; push or discard it from the checkout before removing
them by hand, never with `rm -rf`. If the disk is already full and setup keeps
failing, free space by hand first: retirement runs only after the worker starts,
or during setup that has a `storage` floor configured.

To keep every worktree, add `--no-worktree-retirement` (or
`LIBRECHAT_CODE_WORKTREE_RETIREMENT=false`). To keep them longer, set
`--worktree-idle-days <n>` (or `LIBRECHAT_CODE_WORKTREE_IDLE_DAYS`).

## 15. Common failures

-   **`--environment cannot be combined...`:** remove old workspace flags and
    equivalent environment variables.
-   **Definition or root rejected as replaceable:** remove group/other write
    permission from every path ancestor; keep owner write.
-   **Worker starts but old command/path remains:** run
    `systemctl daemon-reload`, or fully boot out/bootstrap a changed launchd
    plist.
-   **Worker online but not ready:** check native sandbox preparation, definition
    validation, setup, quarantine, and readiness logs.
-   **Files work but commands return `503 COMMAND_UNAVAILABLE`:** inspect the
    worker's stderr/service journal for `workspace_command_unavailable`, and
    correlate its `assignmentId` with the bridge request. Updated workers emit
    one JSON record for a rejected command or programmatic assignment, with
    `stage`, `reason`, workspace/worker/incarnation IDs, mutation uncertainty,
    quarantine requirement, and, when available, an allowlisted errno
    `osCode`, a known Node.js `nodeCode` and a built-in `errorName`.
    Stages distinguish allocation, sandbox startup, programmatic
    prerequisites, credential resolution, command wrapping, dispatch, executor
    transport, and cleanup. For example, `sandbox_startup` with
    `osCode: ENOSPC` points to storage; `credential_resolution` identifies
    credential setup rather than command execution. Missing errno does not rule
    out either cause. Commands, arguments, paths, credentials, output, and
    free-form exception messages are excluded from these records.
    Updated workers also settle the same `stage`, `reason`, `osCode`,
    `nodeCode` and `errorName` as `commandFailure` on the rejected settlement,
    so the cause is visible without the worker journal: an updated Code API
    returns it as `commandFailure` beside `code` in the workspace tool error
    (`error.commandFailure` for durable requests) and logs it as
    `codeapi.command_failure.*` on the failed `Durable workspace admission
    transition`. Older workers omit it, older Code API replicas ignore it, and
    an invalid value is dropped rather than refused. Quarantine and retry
    behavior are unchanged. These records cover assignment failures, not
    failures before worker startup.
-   **Every `import_file` returns `403 IMPORT_SOURCE_UNAUTHORIZED`, or uploads
    fail with `UPLOAD_SESSION_UNKNOWN`:** Code API and its file server are on
    different Redis instances. See
    [File server and Redis pairing](./README.md#file-server-and-redis-pairing).
-   **Setup repeats on restart:** setup is intentionally per-start; make it
    idempotent, remove it, or opt in to the bounded `setup.reuse` readiness
    contract in the [worker package guide](../../packages/code/README.md#reusing-a-prepared-checkout).
-   **Dependency copies fill the disk:** declare shared npm/uv/browser resources
    instead of per-worktree downloads. On a verified clone-capable filesystem,
    configure private copy-on-write snapshots and their lifecycle budget. Do not
    symlink another branch's mutable `node_modules` or hardlink writable installs.
-   **Managed preparation deferred for low space:** `storage.minFreeBytes` plus
    `setupReserveBytes` is a soft pre-setup floor, not a hard quota. A worker
    with linked worktree lanes first retires stale task worktrees and measures
    again. If space is still short, expand the volume or clean reproducible
    artifacts; do not clear quarantine as a disk fix.
-   **Many `.worktrees/*` directories remain:** see
    [Disk filled by task worktrees](#disk-filled-by-task-worktrees). Count the
    kept reasons in the retirement summary before removing anything by hand.
-   **Snapshot maintenance:** preview with `prune-environment-storage
    --environment <file>` and use `--apply` only after reviewing its JSON. Active,
    unknown and unmarked data stays intact. Include all environment definitions
    for root-isolation checks. This does not archive source worktrees or prune
    mutable tool caches. Keep control state on separate storage when hard
    protection from arbitrary build writes is required.
-   **Git works on the host but not in tools:** verify the App installation,
    permissions, private-key mode/owner, and allowed GitHub domains.
-   **Repository label is present but files are absent:** `repo`/`ref` are
    metadata; clone or mount the repository yourself.
-   **Existing chats lose their workspace:** preserve the original workspace ID
    in `name`, commonly `primary`.
-   **Multiple project roots are rejected:** roots cannot overlap; remove the
    broad parent or keep it as the only environment.

## Final checklist

-   [ ] LibreChat and every Code API replica support the worker protocol.
-   [ ] Worker version/source commit is recorded.
-   [ ] Pairing is principal-bound and the identity file is private.
-   [ ] Definitions are outside roots and immutable to sandboxed tools.
-   [ ] Workspace ancestors are not group/other writable.
-   [ ] GitHub App is optional, least-privilege, and installed on every account
        the worker is expected to use.
-   [ ] Approval policy remains enforced independently of worker capability.
-   [ ] Service manager uses the intended executable and configuration.
-   [ ] Worker is online, ready, and advertises the expected workspace.
-   [ ] Read, approved mutation, command, persistence, denial, and cancellation
        are tested.
-   [ ] Upgrade and quarantine-recovery procedures are recorded for the operator.
