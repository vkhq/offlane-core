// Commands for the Mac itself: what each is called, and which are asked for
// twice. How each is done is main's (features/system.ts). No imports, so
// main, the launcher page and the unit tests all load it.

export const SYSTEM_COMMANDS = [
  {
    id: 'command:system-sleep',
    title: 'Sleep',
    keywords: ['suspend', 'standby'],
  },
  {
    id: 'command:system-lock',
    title: 'Lock Screen',
    keywords: ['away', 'display off', 'turn off screen'],
  },
  {
    id: 'command:system-empty-trash',
    title: 'Empty Trash',
    keywords: ['bin', 'delete', 'rubbish'],
    confirm: true,
  },
  {
    id: 'command:system-eject',
    title: 'Eject All Disks',
    keywords: ['unmount', 'usb', 'drive', 'dmg', 'disk image'],
  },
  {
    id: 'command:system-volume-up',
    title: 'Volume Up',
    keywords: ['louder', 'sound'],
  },
  {
    id: 'command:system-volume-down',
    title: 'Volume Down',
    keywords: ['quieter', 'softer', 'sound'],
  },
  {
    id: 'command:system-mute',
    title: 'Toggle Mute',
    keywords: ['unmute', 'silence', 'sound', 'volume'],
  },
  {
    id: 'command:system-dark-mode',
    title: 'Toggle Dark Mode',
    keywords: ['light mode', 'appearance', 'theme'],
  },
  {
    id: 'command:system-hidden-files',
    title: 'Toggle Hidden Files',
    keywords: ['show dotfiles', 'finder', 'invisible'],
  },
  {
    id: 'command:system-restart',
    title: 'Restart',
    keywords: ['reboot'],
    confirm: true,
  },
  {
    id: 'command:system-shut-down',
    title: 'Shut Down',
    keywords: ['power off', 'turn off'],
    confirm: true,
  },
  {
    id: 'command:system-log-out',
    title: 'Log Out',
    keywords: ['sign out'],
    confirm: true,
  },
] as const satisfies readonly {
  id: string;
  title: string;
  keywords: readonly string[];
  confirm?: boolean;
}[];

export type SystemCommandId = (typeof SYSTEM_COMMANDS)[number]['id'];

const ids = new Set<string>(SYSTEM_COMMANDS.map(({ id }) => id));

export const isSystemCommand = (id: string): id is SystemCommandId =>
  ids.has(id);

/** The row that stands in for what macOS won't let Offlane do. */
export const AUTOMATION_REFUSED_ID = 'context:automation-refused';
