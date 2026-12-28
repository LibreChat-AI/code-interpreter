import { expect, test } from 'bun:test';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';

/** Opt-in check that BullMQ's packed script arguments round-trip through a disposable Redis. */
test.skipIf(!process.env.BRIDGE_TEST_REDIS_URL)(
    'a delayed, prioritized job retries and completes with its options intact',
    async () => {
        const connection = {
            path: process.env.BRIDGE_TEST_REDIS_URL!,
            maxRetriesPerRequest: null,
        };
        const name = `bullmq-roundtrip-${randomUUID()}`;
        const queue = new Queue(name, { connection });
        const events = new QueueEvents(name, { connection });
        const worker = new Worker(
            name,
            async job => {
                if (job.attemptsMade === 0) throw new Error('first attempt');
                return {
                    data: job.data,
                    attempts: job.opts.attempts,
                    priority: job.opts.priority,
                };
            },
            { connection },
        );
        try {
            await Promise.all([
                events.waitUntilReady(),
                worker.waitUntilReady(),
            ]);
            const data = {
                code: 'print("hé")',
                files: [
                    { id: randomUUID(), name: 'données.csv', size: 2 ** 40 },
                ],
                options: { ratio: 1.5, empty: null, flags: [true, false] },
            };
            const job = await queue.add('execute', data, {
                jobId: 'roundtrip',
                attempts: 3,
                priority: 5,
                delay: 50,
                backoff: { type: 'fixed', delay: 10 },
            });

            const result = await job.waitUntilFinished(events, 10_000);
            const stored = await queue.getJob('roundtrip');

            expect(result).toEqual({ data, attempts: 3, priority: 5 });
            expect(stored?.opts).toMatchObject({
                attempts: 3,
                priority: 5,
                delay: 50,
            });
            expect(await stored?.getState()).toBe('completed');
        } finally {
            await worker.close();
            await events.close();
            await queue.obliterate({ force: true });
            await queue.close();
        }
    },
    15_000,
);
