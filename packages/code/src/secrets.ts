import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { WorkspaceToolError } from './workspace.js';
import { isCommandSecretsPublicKey, isSealedCommandSecrets } from './protocol.js';
import type { KeyObject } from 'node:crypto';
import type { SealedCommandSecrets, WorkspaceExecuteCommandRequest } from './protocol.js';

/** One value a command may use: the command sees a placeholder, and only `hosts` receive the value. */
export interface CommandSecret {
  /** Environment variable that holds the placeholder. */
  name: string;
  value: string;
  /** Exact host names that receive the value, in request headers. */
  hosts: string[];
}

export const COMMAND_SECRETS_MAX_COUNT = 20;
export const COMMAND_SECRET_MAX_HOSTS = 10;
/** A shorter value could not be told apart from ordinary output when it is redacted. */
export const COMMAND_SECRET_MIN_LENGTH = 8;
export const COMMAND_SECRET_MAX_LENGTH = 8 * 1024;
export const COMMAND_SECRETS_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

const KEY_CONTEXT = 'librechat-code command secrets v1';
/** DER prefix of an x25519 public key; the 32 raw bytes follow. */
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

const NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** Variables the worker, its sandbox or the program loader set or act on. */
const RESERVED_NAMES = new Set([
  'BASH_ENV', 'CDPATH', 'ENV', 'HOME', 'IFS', 'LANG', 'LANGUAGE', 'LOGNAME', 'OLDPWD', 'PATH', 'PS4', 'PWD', 'SHELL',
  'SHELLOPTS', 'BASHOPTS', 'TEMP', 'TERM', 'TMP', 'TMPDIR', 'USER',
  'CLASSPATH', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'NODE_PATH',
  'NODE_TLS_REJECT_UNAUTHORIZED', 'PERL5LIB', 'PERL5OPT', 'PYTHONHOME', 'PYTHONPATH', 'PYTHONSTARTUP', 'RUBYLIB', 'RUBYOPT',
  '_JAVA_OPTIONS',
  'AWS_CA_BUNDLE', 'CARGO_HTTP_CAINFO', 'CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE', 'CURL_CA_BUNDLE', 'DENO_CERT',
  'NIX_SSL_CERT_FILE', 'PIP_CERT', 'REQUESTS_CA_BUNDLE', 'SSL_CERT_DIR', 'SSL_CERT_FILE',
]);
const RESERVED_NAME = /^(?:BASH_FUNC_|CLAUDE_|DYLD_|GH_|GIT_|LC_|LD_|LIBRECHAT_CODE_|MALLOC_|NPM_CONFIG_|PTC_|SANDBOX_|SRT_)|_PROXY$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Header values: printable ASCII, no space at either end. */
const VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

export function isCommandSecretName(name: unknown): name is string {
  return typeof name === 'string' && NAME.test(name) && !RESERVED_NAMES.has(name) && !RESERVED_NAME.test(name);
}

/** An exact lower-case DNS name: no wildcard, port, IP address or local name. */
export function isCommandSecretHost(host: unknown): host is string {
  if (typeof host !== 'string' || host.length > 253) return false;
  const labels = host.split('.');
  const top = labels[labels.length - 1]!;
  return labels.length > 1 && labels.every((label) => HOST_LABEL.test(label)) && /[a-z]/.test(top) && top !== 'localhost';
}

export function isCommandSecretValue(value: unknown): value is string {
  return typeof value === 'string' && value.length >= COMMAND_SECRET_MIN_LENGTH &&
    value.length <= COMMAND_SECRET_MAX_LENGTH && VALUE.test(value);
}

function isCommandSecret(value: unknown): value is CommandSecret {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 3) return false;
  const { name, value: secret, hosts } = value as Record<string, unknown>;
  return isCommandSecretName(name) && isCommandSecretValue(secret) && Array.isArray(hosts) &&
    hosts.length > 0 && hosts.length <= COMMAND_SECRET_MAX_HOSTS && hosts.every(isCommandSecretHost) &&
    new Set(hosts).size === hosts.length;
}

export function areCommandSecrets(value: unknown): value is CommandSecret[] {
  return Array.isArray(value) && value.length > 0 && value.length <= COMMAND_SECRETS_MAX_COUNT &&
    value.every(isCommandSecret) && new Set(value.map(({ name }) => name)).size === value.length;
}

