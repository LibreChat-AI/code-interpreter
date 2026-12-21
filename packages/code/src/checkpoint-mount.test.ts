import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPrivateMountIsolation } from './environment-mount.js';

const base = '1 0 8:1 / / rw - ext4 /dev/root rw\n';
const storage = '/private/stage';
const grant = '/workspace';

test('private storage and workspace grants must be disjoint in both directions', () => {
    for (const path of [storage, '/private', `${storage}/child`, '/']) {
        assert.throws(
            () => assertPrivateMountIsolation(base, storage, [path]),
            /overlaps/
        );
    }
    assert.doesNotThrow(() =>
        assertPrivateMountIsolation(base, storage, [
            grant,
            '/private/stage-other',
        ])
    );
});

test('private storage checks backing coordinates and descendant mounts on either side', () => {
    for (const mount of [
        `2 1 8:1 ${storage}/child ${grant} rw - ext4 /dev/root rw`,
        `2 1 8:1 ${grant}/child ${storage} rw - ext4 /dev/root rw`,
        `2 1 8:1 ${storage}/child ${grant}/alias rw - ext4 /dev/root rw`,
        `2 1 8:1 ${grant}/child ${storage}/alias rw - ext4 /dev/root rw`,
        `2 1 8:1 ${storage}/my\\040dir ${grant}/alias rw - ext4 /dev/root rw`,
        `2 1 9:1 / ${storage}/volume rw - ext4 /dev/volume rw\n3 1 9:1 /child ${grant}/alias rw - ext4 /dev/volume rw`,
    ]) {
        assert.throws(
            () => assertPrivateMountIsolation(base + mount, storage, [grant]),
            /overlaps/
        );
    }
    assert.doesNotThrow(() =>
        assertPrivateMountIsolation(
            base + `2 1 9:1 / ${grant} rw - ext4 /dev/volume rw`,
            storage,
            [grant]
        )
    );
});

test('private storage refuses incomplete, malformed and unbounded inventories', () => {
    for (const grants of [
        [],
        ['relative'],
        ['/a/../b'],
        ['/a/'],
        ['/a\0b'],
        Array(256).fill(grant),
    ]) {
        assert.throws(
            () => assertPrivateMountIsolation(base, storage, grants),
            /Invalid private mount/
        );
    }
    assert.throws(
        () => assertPrivateMountIsolation('invalid', storage, [grant]),
        /Invalid environment mount/
    );
    const many = Array.from(
        { length: 256 },
        (_, index) =>
            `${
                index + 2
            } 1 9:1 / ${storage}/vol${index} rw - ext4 /dev/volume rw`
    ).join('\n');
    assert.throws(
        () => assertPrivateMountIsolation(base + many, storage, [grant]),
        /Too many workspace mount boundaries/
    );
});
