import { ExtractionError } from './protocol.js';

/** Lets `size` jobs run and `waiting` more wait for a turn, in order and at most `waitMs`. */
export class Queue {
    private active = 0;
    private readonly turns: (() => void)[] = [];
    /** How many of the first turns are of jobs that go first. */
    private ahead = 0;

    constructor(
        private readonly size: number,
        private readonly waiting: number,
        private readonly waitMs: number
    ) {}

    /**
     * Resolves when it is this job's turn. Every turn must end with one `leave`.
     * A job that goes `first` waits only for others that do.
     */
    async enter(signal: AbortSignal, first = false): Promise<void> {
        signal.throwIfAborted();
        if (this.active < this.size) {
            this.active++;
            return;
        }
        if (this.turns.length >= this.waiting)
            throw new ExtractionError('BUSY');
        await new Promise<void>((resolve, reject) => {
            const settle = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
            };
            const turn = () => {
                settle();
                if (first) this.ahead--;
                resolve();
            };
            const drop = (error: unknown) => {
                settle();
                this.turns.splice(this.turns.indexOf(turn), 1);
                if (first) this.ahead--;
                reject(error);
            };
            const cancel = () => drop(signal.reason);
            const timer = setTimeout(
                () => drop(new ExtractionError('BUSY')),
                this.waitMs
            );
            signal.addEventListener('abort', cancel, { once: true });
            this.turns.splice(
                first ? this.ahead++ : this.turns.length,
                0,
                turn
            );
        });
    }

    leave(): void {
        const next = this.turns.shift();
        if (next) next();
        else this.active--;
    }
}
