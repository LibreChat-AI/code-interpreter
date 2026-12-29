import type { WorkerProfile } from './worker-profile.js';

export const ACCESS_LEVELS = ['read', 'edit', 'run', 'full'] as const;
export type AccessLevel = typeof ACCESS_LEVELS[number];

type Grants = Pick<WorkerProfile, 'allowWorkspaceWrites' | 'allowWorkspaceCommands' | 'commandPolicy'>;

const GRANTS: Record<AccessLevel, Grants> = {
  read: { allowWorkspaceWrites: false, allowWorkspaceCommands: false },
  edit: { allowWorkspaceWrites: true, allowWorkspaceCommands: false },
  run: { allowWorkspaceWrites: true, allowWorkspaceCommands: true },
  full: { allowWorkspaceWrites: true, allowWorkspaceCommands: true, commandPolicy: 'full' },
};

export const ACCESS_SUMMARY: Record<AccessLevel, string> = {
  read: 'Look: read files in the folder',
  edit: 'Edit: read and change files in the folder',
  run: 'Edit and run: also run commands, with no internet and the rest of your home folder hidden',
  full: 'Full access: commands can use the internet and read most of this computer',
};

export function isAccessLevel(value: string): value is AccessLevel {
  return ACCESS_LEVELS.some(level => level === value);
}

export function accessGrants(level: AccessLevel): Grants {
  return { ...GRANTS[level] };
}

/** Profiles made with separate permission switches can hold a mix no level describes. */
export function accessLevelOf(profile: Grants): AccessLevel | undefined {
  return ACCESS_LEVELS.find(level => {
    const grants = GRANTS[level];
    return grants.allowWorkspaceWrites === profile.allowWorkspaceWrites &&
      grants.allowWorkspaceCommands === profile.allowWorkspaceCommands &&
      grants.commandPolicy === profile.commandPolicy;
  });
}

export function describeAccess(profile: Grants): string {
  const level = accessLevelOf(profile);
  if (level) return ACCESS_SUMMARY[level];
  return `Custom: file changes ${profile.allowWorkspaceWrites ? 'on' : 'off'}, commands ${profile.allowWorkspaceCommands ? 'on' : 'off'}`;
}

const MENU = `What may LibreChat do on this computer?

  1  Look           Read files in the folder you choose.
  2  Edit           Read and change files in that folder.
  3  Edit and run   Also run commands there. No internet, and the rest of
                    your home folder stays hidden from them.
  4  Full access    Commands can also use the internet and read most of this
                    computer. They still change files only in that folder.
                    The known places for saved keys, passwords, shell
                    history and browser data stay hidden.

`;

export interface AccessPrompts {
  ask(message: string): Promise<string>;
  write(message: string): void;
}

/** One question; Enter picks 3. Full access is typed out, so it is never a slip. */
export async function askAccess(prompts: AccessPrompts): Promise<AccessLevel> {
  prompts.write(MENU);
  for (;;) {
    const answer = (await prompts.ask('Choose 1-4 [3]: ')).toLowerCase();
    const level = answer === '' ? 'run' : ACCESS_LEVELS[Number(answer) - 1] ?? answer;
    if (!isAccessLevel(level)) {
      prompts.write('Enter a number from 1 to 4.\n');
      continue;
    }
    if (level !== 'full' || await confirmFullAccess(prompts)) return level;
  }
}

export async function confirmFullAccess(prompts: AccessPrompts): Promise<boolean> {
  prompts.write(
    '\nWith full access, a command can read files outside the folder and send them\n' +
    'over the internet. Known places for keys and passwords are hidden, but a\n' +
    'password in some other file, such as another project\'s .env, is not.\n',
  );
  if ((await prompts.ask('Type "full" to allow this: ')).toLowerCase() === 'full') return true;
  prompts.write('Full access was not chosen.\n\n');
  return false;
}
