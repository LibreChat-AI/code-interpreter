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

test('a job that goes first waits only for others that do', async () => {
    const queue = new Queue(1, 9, 1000);
    await queue.enter(never);
    const order: string[] = [];
    const enter = (name: string, first: boolean, signal = never) =>
        queue.enter(signal, first).then(
            () => order.push(name),
            () => {}
        );
    const controller = new AbortController();
    const jobs = [
        enter('document 1', false),
        enter('picture 1', true),
        enter('cancelled', true, controller.signal),
        enter('document 2', false),
        enter('picture 2', true),
    ];
    controller.abort();
    await jobs[2];
    jobs.push(enter('picture 3', true));
    for (let turn = 0; turn < 5; turn++) {
        queue.leave();
        await new Promise(setImmediate);
    }
    await Promise.all(jobs);
    assert.deepEqual(order, [
        'picture 1',
        'picture 2',
        'picture 3',
        'document 1',
        'document 2',
    ]);
});
