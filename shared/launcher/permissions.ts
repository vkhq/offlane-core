// What the launcher needs macOS to let it do. No imports, so main, Settings
// and the unit tests all load it.

export const PERMISSIONS = [
  'accessibility',
  'finder',
  'system-events',
  'bluetooth',
  'screen-recording',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export interface PermissionRow {
  name: Permission;
  /** 'unknown' when macOS can't say: the app isn't running. */
  state: 'granted' | 'denied' | 'unasked' | 'unknown';
}

/** What each is called, and for. */
export const PERMISSION_TEXT: Record<
  Permission,
  { label: string; note: string }
> = {
  accessibility: {
    label: 'Accessibility',
    note: 'To paste from Clipboard History straight into the app you are in, to search and use its menus, to quit apps as their last window closes, and to dismiss notifications. Without it, what you pick is only copied.',
  },
  finder: {
    label: 'Automation: Finder',
    note: 'To start with the files you have selected in Finder, and to empty the Trash.',
  },
  'system-events': {
    label: 'Automation: System Events',
    note: 'For Toggle Dark Mode, Restart, Shut Down and Log Out.',
  },
  bluetooth: {
    label: 'Bluetooth',
    note: 'To turn Bluetooth off while your Mac sleeps, and back on as it wakes.',
  },
  'screen-recording': {
    label: 'Screen Recording',
    note: 'To show pictures of your windows in Window List, and the names of those on other Spaces.',
  },
};
