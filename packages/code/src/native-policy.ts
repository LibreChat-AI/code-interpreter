export const NATIVE_SRT_COMMAND_POLICY_PRESETS = [
  'restricted',
  'restricted-local',
  'trusted-vm',
  'full',
] as const;

export type NativeSrtCommandPolicyPreset =
  typeof NATIVE_SRT_COMMAND_POLICY_PRESETS[number];

export interface NativeSrtCommandPolicy {
  version: 1;
  preset: NativeSrtCommandPolicyPreset;
  network: {
    outbound: 'allowlist' | 'unrestricted';
    allowLocalBinding: boolean;
    allowAllUnixSockets: boolean;
    /**
     * Unix sockets only beneath the command's own workspace and private scratch
     * directory. Enforced by Seatbelt on macOS; the Linux runtime cannot filter
     * sockets by path, so there they all stay blocked. Absent, never `false`, on
     * presets without it, so their serialized policy and digest do not change.
     */
    allowOwnedUnixSockets?: true;
  };
  /**
   * `host`: commands read the whole disk except the credential locations in
   * `host-access.ts`, instead of having the home directory hidden. Writes stay
   * confined to the workspace and private scratch. Absent on other presets.
   */
  filesystem?: { read: 'host' };
}

const PRESETS: Record<NativeSrtCommandPolicyPreset, NativeSrtCommandPolicy> = {
  restricted: {
    version: 1,
    preset: 'restricted',
    network: {
      outbound: 'allowlist',
      allowLocalBinding: false,
      allowAllUnixSockets: false,
    },
  },
  'restricted-local': {
    version: 1,
    preset: 'restricted-local',
    network: {
      outbound: 'allowlist',
      allowLocalBinding: true,
      allowAllUnixSockets: false,
      allowOwnedUnixSockets: true,
    },
  },
  'trusted-vm': {
    version: 1,
    preset: 'trusted-vm',
    network: {
      outbound: 'unrestricted',
      allowLocalBinding: true,
      allowAllUnixSockets: true,
    },
  },
  full: {
    version: 1,
    preset: 'full',
    network: {
      outbound: 'unrestricted',
      allowLocalBinding: true,
      allowAllUnixSockets: false,
      allowOwnedUnixSockets: true,
    },
    filesystem: { read: 'host' },
  },
};

function isPreset(value: unknown): value is NativeSrtCommandPolicyPreset {
  return (
    typeof value === 'string' &&
    NATIVE_SRT_COMMAND_POLICY_PRESETS.some((preset) => preset === value)
  );
}

/** Resolve a named convenience preset into the explicit policy SRT enforces. */
export function resolveNativeSrtCommandPolicy(
  preset: unknown = 'restricted',
): NativeSrtCommandPolicy {
  if (!isPreset(preset)) {
    throw new Error(
      'Native SRT command policy preset must be restricted, restricted-local, trusted-vm, or full',
    );
  }
  const policy = PRESETS[preset];
  return {
    ...policy,
    network: { ...policy.network },
    ...(policy.filesystem ? { filesystem: { ...policy.filesystem } } : {}),
  };
}

/** Validate a programmatic policy and return canonical preset-owned values. */
export function normalizeNativeSrtCommandPolicy(
  policy?: NativeSrtCommandPolicy,
): NativeSrtCommandPolicy {
  const normalized = resolveNativeSrtCommandPolicy(
    policy?.preset ?? 'restricted',
  );
  if (
    policy !== undefined &&
    (policy.version !== normalized.version ||
      policy.network?.outbound !== normalized.network.outbound ||
      policy.network?.allowLocalBinding !==
        normalized.network.allowLocalBinding ||
      policy.network?.allowAllUnixSockets !==
        normalized.network.allowAllUnixSockets ||
      policy.network?.allowOwnedUnixSockets !==
        normalized.network.allowOwnedUnixSockets ||
      policy.filesystem?.read !== normalized.filesystem?.read)
  ) {
    throw new Error('Native SRT command policy does not match its preset');
  }
  return normalized;
}

/** Stable policy material used in the bridge capability digest. */
export function serializeNativeSrtCommandPolicy(
  policy: NativeSrtCommandPolicy,
): string {
  return JSON.stringify(normalizeNativeSrtCommandPolicy(policy));
}