/**
 * What a sealed form is valid for: one worker and one command. Code API may shorten `timeoutMs` and
 * replaces `workspaceInstanceId` with an identifier of its own, so neither is part of it.
 */
function binding(workerId: string, request: WorkspaceExecuteCommandRequest): Buffer {
  return createHash('sha256').update(JSON.stringify([
    KEY_CONTEXT,
    workerId,
    request.workspaceId,
    request.worktree ?? null,
    request.cwd ?? null,
    request.detached === true,
    request.command,
    request.environmentAction ? [request.environmentAction.name, request.environmentAction.fingerprint] : null,
  ])).digest();
}

function rawPublicKey(key: KeyObject): Buffer {
  return key.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI_PREFIX.length);
}

function publicKeyFrom(encoded: string): KeyObject {
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(encoded, 'base64url')]),
    format: 'der',
    type: 'spki',
  });
}

function contentKey(shared: Buffer, sender: Buffer, recipient: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([sender, recipient]), KEY_CONTEXT, 32));
}

export interface SealCommandSecretsOptions {
  /** `commandSecrets.publicKey` from the worker's status. */
  publicKey: string;
  workerId: string;
  /** Identifies this request. A worker accepts one form per request, so a retry sends the same form again. */
  requestId: string;
  /** Epoch milliseconds by which the command has to start; at most 24 hours ahead. */
  expiresAt: number;
  secrets: CommandSecret[];
}

