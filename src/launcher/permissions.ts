// What macOS lets the launcher do, and asking for it. No Electron import:
// what asks is passed in, so unit tests can load it.
import {
  type Permission,
  PERMISSIONS,
  type PermissionRow,
} from '../../shared/launcher/permissions';
import { readBluetoothAccess } from '../../shared/launcher/bluetoothSleep';
import type { LauncherNative } from '../native/launcher';

const APPS = {
  finder: 'com.apple.finder',
  'system-events': 'com.apple.systemevents',
} as const;

/** Where System Settings lists each. */
const PANES = {
  accessibility: 'Privacy_Accessibility',
  automation: 'Privacy_Automation',
  bluetooth: 'Privacy_Bluetooth',
  'screen-recording': 'Privacy_ScreenCapture',
} as const;

export interface PermissionDeps {
  native: () => LauncherNative | null;
  /** Whether Offlane has Accessibility; has macOS ask, if `ask`. */
  trusted: (ask: boolean) => boolean;
  /** Has macOS ask whether Offlane may control Finder. */
  askFinder: () => Promise<unknown>;
  openUrl: (url: string) => Promise<void>;
}

export class Permissions {
  constructor(private readonly deps: PermissionDeps) {}

  list(): PermissionRow[] {
    return PERMISSIONS.map((name) => ({ name, state: this.state(name) }));
  }

  /** Whether one is allowed now, without asking. */
  granted(name: Permission): boolean {
    return this.state(name) === 'granted';
  }

  private state(name: Permission): PermissionRow['state'] {
    if (name === 'accessibility') {
      return this.deps.trusted(false) ? 'granted' : 'denied';
    }
    if (name === 'bluetooth') {
      return readBluetoothAccess(this.deps.native()?.bluetoothAccess?.());
    }
    if (name === 'screen-recording') {
      // macOS says only whether it is allowed, not whether it was asked.
      const allowed = this.deps.native()?.screenRecordingAccess?.();
      return allowed === undefined ? 'unknown' : allowed ? 'granted' : 'denied';
    }
    return this.deps.native()?.automation(APPS[name]) ?? 'unknown';
  }

  /** Asks for one, or shows where it can be changed; `name` is from the page,
   *  and untrusted. */
  async request(name: unknown): Promise<void> {
    const wanted = PERMISSIONS.find((one) => one === name);
    if (!wanted) throw new Error('Not a permission');
    if (wanted === 'accessibility') {
      // The first time macOS asks; after that only Settings can change it.
      if (!this.deps.trusted(true)) await this.show('accessibility');
      return;
    }
    if (wanted === 'bluetooth') {
      // The first time macOS asks; after that only Settings can change it.
      const asked =
        this.state('bluetooth') === 'unasked' &&
        this.deps.native()?.askBluetoothAccess?.() === true;
      if (!asked) await this.show('bluetooth');
      return;
    }
    if (wanted === 'screen-recording') {
      // The first time macOS asks; after that only Settings can change it.
      if (this.deps.native()?.askScreenRecording?.() !== true) {
        await this.show('screen-recording');
      }
      return;
    }
    if (wanted === 'finder' && this.state('finder') === 'unasked') {
      // Its answer may be minutes off.
      void this.deps.askFinder();
      return;
    }
    await this.show('automation');
  }

  private show(pane: keyof typeof PANES): Promise<void> {
    return this.deps.openUrl(
      `x-apple.systempreferences:com.apple.preference.security?${PANES[pane]}`,
    );
  }
}
