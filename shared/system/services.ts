// SPDX-License-Identifier: GPL-3.0-or-later
// Background Services: what runs in the background for the person, from
// their own LaunchAgents (~/Library/LaunchAgents), Homebrew's among them,
// with whether launchd has each loaded and running. Never Apple's, never
// Offlane's own, and never the Mac's own services, which need an
// administrator. What `launchctl list` printed is read here, what each row
// says, which moves each offers, the arguments each is made with, and what
// is kept from before Offlane first changed one, so that Put It Back puts
// back exactly that. Pure: what was read is passed in, so every rule is
// tested from fixed texts. No Electron, Node or React imports.
import { type LaunchAgentFacts, programName } from '../tidy/apps';

/** The program behind the list, and how it is asked. */
export const LAUNCHCTL_FILE = '/bin/launchctl';
export const LAUNCHCTL_LIST_ARGS: readonly string[] = ['list'];

/** How long `launchctl` may take, and the most it may print. */
export const LAUNCHCTL_LIMIT_MS = 5000;
export const LAUNCHCTL_MAX_BYTES = 1024 * 1024;

/** The most agents listed: far more than anyone has. */
export const MOST_SERVICES = 200;

/** A job as `launchctl list` printed it. */
export interface LaunchListed {
  label: string;
  /** Its process, while it runs. */
  pid: number | null;
}

/**
 * What `launchctl list` printed, by label: a header, then a line for each
 * job loaded in the person's domain, "PID<tab>Status<tab>Label", where the
 * PID is "-" for one loaded but not running. Anything else is left out.
 */
export function readLaunchctlList(text: string): Map<string, LaunchListed> {
  const listed = new Map<string, LaunchListed>();
  for (const line of text.split('\n')) {
    const found = /^(-|\d+)\t(-|-?\d+)\t(\S.*)$/.exec(line.trimEnd());
    if (!found) continue;
    const pid = found[1] === '-' ? null : Number(found[1]);
    listed.set(found[3], {
      label: found[3],
      pid: pid !== null && pid > 0 ? pid : null,
    });
  }
  return listed;
}

/** A label launchd would take, which is safe as an argument: letters,
 *  digits and . _ @ -, never starting with "-". */
export const isServiceLabel = (label: unknown): label is string =>
  typeof label === 'string' &&
  label.length <= 200 &&
  /^[A-Za-z0-9_][A-Za-z0-9._@-]*$/.test(label);

/** Whether a service is loaded, and running. */
export type ServiceState = 'running' | 'loaded' | 'stopped';

/** One agent, as it is now. */
export interface Service {
  /** Its label: the plist's own, else its file's name. */
  label: string;
  /** Its plist, by its full path. */
  path: string;
  /** Its plist's file name. */
  file: string;
  facts: LaunchAgentFacts | null;
  state: ServiceState;
  pid: number | null;
}

/** An agent's plist as it was read: its file, and what it says, or null
 *  where it couldn't be read. */
export interface AgentFile {
  file: string;
  path: string;
  facts: LaunchAgentFacts | null;
}

/** The label an agent goes by: its plist's, else its file's name. */
export const labelOf = (file: string, facts: LaunchAgentFacts | null) =>
  facts?.label ?? file.replace(/\.plist$/i, '');

/** Each agent with its state, as `launchctl list` has it. */
export function servicesOf(
  agents: readonly AgentFile[],
  listed: ReadonlyMap<string, LaunchListed>,
): Service[] {
  return agents.slice(0, MOST_SERVICES).map(({ file, path, facts }) => {
    const label = labelOf(file, facts);
    const job = listed.get(label);
    return {
      label,
      path,
      file,
      facts,
      state: !job ? 'stopped' : job.pid === null ? 'loaded' : 'running',
      pid: job?.pid ?? null,
    };
  });
}

/** Homebrew's own agents, which `brew services` starts. */
const HOMEBREW = /^homebrew\.mxcl\.(.+)$/;

/** Whether a service is one of Homebrew's. */
export const isHomebrew = (service: Pick<Service, 'label'>) =>
  HOMEBREW.test(service.label);

/** What a service is called: Homebrew's by its formula, else the app or
 *  program it starts, else its label. Never its arguments, which may hold
 *  private text. */
export function serviceName(service: Pick<Service, 'label' | 'facts'>) {
  const brewed = HOMEBREW.exec(service.label)?.[1];
  if (brewed) return brewed;
  const program = service.facts?.program;
  return program ? programName(program) : service.label;
}

const STATE_TEXT: Record<ServiceState, string> = {
  running: 'Running',
  loaded: 'Waiting',
  stopped: 'Stopped',
};

/** What a row says under its name: how it is now, when it starts, whose
 *  it is, and its label, which tells any two rows apart. */
