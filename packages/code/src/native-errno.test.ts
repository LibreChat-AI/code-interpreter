import assert from 'node:assert/strict';
import test from 'node:test';

import { callWithErrno } from './native-errno.js';

const failed = (result: number) => result !== 0;

test('a failed native call is repeated only while its errno is not one the system defines', () => {
    const errnos = [316, 316, 2];
    let calls = 0;
    assert.deepEqual(
        callWithErrno(() => { calls += 1; return -1; }, failed, () => errnos.shift() ?? 0),
        { result: -1, errno: 2 },
    );
    assert.equal(calls, 3);
    calls = 0;
    assert.deepEqual(
        callWithErrno(() => { calls += 1; return -1; }, failed, () => 316),
        { result: -1, errno: 316 },
    );
    assert.equal(calls, 5);
});

test('a successful native call runs once and never reads errno', () => {
    let calls = 0;
    assert.deepEqual(
        callWithErrno(() => { calls += 1; return 0; }, failed, () => assert.fail('errno was read')),
        { result: 0, errno: 0 },
    );
    assert.equal(calls, 1);
});
