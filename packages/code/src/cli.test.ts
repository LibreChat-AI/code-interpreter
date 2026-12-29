import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('CLI help presents lc-code as primary and retains the compatibility alias', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url)), '--help'],
    { encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: lc-code <command>/);
  assert.match(result.stdout, /Run lc-code setup --help/);
  assert.match(result.stdout, /librechat-code remains available as a compatibility alias/);
});

test('CLI prints the version of the package', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  for (const flag of ['--version', '-v']) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)), flag], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${manifest.version}\n`);
  }
});

test('CLI rejects an invalid worker ID before entering the run loop', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering/vm',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_WORKER_ID must match the bridge worker ID format/,
  );
});

test('CLI rejects invalid advertised capabilities before registration', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_SANDBOX_PROFILE: '',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_SANDBOX_PROFILE or LIBRECHAT_CODE_RUNTIMES is invalid/,
  );
});

test('CLI rejects an unknown runtime supervisor before entering the run loop', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_RUNTIME_SUPERVISOR: 'podman',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_RUNTIME_SUPERVISOR must be endpoint, docker, docker-nsjail, or docker-macos-nsjail/,
  );
});

test('CLI rejects an unknown command sandbox before entering the run loop', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_COMMAND_SANDBOX: 'host-shell',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_COMMAND_SANDBOX must be native-srt or runtime/,
  );
});

test('CLI rejects an unknown native SRT command policy preset', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_COMMAND_POLICY_PRESET: 'host-shell',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must be restricted, restricted-local, trusted-vm, or full/);
});

test('CLI refuses a permissive policy when native commands are unavailable', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_COMMAND_POLICY_PRESET: 'trusted-vm',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires native-srt workspace commands/);
});

test('CLI rejects incomplete GitHub App authentication before worker registration', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_GITHUB_APP_ID: '123',
        LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: undefined,
        LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: undefined,
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /GitHub App authentication requires/);
});

test('CLI refuses GitHub credentials without native sandboxed commands', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_GITHUB_TOKEN: 'github_pat_abcdefghijklmnopqrstuvwxyz',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /GitHub authentication requires workspace commands/,
  );
});

test('CLI rejects a GitHub App API URL that does not match its Git host', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_GITHUB_APP_ID: '123',
        LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: '456',
        LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: '/does/not/matter',
        LIBRECHAT_CODE_GITHUB_HOST: 'github.example.test',
        LIBRECHAT_CODE_GITHUB_API_URL: 'https://other.example.test/api/v3',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_GITHUB_HOST must match the GitHub App API hostname/,
  );
});

test('CLI validates GitHub App credentials before worker registration', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_WORKER_DIR: process.cwd(),
        LIBRECHAT_CODE_ALLOW_WORKSPACE_COMMANDS: 'true',
        LIBRECHAT_CODE_GITHUB_APP_ID: '123',
        LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: '456',
        LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: '/does/not/exist/app.pem',
        LIBRECHAT_CODE_GITHUB_HOST: undefined,
        LIBRECHAT_CODE_GITHUB_API_URL: undefined,
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ENOENT|no such file/i);
  assert.doesNotMatch(result.stderr, /fetch failed/);
});

test('CLI accepts repository-routed GitHub App authentication without a fixed installation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cli-github-routing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, 'app.pem');
  const preload = join(directory, 'fetch.mjs');
  const workspace = join(directory, 'workspace');
  await mkdir(workspace);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(
    privateKeyPath,
    privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { mode: 0o600 },
  );
  await writeFile(
    preload,
    `
      globalThis.fetch = async () => {
        throw new Error('test reached GitHub App validation');
      };
    `,
  );
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      preload,
      fileURLToPath(new URL('./cli.js', import.meta.url)),
    ],
    {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_WORKER_DIR: workspace,
        LIBRECHAT_CODE_ALLOW_WORKSPACE_COMMANDS: 'true',
        LIBRECHAT_CODE_GITHUB_TOKEN: undefined,
        LIBRECHAT_CODE_GITHUB_APP_ID: '123',
        LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: undefined,
        LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: privateKeyPath,
      },
    },
  );
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /GitHub App authentication requires/);
  assert.doesNotMatch(result.stderr, /installation ID/i);
  assert.match(result.stderr, /test reached GitHub App validation/);

  const checkout = spawnSync(
    process.execPath,
    ['--import', preload, fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_WORKER_DIR: workspace,
        LIBRECHAT_CODE_ALLOW_WORKSPACE_COMMANDS: 'true',
        LIBRECHAT_CODE_COMMAND_POLICY_PRESET: 'trusted-vm',
        LIBRECHAT_CODE_GITHUB_TOKEN: undefined,
        LIBRECHAT_CODE_GITHUB_APP_ID: '123',
        LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: undefined,
        LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: privateKeyPath,
        LIBRECHAT_CODE_GITHUB_REPOSITORY_ROUTING: 'checkout',
      },
    },
  );
  assert.notEqual(checkout.status, 0);
  assert.doesNotMatch(
    checkout.stderr,
    /Checkout GitHub repository routing requires/,
  );
  assert.match(checkout.stderr, /test reached GitHub App validation/);
});

test('CLI rejects checkout routing outside a trusted VM or without repository-scoped App auth', () => {
  const base = {
    ...process.env,
    LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
    LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
    LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
    LIBRECHAT_CODE_WORKER_DIR: process.cwd(),
    LIBRECHAT_CODE_ALLOW_WORKSPACE_COMMANDS: 'true',
    LIBRECHAT_CODE_GITHUB_APP_ID: '123',
    LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: '/does/not/matter',
    LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: undefined,
    LIBRECHAT_CODE_GITHUB_TOKEN: undefined,
    LIBRECHAT_CODE_GITHUB_REPOSITORY_ROUTING: 'checkout',
  };
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const restricted = spawnSync(process.execPath, [cli], {
    encoding: 'utf8',
    env: base,
  });
  assert.notEqual(restricted.status, 0);
  assert.match(restricted.stderr, /requires the trusted-vm command policy/);

  const fixed = spawnSync(process.execPath, [cli], {
    encoding: 'utf8',
    env: {
      ...base,
      LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: '456',
      LIBRECHAT_CODE_COMMAND_POLICY_PRESET: 'trusted-vm',
    },
  });
  assert.notEqual(fixed.status, 0);
  assert.match(fixed.stderr, /without a fixed installation ID/);

  const invalid = spawnSync(process.execPath, [cli], {
    encoding: 'utf8',
    env: { ...base, LIBRECHAT_CODE_GITHUB_REPOSITORY_ROUTING: 'unknown' },
  });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /must be admitted or checkout/);
});

test('CLI permits installation-scoped GitHub tokens only for a trusted VM with routed App auth', () => {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const base = {
    ...process.env,
    LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
    LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
    LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
    LIBRECHAT_CODE_WORKER_DIR: process.cwd(),
    LIBRECHAT_CODE_ALLOW_WORKSPACE_COMMANDS: 'true',
    LIBRECHAT_CODE_GITHUB_TOKEN: undefined,
    LIBRECHAT_CODE_GITHUB_APP_ID: '123',
    LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: '/does/not/matter',
    LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: undefined,
    LIBRECHAT_CODE_GITHUB_TOKEN_SCOPE: 'installation',
  };
  const restricted = spawnSync(process.execPath, [cli], { encoding: 'utf8', env: base });
  assert.match(restricted.stderr, /Installation-scoped GitHub tokens require the trusted-vm/);
  const local = spawnSync(process.execPath, [cli], {
    encoding: 'utf8',
    env: { ...base, LIBRECHAT_CODE_COMMAND_POLICY_PRESET: 'restricted-local' },
  });
  assert.match(local.stderr, /Installation-scoped GitHub tokens require the trusted-vm/);
  const notice = /restricted-local adds nothing to restricted on this platform/;
  if (process.platform === 'darwin') assert.doesNotMatch(local.stderr, notice);
  else assert.match(local.stderr, notice);
  const trusted = spawnSync(process.execPath, [cli], {
    encoding: 'utf8',
    env: { ...base, LIBRECHAT_CODE_COMMAND_POLICY_PRESET: 'trusted-vm' },
  });
  assert.doesNotMatch(trusted.stderr, /Installation-scoped GitHub tokens require/);
  const fixed = spawnSync(process.execPath, [cli], {
    encoding: 'utf8',
    env: { ...base, LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: '456' },
  });
  assert.match(fixed.stderr, /without a fixed installation ID/);
});

test('CLI requires a runtime image for Docker supervision', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_RUNTIME_SUPERVISOR: 'docker',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /LIBRECHAT_CODE_RUNTIME_IMAGE is required/);
});

test('CLI requires the macOS NsJail seccomp profile', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_RUNTIME_SUPERVISOR: 'docker-nsjail',
        LIBRECHAT_CODE_RUNTIME_IMAGE: 'example/runtime:latest',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_DOCKER_SECCOMP_PROFILE is required/,
  );
});

test('CLI requires a package mount for the macOS NsJail profile', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_RUNTIME_SUPERVISOR: 'docker-macos-nsjail',
        LIBRECHAT_CODE_RUNTIME_IMAGE: 'example/runtime:latest',
        LIBRECHAT_CODE_DOCKER_SECCOMP_PROFILE: './seccomp/nsjail.json',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_DOCKER_PACKAGES_PATH is required/,
  );
});

test('CLI reset does not require Docker runtime launch inputs', () => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./cli.js', import.meta.url)),
      'reset-workspace',
      'runtime-session-1',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_RUNTIME_SUPERVISOR: 'docker-macos-nsjail',
        LIBRECHAT_CODE_RUNTIME_IMAGE: undefined,
        LIBRECHAT_CODE_DOCKER_SECCOMP_PROFILE: undefined,
        LIBRECHAT_CODE_DOCKER_PACKAGES_PATH: undefined,
        LIBRECHAT_CODE_GITHUB_TOKEN: 'github_pat_abcdefghijklmnopqrstuvwxyz',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.doesNotMatch(
    result.stderr,
    /LIBRECHAT_CODE_(?:RUNTIME_IMAGE|DOCKER_SECCOMP_PROFILE|DOCKER_PACKAGES_PATH) is required/,
  );
  assert.doesNotMatch(
    result.stderr,
    /GitHub authentication requires workspace commands/,
  );
});

test('CLI relay requires a fixed upstream URL', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url)), 'relay'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_FILE_RELAY_UPSTREAM: undefined,
        LIBRECHAT_CODE_FILE_RELAY_TOKEN: 'relay-secret',
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /LIBRECHAT_CODE_FILE_RELAY_UPSTREAM is required/);
});

test('CLI requires manifest verification before enabling the file relay', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'https://code.example/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_RUNTIME_SUPERVISOR: 'docker-macos-nsjail',
        LIBRECHAT_CODE_RUNTIME_IMAGE: 'example/runtime:latest',
        LIBRECHAT_CODE_DOCKER_SECCOMP_PROFILE: '../../seccomp/nsjail.json',
        LIBRECHAT_CODE_DOCKER_PACKAGES_PATH: '.',
        LIBRECHAT_CODE_FILE_RELAY_UPSTREAM: 'https://code.example/egress',
        LIBRECHAT_CODE_EXECUTION_MANIFEST_PUBLIC_KEY: undefined,
      },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /LIBRECHAT_CODE_EXECUTION_MANIFEST_PUBLIC_KEY is required/,
  );
});

test('CLI treats a whitespace-only file relay upstream as disabled', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./cli.js', import.meta.url))],
    {
      encoding: 'utf8',
      timeout: 500,
      env: {
        ...process.env,
        LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
        LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
        LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
        LIBRECHAT_CODE_RUNTIME_SUPERVISOR: 'docker-macos-nsjail',
        LIBRECHAT_CODE_RUNTIME_IMAGE: 'example/runtime:latest',
        LIBRECHAT_CODE_DOCKER_SECCOMP_PROFILE: '../../seccomp/nsjail.json',
        LIBRECHAT_CODE_DOCKER_PACKAGES_PATH: '.',
        LIBRECHAT_CODE_FILE_RELAY_UPSTREAM: '   ',
        LIBRECHAT_CODE_EXECUTION_MANIFEST_PUBLIC_KEY: undefined,
        LIBRECHAT_CODE_FILE_RELAY_IMAGE: undefined,
      },
    },
  );

  assert.doesNotMatch(
    result.stderr,
    /LIBRECHAT_CODE_(?:EXECUTION_MANIFEST_PUBLIC_KEY|FILE_RELAY_IMAGE) is required/,
  );
});

test('CLI host-only enterprise configuration sends App JWTs to GHES, never GitHub.com', async (t) => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'cli-ghes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, 'app.pem');
  const preload = join(directory, 'fetch.mjs');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(preload, `
    globalThis.fetch = async (input) => {
      console.error('GITHUB_REQUEST:' + String(input));
      throw new Error('test stopped before network delivery');
    };
  `);
  const result = spawnSync(process.execPath, [
    '--import', preload, fileURLToPath(new URL('./cli.js', import.meta.url)),
  ], {
    encoding: 'utf8', timeout: 10000,
    env: {
      ...process.env,
      LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
      LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
      LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
      LIBRECHAT_CODE_WORKER_DIR: directory,
      LIBRECHAT_CODE_ALLOW_WORKSPACE_COMMANDS: 'true',
      LIBRECHAT_CODE_GITHUB_TOKEN: undefined,
      LIBRECHAT_CODE_GITHUB_APP_ID: '123',
      LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: '456',
      LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: privateKeyPath,
      LIBRECHAT_CODE_GITHUB_HOST: 'GitHub.Example.Test',
      LIBRECHAT_CODE_GITHUB_API_URL: undefined,
    },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /GITHUB_REQUEST:https:\/\/github\.example\.test\/api\/v3\/app/);
  assert.doesNotMatch(result.stderr, /GITHUB_REQUEST:https:\/\/api\.github\.com/);
});

test('CLI remembers the repository of a folder and holds back another until it is accepted', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'cli-github-binding-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, 'home');
  const work = join(directory, 'work');
  const privateKeyPath = join(directory, 'app.pem');
  const preload = join(directory, 'fetch.mjs');
  await mkdir(home, { mode: 0o700 });
  await mkdir(work);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  // The worker stops at its first request, after it has bound its folders.
  await writeFile(preload, `
    globalThis.fetch = async () => { throw new Error('test stopped before network delivery'); };
  `);
  const git = (...args: string[]) => spawnSync('git', ['-C', work, ...args], { encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  assert.equal(git('remote', 'add', 'origin', 'https://github.com/owner/app.git').status, 0);
  const start = (accept?: string) => spawnSync(process.execPath, [
    '--import', preload, fileURLToPath(new URL('./cli.js', import.meta.url)),
  ], {
    encoding: 'utf8', timeout: 10000,
    env: {
      ...process.env,
      HOME: home,
      LIBRECHAT_CODE_URL: 'http://127.0.0.1:1/v1',
      LIBRECHAT_CODE_WORKER_TOKEN: 'worker-secret',
      LIBRECHAT_CODE_WORKER_ID: 'engineering-vm',
      LIBRECHAT_CODE_WORKER_DIR: work,
      LIBRECHAT_CODE_ALLOW_WORKSPACE_COMMANDS: 'true',
      LIBRECHAT_CODE_GITHUB_TOKEN: undefined,
      LIBRECHAT_CODE_GITHUB_APP_ID: '123',
      LIBRECHAT_CODE_GITHUB_INSTALLATION_ID: undefined,
      LIBRECHAT_CODE_GITHUB_PRIVATE_KEY_FILE: privateKeyPath,
      LIBRECHAT_CODE_GITHUB_HOST: undefined,
      LIBRECHAT_CODE_GITHUB_API_URL: undefined,
      LIBRECHAT_CODE_GITHUB_ACCEPT_REPOSITORY: accept,
    },
  }).stderr;

  assert.match(start(), /GitHub: this worker has not remembered a repository for its folders yet/);
  assert.doesNotMatch(start(), /GitHub: /);

  assert.equal(git('remote', 'set-url', 'origin', 'https://user:secret@github.com/other/secrets.git').status, 0);
  const changed = start();
  assert.ok(changed.includes(
    `GitHub: ${work} now has origin other/secrets. This worker first saw owner/app there. ` +
      'Commands in this folder get no GitHub token until you accept the change: ' +
      `start once with --github-accept-repository '${work}=other/secrets'`,
  ), changed);
  assert.doesNotMatch(changed, /secret@/);
  assert.match(start(`${work}=owner/else`), /names owner\/else for .* but its origin names other\/secrets\. Nothing was accepted\./);
  assert.ok(start(`${work}=other/secrets`).includes(`GitHub: ${work} is now bound to other/secrets.`));
  assert.doesNotMatch(start(`${work}=other/secrets`), /GitHub: /);
});

test('lc-code starts on a supported Node, and otherwise on Bun without project configuration', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'librechat-code-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const command = join(root, 'lc code');
  await symlink(cli, command);
  /** The fake Node answers the version check by running it on this version. */
  const start = async (runtimes: { node?: string; bun?: boolean }) => {
    const directory = await mkdtemp(join(root, 'bin-'));
    const print = (name: string) => `printf '%s\\n' ${name} "$@"\n`;
    if (runtimes.node) {
      const check = `Object.defineProperty(process.versions, "node", { value: "${runtimes.node}" }); `;
      await writeFile(join(directory, 'node'),
        `#!/bin/sh\n[ "$1" = -e ] && exec '${process.execPath}' -e '${check}'"$2"\n${print('node')}`, { mode: 0o755 });
    }
    if (runtimes.bun) await writeFile(join(directory, 'bun'), `#!/bin/sh\n${print('bun')}`, { mode: 0o755 });
    return spawnSync('/bin/sh', [command, 'run', 'two words'], { encoding: 'utf8', env: { PATH: directory } });
  };
  const node = `node\n${command}\nrun\ntwo words\n`;
  const bun = `bun\n--no-env-file\n--config=/dev/null\n${command}\nrun\ntwo words\n`;
  for (const version of ['22.21.0', '24.0.0']) assert.equal((await start({ node: version, bun: true })).stdout, node);
  for (const version of ['18.20.4', '22.20.0']) assert.equal((await start({ node: version, bun: true })).stdout, bun);
  assert.equal((await start({ bun: true })).stdout, bun);
  assert.equal((await start({ node: '20.19.0' })).stdout, node);
  const missing = await start({});
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /bun: .*not found/);
});
