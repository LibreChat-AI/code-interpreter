# Artifact build program

Turns the sources of a React artifact into files a browser can open without
anything else. It runs inside the sandbox, as a command that every Bash execution
finds on its PATH:

```
artifact-build <input.json> <output.json>
```

```jsonc
// input
{ "entry": "App.tsx", "files": [{ "path": "App.tsx", "content": "..." }] }

// output
{ "ok": true, "toolchain": "62891ec62a548f49", "entry": "index.html",
  "files": [{ "path": "index.html", "content": "..." }, ...] }

// output for sources that do not build; the exit code is 0 as well
{ "ok": false, "toolchain": "62891ec62a548f49",
  "errors": [{ "code": "unknown_package", "path": "App.tsx", "line": 2, "column": 17,
               "message": "...", "package": "axios", "available": ["d3", ...] }] }
```

Binary files have `"encoding": "base64"` on both sides. `code` is one of `syntax`,
`unknown_package`, `missing_file`, `no_default_export`, `too_large` and `failed`.

- The entry needs a default export: the component to show. The page has one
  script, one stylesheet, and the pictures and other files the sources import.
- The same sources give the same output. `toolchain` changes exactly when the
  program, its packages or its components do.
- It asks nothing from the network and runs none of the sources while it builds.
  Bun macros, Tailwind plugins and configuration files are refused.
- `dark:` classes follow `data-theme="dark"` or the class `dark` on the page.

## What an artifact can import

The `dependencies` in [`package.json`](package.json), except those that are only
used by the build, and the components in [`components/ui`](components/ui) as
`/components/ui/<name>` or `@/components/ui/<name>`. A file of the artifact with
the same path takes precedence.

## Changing it

Versions are exact, and [`bunfig.toml`](bunfig.toml) accepts only those that are
at least two weeks old. After a change of `package.json`, run `bun install` here
and commit `bun.lock`.

[`install.sh`](install.sh) puts the program into the folder of the Bun runtime.
Both `docker/package-init.sh` and `build-packages.sh` call it. On a volume that
is already initialized, only this part is updated.

```
bun ci && bun test
```
