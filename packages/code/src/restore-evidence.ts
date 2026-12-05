/** Internal observation from under the worker's verification reservation. Not attach authority. */
export interface RestoreEvidence {
    readonly workerId: string;
    readonly checkout: FileIdentity;
    readonly ownerScope: string;
    readonly sourceIncarnation: string;
    readonly sourceGuard: Readonly<{ ownerId: string; quarantinedAt: string }>;
    readonly restoreId: string;
    readonly destination: string;
    readonly selector: RestoreSelector;
    readonly retainedBinding: string;
    readonly target: Readonly<{
        worktree: string;
        lane: FileIdentity;
        registration: FileIdentity;
    }>;
}

export type RestoreSelector = Readonly<{ sequence: number; digest: string }>;

type FileIdentity = Readonly<{ dev: string; ino: string }>;