export function serviceText(service: Service): string {
  const { facts } = service;
  const when =
    facts === null
      ? null
      : facts.disabled
        ? 'Turned off'
        : facts.keepAlive
          ? 'Kept running'
          : facts.runAtLoad
            ? 'Starts at login'
            : 'Starts when asked';
  return [
    STATE_TEXT[service.state],
    ...(when ? [when] : []),
    // Its label, unless its name says as much.
    ...(isHomebrew(service)
      ? ['Homebrew']
      : serviceName(service) === service.label
        ? []
        : [service.label]),
  ].join(' · ');
}

/** What can be done to a service. */
export type ServiceMove = 'stop' | 'start' | 'restart' | 'put-back';

/** What ↵ does: a loaded one is stopped, any other started. */
export const toggleOf = (state: ServiceState): 'stop' | 'start' =>
  state === 'stopped' ? 'start' : 'stop';

/** What is kept of a service before Offlane first stopped or started it:
 *  whether launchd had it loaded. */
export interface KeptService {
  label: string;
  path: string;
  wasLoaded: boolean;
}

/** Whether a service's state is loaded, as kept. */
export const isLoaded = (state: ServiceState) => state !== 'stopped';

/** What putting a service back does, now: start what was loaded, stop
 *  what wasn't; null where it is as it was. */
export function putBackMove(
  kept: KeptService | null,
  state: ServiceState,
): 'stop' | 'start' | null {
  if (!kept || kept.wasLoaded === isLoaded(state)) return null;
  return kept.wasLoaded ? 'start' : 'stop';
}

/** What a service offers now, ↵ first: stop or start it, restart or run
 *  it now while it is loaded, and put it back while it isn't as it was. */
export function serviceOffers(
  service: Service,
  kept: KeptService | null,
): ('run' | 'restart-app' | 'undo' | 'reveal' | 'copy-pid')[] {
  return [
    'run',
    ...(isLoaded(service.state) ? (['restart-app'] as const) : []),
    ...(putBackMove(kept, service.state) ? (['undo'] as const) : []),
    'reveal',
    ...(service.pid !== null ? (['copy-pid'] as const) : []),
  ];
}

/** The arguments `launchctl` is given for a move, in the person's own
 *  domain: the plist by its full path to load or unload it, the label to
 *  restart it. Null for a label or a path that isn't safe to pass. */
export function serviceArgs(
  move: 'stop' | 'start' | 'restart',
  uid: number,
  service: Pick<Service, 'label' | 'path'>,
): string[] | null {
  if (!Number.isSafeInteger(uid) || uid < 0) return null;
  if (!isServiceLabel(service.label)) return null;
  if (!service.path.startsWith('/') || service.path.includes('\0')) {
    return null;
  }
  const domain = `gui/${uid}`;
  switch (move) {
    case 'stop':
      return ['bootout', domain, service.path];
    case 'start':
      return ['bootstrap', domain, service.path];
    case 'restart':
      return ['kickstart', '-k', `${domain}/${service.label}`];
  }
}

/** The terminal command a row stands for, as the footer shows it. */
export const serviceCommand = (service: Pick<Service, 'label'>) =>
  `launchctl list ${service.label}`;

/** What is said once a move has gone through. */
export function serviceSaid(
  name: string,
  move: ServiceMove,
  state: ServiceState,
): string {
  if (move === 'put-back') return `${name} is back as it was`;
  if (move === 'restart') {
    return state === 'running'
      ? `${name} was restarted`
      : `${name} was started, and has ended`;
  }
  if (move === 'stop') return `${name} is stopped until you log in again`;
  return state === 'running' ? `${name} is running` : `${name} is loaded`;
}

/** What the second press is asked with. */
export function serviceQuestion(
  name: string,
  move: ServiceMove,
  state: ServiceState,
): string {
  switch (move) {
    case 'stop':
      return state === 'running'
        ? `Press ↵ again to stop ${name}, which ends it`
        : `Press ↵ again to stop ${name}`;
    case 'start':
      return `Press ↵ again to start ${name}`;
    case 'restart':
      return `Press again to ${state === 'running' ? 'restart' : 'run'} ${name}`;
    case 'put-back':
      return `Press again to put ${name} back as it was`;
  }
}

/** What was kept, read back from disk: each service once, by a label and
 *  a path that may be passed. Anything else is left out. */
export function readKeptServices(read: unknown): KeptService[] {
  if (!Array.isArray(read)) return [];
  const kept: KeptService[] = [];
  for (const one of read as unknown[]) {
    if (!one || typeof one !== 'object') continue;
    const { label, path, wasLoaded } = one as Record<string, unknown>;
    if (!isServiceLabel(label) || typeof wasLoaded !== 'boolean') continue;
    if (typeof path !== 'string' || !path.startsWith('/')) continue;
    if (path.length > 4096 || path.includes('\0')) continue;
    if (kept.some((done) => done.label === label)) continue;
    kept.push({ label, path, wasLoaded });
    if (kept.length >= MOST_SERVICES) break;
  }
  return kept;
}
