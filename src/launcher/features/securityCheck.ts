// SPDX-License-Identifier: GPL-3.0-or-later
// Security Check: whether FileVault, the firewall, Gatekeeper and System
// Integrity Protection are on, each read once the list opens from the
// program macOS has for it, as the person's own user. Nothing is ever
// changed: each row opens its setting, and a sentence above them says
// what is off, naming only what was read. Rows are handed out for one show
// under random ids. What each says is decided in
// shared/system/security.ts. No Electron import, so unit tests load it.
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import {
  type Guard,
  guardText,
  SECURITY_CHECKS,
  securityCommand,
  type SecurityCheck,
  securitySaid,
} from '../../../shared/system/security';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

export interface SecurityCheckDeps {
  /** What a check's program printed; null where it couldn't be run. */
  read: (check: SecurityCheck) => Promise<string | null>;
  /** Opens a System Settings pane. */
  openSetting: (url: string) => Promise<RunResult>;
  views: Pick<Views, 'push'>;
}

/** What ↵ does on a check's row. */
const enterOf = (check: SecurityCheck) =>
  check.setting ? `Open ${check.title} Settings` : 'About It';

/** What a row opens: a check's setting, or none. */
type Opens = SecurityCheck | null;

export class SecurityCheckList implements ProcessList {
  private readonly rows = new Map<string, Opens>();
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: SecurityCheckDeps) {}

  /** Reads each protection, and opens the list. */
  async open(): Promise<RunResult> {
    const opened = ++this.opened;
    const read = await Promise.all(
      SECURITY_CHECKS.map(async (check) => {
        let guard: Guard = 'unknown';
        try {
          const text = await this.deps.read(check);
          if (text !== null) guard = check.read(text);
        } catch (error) {
          console.error('[launcher] A protection couldn’t be read:', error);
        }
        return { check, guard };
      }),
    );
    if (opened !== this.opened) return { kind: 'done', hide: false };
    this.rows.clear();
    const firstOff =
      read.find(({ guard, check }) => guard === 'off' && check.setting)
        ?.check ?? null;
    const row = (opens: Opens, item: Omit<LauncherItem, 'id'>) => {
      const id = newProcessRowId();
      this.rows.set(id, opens);
      return { id, ...item };
    };
    return this.deps.views.push({
      type: 'list',
      title: 'Security Check',
      sections: [
        {
          items: [
            row(firstOff, {
              source: 'process',
              title: securitySaid(read),
              ...(firstOff && { subtitle: `Open ${firstOff.title} Settings` }),
              ...(firstOff && { enter: enterOf(firstOff) }),
              label: 'Reading',
              actions: firstOff ? ['open'] : [],
            }),
          ],
        },
        {
          title: 'Protections',
          items: read.map(({ check, guard }) =>
            row(check, {
              source: 'process',
              title: check.title,
              subtitle: guardText(check, guard),
              command: securityCommand(check),
              enter: enterOf(check),
              label: 'Protection',
              actions: ['open'],
            }),
          ),
        },
      ],
    });
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.rows.has(itemId);
  }

  private offers(itemId: string): ActionId[] {
    if (!this.rows.has(itemId)) throw new Error('Unknown item');
    return this.rows.get(itemId) ? ['open'] : [];
  }

  actions(itemId: string): ActionDescriptor[] {
    const check = this.rows.get(itemId);
    return this.offers(itemId).map((id) => ({
      id,
      title: check ? enterOf(check) : 'About It',
      group: 'main',
      shortcut: '↵',
    }));
  }

  async run(run: ProcessRun): Promise<RunResult> {
    if (!this.offers(run.itemId).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    const check = this.rows.get(run.itemId) as SecurityCheck;
    if (!check.setting) {
      return note(`${check.title} is changed only from macOS Recovery`);
    }
    return this.deps.openSetting(check.setting);
  }

  /** The panel has hidden: no row runs again. */
  clear(): void {
    this.opened += 1;
    this.rows.clear();
  }
}

const note = (toast: string): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  slow: true,
});
