import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Queue } from './queue.js';

const never = new AbortController().signal;

test('runs a fixed number of jobs and the others in order', async () => {
    const queue = new Queue(2, 3, 1000);
    const order: number[] = [];
    const jobs = [0, 1, 2, 3, 4].map(async job => {
        await queue.enter(never);
        order.push(job);
    });
    await Promise.all(jobs.slice(0, 2));
    assert.deepEqual(order, [0, 1]);
    await assert.rejects(queue.enter(never), /BUSY/);
    for (const expected of [2, 3, 4]) {
        queue.leave();
        await jobs[expected];
        assert.equal(order.at(-1), expected);
    }
});

test('a job that waited too long or was cancelled gives up its place only', async () => {
    const queue = new Queue(1, 2, 20);
    await queue.enter(never);
    const controller = new AbortController();
    const cancelled = queue.enter(controller.signal);
    const late = queue.enter(never);
    controller.abort(new Error('CANCELLED'));
    await assert.rejects(cancelled, /CANCELLED/);
    await assert.rejects(late, /BUSY/);
    queue.leave();
    await queue.enter(never);
    await assert.rejects(queue.enter(controller.signal), /CANCELLED/);
});
