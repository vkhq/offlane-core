// SPDX-License-Identifier: GPL-3.0-or-later
// The input monitor: the one owner of the system-wide event tap. Features
// that watch keys give it their rules and get back only their own matches;
// none makes a tap of its own. Rules go down, matches come up.
//
// Each time a feature's rules change, every feature's are merged, checked
// (shared/input/rules.ts) and pushed down whole. The tap starts only when
// there is something to watch and macOS already allows what the rules need;
// it is never asked for a permission here unless `ask` is called, which is
// done only when the person turns on a feature that needs one.
//
// The tap is reached through `InputTap`, five calls and nothing more, so it
// can move to another process without this changing. No Electron import, so
// unit tests run it with a fake tap.
import {
  accessNeeded,
  type Checked,
  type InputAccess,
  type InputMatch,
  mergeRules,
  readInputReport,
  rulesAreEmpty,
  type RulesPart,
  splitId,
} from '../../shared/input/rules';

/** What the tap must offer: today the core's native part
 *  (src/native/input_tap.mm). */
export interface InputTap {
  inputAccess(): { listen: boolean; post: boolean };
  askInputAccess(what: InputAccess): boolean;
  startInputTap(rules: string, report: (report: unknown) => void): boolean;
  setInputRules(rules: string): boolean;
  stopInputTap(): void;
}

/** The tap, if a native part has every call it needs. */
export function inputTapOf(
  native: Partial<InputTap> | null | undefined,
): InputTap | null {
  return native?.inputAccess &&
    native.askInputAccess &&
    native.startInputTap &&
    native.setInputRules &&
    native.stopInputTap
    ? (native as InputTap)
    : null;
}

/** What a feature gives the monitor. */
export interface InputFeature {
  rules: RulesPart;
  /** One of its rules matched; the id is the feature's own. */
  match: (match: InputMatch) => void;
  /** Secure Input began or ended: while it is on, nothing typed matches. */
  secureInput?: (on: boolean) => void;
}

export interface InputMonitorDeps {
  /** The tap; null where this Mac has none. */
  tap: () => InputTap | null;
  log?: (message: string) => void;
}

export interface InputMonitorStatus {
  /** Whether this Mac has a tap at all. */
  available: boolean;
  /** What macOS allows now. */
  access: { listen: boolean; post: boolean };
  /** What the rules now need, and which of that macOS doesn't allow. */
  needs: InputAccess[];
  missing: InputAccess[];
  running: boolean;
  secureInput: boolean;
  /** How often macOS turned the tap off since it started. */
  restarts: number;
}

interface Running {
  /** Whether the tap may change and drop keys, not only watch them. */
  active: boolean;
  rules: string;
  /** Which start this is, so a report from an earlier one is ignored. */
  generation: number;
}

export class InputMonitor {
  private readonly features = new Map<string, InputFeature>();
  private running: Running | null = null;
  private generation = 0;
  private secure = false;
  private restarts = 0;

