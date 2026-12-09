// SPDX-License-Identifier: GPL-3.0-or-later
// The tweaks there are, as the pane shows them. Each one's code is in
// src/tweaks/; this is only what it is called, what it needs and its
// settings, so the app's pages can load it. A tweak's id never changes once
// shipped: what the person turned on is kept by it.
import { EXPIRY_MINUTES } from '../launcher/clipboard/expiry';
import { NAME_OPTIONS } from '../launcher/characters/typing';
import { EXPANSION_OPTIONS } from '../launcher/expansions';
import { BUTTON_MAPPER_OPTIONS } from './buttonMapper';
import { COMBO_OPTIONS } from './comboKey';
import { FINDER_KEYS_OPTIONS } from './finderKeys';
import { CLICK_CHATTER_OPTIONS, KEY_CHATTER_OPTIONS } from './chatter';
import { SCROLL_SHAPING_OPTIONS } from './scrollShaping';
import type { TweakSpec } from './types';

/** Minutes, as the Empty the Clipboard choice says them. */
const minutes = (count: number): string =>
  count === 0 ? 'Never' : count === 1 ? '1 minute' : `${count} minutes`;

export const TIDY_LINKS: TweakSpec = {
  id: 'tidy-links',
  group: 'clipboard',
  title: 'Tidy Copied Links',
  detail:
    'Takes the tracking parts out of a link as you copy it, while Clipboard History is on.',
  needs: [],
};

export const CLIPBOARD_EXPIRY: TweakSpec = {
  id: 'clipboard-expiry',
  group: 'clipboard',
  title: 'Empty the Clipboard',
  detail:
    'Empties the clipboard a while after your last copy, or as your Mac sleeps or locks, while Clipboard History is on.',
  needs: [],
  options: [
    {
      id: 'after',
      label: 'Empty After',
      kind: 'dropdown',
      value: '5',
      options: EXPIRY_MINUTES.map((count) => ({
        value: String(count),
        label: minutes(count),
      })),
    },
    {
      id: 'onLock',
      label: 'Empty as the Mac sleeps or locks',
      kind: 'checkbox',
      value: false,
    },
  ],
};

export const BLUETOOTH_ASLEEP: TweakSpec = {
  id: 'bluetooth-asleep',
  group: 'everyday',
  title: 'Bluetooth Off While Asleep',
  detail: 'Turns Bluetooth off as your Mac sleeps, and back on as it wakes.',
  needs: ['bluetooth'],
};

export const CLOSE_LAST_WINDOW_QUITS: TweakSpec = {
  id: 'close-last-window-quits',
  group: 'windows',
  title: 'Close Last Window Quits',
  detail:
    'Quits an app as you close its last window, except the apps you keep open.',
  needs: ['accessibility'],
};

export const DISPLAY_LAYOUT_KEEPER: TweakSpec = {
  id: 'display-layout-keeper',
  group: 'displays',
  title: 'Display Layout Keeper',
  detail:
    'Keeps your displays arranged as they are when you turn this on, putting them back after sleep or a cable pulled.',
  needs: [],
};

export const DISK_IMAGE_INSTALLER: TweakSpec = {
  id: 'disk-image-installer',
  group: 'finder',
  title: 'Disk Image Installer',
  detail: 'Offers to move an app into Applications as you open its disk image.',
  needs: [],
};

export const PLAY_KEY_GUARD: TweakSpec = {
  id: 'play-key-guard',
  group: 'keyboard',
  title: 'Play Key Guard',
  detail:
    'Stops the play key opening Music when nothing is playing and no media app is open.',
  // Keeping a key from macOS needs a tap that may drop it.
  needs: ['input-monitoring', 'accessibility'],
  options: [
    {
      id: 'apps',
      label: 'Other Media Apps',
      kind: 'tags',
      value: '',
      placeholder: 'App names, with commas between',
    },
  ],
};

