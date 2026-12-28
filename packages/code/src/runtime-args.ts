/**
 * Bun reads `.env` and `bunfig.toml` from the working directory, and a `bunfig.toml`
 * can preload code. A worker may start inside a project that its commands can write,
 * so every worker process on Bun turns both off. `cli.ts` repeats these in its header.
 */
export const RUNTIME_ARGS: readonly string[] = process.versions.bun
    ? ['--no-env-file', '--config=/dev/null']
    : [];
