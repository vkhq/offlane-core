// SPDX-License-Identifier: GPL-3.0-or-later
// VPN: the VPNs set up on this Mac, read with `scutil` once the list opens,
// each saying whether it is connected. ↵ connects one or disconnects it,
// asked twice and only for a press in the panel: every row is handed out
// for one show under a random id, so no link, hotkey, script or AI app can
// name one. A VPN is asked for by the id macOS gave it, never by its name.
// Once asked, it is read again every second, while the list shows, until
// it has connected or given up. Running `scutil` to connect is passed in
// with no default, so a test never changes the Mac it runs on. What each
// row says is decided in shared/system/vpn.ts. No Electron import.
import { Confirm } from '../../../shared/launcher/confirm';
import type {
  ActionDescriptor,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import type { ViewSection } from '../../../shared/launcher/views';
import { type EndFrom, mayEndFrom } from '../../../shared/system/endProcess';
import {
  type Vpn,
  vpnArgs,
  vpnCommand,
  vpnMoveOf,
  VPN_GRACE_MS,
  VPN_POLL_MS,
  VPN_SETTING,
  vpnSettled,
  vpnText,
  VPN_WATCH_MS,
} from '../../../shared/system/vpn';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** What the person is told of a press that wasn't in the panel. */
export const VPN_BY_HAND = 'A VPN can only be connected from the launcher';

export interface VpnListDeps {
  /** The VPNs as they are now; it rejects where they can't be read. */
  list: () => Promise<Vpn[]>;
  /** Runs `scutil` with these arguments; whether it went through. No
   *  default: a test must give a fake. */
  scutil: (args: readonly string[]) => Promise<boolean>;
  /** Opens a System Settings pane. */
  openSetting: (url: string) => Promise<RunResult>;
  views: Pick<Views, 'push' | 'patch'>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** The list open now. */
interface Session {
  viewId: string;
  vpns: Vpn[];
  /** The row that opens the settings. */
  settingsId: string;
  stopped: boolean;
}

export class VpnList implements ProcessList {
  /** Each VPN's row id this show, by its id, and each row's VPN id. */
  private readonly ids = new Map<string, string>();
  private readonly vpnIds = new Map<string, string>();
  private session: Session | null = null;
  private readonly confirm: Confirm;
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: VpnListDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Reads the VPNs, and opens the list. */
  async open(): Promise<RunResult> {
    const opened = ++this.opened;
    let vpns: Vpn[];
    try {
      vpns = await this.deps.list();
    } catch (error) {
      console.error('[launcher] The VPNs couldn’t be read:', error);
      return note('Your VPNs couldn’t be read', true);
    }
    if (opened !== this.opened) return { kind: 'done', hide: false };
    this.stop();
    this.ids.clear();
    this.vpnIds.clear();
    const session: Session = {
      viewId: '',
      vpns,
      settingsId: newProcessRowId(),
      stopped: false,
    };
    this.session = session;
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'VPN',
      searchPlaceholder: 'Search VPNs…',
      sections: this.sections(session),
    });
    session.viewId = pushed.viewId;
    return pushed;
  }

  private idOf(vpn: Vpn): string {
    let id = this.ids.get(vpn.id);
    if (id === undefined) {
      id = newProcessRowId();
      this.ids.set(vpn.id, id);
      this.vpnIds.set(id, vpn.id);
    }
    return id;
  }

  private sections(session: Session): ViewSection[] {
    const settings: LauncherItem = {
      id: session.settingsId,
      source: 'process',
      title: 'VPN Settings',
      subtitle:
        session.vpns.length === 0
          ? 'No VPN is set up on this Mac'
          : 'Add a VPN, or change one',
      enter: 'Open VPN Settings',
      label: 'Setting',
      actions: ['open'],
    };
    return [
      {
        title: 'Your VPNs',
        items: session.vpns.map((vpn) => ({
          id: this.idOf(vpn),
          source: 'process',
          title: vpn.name,
          subtitle: vpnText(vpn, session.vpns),
          command: vpnCommand(vpn),
          enter: vpnMoveOf(vpn.state) === 'connect' ? 'Connect' : 'Disconnect',
          label: 'VPN',
          actions: ['run'],
        })),
      },
      { title: 'Settings', items: [settings] },
    ];
  }

  private vpnOf(itemId: string): Vpn | null {
    const id = this.vpnIds.get(itemId);
    return this.session?.vpns.find((one) => one.id === id) ?? null;
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return itemId === this.session?.settingsId || this.vpnOf(itemId) !== null;
  }

  actions(itemId: string): ActionDescriptor[] {
    if (itemId === this.session?.settingsId) {
      return [
        {
          id: 'open',
          title: 'Open VPN Settings',
          group: 'main',
          shortcut: '↵',
        },
      ];
    }
    const vpn = this.vpnOf(itemId);
    if (!vpn) throw new Error('Unknown item');
    return [
      {
        id: 'run',
        title: vpnMoveOf(vpn.state) === 'connect' ? 'Connect' : 'Disconnect',
        group: 'main',
        shortcut: '↵',
      },
    ];
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const session = this.session;
    if (session && run.itemId === session.settingsId) {
      if (run.action !== 'open') throw new Error('Not an action for this row');
      return this.deps.openSetting(VPN_SETTING);
    }
    const vpn = this.vpnOf(run.itemId);
    if (!vpn || !session || run.action !== 'run') {
      throw new Error('Not an action for this row');
    }
    // Connecting is only ever by hand, from the panel, and asked twice.
    if (!mayEndFrom(from)) return note(VPN_BY_HAND, true);
    const move = vpnMoveOf(vpn.state);
    if (!this.confirm.ask(`${move}\n${run.itemId}`)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast:
          move === 'connect'
            ? `Press ↵ again to connect to ${vpn.name}`
            : `Press ↵ again to disconnect from ${vpn.name}`,
      };
    }
    const args = vpnArgs(move, vpn.id);
    if (!args) throw new Error('Not an action for this row');
    let asked = false;
    try {
      asked = await this.deps.scutil(args);
    } catch (error) {
      console.error('[launcher] A VPN couldn’t be asked:', error);
    }
    if (!asked) {
      return note(
        move === 'connect'
          ? `${vpn.name} couldn’t be connected`
          : `${vpn.name} couldn’t be disconnected`,
        true,
      );
    }
    this.watch(session, vpn.id, move).catch((error: unknown) => {
      console.error('[launcher] A VPN couldn’t be watched:', error);
    });
    return note(
      move === 'connect'
        ? `Connecting to ${vpn.name}…`
        : `Disconnecting from ${vpn.name}…`,
    );
  }

  /** Reads the VPNs again while the list shows, until the one asked for
   *  has settled or the time is up, showing each reading. */
  private async watch(
    session: Session,
    id: string,
    move: 'connect' | 'disconnect',
  ): Promise<void> {
    const wait =
      this.deps.wait ??
      ((ms: number) =>
        new Promise<void>((done) => {
          setTimeout(done, ms).unref();
        }));
    for (let waited = 0; waited < VPN_WATCH_MS; waited += VPN_POLL_MS) {
      await wait(VPN_POLL_MS);
      if (session.stopped || this.session !== session) return;
      let vpns: Vpn[];
      try {
        vpns = await this.deps.list();
      } catch {
        return;
      }
      if (session.stopped || this.session !== session) return;
      session.vpns = vpns;
      const open = this.deps.views.patch(session.viewId, {
        op: 'set-items',
        payload: this.sections(session),
      });
      if (!open) return;
      const vpn = vpns.find((one) => one.id === id);
      if (!vpn) return;
      // Settled as asked, or, once macOS has had a few seconds to start,
      // settled otherwise: a first reading may not show the change yet.
      const settled = vpnSettled(move, vpn.state);
      if (settled === true) return;
      if (settled === false && waited + VPN_POLL_MS >= VPN_GRACE_MS) return;
    }
  }

  /** The list is no longer seen: it is read no more. */
  stop(): void {
    if (this.session) this.session.stopped = true;
  }

  /** The panel has hidden: nothing is read, and no row runs again. */
  clear(): void {
    this.opened += 1;
    this.stop();
    this.session = null;
    this.ids.clear();
    this.vpnIds.clear();
  }
}

const note = (toast: string, slow = false): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  ...(slow && { slow: true }),
});
