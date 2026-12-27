import { ExtractionError } from './protocol.js';

/** Lets `size` jobs run and `waiting` more wait for a turn, in order and at most `waitMs`. */
export class Queue {
    private active = 0;
    private readonly turns: (() => void)[] = [];

    constructor(
        private readonly size: number,
        private readonly waiting: number,
        private readonly waitMs: number
    ) {}

    /** Resolves when it is this job's turn. Every turn must end with one `leave`. */
    async enter(signal: AbortSignal): Promise<void> {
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
                resolve();
            };
            const drop = (error: unknown) => {
                settle();
                this.turns.splice(this.turns.indexOf(turn), 1);
                reject(error);
            };
            const cancel = () => drop(signal.reason);
            const timer = setTimeout(
                () => drop(new ExtractionError('BUSY')),
                this.waitMs
            );
            signal.addEventListener('abort', cancel, { once: true });
            this.turns.push(turn);
        });
    }

    leave(): void {
        const next = this.turns.shift();
        if (next) next();
        else this.active--;
    }
}