  constructor(private readonly deps: InputMonitorDeps) {}

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[input] ${message}`);
  }

  private parts(features = this.features): Map<string, RulesPart> {
    return new Map([...features].map(([owner, f]) => [owner, f.rules]));
  }

  /**
   * A feature's rules, in place of any it gave before, pushed down at once.
   * Refused, and nothing changed, if they are malformed or take a key
   * another feature already changes or drops.
   */
  set(owner: string, feature: InputFeature): Checked<void> {
    const next = new Map(this.features);
    next.set(owner, feature);
    const merged = mergeRules(this.parts(next));
    if (!merged.ok) return merged;
    this.features.set(owner, feature);
    this.sync();
    return { ok: true, value: undefined };
  }

  /** A feature turned off: its rules go, and the tap stops if it was the
   *  last one watching. */
  remove(owner: string): void {
    if (!this.features.delete(owner)) return;
    this.sync();
  }

  status(): InputMonitorStatus {
    const tap = this.deps.tap();
    let access = { listen: false, post: false };
    try {
      if (tap) access = readAccess(tap.inputAccess());
    } catch {
      // Not readable: shown as not allowed.
    }
    const merged = mergeRules(this.parts());
    const needs = merged.ok ? accessNeeded(merged.value) : [];
    return {
      available: tap !== null,
      access,
      needs,
      missing: needs.filter((what) => !access[what]),
      running: this.running !== null,
      secureInput: this.secure,
      restarts: this.restarts,
    };
  }

  /**
   * Has macOS ask the person for one permission, the first time. Only for
   * when the person turns on a feature that needs it; never at start.
   * Whether it is allowed now.
   */
  ask(what: InputAccess): boolean {
    const tap = this.deps.tap();
    if (!tap) return false;
    let allowed = false;
    try {
      allowed = tap.askInputAccess(what) === true;
    } catch (error) {
      this.log(`Permission couldn’t be asked for: ${describe(error)}`);
    }
    this.sync();
    return allowed;
  }

  /**
   * Starts, updates or stops the tap as the rules and macOS's permissions
   * now are: after any change of rules, and whenever a permission may have
   * been given since (as the app comes to the front, say).
   */
  sync(): void {
    const tap = this.deps.tap();
    const merged = mergeRules(this.parts());
    if (!tap || !merged.ok || rulesAreEmpty(merged.value)) {
      if (!merged.ok) this.log(`Rules refused: ${merged.error}`);
      this.halt();
      return;
    }
    const needs = accessNeeded(merged.value);
    try {
      const access = readAccess(tap.inputAccess());
      if (needs.some((what) => !access[what])) {
        this.halt();
        return;
      }
      const rules = JSON.stringify(merged.value);
      const active = needs.includes('post');
      if (this.running?.rules === rules) return;
      if (this.running?.active === active && tap.setInputRules(rules)) {
        this.running.rules = rules;
        return;
      }
      this.halt();
      const generation = ++this.generation;
      if (
        tap.startInputTap(rules, (report) => this.reported(generation, report))
      ) {
        this.running = { active, rules, generation };
      } else {
        this.log('The input monitor couldn’t start');
      }
    } catch (error) {
      this.log(`The input monitor failed: ${describe(error)}`);
      this.halt();
    }
  }

  /** The core is ending: the tap stops, and nothing is left watching. */
  stop(): void {
    this.features.clear();
    this.halt();
  }

  private halt(): void {
    const was = this.running;
    this.running = null;
    this.generation++;
    this.restarts = 0;
    if (this.secure) this.secureChanged(false);
    if (!was) return;
    try {
      this.deps.tap()?.stopInputTap();
    } catch (error) {
      this.log(`The input monitor couldn’t stop: ${describe(error)}`);
    }
  }

  private reported(generation: number, value: unknown): void {
    if (!this.running || generation !== this.running.generation) return;
    const report = readInputReport(value);
    if (!report) return;
    if (report.type === 'restarted') {
      this.restarts = report.count;
      this.log(
        `macOS turned the input monitor off; it was turned back on (${report.count} so far)`,
      );
      return;
    }
    if (report.type === 'secure') {
      if (report.on !== this.secure) this.secureChanged(report.on);
      return;
    }
    const split = splitId(report.id);
    const feature = split && this.features.get(split.owner);
    if (!split || !feature) return;
    try {
      feature.match({
        kind: report.kind,
        id: split.id,
        app: report.app,
        at: report.at,
      });
    } catch (error) {
      this.log(`${split.owner} failed on a match: ${describe(error)}`);
    }
  }

  private secureChanged(on: boolean): void {
    this.secure = on;
    for (const [owner, feature] of this.features) {
      try {
        feature.secureInput?.(on);
      } catch (error) {
        this.log(`${owner} failed on Secure Input: ${describe(error)}`);
      }
    }
  }
}

function readAccess(value: unknown): { listen: boolean; post: boolean } {
  const access = value as { listen?: unknown; post?: unknown } | null;
  return {
    listen: access?.listen === true,
    post: access?.post === true,
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
