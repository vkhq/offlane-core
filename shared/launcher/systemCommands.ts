// Commands for the Mac itself: what each is called, and which are asked for
// twice. How each is done is main's (features/system.ts), and what the Mac
// answers is read in systemState.ts. No imports, so main, the launcher page
// and the unit tests all load it.

/** What Stay Awake is also found by: the words people use for it, and the
 *  program behind it. "don't" is matched however its apostrophe is typed,
 *  or left out, as matching ignores what isn't a letter or a digit. */
const AWAKE_WORDS = [
  'keep awake',
  'no sleep',
  'prevent sleep',
  "don't sleep",
  'caffeinate',
  'caffeine',
] as const;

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
  {
    id: 'command:system-quit-all',
    title: 'Quit All Apps',
    keywords: ['close everything', 'exit'],
    confirm: true,
  },
  {
    id: 'command:system-quit-all-keep',
    title: 'Quit All Apps: Apps to Keep',
    keywords: ['exceptions', 'except', 'leave open'],
  },
  {
    id: 'command:system-hide-all',
    title: 'Hide All Apps',
    keywords: ['windows', 'clear screen'],
  },
  {
    id: 'command:system-show-desktop',
    title: 'Show Desktop',
    keywords: ['windows aside', 'reveal'],
  },
  {
    id: 'command:system-screen-saver',
    title: 'Start Screen Saver',
    keywords: ['screensaver'],
  },
  {
    id: 'command:system-sleep-displays',
    title: 'Sleep Displays',
    keywords: ['screen off', 'monitor'],
  },
  {
    id: 'command:system-desktop-icons',
    title: 'Toggle Desktop Icons',
    keywords: ['hide', 'show', 'finder', 'clean desktop'],
    confirm: true,
  },
  {
    id: 'command:system-wifi',
    title: 'Toggle Wi-Fi',
    keywords: ['on', 'off', 'wireless', 'network', 'internet', 'wifi'],
  },
  {
    id: 'command:system-stay-awake',
    title: 'Stay Awake',
    keywords: [...AWAKE_WORDS],
  },
  {
    id: 'command:system-stay-awake-15m',
    title: 'Stay Awake for 15 Minutes',
    keywords: [...AWAKE_WORDS],
  },
  {
    id: 'command:system-stay-awake-1h',
    title: 'Stay Awake for 1 Hour',
    keywords: [...AWAKE_WORDS],
  },
  {
    id: 'command:system-stay-awake-3h',
    title: 'Stay Awake for 3 Hours',
    keywords: [...AWAKE_WORDS],
  },
  {
    id: 'command:system-stay-awake-app',
    title: 'Stay Awake While an App Runs',
    keywords: [...AWAKE_WORDS, 'until quit'],
  },
  {
    id: 'command:system-stay-awake-stop',
    title: 'Stop Staying Awake',
    keywords: ['allow sleep', 'keep awake off'],
  },
  {
    id: 'command:system-dnd-on',
    title: 'Do Not Disturb On',
    keywords: ['focus', 'dnd', 'silence notifications', 'quiet'],
  },
  {
    id: 'command:system-dnd-off',
    title: 'Do Not Disturb Off',
    keywords: ['focus', 'dnd', 'notifications'],
  },
  // Offlane's own windows for the Mac, and its connection test, which were
  // reached only from Settings and the menu bar.
  {
    id: 'command:system-activity-board',
    title: 'Activity Board',
    keywords: [
      'system monitor',
      'cpu',
      'processes',
      'memory',
      'usage',
      'performance',
    ],
  },
  {
    id: 'command:system-disk-tidy',
    title: 'Disk Tidy',
    keywords: [
      'disk space',
      'clean up',
      'free up space',
      'storage',
      'large files',
    ],
  },
  {
    id: 'command:system-speed-test',
    title: 'Speed Test',
    keywords: [
      'test connection',
      'internet speed',
      'network quality',
      'bandwidth',
      'wifi speed',
    ],
  },
  {
    id: 'command:system-auto-dark',
    title: 'Toggle Automatic Dark Mode',
    keywords: ['sunrise', 'sunset', 'night', 'appearance', 'theme'],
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
