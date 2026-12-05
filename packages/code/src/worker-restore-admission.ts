import { createHash } from 'node:crypto';

import type { FileHandle } from 'node:fs/promises';
import type { PublicationAttempt } from './checkpoint-publication.js';
import type { RestoreEvidence } from './restore-evidence.js';
import type { RestoreRequest } from './checkpoint-restore.js';
import type { ManagedCheckoutAdmission } from './managed-checkout.js';
import type {
    RestoreDestination,
    WorktreeRestoreBackend,
    WorktreeRestoreIntent,
} from './worktree-restore.js';

import { publicationPrefix } from './checkpoint-publication.js';
import { withCheckpointDirectory } from './checkpoint-directory.js';
import { readHeldCheckpoint } from './checkpoint-retention-store.js';
import { restoreBinding } from './checkpoint-restore.js';
import { restoreGit } from './restore-overlay.js';
import { WorktreeRestore } from './worktree-restore.js';

type VerifyIsolation = Parameters<typeof withCheckpointDirectory>[1];
type Options = Omit<
    ConstructorParameters<typeof WorktreeRestore>[0],
    'backend' | 'publicationKey'
>;

interface RestoreReservation {
    /** Confirm current paired support and authorization of this exact publication and operation. */
    isCurrent(request: RestoreRequest): boolean;
    /** Already provisioned directories from durable worker enrollment. */
    journal: string;
    retention: string;
    /** Compare each descriptor to its enrolled identity and pin the actual grants. */
    verifyIsolation: VerifyIsolation;
}

interface RestoreAdmission {
    /**
     * Worker-owned, never a route handler or peer input. Atomically claim the registered
     * checkout (including sibling Git writers), source and reserved target against every
     * dispatch, lifecycle, retirement, mount/grant and reset path. Prove prior writers
     * and their subprocesses have stopped; do not infer it from lost leases or process exit.
     * Supply the same isolated journal for this enrolled source after restart; never adopt
     * a replacement or recreate a missing one. Hold all claims until task settles.
     */
    withExclusive<T>(
        intent: WorktreeRestoreIntent,
        destination: RestoreDestination,
        mode: 'start' | 'status',
        signal: AbortSignal,
        task: (reservation: RestoreReservation) => Promise<T>,
    ): Promise<T>;
}

function restoreRequest(
    publication: PublicationAttempt,
    intent: WorktreeRestoreIntent,
    destination: string
): RestoreRequest {
    return {
        publication,
        digest: intent.selector.digest,
        restoreId: createHash('sha256')
            .update(
                JSON.stringify([
                    'librechat/restore-id/v1',
                    publication.workerId,
                    intent.operation,
                ])
            )
            .digest('hex'),
        destinationReservation: destination,
    };
}

function unavailable(): never {
    throw new Error('Managed worktree restore admission unavailable');
}

/** Worker-local composition only. No bridge route, hold release or live attach. */
export class WorkerRestoreAdmission {
    constructor(
        private readonly options: Options,
        private readonly admission: RestoreAdmission,
        private readonly checkout: ManagedCheckoutAdmission,
    ) {}

    async recover(
        intent: WorktreeRestoreIntent,
        publication: PublicationAttempt,
        mode: 'start' | 'status',
        stop?: AbortSignal,
    ) {
        return this.worker(publication).recover(intent, mode, stop);
    }

    /** Verify bytes, index, HEAD and target identity under the status fence; not an attach grant. */
    async verifyTarget(
        intent: WorktreeRestoreIntent,
        publication: PublicationAttempt,
        stop?: AbortSignal,
    ) {
        return this.worker(publication).verifyTarget(intent, stop);
    }