export const TYPED_EXPANSIONS: TweakSpec = {
  id: 'typed-expansions',
  group: 'keyboard',
  title: 'Typed Expansions',
  detail:
    'Replaces a snippet’s keyword with the snippet as you type it in any app, while the launcher is on.',
  needs: ['input-monitoring', 'accessibility'],
  options: EXPANSION_OPTIONS,
};

export const CHARACTER_NAMES: TweakSpec = {
  id: 'character-names',
  group: 'keyboard',
  title: 'Characters by Name',
  detail:
    'Type : and two letters of a name in any app to pick an emoji or symbol from a list, while the launcher is on.',
  // The list's keys are kept from the app, and the character is pasted.
  needs: ['input-monitoring', 'accessibility'],
  options: NAME_OPTIONS,
};

export const SPLIT_SCROLL: TweakSpec = {
  id: 'split-scroll',
  group: 'mouse',
  title: 'Split Scroll Direction',
  detail:
    'Makes a mouse wheel scroll the opposite way to your trackpad, so natural scrolling can stay on for the trackpad alone.',
  // Turning scrolling round needs a tap that may change it.
  needs: ['input-monitoring', 'accessibility'],
};

export const SCROLL_SHAPING: TweakSpec = {
  id: 'scroll-shaping',
  group: 'mouse',
  title: 'Scroll Shaping',
  detail:
    'Makes every notch of a mouse wheel scroll the same distance, or glide smoothly, however fast the wheel turns; a trackpad is left as it is.',
  // Changing scrolling, and gliding in a notch's place, need a tap that
  // may change and post it.
  needs: ['input-monitoring', 'accessibility'],
  options: SCROLL_SHAPING_OPTIONS,
};

export const HOLD_TO_QUIT: TweakSpec = {
  id: 'hold-to-quit',
  group: 'keyboard',
  title: 'Hold to Quit',
  detail:
    'Quits an app only once you hold ⌘Q for a moment, so a quick press by mistake does nothing.',
  // Keeping ⌘Q from the app needs a tap that may drop it.
  needs: ['input-monitoring', 'accessibility'],
  options: [
    {
      id: 'apps',
      label: 'Apps ⌘Q Goes Straight To',
      kind: 'tags',
      value: '',
      placeholder: 'App names, with commas between',
    },
  ],
};

export const COMBO_KEY: TweakSpec = {
  id: 'combo-key',
  group: 'keyboard',
  title: 'Combo Key',
  detail:
    'Makes one key act as ⌃⌥⌘ held together while you hold it, shown as ✦ in hotkeys.',
  // Holding a key for others changes what reaches the app.
  needs: ['input-monitoring', 'accessibility'],
  options: COMBO_OPTIONS,
};

export const CLICK_CHATTER_FILTER: TweakSpec = {
  id: 'click-chatter-filter',
  group: 'mouse',
  title: 'Double-Click Filter',
  detail:
    'Stops a worn mouse turning one click into two, by ignoring a press that comes too soon after the last.',
  // Keeping a click from the apps needs a tap that may drop it.
  needs: ['input-monitoring', 'accessibility'],
  options: CLICK_CHATTER_OPTIONS,
};

export const KEY_CHATTER_FILTER: TweakSpec = {
  id: 'key-chatter-filter',
  group: 'keyboard',
  title: 'Key Chatter Filter',
  detail:
    'Stops a worn key typing twice, by ignoring a press that comes too soon after the same key was let go of.',
  needs: ['input-monitoring', 'accessibility'],
  options: KEY_CHATTER_OPTIONS,
};

export const BUTTON_MAPPER: TweakSpec = {
  id: 'button-mapper',
  group: 'mouse',
  title: 'Button Mapper',
  detail:
    'Gives the middle and extra mouse buttons something to do, and makes back and forward work in every app.',
  // Keeping a button from the app needs a tap that may drop it, and
  // pressing a shortcut for it needs Accessibility.
  needs: ['input-monitoring', 'accessibility'],
  options: BUTTON_MAPPER_OPTIONS,
};