/** Seals values for one worker process and one command. Add the result to the request as `secrets`. */
export function sealCommandSecrets(
  request: WorkspaceExecuteCommandRequest,
  { publicKey, workerId, requestId, expiresAt, secrets }: SealCommandSecretsOptions,
): SealedCommandSecrets {
  if (!isCommandSecretsPublicKey(publicKey)) throw new TypeError('Invalid command secrets public key');
  if (!isRequestId(requestId)) throw new TypeError('Invalid command secrets request ID');
  if (!Number.isSafeInteger(expiresAt)) throw new TypeError('Invalid command secrets expiry');
  if (!areCommandSecrets(secrets)) throw new TypeError('Invalid command secrets');
  const sender = generateKeyPairSync('x25519');
  const senderKey = rawPublicKey(sender.publicKey);
  const recipient = publicKeyFrom(publicKey);
  const key = contentKey(
    diffieHellman({ privateKey: sender.privateKey, publicKey: recipient }),
    senderKey,
    rawPublicKey(recipient),
  );
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(binding(workerId, request));
  const data = Buffer.concat([
    cipher.update(JSON.stringify({ requestId, expiresAt, secrets }), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const sealed: SealedCommandSecrets = {
    version: 1,
    senderKey: senderKey.toString('base64url'),
    nonce: nonce.toString('base64url'),
    data: data.toString('base64url'),
  };
  if (!isSealedCommandSecrets(sealed)) throw new TypeError('Command secrets are too large');
  return sealed;
}

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

function unavailable(message: string): WorkspaceToolError {
  return new WorkspaceToolError(message, 'SECRETS_UNAVAILABLE');
}

/** The key pair of one worker process. The private half exists only in this object. */
export class CommandSecretsKey {
  readonly publicKey: string;
  private readonly privateKey: KeyObject;
  /** Request IDs already used, with the assignment that used each. Kept until the form expires. */
  private readonly used = new Map<string, { assignmentId: string; expiresAt: number }>();

  constructor() {
    const pair = generateKeyPairSync('x25519');
    this.privateKey = pair.privateKey;
    this.publicKey = rawPublicKey(pair.publicKey).toString('base64url');
  }

  /** Opens the values of one command, or throws before anything has started. */
  open(
    request: WorkspaceExecuteCommandRequest,
    { workerId, assignmentId, now }: { workerId: string; assignmentId: string; now: number },
  ): CommandSecret[] {
    if (!isSealedCommandSecrets(request.secrets)) throw unavailable('Command secrets are malformed');
    const content = this.decrypt(request.secrets, binding(workerId, request));
    const { requestId, expiresAt, secrets } = content;
    if (!isRequestId(requestId) || !Number.isSafeInteger(expiresAt) || !areCommandSecrets(secrets))
      throw unavailable('Command secrets are not accepted by this worker');
    const expiry = Number(expiresAt);
    if (expiry <= now || expiry - now > COMMAND_SECRETS_MAX_LIFETIME_MS)
      throw unavailable('Command secrets have expired');
    for (const [id, entry] of this.used) if (entry.expiresAt <= now) this.used.delete(id);
    const earlier = this.used.get(requestId);
    if (earlier && earlier.assignmentId !== assignmentId)
      throw unavailable('Command secrets were already used');
    this.used.set(requestId, { assignmentId, expiresAt: expiry });
    return secrets;
  }

  private decrypt(sealed: SealedCommandSecrets, aad: Buffer): Record<string, unknown> {
    try {
      const sender = Buffer.from(sealed.senderKey, 'base64url');
      const key = contentKey(
        diffieHellman({ privateKey: this.privateKey, publicKey: publicKeyFrom(sealed.senderKey) }),
        sender,
        Buffer.from(this.publicKey, 'base64url'),
      );
      const data = Buffer.from(sealed.data, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64url'));
      decipher.setAAD(aad);
      decipher.setAuthTag(data.subarray(-16));
      const text = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString('utf8');
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw unavailable('Command secrets were sealed for another worker start or another command');
    }
  }
}

/**
 * Whether this worker gives commands the use of sealed secrets. On by default wherever its native
 * sandbox runs commands on Linux or macOS. `--no-command-secrets` or
 * `LIBRECHAT_CODE_COMMAND_SECRETS=false` opts out; any other value of that variable fails startup.
 */
export function commandSecretsEnabled({ optOut, enabled, native, platform }: {
  optOut: boolean;
  enabled?: string;
  native: boolean;
  platform: NodeJS.Platform;
}): boolean {
  const setting = enabled?.trim().toLowerCase() ?? '';
  if (setting !== '' && setting !== 'true' && setting !== 'false') {
    throw new Error('LIBRECHAT_CODE_COMMAND_SECRETS must be true or false');
  }
  return !optOut && setting !== 'false' && native && platform !== 'win32';
}

/** Identifies a set of secrets, independent of order. Empty for none. */
export function commandSecretsDigest(secrets: readonly CommandSecret[]): string {
  if (secrets.length === 0) return '';
  const entries = secrets
    .map(({ name, value, hosts }) => [name, value, [...hosts].sort()] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

const REDACTED = Buffer.from('[secret]');

/** Replaces values in a stream, including one split over chunks. */
export class SecretRedactor {
  private readonly values: Buffer[];
  private held: Buffer = Buffer.alloc(0);

  constructor(secrets: readonly CommandSecret[], private readonly write: (chunk: Buffer) => void) {
    const forms = secrets.flatMap(({ value }) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]);
    // Longest first, so that a value which contains another one is replaced whole.
    this.values = [...new Set(forms)].map((form) => Buffer.from(form)).sort((a, b) => b.length - a.length);
  }

  append(chunk: Buffer): void {
    this.held = this.release(this.held.length ? Buffer.concat([this.held, chunk]) : chunk, false);
  }

  /** Call once the stream has ended. */
  end(): void {
    this.held = this.release(this.held, true);
  }

  private release(input: Buffer, final: boolean): Buffer {
    let start = 0;
    for (;;) {
      let at = -1;
      let length = 0;
      for (const value of this.values) {
        const found = input.indexOf(value, start);
        if (found >= 0 && (at < 0 || found < at)) {
          at = found;
          length = value.length;
        }
      }
      const partial = final ? input.length : this.partialStart(input, start);
      // A longer value may still be arriving at or before this match.
      if (at < 0 || partial < at || (partial === at && !final)) {
        const end = Math.max(start, partial);
        if (end > start) this.write(input.subarray(start, end));
        return Buffer.from(input.subarray(end));
      }
      if (at > start) this.write(input.subarray(start, at));
      this.write(REDACTED);
      start = at + length;
    }
  }

  /** Where the end of `input` begins to look like a value that has not fully arrived. */
  private partialStart(input: Buffer, start: number): number {
    const longest = this.values[0]?.length ?? 0;
    for (let at = Math.max(start, input.length - longest + 1); at < input.length; at += 1) {
      const rest = input.subarray(at);
      if (this.values.some((value) => value.length > rest.length && value.subarray(0, rest.length).equals(rest))) return at;
    }
    return input.length;
  }
}
