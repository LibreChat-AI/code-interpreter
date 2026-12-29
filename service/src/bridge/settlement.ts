import type { BridgeSettlement } from '../../../packages/code/src/protocol';

/** The `error` of a run whose answer was above the size limit. */
export const RESULT_TOO_LARGE = 'The worker\'s answer is larger than this Code API accepts';
/** The `code` a worker gets for an answer above the size limit. */
export const RESULT_TOO_LARGE_CODE = 'RESULT_TOO_LARGE';

const SHARED = ['protocolVersion', 'generation', 'leaseToken', 'incarnationId', 'status'];
const FULFILLED = new Set([...SHARED, 'result', 'resources']);
const REJECTED = new Set([...SHARED, 'error', 'errorCode', 'commandFailure']);

/**
 * A settlement with the fields of its status only. One that has no others is
 * returned as it is, so what a worker sends is stored byte for byte. A field
 * added to the protocol's settlement types is added to the sets above.
 */
export function knownFields<TResult>(settlement: BridgeSettlement<TResult>): BridgeSettlement<TResult> {
  const fields = settlement.status === 'fulfilled' ? FULFILLED : REJECTED;
  if (Object.keys(settlement).every(key => fields.has(key))) return settlement;
  const { protocolVersion, generation, leaseToken, incarnationId } = settlement;
  if (settlement.status === 'fulfilled') {
    const { status, result, resources } = settlement;
    return {
      protocolVersion, generation, leaseToken, incarnationId, status, result,
      ...(resources === undefined ? {} : { resources }),
    };
  }
  const { status, error, errorCode, commandFailure } = settlement;
  return {
    protocolVersion, generation, leaseToken, incarnationId, status,
    ...(errorCode === undefined ? {} : { errorCode }),
    error,
    ...(commandFailure === undefined ? {} : { commandFailure }),
  };
}

/** Whether a settlement, as it would be stored, is above `limit` bytes. A limit of 0 is no limit. */
export function aboveLimit(settlement: BridgeSettlement<unknown>, limit: number): boolean {
  return limit > 0 && Buffer.byteLength(JSON.stringify(settlement)) > limit;
}

/** The rejection stored in place of an answer above the limit, the same for every delivery of it. */
export function tooLarge(settlement: BridgeSettlement<unknown>): BridgeSettlement<never> {
  const { protocolVersion, generation, leaseToken, incarnationId } = settlement;
  return { protocolVersion, generation, leaseToken, incarnationId, status: 'rejected', error: RESULT_TOO_LARGE };
}
