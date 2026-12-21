# Repository instructions

The worker advertises each registered workspace's repository instructions by default, the
way Codex and Claude Code load them without being asked. A machine owner opts out with
`--no-repository-instructions` or `LIBRECHAT_CODE_REPOSITORY_INSTRUCTIONS=false`; with either,
no instructions are advertised or automatically read. Any other value of the variable stops the
worker at startup. The former opt-in flag `--repository-instructions` is still accepted and has
no effect.

Only each registered workspace root is examined. `AGENTS.md` takes precedence; `CLAUDE.md`
is considered only when `AGENTS.md` does not exist. Symlinks, directories, unreadable files,
invalid UTF-8 and binary files are omitted. There is no parent-directory walk or globbing.

Metadata refreshes with the existing worker registration heartbeat. It does not change worker
identity, lease slots or workspace permissions. The next run after that refresh sees changed
metadata; this is not a filesystem watch or a guarantee of immediate edit visibility.

The descriptor contains only the relative filename, bounded snapshot byte count, SHA-256 and
truncation flag. SHA-256 identifies the delivered UTF-8 snapshot, not unseen bytes beyond the
32 KiB cap. An incomplete trailing UTF-8 character is omitted. Content travels only through the
authorized `read_file` operation, using `instructionSha256` to reject reads if the snapshot changed.
This mode preserves newlines and is independent of the ordinary line-oriented reader.

LibreChat caches verified content with bounded capacity and principal/machine/workspace scoping.
Its per-agent setting selects `prefer`, `defer` or `off`; it cannot enable discovery on a worker
that opted out or widen filesystem, network, or approval permissions.

Rollout: LibreChat has accepted this metadata since `v0.8.8`, and Code API since #226. An
older Code API rejecting the metadata causes the worker to retry without it and omit metadata
until restart. A LibreChat instance older than `v0.8.8` validates workspace descriptors strictly;
run a worker that serves one with `--no-repository-instructions`.
