import { createDecipheriv, createHash, diffieHellman, generateKeyPairSync } from 'node:crypto';
import { WorkspaceToolError } from './workspace.js';
import {
  areCommandSecrets,
  COMMAND_SECRETS_MAX_LIFETIME_MS,
  commandSecretsBinding,
  deriveCommandSecretsKey,
  exportCommandSecretsKey,
  importCommandSecretsKey,
  isCommandSecretsRequestId,
  isSealedCommandSecrets,
} from './secrets-protocol.js';
import type { KeyObject } from 'node:crypto';
import type { WorkspaceExecuteCommandRequest } from './protocol.js';
import type { CommandSecret, SealedCommandSecrets } from './secrets-protocol.js';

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
    this.publicKey = exportCommandSecretsKey(pair.publicKey).toString('base64url');
  }

  /** Opens the values of one command, or throws before anything has started. */
  open(
    request: WorkspaceExecuteCommandRequest,
    { workerId, assignmentId, now }: { workerId: string; assignmentId: string; now: number },
  ): CommandSecret[] {
    if (!isSealedCommandSecrets(request.secrets)) throw unavailable('Command secrets are malformed');
    const content = this.decrypt(request.secrets, commandSecretsBinding(workerId, request));
    const { requestId, expiresAt, secrets } = content;
    if (!isCommandSecretsRequestId(requestId) || !Number.isSafeInteger(expiresAt) || !areCommandSecrets(secrets))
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
      const key = deriveCommandSecretsKey(
        diffieHellman({ privateKey: this.privateKey, publicKey: importCommandSecretsKey(sealed.senderKey) }),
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
