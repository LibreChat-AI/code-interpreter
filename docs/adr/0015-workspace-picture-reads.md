# 0015: Read pictures from attached workspaces

Status: Accepted

## Context

An agent on a personal machine can take a screenshot but not look at it:
`read_file` answers with text lines, so LibreChat receives a decoded picture as
broken text and tells the model that the file is binary. `import_file` (ADR
0014) moves files into a workspace only, and it needs an egress gateway and a
relay upstream that ordinary pairing does not configure.

## Decision

Extend `read_file` with an optional `encoding: 'base64'` under protocol version 1.

- **Request.** `{ path, encoding: 'base64', maxBytes? }` plus the usual
  workspace selectors. It excludes `startLine`, `maxLines` and
  `instructionSha256`.
- **Result.** `{ path, encoding, mimeType, content, bytes, sha256 }`. Code API
  checks size, hash and type against the bytes before it hands the answer on.
- **Type.** PNG, JPEG, GIF and WebP by their leading bytes. A text file named
  `.png` is refused with `NOT_AN_IMAGE` after 12 bytes, so the operation is no
  general way to fetch binary files.
- **Policy.** It stays the operation `read_file`: per-workspace operations,
  linked worktree lanes, conversation worktrees, path rules and approvals in
  LibreChat apply unchanged.
- **Limit.** 10 MiB. Code API lowers `maxBytes` to what
  `CODEAPI_BRIDGE_RESULT_MAX_BYTES` can store, so a worker refuses a larger
  picture before sending it.
- **Route.** Only `/workspace-tools/execute`. Durable requests keep answers for
  24 hours, so `/workspace-tools/requests` refuses a picture.
- **Retention.** Code API replaces the settlement by a hash as soon as it has
  read it. The hash keeps a worker's repeated settlement and its cleanup
  acknowledgement valid; a repeated answer is accepted from the worker that owns
  the assignment. If the Code API process ends in between, the
  settlement expires 30 seconds after the assignment's deadline.
- **Memory.** Each Code API process holds bodies with pictures up to 64 MiB
  together; the worker marks them with `X-LibreChat-Code-Picture`, and the rest
  wait unread in order. It moves one picture into or out of Redis at a time.
  Commands and text reads never wait for either. Without this, ten 10 MiB
  pictures at once made unrelated Redis commands time out, and twenty slow
  uploads used up the heap.
- **Slow and stalled uploads.** An admitted body has 30 seconds to arrive, as
  long as a read has in all. Then Code API answers 408 and admits the next one;
  waiting for a turn does not use up that time. The worker stops sending 5
  seconds before the read's deadline and refuses the read with
  `EXECUTION_ABORTED`. Without that refusal the workspace would stay blocked,
  because Code API cannot tell a lost answer from a lost change.
  The other operations that change nothing follow the same rule, see the worker
  section of `packages/code/README.md`.
- **Negotiation.** The worker announces `readFileFeatures: ['image']` only when
  the Code API lists it in `supportedWorkspaceReadFileFeatures`, and leaves it
  out of its first, compatible registration. LibreChat sends the request only
  when it is announced.

## Consequences

Every paired machine can return pictures after a worker update, with no extra
configuration. Older workers, Code APIs and LibreChat releases keep their
current behavior in every combination. Files above 10 MiB and other binary
formats still need a storage-backed export.
