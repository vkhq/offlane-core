// SPDX-License-Identifier: GPL-3.0-or-later
// Background Services: the person's own LaunchAgents, Homebrew's among
// them, read once the list opens, each saying whether launchd has it
// running. ↵ stops a loaded one or starts one that isn't; ⌘K restarts it,
// or puts it back as it was before Offlane first stopped or started it.
// Each is asked twice, and only for a press in the panel: every row is
// handed out for one show under a random id, so no link, hotkey, script or
// AI app can name one. Apple's, Offlane's own and the Mac's own services
// are never listed: those need an administrator. A stopped service starts
// again when the person next logs in, as launchd loads it then; its file
// is never changed. Running `launchctl` is passed in with no default, so
// a test never changes the Mac it runs on. What each row says is decided
// in shared/system/services.ts. No Electron import.
import { actionTitle } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import type {
  ActionDescriptor,
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../../shared/launcher/types';
import { type EndFrom, mayEndFrom } from '../../../shared/system/endProcess';
import {
  type AgentFile,
  isLoaded,
  type KeptService,
  type LaunchListed,
  putBackMove,
  type Service,
  serviceArgs,
  serviceCommand,
  type ServiceMove,
  serviceName,
  serviceOffers,
  serviceQuestion,
  serviceSaid,
  servicesOf,
  type ServiceState,
  serviceText,
  toggleOf,
} from '../../../shared/system/services';
import {
  newProcessRowId,
  type ProcessList,
  type ProcessRun,
} from '../system/processLists';
import type { Views } from '../views';

/** What the person is told of a press that wasn't in the panel. */
export const SERVICE_BY_HAND =
  'Background services can only be changed from the launcher';

export interface BackgroundServicesDeps {
  /** The person's own LaunchAgents. */
  agents: () => Promise<AgentFile[]>;
  /** What launchd has loaded, by label; it rejects where it can't say. */
  listed: () => Promise<Map<string, LaunchListed>>;
  /** Runs `launchctl` with these arguments; whether it went through. No
   *  default: a test must give a fake. */
  launchctl: (args: readonly string[]) => Promise<boolean>;
  uid: number;
  /** What was kept of each service before Offlane first changed it. */
  kept: {
    get: () => readonly KeptService[];
    set: (kept: KeptService[]) => void;
  };
  /** Shows a file in Finder. */
  reveal: (path: string) => Promise<void>;
  copy: (text: string) => void;
  views: Pick<Views, 'push' | 'patch'>;
  now?: () => number;
}

/** The order rows are in: running first, then waiting, then stopped. */
const ORDER: Record<ServiceState, number> = {
  running: 0,
  loaded: 1,
  stopped: 2,
};

/** How launchd has a service now. */
type Now = Pick<Service, 'state' | 'pid'>;

/** The list open now. */
interface Session {
  viewId: string;
  services: Service[];
}

export class BackgroundServices implements ProcessList {
  /** Each row's id this show, by label, and each id's label. */
  private readonly ids = new Map<string, string>();
  private readonly labels = new Map<string, string>();
  private session: Session | null = null;
  private readonly busy = new Set<string>();
  private readonly confirm: Confirm;
  /** Counts each open and each hide, so a read that ends after either is
   *  dropped rather than handed out. */
  private opened = 0;

  constructor(private readonly deps: BackgroundServicesDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Every service as it is now; it rejects where launchd can't say. */
  private async read(): Promise<Service[]> {
    const [agents, listed] = await Promise.all([
      this.deps.agents(),
      this.deps.listed(),
    ]);
    return servicesOf(agents, listed);
  }

  /** Reads the services, and opens the list. */
  async open(): Promise<RunResult> {
    const opened = ++this.opened;
    let services: Service[];
    try {
      services = await this.read();
    } catch (error) {
      console.error('[launcher] Background services couldn’t be read:', error);
      return note('Background services couldn’t be read', true);
    }
    if (opened !== this.opened) return { kind: 'done', hide: false };
    if (services.length === 0) {
      return note('Nothing of yours runs in the background');
    }
    this.ids.clear();
    this.labels.clear();
    const session: Session = { viewId: '', services };
    this.session = session;
    const pushed = this.deps.views.push({
      type: 'list',
      title: 'Background Services',
      searchPlaceholder: 'Search Services…',
      sections: this.sections(session),
    });
    session.viewId = pushed.viewId;
    return pushed;
  }

  private keptOf(label: string): KeptService | null {
    return this.deps.kept.get().find((one) => one.label === label) ?? null;
  }

  /** Keeps how a service was before it first changed, or forgets it. */
  private keep(label: string, kept: KeptService | null): void {
    this.deps.kept.set([
      ...this.deps.kept.get().filter((one) => one.label !== label),
      ...(kept ? [kept] : []),
    ]);
  }

  private idOf(label: string): string {
    let id = this.ids.get(label);
    if (id === undefined) {
      id = newProcessRowId();
      this.ids.set(label, id);
      this.labels.set(id, label);
    }
    return id;
  }

  private sections(session: Session) {
    const items = [...session.services]
      .sort(
        (a, b) =>
          ORDER[a.state] - ORDER[b.state] ||
          serviceName(a).localeCompare(serviceName(b), 'en') ||
          a.label.localeCompare(b.label, 'en'),
      )
      .map(
        (service): LauncherItem => ({
          id: this.idOf(service.label),
          source: 'process',
          title: serviceName(service),
          subtitle: serviceText(service),
          command: serviceCommand(service),
          enter: toggleOf(service.state) === 'stop' ? 'Stop' : 'Start',
          label: 'Service',
          actions: this.offers(service),
        }),
      );
    return [{ title: 'Your Services', items }];
  }

  private offers(service: Service): ActionId[] {
    return serviceOffers(service, this.keptOf(service.label));
  }

  private serviceOf(itemId: string): Service | null {
    const label = this.labels.get(itemId);
    return this.session?.services.find((one) => one.label === label) ?? null;
  }

  // ---- What the page asks

  has(itemId: string): boolean {
    return this.serviceOf(itemId) !== null;
  }

  actions(itemId: string): ActionDescriptor[] {
    const service = this.serviceOf(itemId);
    if (!service) throw new Error('Unknown item');
    const running = service.state === 'running';
    return this.offers(service).map((id, index) => ({
      id,
      title:
        id === 'run'
          ? toggleOf(service.state) === 'stop'
            ? 'Stop'
            : 'Start'
          : id === 'restart-app'
            ? running
              ? 'Restart'
              : 'Run Now'
            : id === 'undo'
              ? 'Put It Back'
              : id === 'reveal'
                ? 'Show in Finder'
                : actionTitle(id, 'process'),
      group: 'main',
      ...(index === 0 && { shortcut: '↵' }),
    }));
  }

  async run(run: ProcessRun, from: EndFrom): Promise<RunResult> {
    const service = this.serviceOf(run.itemId);
    if (!service || !this.offers(service).includes(run.action)) {
      throw new Error('Not an action for this row');
    }
    if (run.action === 'reveal') {
      await this.deps.reveal(service.path);
      return { kind: 'done', hide: true };
    }
    if (run.action === 'copy-pid') {
      if (service.pid === null) throw new Error('Not an action for this row');
      this.deps.copy(String(service.pid));
      return note('Process ID copied');
    }
    // Changing what runs is only ever by hand, from the panel, and asked
    // twice.
    if (!mayEndFrom(from)) return note(SERVICE_BY_HAND, true);
    if (this.busy.has(service.label)) return note('Changing it already…');
    const move: ServiceMove =
      run.action === 'undo'
        ? 'put-back'
        : run.action === 'restart-app'
          ? 'restart'
          : toggleOf(service.state);
    const name = serviceName(service);
    if (!this.confirm.ask(`${move}\n${run.itemId}`)) {
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: serviceQuestion(name, move, service.state),
      };
    }
    this.busy.add(service.label);
    try {
      return await this.change(service, move);
    } finally {
      this.busy.delete(service.label);
    }
  }

  /** A service as launchd has it now; null where that can't be read. */
  private async stateOf(service: Service): Promise<Now | null> {
    try {
      const listed = await this.deps.listed();
      const job = listed.get(service.label);
      return {
        state: !job ? 'stopped' : job.pid === null ? 'loaded' : 'running',
        pid: job?.pid ?? null,
      };
    } catch (error) {
      console.error('[launcher] Background services couldn’t be read:', error);
      return null;
    }
  }

  /** Makes a change: how it was is kept first, and launchd is read again
   *  after, to see that it held. */
  private async change(service: Service, move: ServiceMove): Promise<RunDone> {
    const name = serviceName(service);
    const read = await this.stateOf(service);
    if (read === null) return note(`${name} couldn’t be read`, true);
    const now = read.state;
    const kept = this.keptOf(service.label);
    // Changed meanwhile, by something else: what was asked may no longer
    // be what the person meant.
    if (
      move !== 'put-back' &&
      move !== 'restart' &&
      isLoaded(now) !== isLoaded(service.state)
    ) {
      this.refresh(service, read);
      return note(`${name} was changed meanwhile`, true);
    }
    const step = move === 'put-back' ? putBackMove(kept, now) : move;
    if (step === null) {
      this.keep(service.label, null);
      this.refresh(service, read);
      return note(`${name} is as it was already`);
    }
    const args = serviceArgs(step, this.deps.uid, service);
    if (!args) return note(`${name} can’t be changed here`, true);
    // How it was before Offlane first changed it, kept before anything is
    // done; a restart leaves it as it was.
    const first = step !== 'restart' && kept === null;
    if (first) {
      this.keep(service.label, {
        label: service.label,
        path: service.path,
        wasLoaded: isLoaded(now),
      });
    }
    let done = false;
    try {
      done = await this.deps.launchctl(args);
    } catch (error) {
      console.error('[launcher] A service couldn’t be changed:', error);
    }
    const reread = (await this.stateOf(service)) ?? read;
    const after = reread.state;
    const held =
      step === 'stop'
        ? !isLoaded(after)
        : step === 'start'
          ? isLoaded(after)
          : done;
    if (!held) {
      // Nothing changed, and launchctl said so: nothing is kept for it.
      // Where launchctl said it went through, launchd may not have
      // finished yet, so how it was stays kept to be put back.
      if (first && !done && isLoaded(after) === isLoaded(now)) {
        this.keep(service.label, null);
      }
      this.refresh(service, reread);
      return note(`${name} couldn’t be ${PAST[step]}`, true);
    }
    // Back as it was before Offlane first changed it: nothing to put back.
    const keptNow = this.keptOf(service.label);
    if (keptNow && keptNow.wasLoaded === isLoaded(after)) {
      this.keep(service.label, null);
    }
    this.refresh(service, reread);
    return note(serviceSaid(name, move, after));
  }

  /** Shows a service as it is now, in the list if it is still open. */
  private refresh(service: Service, now: Now): void {
    const session = this.session;
    if (!session) return;
    session.services = session.services.map((one) =>
      one.label === service.label ? { ...one, ...now } : one,
    );
    this.deps.views.patch(session.viewId, {
      op: 'set-items',
      payload: this.sections(session),
    });
  }

  /** The panel has hidden: no row runs again. */
  clear(): void {
    this.opened += 1;
    this.ids.clear();
    this.labels.clear();
    this.session = null;
  }
}

/** Each step, as what failed says it. */
const PAST: Record<'stop' | 'start' | 'restart', string> = {
  stop: 'stopped',
  start: 'started',
  restart: 'restarted',
};

const note = (toast: string, slow = false): RunDone => ({
  kind: 'done',
  hide: false,
  toast,
  ...(slow && { slow: true }),
});