    /**
     * Commit evidence while checkout/target admission is held. A lost or failed
     * continuation is ambiguous; it must not release the retained hold or target.
     */
    async withVerifiedTarget<T>(
        input: WorktreeRestoreIntent,
        attempt: PublicationAttempt,
        task: (evidence: RestoreEvidence, signal: AbortSignal) => Promise<T>,
        stop?: AbortSignal
    ): Promise<T> {
        const intent = structuredClone(input);
        const publication = structuredClone(attempt);
        return this.worker(publication).withVerifiedTarget(
            intent,
            ({ worktree, lane, registration }, destination, signal) => {
                const request = restoreRequest(publication, intent, destination);
                return task(
                    {
                        workerId: publication.workerId,
                        checkout: {
                            dev: intent.source.checkout.dev,
                            ino: intent.source.checkout.ino,
                        },
                        ownerScope: intent.source.ownerScope,
                        sourceIncarnation: intent.sourceId,
                        sourceGuard: intent.quarantine,
                        restoreId: request.restoreId,
                        destination,
                        selector: intent.selector,
                        retainedBinding: restoreBinding(request).key,
                        target: {
                            worktree,
                            lane: { dev: lane.dev, ino: lane.ino },
                            registration: { dev: registration.dev, ino: registration.ino },
                        },
                    },
                    signal,
                );
            },
            stop
        );
    }

    private worker(input: PublicationAttempt) {
        const publication = structuredClone(input);
        const { workerId } = this.options;
        const admission = this.admission;
        const checkout = this.checkout;
        const backend: WorktreeRestoreBackend = {
            async withReservation(intent, destination, mode, signal, task) {
                if (
                    publication.workerId !== workerId ||
                    publication.lease.ownerScope !== intent.source.ownerScope ||
                    publication.ref.lane !== intent.sourceId ||
                    publication.ref.sequence !== intent.selector.sequence
                )
                    unavailable();
                const request = restoreRequest(publication, intent, destination.key);
                restoreBinding(request);
                if (checkout.workerId !== workerId) unavailable();
                return checkout.withRestore(
                    intent,
                    () =>
                        admission.withExclusive(
                            structuredClone(intent),
                            { ...destination },
                            mode,
                            signal,
                            async reservation => {
                                const isCurrent = () =>
                                    !signal.aborted &&
                                    reservation.isCurrent(
                                        structuredClone(request)
                                    ) === true;
                                const assertCurrent = () => {
                                    if (!isCurrent()) unavailable();
                                };
                                assertCurrent();
                                if (
                                    reservation.journal ===
                                    reservation.retention
                                )
                                    unavailable();
                                return withCheckpointDirectory(
                                    reservation.journal,
                                    directory =>
                                        reservation.verifyIsolation(directory),
                                    async (_path, journal) => {
                                        assertCurrent();
                                        const result = await task({
                                            journal,
                                            assertCurrent,
                                            readExact: () =>
                                                readCheckpoint(
                                                    journal,
                                                    reservation,
                                                    request,
                                                    mode,
                                                    signal,
                                                    isCurrent,
                                                    intent.source.checkout.path
                                                ),
                                        });
                                        assertCurrent();
                                        return result;
                                    }
                                );
                            }
                        ),
                    signal
                );
            },
        };
        const publicationKey = createHash('sha256')
            .update(publicationPrefix(publication))
            .digest('hex');
        return new WorktreeRestore({ ...this.options, backend, publicationKey });
    }
}

async function readCheckpoint(
    journal: FileHandle,
    reservation: RestoreReservation,
    request: RestoreRequest,
    mode: 'start' | 'status',
    signal: AbortSignal,
    isCurrent: () => boolean,
    checkout: string,
) {
    if (!isCurrent()) unavailable();
    const { dev, ino } = await journal.stat({ bigint: true });
    return withCheckpointDirectory(
        reservation.retention,
        directory => {
            if (directory.dev === dev && directory.ino === ino) unavailable();
            return reservation.verifyIsolation(directory);
        },
        (_path, root) =>
            readHeldCheckpoint(
                root,
                request,
                mode,
                {
                    git: restoreGit(checkout),
                    isCurrent,
                },
                signal,
            ),
    );
}
