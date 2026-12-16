// SPDX-License-Identifier: GPL-3.0-or-later
// The settings each tool was last run with, from the launcher or its page,
// in userData/tool-settings.json: only the options its launch.ts says are
// worth remembering, never a password, a file, a text, a time or a box
// drawn on one file. Checked as it is read and again as it is used, so a
// file from before, or one changed by hand, can't put anything else in a
// run. No Electron import, so unit tests can load it.
import type { Launch, Values } from '../../shared/launcher/launch';
import { rememberable } from '../../shared/launcher/launch';
import type { Options, SettingValue } from '../../shared/tools';
import { engineOption, parseValues } from '../../shared/tools';
import { JsonFile } from './json-file';
import type { Opened } from './kept';
import { Watchers } from './watchers';

/** tool-settings.json, version 1. */
interface Saved {
  v: 1;
  /** Tool id → option key → value, the tool last run last. */
  tools: Record<string, Record<string, SettingValue>>;
}

/** The most tools kept: those run longest ago go first. */
export const MAX_TOOLS = 100;
/** The most options kept of one tool. */
export const MAX_KEYS = 16;
/** The longest text value kept. */
const MAX_TEXT = 200;

const TOOL_ID = /^[a-z0-9-]{1,64}$/;
const KEY = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

const empty = (): Saved => ({ v: 1, tools: {} });

export interface ToolSettingsDeps {
  /** A tool's launch.ts, which says which options are kept. */
  launchOf: (toolId: string) => Launch | undefined;
  /** A tool's options, which what is kept is checked against. */
  optionsOf: (toolId: string) => Options | undefined;
}

export class ToolSettings {
  private readonly file: JsonFile<Saved>;
  private data: Saved;
  private readonly watchers = new Watchers();

  constructor(
    filePath: string,
    private readonly deps: ToolSettingsDeps,
  ) {
    this.file = new JsonFile(filePath, 1000, { marker: 'v' }, () =>
      this.watchers.tell(),
    );
    this.data = clean(this.file.read(empty()));
  }

  /** What tool `toolId` last ran with, of what it remembers, each checked
   *  against its options as they are now; none if nothing is kept. */
  get(toolId: string): Values | undefined {
    if (!Object.hasOwn(this.data.tools, toolId)) return undefined;
    const kept = this.keep(toolId, this.data.tools[toolId]);
    return Object.keys(kept).length > 0 ? kept : undefined;
  }

  /** What every tool kept was last run with, each checked as `get` checks
   *  it: what a new page of it starts from. */
  all(): Record<string, Values> {
    return Object.fromEntries(
      Object.keys(this.data.tools).flatMap((toolId) => {
        const kept = this.get(toolId);
        return kept ? [[toolId, kept]] : [];
      }),
    );
  }

  /** Notes what a tool was run with, from the launcher or its page (which
   *  is untrusted): only what it remembers, checked. */
  note(toolId: unknown, values: unknown): void {
    if (typeof toolId !== 'string' || !TOOL_ID.test(toolId)) return;
    const kept = this.keep(toolId, values);
    if (Object.keys(kept).length === 0) return;
    const { [toolId]: _before, ...others } = this.data.tools;
    // The one run last goes last; the oldest go past the most kept.
    const tools = Object.entries(others).slice(-(MAX_TOOLS - 1));
    this.data = {
      v: 1,
      tools: { ...Object.fromEntries(tools), [toolId]: kept },
    };
    this.file.write(this.data);
  }

  /** Forgets every tool's settings (Settings › Storage). */
  clear(): void {
    this.data = empty();
    this.file.write(this.data);
    this.file.flush();
  }

  /** Writes any change at once: on quit. */
  flush(): void {
    this.file.flush();
  }

  /** Of `values`, read from elsewhere and so untrusted, what tool `toolId`
   *  would keep, as `note` keeps it; nothing for a tool there isn't. */
  checked(toolId: unknown, values: unknown): Values {
    if (typeof toolId !== 'string' || !TOOL_ID.test(toolId)) return {};
    return this.keep(toolId, values);
  }

  /**
   * Takes in each tool's settings from the Offlane folder, checked as `note`
   * checks them, beside what is kept here: a tool run here since keeps what
   * it was run with last, as that is the newer, and the folder's come
   * before the rest as run longer ago. Written at once.
   */
  takeIn(tools: Readonly<Record<string, unknown>>): void {
    const fromFolder: [string, Values][] = [];
    for (const [toolId, values] of Object.entries(tools)) {
      if (Object.hasOwn(this.data.tools, toolId)) continue;
      const kept = this.checked(toolId, values);
      if (Object.keys(kept).length === 0) continue;
      fromFolder.push([toolId, kept]);
    }
    // Made as pairs, so an id such as `__proto__` is refused above.
    const next = [...fromFolder, ...Object.entries(this.data.tools)];
    this.data = {
      v: 1,
      tools: Object.fromEntries(next.slice(-MAX_TOOLS)) as Saved['tools'],
    };
    this.file.write(this.data);
    this.file.flush();
  }

  /** How tool-settings.json was found at start. */
  found(): Opened['state'] {
    return this.file.found;
  }

  /** Calls `listener` at each change; gives what stops it. */
  watch(listener: () => void): () => void {
    return this.watchers.add(listener);
  }

  /** Of `raw`, the values tool `toolId` remembers, as its options take
   *  them: one they don't offer is left out, not taken as its default. */
  private keep(toolId: string, raw: unknown): Values {
    const launch = this.deps.launchOf(toolId);
    const options = this.deps.optionsOf(toolId);
    if (!options || !isObject(raw)) return {};
    // The engine chosen is always kept, whatever else the tool keeps.
    const engine = engineOption(options)?.[0];
    const keys = [
      ...(launch?.remember ?? []),
      ...(engine && !launch?.remember?.includes(engine) ? [engine] : []),
    ];
    if (keys.length === 0) return {};
    const parsed = parseValues(options, raw) as Values;
    const kept: Values = {};
    for (const key of keys) {
      if (!rememberable(options, key) || !Object.hasOwn(raw, key)) continue;
      // A slider is a share, 0 to 100, whatever a page or the file says.
      const value = parsed[key];
      if (
        options[key].kind === 'slider' &&
        (typeof value !== 'number' || value < 0 || value > 100)
      ) {
        continue;
      }
      if (value === raw[key]) kept[key] = value;
    }
    return kept;
  }
}

/** What was read, made safe: a file of another version, or not one at
 *  all, starts fresh; anything but plain values under plain keys is left
 *  out, and only so many. Never throws. */
function clean(read: unknown): Saved {
  if (!isObject(read) || read.v !== 1 || !isObject(read.tools)) return empty();
  const tools: Saved['tools'] = {};
  for (const [toolId, values] of Object.entries(read.tools).slice(-MAX_TOOLS)) {
    if (!TOOL_ID.test(toolId) || !isObject(values)) continue;
    const kept = Object.entries(values)
      .filter(
        (entry): entry is [string, SettingValue] =>
          KEY.test(entry[0]) && isValue(entry[1]),
      )
      .slice(0, MAX_KEYS);
    if (kept.length > 0) tools[toolId] = Object.fromEntries(kept);
  }
  return { v: 1, tools };
}

const isValue = (value: unknown): value is SettingValue =>
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && value.length <= MAX_TEXT);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
