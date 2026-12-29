import { createInterface } from 'node:readline/promises';

import { createBridgeIdentity } from './identity.js';
import { BRIDGE_PROTOCOL_VERSION, BridgeProtocolError } from './protocol.js';

import type { BridgeWorkerCredentialResponse } from './protocol.js';

export interface PairBridgeWorkerOptions {
  codeApiUrl: string;
  workerId: string;
  code: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface PairedBridgeWorkerIdentity
  extends BridgeWorkerCredentialResponse {
  codeApiUrl: string;
  publicKey: string;
  privateKey: string;
  /** Private setup journal to protect until completion removes its secret copies. */
  setupAttemptPath?: string;
}

/**
 * Pairing sends the one-time code and receives the worker's credential, so the
 * address is `https://`. `http://` is accepted for this computer, and for
 * another host only when the owner says so.
 */
export function assertPairingAddress(value: string, allowHttp: boolean): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter a valid Code API URL, including its /v1 prefix');
  }
  if (url.protocol === 'https:') return;
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'http:') throw new Error('The Code API URL must start with https:// or http://');
  if (loopback || allowHttp) return;
  throw new Error(
    `Pairing with ${url.origin} would not be encrypted. Use its https:// address, ` +
      'or add --allow-http if this is a network you trust, such as your own home network.',
  );
}

/** The one-time code from standard input: asked for on a terminal, otherwise its first line. */
export async function readPairingCode(
  input: NodeJS.ReadableStream & { isTTY?: boolean },
  output: NodeJS.WritableStream,
): Promise<string> {
  const terminal = createInterface({ input, output: input.isTTY ? output : undefined, historySize: 0 });
  try {
    if (input.isTTY) return (await terminal.question('One-time pairing code: ')).trim();
    for await (const line of terminal) return line.trim();
    return '';
  } finally {
    terminal.close();
  }
}

function normalizedBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function errorMessage(value: Record<string, unknown>): string | undefined {
  if (typeof value.error === 'string') return value.error;
  return undefined;
}

export async function pairBridgeWorker(
  options: PairBridgeWorkerOptions,
): Promise<PairedBridgeWorkerIdentity> {
  const codeApiUrl = normalizedBaseUrl(options.codeApiUrl);
  const identity = createBridgeIdentity();
  const response = await (options.fetchImpl ?? fetch)(
    `${codeApiUrl}/bridge/pairings/redeem`,
    {
      method: 'POST',
      redirect: 'error',
      signal: options.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        workerId: options.workerId,
        code: options.code,
        publicKey: identity.publicKey,
      }),
    },
  );
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new BridgeProtocolError(
      'Code API returned an invalid pairing response',
      response.status,
    );
  }
  if (
    typeof payload !== 'object' ||
    payload == null ||
    Array.isArray(payload)
  ) {
    throw new BridgeProtocolError(
      'Code API returned an invalid pairing response',
      response.status,
    );
  }
  if (!response.ok) {
    throw new BridgeProtocolError(
      errorMessage(payload as Record<string, unknown>) ??
        `Bridge pairing failed with HTTP ${response.status}`,
      response.status,
    );
  }
  const credential = payload as BridgeWorkerCredentialResponse;
  if (
    credential.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
    credential.workerId !== options.workerId ||
    typeof credential.credential !== 'string' ||
    credential.credential.length < 32 ||
    !Number.isFinite(Date.parse(credential.expiresAt))
  ) {
    throw new BridgeProtocolError(
      'Code API returned an invalid worker credential',
    );
  }
  return {
    ...credential,
    codeApiUrl,
    publicKey: identity.publicKey,
    privateKey: identity.privateKey,
  };
}