export const WINDOW_CYCLER: TweakSpec = {
  id: 'window-cycler',
  group: 'windows',
  title: 'Window Cycler',
  detail:
    'Hold ⌥ and press Tab to see every open window, and let go to switch to the one picked, with pictures of them when Screen Recording is allowed.',
  // Keeping ⌥Tab from the app needs a tap that may drop it, and bringing a
  // window forward needs Accessibility. Screen Recording only adds the
  // pictures, so it isn't needed to run.
  needs: ['input-monitoring', 'accessibility'],
  options: [
    {
      id: 'appKey',
      label: '⌥` cycles the front app’s windows',
      kind: 'checkbox',
      value: true,
    },
  ],
};

export const FILL_SCREEN_GREEN_BUTTON: TweakSpec = {
  id: 'fill-screen-green-button',
  group: 'windows',
  title: 'Fill Screen on the Green Button',
  detail:
    'Makes a window’s green button fill the screen instead of going full screen; click it again to put the window back, or hold ⌥ as you click for what macOS does.',
  // Keeping the click from the app needs a tap that may drop it, and
  // finding the button and moving the window need Accessibility.
  needs: ['input-monitoring', 'accessibility'],
};

export const FINDER_KEYS: TweakSpec = {
  id: 'finder-keys',
  group: 'finder',
  title: 'Finder Keys',
  detail:
    'In Finder, ⌘X then ⌘V moves files, F2 renames, and ⌘V saves a copied picture as a file, unless you are typing a name.',
  // Keeping the keys from Finder needs a tap that may drop them, and
  // pressing others in their place, and telling a name being typed from
  // the files, need Accessibility. Finder is asked for its folder only to
  // save a picture, and macOS asks the person about that the first time.
  needs: ['input-monitoring', 'accessibility'],
  options: FINDER_KEYS_OPTIONS,
};

export const DOCK_CLICK_HIDES: TweakSpec = {
  id: 'dock-click-hides',
  group: 'windows',
  title: 'Dock Click Hides',
  detail:
    'Clicking the Dock icon of the app in front hides it, as ⌘H does; hold ⌥ as you click for what macOS does.',
  // Keeping the click from the Dock needs a tap that may drop it, and
  // finding the icon under the pointer needs Accessibility.
  needs: ['input-monitoring', 'accessibility'],
};

export const EDGE_SNAP: TweakSpec = {
  id: 'edge-snap',
  group: 'windows',
  title: 'Drag to the Edge to Snap',
  detail:
    'Drag a window by its title bar to the top of the screen to fill it, to a side for half or to a corner for a quarter; hold ⌘ as you drag to leave it be.',
  // Following the drag needs the tap, and reading and moving the window
  // need Accessibility. Nothing is kept from any app.
  needs: ['input-monitoring', 'accessibility'],
};

/** Every tweak, in the order the pane lists each group's. */
export const TWEAK_SPECS: readonly TweakSpec[] = [
  BLUETOOTH_ASLEEP,
  TIDY_LINKS,
  CLIPBOARD_EXPIRY,
  PLAY_KEY_GUARD,
  TYPED_EXPANSIONS,
  CHARACTER_NAMES,
  SPLIT_SCROLL,
  SCROLL_SHAPING,
  BUTTON_MAPPER,
  HOLD_TO_QUIT,
  COMBO_KEY,
  KEY_CHATTER_FILTER,
  CLICK_CHATTER_FILTER,
  CLOSE_LAST_WINDOW_QUITS,
  WINDOW_CYCLER,
  FILL_SCREEN_GREEN_BUTTON,
  DOCK_CLICK_HIDES,
  EDGE_SNAP,
  DISPLAY_LAYOUT_KEEPER,
  DISK_IMAGE_INSTALLER,
  FINDER_KEYS,
];
