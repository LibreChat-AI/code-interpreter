import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NATIVE_SRT_COMMAND_POLICY_PRESETS,
  normalizeNativeSrtCommandPolicy,
  resolveNativeSrtCommandPolicy,
  serializeNativeSrtCommandPolicy,
} from './native-policy.js';

test('restricted remains the default native SRT command policy', () => {
  assert.deepEqual(resolveNativeSrtCommandPolicy(), {
    version: 1,
    preset: 'restricted',
    network: {
      outbound: 'allowlist',
      allowLocalBinding: false,
      allowAllUnixSockets: false,
    },
  });
});

test('restricted-local opens local sockets and keeps the outbound allowlist', () => {
  assert.deepEqual(resolveNativeSrtCommandPolicy('restricted-local'), {
    version: 1,
    preset: 'restricted-local',
    network: {
      outbound: 'allowlist',
      allowLocalBinding: true,
      allowAllUnixSockets: false,
      allowOwnedUnixSockets: true,
    },
  });
});

test('trusted-vm resolves to explicit permissive network controls', () => {
  assert.deepEqual(resolveNativeSrtCommandPolicy('trusted-vm'), {
    version: 1,
    preset: 'trusted-vm',
    network: {
      outbound: 'unrestricted',
      allowLocalBinding: true,
      allowAllUnixSockets: true,
    },
  });
});

test('unknown and forged native policies fail closed', () => {
  assert.throws(
    () => resolveNativeSrtCommandPolicy('host-shell'),
    /must be restricted, restricted-local, trusted-vm, or full/,
  );
  assert.throws(
    () =>
      normalizeNativeSrtCommandPolicy({
        ...resolveNativeSrtCommandPolicy('restricted'),
        network: {
          ...resolveNativeSrtCommandPolicy('restricted').network,
          allowAllUnixSockets: true,
        },
      }),
    /does not match its preset/,
  );
  const { network, ...local } = resolveNativeSrtCommandPolicy('restricted-local');
  const { allowOwnedUnixSockets, ...withoutScope } = network;
  assert.equal(allowOwnedUnixSockets, true);
  const forged = [
    { ...local, network: withoutScope },
    { ...local, network: { ...network, outbound: 'unrestricted' as const } },
    { ...local, network: { ...network, allowAllUnixSockets: true } },
    { ...local, preset: 'restricted' as const, network },
    { ...resolveNativeSrtCommandPolicy('full'), filesystem: undefined },
    { ...resolveNativeSrtCommandPolicy('trusted-vm'), filesystem: { read: 'host' as const } },
  ];
  for (const policy of forged) {
    assert.throws(
      () => normalizeNativeSrtCommandPolicy(policy),
      /does not match its preset/,
    );
  }
});

/** The worker policy digest covers this text, so a new preset must not alter it for the others. */
test('existing presets keep their serialized form and every preset has its own', () => {
  const serialized = NATIVE_SRT_COMMAND_POLICY_PRESETS.map(preset =>
    serializeNativeSrtCommandPolicy(resolveNativeSrtCommandPolicy(preset)),
  );
  assert.deepEqual(serialized, [
    '{"version":1,"preset":"restricted","network":{"outbound":"allowlist","allowLocalBinding":false,"allowAllUnixSockets":false}}',
    '{"version":1,"preset":"restricted-local","network":{"outbound":"allowlist","allowLocalBinding":true,"allowAllUnixSockets":false,"allowOwnedUnixSockets":true}}',
    '{"version":1,"preset":"trusted-vm","network":{"outbound":"unrestricted","allowLocalBinding":true,"allowAllUnixSockets":true}}',
    '{"version":1,"preset":"full","network":{"outbound":"unrestricted","allowLocalBinding":true,"allowAllUnixSockets":false,"allowOwnedUnixSockets":true},"filesystem":{"read":"host"}}',
  ]);
});

test('serialized policy is stable and includes effective controls', () => {
  const first = serializeNativeSrtCommandPolicy(
    resolveNativeSrtCommandPolicy('trusted-vm'),
  );
  const second = serializeNativeSrtCommandPolicy(
    resolveNativeSrtCommandPolicy('trusted-vm'),
  );
  assert.equal(first, second);
  assert.match(first, /"outbound":"unrestricted"/);
  assert.match(first, /"allowLocalBinding":true/);
  assert.match(first, /"allowAllUnixSockets":true/);
});
