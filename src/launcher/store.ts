// What the launcher remembers between launches, in userData/launcher.json:
// how often and how lately each item was used (frecency), which items each
// query prefix led to (affinity), the last sums copied, the links saved, items'
// aliases and hotkeys, what is to be done at a time (timers), and which
// scripts were approved to run. Written debounced and atomically by
// JsonFile; flushed on quit. No Electron import, so unit tests can load it.
import {
  type CalcAnswer,
  type CalcEntry,
  calcItemId,
  checkAnswer,
  MAX_CALC_HISTORY,
} from '../../shared/launcher/calc/types';
import {
  type Binding,
  type Bindings,
  readBindings,
} from '../../shared/launcher/bindings';
import {
  MAX_QUICKLINKS,
  type Quicklink,
  quicklinkItemId,
  readQuicklink,
} from '../../shared/launcher/quicklinks';
import {
  affinityKeys,
  AFFINITY_HALF_LIFE,
  bump,
  FRECENCY_HALF_LIFE,
  type FrecencyTable,
  isEntry,
  MAX_ENTRIES,
  prune,
  valueAt,
} from '../../shared/launcher/frecency';
import {
  DEFAULT_CLIPBOARD,
  isRetention,
  readExcluded,
} from '../../shared/launcher/clipboard';
import { isExpiryMinutes } from '../../shared/launcher/clipboard/expiry';
import { FILE_KINDS } from '../../shared/fileKinds';
import {
  cleanFolder,
  MAX_INDEX_FOLDERS,
} from '../../shared/launcher/fileIndex';
import {
  DEFAULT_HOTKEY,
  isValidAccelerator,
} from '../../shared/launcher/hotkey';
import { type Job, readJobs } from '../../shared/launcher/timers';
import {
  HINT_IDS,
  type HintId,
  HINT_OPENS,
  isHintId,
} from '../../shared/launcher/hints';
import {
  newWalkthrough,
  readWalkthrough,
  startingWalkthrough,
  type WalkthroughKept,
} from '../../shared/launcher/walkthrough';
import {
  isActionKey,
  MAX_HIDDEN,
  MAX_PINS,
  readIds,
  readItemIds,
} from '../../shared/launcher/pins';
import {
  DEFAULT_MOVE_KEYS,
  readMoveKeys,
} from '../../shared/launcher/moveKeys';
import { isDecimalSetting } from '../../shared/launcher/calc/numbers';
import { readNoMatchRows } from '../../shared/launcher/fallbacks';
import { isFaviconSource } from '../../shared/launcher/favicons';
import { isInputSourceId } from '../../shared/launcher/inputSource';
import { isMicrophoneUid, isSpeakKey } from '../../shared/launcher/speakToType';
import { isSpeakEngineId, isVocabulary } from '../../shared/launcher/speakText';
import {
  isEscapeKey,
  isInterfaceSize,
  isReturnAfter,
  isShowOn,
} from '../../shared/launcher/panel';
import { isStrictness, type Strictness } from '../../shared/launcher/rank';
import type { LauncherSettings } from '../../shared/launcher/types';
import { DEFAULT_ALERTS, readAlertSettings } from '../../shared/system/alerts';
import { gaugesOf } from '../../shared/system/gauges';
import {
  readTranslateKept,
  type TranslateKept,
} from '../../shared/launcher/translate';
import { readUsedReshapes, type ReshapeId } from '../../shared/text/reshape';
import { renameItems, renameList } from '../../shared/folder/scripts';
import {
  characterKept,
  type CharacterKept,
  clearRecents,
  NOTHING_KEPT,
} from '../../shared/launcher/characters/kept';
import {
  CHARACTER_BASE,
  type CharacterSet,
  characterSet,
} from '../../shared/launcher/characters/set';
import {
  DEFAULT_SCHEME_STATE,
  type SchemeState,
  schemeStateOf,
} from '../../shared/launcher/schemeList';
import {
  type DisplayPlace,
  readDisplays,
} from '../../shared/launcher/displays';
import {
  keepColour,
  type KeptColour,
  readKeptColours,
} from '../../shared/launcher/colourSampler';
import {
  IDLE_CLOSER_OFF,
  type IdleCloserKept,
  readIdleCloser,
} from '../../shared/launcher/idleCloser';
import {
  readWorkSessions,
  type WorkList,
  type WorkSessionsKept,
} from '../../shared/launcher/workSessions';
import { isGap } from '../../shared/windows/layout';
import { DEFAULT_GRID, isGridSide } from '../../shared/windows/grid';
import { readWindowSets, type WindowSets } from '../../shared/windows/saved';
import {
  type KeptSwitch,
  readKeptSwitches,
} from '../../shared/system/switches';
import {
  type KeptService,
  readKeptServices,
} from '../../shared/system/services';
import { type HeldProcess, readHeld } from '../../shared/system/holds';
import {
  readSound,
  SOUND_OFF,
  type SoundKept,
} from '../../shared/launcher/sound';
import { JsonFile } from '../storage/json-file';
import type { Opened } from '../storage/kept';
import { Watchers } from '../storage/watchers';

/** launcher.json, version 1. */
export interface LauncherData {
  v: 1;
  /** Item id → [score, time]. */
  frecency: FrecencyTable;
  /** Query prefix (1–4 characters) → item id → [score, time]. */
  affinity: Record<string, FrecencyTable>;
  /** File kind → tool id, or a tool's id and one of its choices
   *  ("convert-audio:wav") → [score, time]: what files of a kind are opened
   *  in, or had done to them. Never which files. */
  kindAffinity: Record<string, FrecencyTable>;
  /** The last calculations whose answer was copied, the latest first. */
  calcHistory: CalcEntry[];
  /** The links the person saved, the oldest first. */
  quicklinks: Quicklink[];
  /** The aliases and hotkeys given to items. */
  bindings: Bindings;
  /** What is to be done at a time. */
  jobs: Job[];
  /** Scripts approved to run: by their real path, the SHA-256 of what was
   *  approved. Anything else in the file isn't run without asking. */
  scriptApprovals: Record<string, string>;
  /** The key a script's id was a keyed hash of its path with, as base64,
   *  before ids came from places: kept so what was learnt of a script can
   *  follow it to its new id. */
  scriptKey?: string;
  /** The launcher's settings, as changed from their defaults. */
  settings: Partial<LauncherSettings>;
  /** What is kept at the top: items of the empty launcher, and, by kind of
   *  file, actions offered for it (a tool's id, or that and its choice's).
   *  Never which files. */
  pins: Pins;
  /** What the launcher never lists: items, and actions offered for files. */
  hidden: Hidden;
  /** The first-run hints done or dismissed, and how often the launcher
   *  has been opened, up to the number past which none shows. */
  hints: { done: HintId[]; opens: number };
  /** The first-run walkthrough: the step it is at, what was tried, and
   *  whether it is finished or was skipped. */
  walkthrough: WalkthroughKept;
  /** Translate: the language last translated into, and the pairs saved
   *  as commands. Never what was translated. */
  translate: TranslateKept;
  /** Character Finder: the characters used lately, the skin tone chosen
   *  and the person's own search words. */
  characters: CharacterKept;
  /** Reshape Text: the reshapes used last, the newest first. Never what
   *  was reshaped. */
  reshapes: ReshapeId[];
  /** Colour Schemes: the one in use, which of its two sets is used, and
   *  the person's own. Offlane's own are never kept. */
  schemes: SchemeState;
  /** The arrangement of this Mac's displays the person saved, to be put
   *  back when they come back otherwise; none while empty. */
  displays: DisplayPlace[];
  /** The colours picked off the screen lately, the newest first. */
  colours: KeptColour[];
  /** Idle App Closer: the apps quit once unused, and after how long; off
   *  while none is chosen. */
  idleCloser: IdleCloserKept;
  /** Work Sessions: the lists saved, the session under way, and those that
   *  ended. */
  workSessions: WorkSessionsKept;
  /** Sound: the outputs Next Output goes through, the speakers' volume
   *  once headphones go, and the microphones muted, with how each was. */
  sound: SoundKept;
  /** Window Layouts: the layouts saved, and the person's own commands. */
  windowSets: WindowSets;
  /** Hidden Switches: each key's value before Offlane first changed it,
   *  "not set" included, so it can be put back exactly. */
  switches?: KeptSwitch[];
  /** Background Services: whether launchd had each loaded before Offlane
   *  first stopped or started it, so it can be put back exactly. */
  services?: KeptService[];
  /** Slow Down and Pause: each process paused or slowed, so that all of
   *  it is let go even after a crash. */
  held?: HeldProcess[];
  /** Quicklinks taken in from the Offlane folder that would run something,
   *  by id: the SHA-256 of what would run. Each opens only once the person
   *  approves it on this Mac, which takes it out. */
  quicklinkHolds?: Record<string, string>;
  /** Quicklinks taken in from the Offlane folder, by id: each is refused
   *  as it opens if it leads into the folder, approved or not. */
  quicklinksFromFolder?: string[];
}

export interface Pins {
  items: string[];
  actions: Record<string, string[]>;
}

export interface Hidden {
  items: string[];
  actions: string[];
}

let listed: CharacterSet | null = null;

/** Which characters there are, without their names: all that checking what
 *  is kept of them needs, and quick to make, as the names are what take
 *  time. The same in every language. */
function charactersListed(): CharacterSet {
  listed ??= characterSet(CHARACTER_BASE, []);
  return listed;
}

const empty = (): LauncherData => ({
  v: 1,
  frecency: {},
  affinity: {},
  kindAffinity: {},
  calcHistory: [],
  quicklinks: [],
  bindings: {},
  jobs: [],
  scriptApprovals: {},
  settings: {},
  pins: { items: [], actions: {} },
  hidden: { items: [], actions: [] },
  hints: { done: [], opens: 0 },
  walkthrough: newWalkthrough(),
  translate: { pairs: [] },
  characters: NOTHING_KEPT,
  reshapes: [],
  schemes: { ...DEFAULT_SCHEME_STATE, custom: [] },
  displays: [],
  colours: [],
  idleCloser: { ...IDLE_CLOSER_OFF, apps: [] },
  workSessions: { lists: [], running: null, history: [] },
  sound: { ...SOUND_OFF, cycle: [], saved: [] },
  windowSets: { layouts: [], commands: [] },
  switches: [],
  services: [],
  held: [],
});

/** The most scripts' approvals kept. */
const MAX_APPROVALS = 500;
const SHA256 = /^[0-9a-f]{64}$/;
/** A folder's or a file's path, as kept: absolute, and of sane length. */
const isPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.startsWith('/') &&
  value.length <= 1024 &&
  !value.includes('\0');

/** The file index's folders as kept: each a clean absolute path, once,
 *  and no more than may be added. */
function readIndexFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const folders: string[] = [];
  for (const one of value) {
    const folder = cleanFolder(one);
    if (!folder || folder === '/' || folders.includes(folder)) continue;
    folders.push(folder);
    if (folders.length === MAX_INDEX_FOLDERS) break;
  }
  return folders;
}

/** The longest item id kept: anything longer isn't one of ours. */
const MAX_ID = 512;

/** What is learnt for a kind of file: a tool's id, or that and one of its
 *  choices ("convert-audio:wav"). Never a file's name. */
const KIND_KEY = /^[a-z0-9-]{1,64}(:[a-z0-9-]{1,32})?$/;

/** The kinds of file what is done to them is learnt for. */
const isKind = (kind: string) =>
  (FILE_KINDS as readonly string[]).includes(kind);

/** What the Offlane folder may give back of launcher.json: aliases and
 *  hotkeys, pins and hidden items, and what use has taught it. */
export type FromFolder = Partial<
  Pick<
    LauncherData,
    | 'bindings'
    | 'pins'
    | 'hidden'
    | 'frecency'
    | 'affinity'
    | 'kindAffinity'
    | 'calcHistory'
  >
>;

/** The parts of what is kept that others follow, as each changes: the
 *  Offlane folder saves its copy of them. `edit` is a change the person
 *  made, a deletion included; `replace` is the whole store put in place at
 *  once (Reset, or a backup brought back), whose gaps are no deletion. */
export type KeptPart =
  | 'quicklinks'
  | 'schemes'
  | 'windowSets'
  | 'workSessions'
  | 'translate'
  | 'characters'
  | 'settings'
  | 'all';
export type KeptListener = (part: KeptPart, how: 'edit' | 'replace') => void;

/** What the launcher asks of the Offlane folder as a quicklink opens. */
export interface FolderGuard {
  /** Whether the link was taken in from the Offlane folder. */
  fromFolder(id: string): boolean;
  /** Whether an absolute path is the folder or inside it, as the disk
   *  knows it, whatever name leads there. */
  leadsIntoFolder(at: string): Promise<boolean>;
}

/** What the launcher lists of the things the Offlane folder also keeps.
 *  While a folder is being taken in, its things wait here until they are
 *  all in, and are shown at once; until then, each shows as it was. */
export interface LauncherShown {
  quicklinks(): readonly Quicklink[];
  schemes(): Readonly<SchemeState>;
  windowSets(): Readonly<WindowSets>;
  workLists(): readonly WorkList[];
}

export class LauncherStore {
  private readonly file: JsonFile<LauncherData>;
  private data: LauncherData;
  private readonly watchers = new Watchers();
  private readonly keptListeners = new Set<KeptListener>();

  constructor(
    filePath: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = new JsonFile(filePath, 1000, { marker: 'v' }, () =>
      this.watchers.tell(),
    );
    this.data = readLauncherData(this.file.read(empty()));
  }

  /**
   * Notes a use of `itemId`, typed as `query`: its frecency goes up by
   * `weight` (1 for the main action), and each prefix of the query learns
   * that it led here.
   */
  recordUse(itemId: string, query: string, weight = 1): void {
    if (!itemId || itemId.length > MAX_ID) return;
    const now = this.now();
    const { frecency, affinity } = this.data;
    frecency[itemId] = bump(frecency[itemId], now, weight);
    for (const key of affinityKeys(query)) {
      const table = (affinity[key] ??= {});
      table[itemId] = bump(table[itemId], now, weight, AFFINITY_HALF_LIFE);
    }
    this.data = {
      ...this.data,
      frecency: prune(frecency, now),
      affinity: pruneAffinity(affinity, now),
    };
    this.file.write(this.data);
  }

  /** Notes that a file of this kind was opened in a tool, or had one of its
   *  choices done to it: the whole action is learnt beside the tool. */
  recordKind(kind: string, toolId: string, choice?: string): void {
    if (!isKind(kind) || !KIND_KEY.test(toolId)) return;
    const now = this.now();
    const table = { ...this.data.kindAffinity[kind] };
    table[toolId] = bump(table[toolId], now);
    const action = choice === undefined ? null : `${toolId}:${choice}`;
    if (action !== null && KIND_KEY.test(action)) {
      table[action] = bump(table[action], now);
    }
    this.data = {
      ...this.data,
      kindAffinity: { ...this.data.kindAffinity, [kind]: prune(table, now) },
    };
    this.file.write(this.data);
  }

  /** What files of this kind are opened in. Read only. */
  kindUse(kind: string): FrecencyTable {
    return this.data.kindAffinity[kind] ?? {};
  }

  /** The action done last to a file of this kind: a tool's id, or a tool's
   *  id and its choice, the latter when both were done at once. */
  lastKind(kind: string): string | undefined {
    let last: [string, number] | undefined;
    for (const [key, [, time]] of Object.entries(this.kindUse(kind))) {
      if (
        !last ||
        time > last[1] ||
        (time === last[1] && key.includes(':') && !last[0].includes(':'))
      ) {
        last = [key, time];
      }
    }
    return last?.[0];
  }

  /** Keeps a calculation; the same one again moves to the top. */
  recordCalc(answer: CalcAnswer): void {
    const { calcHistory } = this.data;
    const others = calcHistory.filter(
      ({ expression }) => expression !== answer.expression,
    );
    // Its time is its id, so no two are the same.
    const at = Math.max(this.now(), (calcHistory[0]?.at ?? 0) + 1);
    this.data = {
      ...this.data,
      calcHistory: [{ ...answer, at }, ...others].slice(0, MAX_CALC_HISTORY),
    };
    this.file.write(this.data);
  }

  /** The calculations kept, the latest first. Read only. */
  calcHistory(): readonly CalcEntry[] {
    return this.data.calcHistory;
  }

  /** The calculation kept as `itemId`, if it is still. */
  calcEntry(itemId: string): CalcEntry | undefined {
    return this.data.calcHistory.find((entry) => calcItemId(entry) === itemId);
  }

  /** Keeps a colour picked, as hex; the same one again moves to the top. */
  recordColour(hex: string): void {
    this.data = {
      ...this.data,
      colours: keepColour(this.data.colours, hex, this.now()),
    };
    this.file.write(this.data);
  }

  /** The colours picked lately, the newest first. Read only. */
  colours(): readonly KeptColour[] {
    return this.data.colours;
  }

  /** Calls `listener` after each change to a part others follow; gives
   *  what stops it. */
  onKept(listener: KeptListener): () => void {
    this.keptListeners.add(listener);
    return () => this.keptListeners.delete(listener);
  }

  private tell(part: KeptPart, how: 'edit' | 'replace' = 'edit'): void {
    for (const listener of this.keptListeners) {
      try {
        listener(part, how);
      } catch {
        // A listener that fails is its own problem, never the store's.
      }
    }
  }

  /** The links saved. Read only. */
  quicklinks(): readonly Quicklink[] {
    return this.data.quicklinks;
  }

  /** Keeps these links in place of all there were, as an import leaves
   *  them: written once, however many changed. */
  setQuicklinks(links: readonly Quicklink[]): void {
    if (links.length > MAX_QUICKLINKS) {
      throw new Error(`There can be ${MAX_QUICKLINKS} quicklinks at most`);
    }
    this.data = { ...this.data, quicklinks: [...links] };
    this.file.write(this.data);
    this.file.flush();
    this.tell('quicklinks');
  }

  /** Keeps a link: a new one, or in place of the one with its id. Written at
   *  once, as it was made by hand. */
  saveQuicklink(link: Quicklink): void {
    const { quicklinks } = this.data;
    const at = quicklinks.findIndex(({ id }) => id === link.id);
    if (at < 0 && quicklinks.length >= MAX_QUICKLINKS) {
      throw new Error(`There can be ${MAX_QUICKLINKS} quicklinks at most`);
    }
    this.data = {
      ...this.data,
      quicklinks: at < 0 ? [...quicklinks, link] : quicklinks.with(at, link),
    };
    this.file.write(this.data);
    this.file.flush();
    this.tell('quicklinks');
  }

  /** The aliases and hotkeys given to items. Read only. */
  bindings(): Readonly<Bindings> {
    return this.data.bindings;
  }

  /** Keeps an item's alias and hotkey, or forgets it if it has neither.
   *  What its hotkey does goes with the hotkey. Written at once, as it was
   *  made by hand. */
  saveBinding(itemId: string, { alias, hotkey, does }: Binding): void {
    const { [itemId]: _before, ...rest } = this.data.bindings;
    const binding = {
      ...(alias && { alias }),
      ...(hotkey && { hotkey }),
      ...(hotkey && does && { does }),
    };
    this.data = {
      ...this.data,
      bindings: alias || hotkey ? { ...rest, [itemId]: binding } : rest,
    };
    this.file.write(this.data);
    this.file.flush();
  }

  /** What is pinned. Read only. */
  pins(): Readonly<Pins> {
    return this.data.pins;
  }

  /** What is hidden. Read only. */
  hidden(): Readonly<Hidden> {
    return this.data.hidden;
  }

  /** Keeps these instead; the caller has checked them. Written at once, as
   *  the person said so. */
  savePins(pins: Pins, hidden: Hidden): void {
    this.data = { ...this.data, pins, hidden };
    this.file.write(this.data);
    this.file.flush();
  }

  /** The first-run hints done, and the opens counted. Read only. */
  hints(): Readonly<{ done: readonly HintId[]; opens: number }> {
    return this.data.hints;
  }

  /** Keeps these instead; the caller has checked them. */
  saveHints(hints: { done: HintId[]; opens: number }): void {
    this.data = { ...this.data, hints };
    this.file.write(this.data);
  }

  /** Where the first-run walkthrough is. Read only. */
  walkthrough(): Readonly<WalkthroughKept> {
    return this.data.walkthrough;
  }

  /** Keeps this instead; the caller has checked it. Written at once, so a
   *  walkthrough that was finished or skipped can't come back after a
   *  crash. */
  saveWalkthrough(walkthrough: WalkthroughKept): void {
    this.data = { ...this.data, walkthrough };
    this.file.write(this.data);
    this.file.flush();
  }

  /** The colour schemes kept. Read only. */
  schemes(): Readonly<SchemeState> {
    return this.data.schemes;
  }

  /** Keeps these instead, read as the file on disk is, so that nothing
   *  unsound is kept. Written at once, as the person said so. */
  saveSchemes(schemes: SchemeState): void {
    this.data = { ...this.data, schemes: schemeStateOf(schemes) };
    this.file.write(this.data);
    this.file.flush();
    this.tell('schemes');
  }

  /** What is to be done at a time. Read only. */
  jobs(): readonly Job[] {
    return this.data.jobs;
  }

  /** Keeps these instead. Written at once, so a timer outlives a crash. */
  saveJobs(jobs: Job[]): void {
    this.data = { ...this.data, jobs };
    this.file.write(this.data);
    this.file.flush();
  }

  /** The SHA-256 of what was approved of the script at `file`, if any. */
  scriptApproval(file: string): string | undefined {
    return Object.hasOwn(this.data.scriptApprovals, file)
      ? this.data.scriptApprovals[file]
      : undefined;
  }

  /** Approves what has this SHA-256 to run, at `file`. Written at once, as
   *  the person said so. The oldest goes past the most kept. */
  approveScript(file: string, hash: string): void {
    if (!isPath(file) || !SHA256.test(hash)) return;
    const { [file]: _before, ...rest } = this.data.scriptApprovals;
    const kept = Object.entries(rest).slice(-(MAX_APPROVALS - 1));
    this.data = {
      ...this.data,
      scriptApprovals: { ...Object.fromEntries(kept), [file]: hash },
    };
    this.file.write(this.data);
    this.file.flush();
  }

  /** Forgets every approval: script commands were turned off, or another
   *  folder chosen. */
  forgetApprovals(): void {
    this.data = { ...this.data, scriptApprovals: {} };
    this.file.write(this.data);
    this.file.flush();
  }

  /** The key scripts' ids were keyed hashes with before they came from
   *  their places; made if there is none. Nothing makes ids with it now. */
  scriptKey(make: () => string): string {
    if (!this.data.scriptKey) {
      this.data = { ...this.data, scriptKey: make() };
      this.file.write(this.data);
    }
    return this.data.scriptKey ?? '';
  }

  /** The key scripts' ids were keyed hashes with before they came from
   *  their places, if one was made: so what was kept of them can follow
   *  them to their new ids. */
  formerScriptKey(): string | undefined {
    return this.data.scriptKey;
  }

  /** Gives each item id in `renamed` what was kept of the one before it:
   *  its ranking, alias, hotkey, pin and hiding, and where its row for
   *  what was typed is ordered or hidden. Written at once, and only if
   *  anything was kept of one. Whether anything changed. */
  renameItems(renamed: ReadonlyMap<string, string>): boolean {
    const next = renameItems(this.data, renamed);
    const rows = this.data.settings.noMatchRows;
    const order = rows && renameList(rows.order, renamed);
    const hidden = rows && renameList(rows.hidden, renamed);
    if (!next && !order && !hidden) return false;
    this.data = { ...this.data, ...next };
    if (rows && (order || hidden)) {
      this.data = {
        ...this.data,
        settings: {
          ...this.data.settings,
          noMatchRows: {
            order: order ?? rows.order,
            hidden: hidden ?? rows.hidden,
          },
        },
      };
    }
    this.file.write(this.data);
    this.file.flush();
    return true;
  }

  /** The reshapes used last. Read only. */
  reshapes(): readonly ReshapeId[] {
    return this.data.reshapes;
  }

  /** Keeps them; written with the rest, later. */
  saveReshapes(used: readonly string[]): void {
    this.data = { ...this.data, reshapes: readUsedReshapes(used) };
    this.file.write(this.data);
  }

  /** What Translate keeps. Read only. */
  translate(): Readonly<TranslateKept> {
    return this.data.translate;
  }

  /** Keeps it; written at once, as a pair is saved by hand. */
  saveTranslate(translate: TranslateKept): void {
    this.data = {
      ...this.data,
      translate: readTranslateKept(translate),
    };
    this.file.write(this.data);
    this.file.flush();
    this.tell('translate');
  }

  /** What would run of a link held for approval here, as its SHA-256;
   *  undefined for one that isn't held. */
  quicklinkHold(id: string): string | undefined {
    const holds = this.data.quicklinkHolds ?? {};
    return Object.hasOwn(holds, id) ? holds[id] : undefined;
  }

  /** Whether a link was taken in from the Offlane folder. */
  quicklinkFromFolder(id: string): boolean {
    return this.data.quicklinksFromFolder?.includes(id) ?? false;
  }

  /** Marks a link as taken in from the Offlane folder, before it is kept.
   *  Written at once, as a hold is. */
  markFromFolder(id: string): void {
    if (this.quicklinkFromFolder(id)) return;
    let marked = [...(this.data.quicklinksFromFolder ?? []), id];
    // Past the most kept, the marks of links that aren't here go first: a
    // link that came from the folder is never forgotten as such because
    // others, past the most there may be, couldn't be kept.
    if (marked.length > MAX_QUICKLINKS * 2) {
      const here = new Set(this.data.quicklinks.map((link) => link.id));
      marked = marked.filter((one) => one === id || here.has(one));
    }
    this.data = {
      ...this.data,
      quicklinksFromFolder: marked.slice(-MAX_QUICKLINKS * 2),
    };
    this.file.write(this.data);
    this.file.flush();
  }

  /** Holds a link until it is approved on this Mac. Written at once, so
   *  it is never opened unasked after a stop. */
  holdQuicklink(id: string, hash: string): void {
    this.data = {
      ...this.data,
      quicklinkHolds: { ...this.data.quicklinkHolds, [id]: hash },
    };
    this.file.write(this.data);
    this.file.flush();
  }

  /** The person approved a held link here: it opens from now on. */
  approveQuicklink(id: string): void {
    if (this.quicklinkHold(id) === undefined) return;
    const { [id]: _gone, ...rest } = this.data.quicklinkHolds ?? {};
    this.data = { ...this.data, quicklinkHolds: rest };
    this.file.write(this.data);
    this.file.flush();
  }

  /** Deletes a link, and what use taught of it. */
  removeQuicklink(id: string): void {
    const { [id]: _held, ...holds } = this.data.quicklinkHolds ?? {};
    const marked = this.data.quicklinksFromFolder;
    this.data = {
      ...this.data,
      quicklinks: this.data.quicklinks.filter((link) => link.id !== id),
      ...(this.data.quicklinkHolds && { quicklinkHolds: holds }),
      ...(marked && {
        quicklinksFromFolder: marked.filter((one) => one !== id),
      }),
    };
    this.saveBinding(quicklinkItemId(id), {});
    this.forget(quicklinkItemId(id));
    this.file.flush();
    this.tell('quicklinks');
  }

  /** A copy of what is remembered now, for ranking. */
  snapshot(): LauncherData {
    return structuredClone(this.data);
  }

  /** What use has taught it, without a copy, and how strictly what is
   *  typed is matched: for ranking in main, on every keystroke. Read only. */
  learnt(): Pick<LauncherData, 'frecency' | 'affinity'> & {
    strictness: Strictness;
  } {
    const { frecency, affinity, settings } = this.data;
    return {
      frecency,
      affinity,
      strictness: settings.matchStrictness ?? 'default',
    };
  }

  /** Writes any change at once: on quit. */
  flush(): void {
    this.file.flush();
  }

  /** How launcher.json was found at start. */
  found(): Opened['state'] {
    return this.file.found;
  }

  /** Calls `listener` at each change; gives what stops it. */
  watch(listener: () => void): () => void {
    return this.watchers.add(listener);
  }

  /**
   * Takes in what the Offlane folder gave back, read as the file on disk
   * is, so nothing unsound is kept. Aliases and hotkeys, pins and hidden
   * items take the place of what is here, as they are the person's own and
   * none were made here meanwhile. What use teaches is merged with what use
   * taught here since, so neither is lost: each item's score is the two
   * added, and the calculations are both lists, the latest first. An alias
   * is checked against the quicklinks here. Written at once.
   */
  takeIn(given: FromFolder): void {
    const read = readLauncherData({
      ...given,
      quicklinks: this.data.quicklinks,
      v: 1,
    });
    const now = this.now();
    const next = { ...this.data };
    for (const key of ['bindings', 'pins', 'hidden'] as const) {
      if (given[key] !== undefined) Object.assign(next, { [key]: read[key] });
    }
    if (given.frecency !== undefined) {
      next.frecency = prune(
        mergeTables(read.frecency, next.frecency, FRECENCY_HALF_LIFE),
        now,
      );
    }
    if (given.affinity !== undefined) {
      const affinity: Record<string, FrecencyTable> = {};
      for (const key of keysOf(read.affinity, next.affinity)) {
        affinity[key] = mergeTables(
          read.affinity[key] ?? {},
          next.affinity[key] ?? {},
          AFFINITY_HALF_LIFE,
        );
      }
      next.affinity = pruneAffinity(affinity, now);
    }
    if (given.kindAffinity !== undefined) {
      const kindAffinity: Record<string, FrecencyTable> = {};
      for (const kind of keysOf(read.kindAffinity, next.kindAffinity)) {
        const table = prune(
          mergeTables(
            read.kindAffinity[kind] ?? {},
            next.kindAffinity[kind] ?? {},
            FRECENCY_HALF_LIFE,
          ),
          now,
        );
        if (Object.keys(table).length > 0) kindAffinity[kind] = table;
      }
      next.kindAffinity = kindAffinity;
    }
    if (given.calcHistory !== undefined) {
      next.calcHistory = mergeCalcHistory(read.calcHistory, next.calcHistory);
    }
    this.data = next;
    this.file.write(this.data);
    this.file.flush();
  }

  /** Forgets one item's ranking: its frecency, and every query prefix that
   *  learnt to lead to it (Reset Ranking). */
  forget(itemId: string): void {
    const { [itemId]: _gone, ...frecency } = this.data.frecency;
    const affinity: Record<string, FrecencyTable> = {};
    for (const [key, table] of Object.entries(this.data.affinity)) {
      const { [itemId]: _left, ...rest } = table;
      if (Object.keys(rest).length > 0) affinity[key] = rest;
    }
    this.data = { ...this.data, frecency, affinity };
    this.file.write(this.data);
  }

  /** Forgets the ranking of every item `which` picks: those gone. */
  forgetWhere(which: (itemId: string) => boolean): void {
    const gone = new Set(
      [
        ...Object.keys(this.data.frecency),
        ...Object.values(this.data.affinity).flatMap(Object.keys),
      ].filter(which),
    );
    for (const itemId of gone) this.forget(itemId);
  }

  /** The settings, with defaults for any never changed: on, ⌥Space,
   *  Finder not asked, its icon in the menu bar, no clipboard history, and
   *  no site asked for its icon. Those kept here, or those given. */
  getSettings(
    from: Partial<LauncherSettings> = this.data.settings,
  ): LauncherSettings {
    const {
      enabled = true,
      hotkey = DEFAULT_HOTKEY,
      useFinderSelection = false,
      showInMenuBar = true,
      showOn = 'cursor',
      notifyRuns = true,
      clipboardHistory = DEFAULT_CLIPBOARD,
      scriptsFolder = null,
      returnOnFile = 'open',
      saveResults = 'folder',
      confirmSeconds = 2,
      justNow = false,
      screenshotFinder = false,
      fileIndex = false,
      fileIndexFolders = [],
      fileIndexFullDisk = false,
      quitAllKeep = [],
      moveKeys = DEFAULT_MOVE_KEYS,
      decimalSeparator = 'system',
      returnAfter = 0,
      escapeKey = 'clear-first',
      interfaceSize = 'default',
      slimStart = false,
      matchStrictness = 'default',
      faviconSource = 'none',
      noMatchRows = { order: [], hidden: [] },
      inputSource = null,
      bluetoothOffAsleep = false,
      windowGap = 0,
      screenEdgeGap = 0,
      gridColumns = DEFAULT_GRID.columns,
      gridRows = DEFAULT_GRID.rows,
      installFromDiskImages = false,
      menuBarGauges = [],
      systemAlerts = DEFAULT_ALERTS,
      closeLastWindowQuits = false,
      lastWindowKeep = [],
      dismissNotifications = false,
      activityHistory = true,
      externalBrightness = false,
      speakToType = false,
      speakToTypeKey = null,
      speakToTypeMicrophone = null,
      speakToTypeEngine = null,
      speakToTypeVocabulary = [],
      speakToTypeHistory = true,
      speakToTypeSounds = true,
    } = from;
    return {
      enabled,
      hotkey,
      useFinderSelection,
      showInMenuBar,
      showOn,
      notifyRuns,
      clipboardHistory: { ...clipboardHistory },
      scriptsFolder,
      returnOnFile,
      saveResults,
      confirmSeconds,
      justNow,
      screenshotFinder,
      fileIndex,
      fileIndexFolders: [...fileIndexFolders],
      fileIndexFullDisk,
      quitAllKeep: [...quitAllKeep],
      moveKeys: { ...moveKeys },
      decimalSeparator,
      returnAfter,
      escapeKey,
      interfaceSize,
      slimStart,
      matchStrictness,
      faviconSource,
      noMatchRows: {
        order: [...noMatchRows.order],
        hidden: [...noMatchRows.hidden],
      },
      inputSource,
      bluetoothOffAsleep,
      windowGap,
      screenEdgeGap,
      gridColumns,
      gridRows,
      installFromDiskImages,
      menuBarGauges: [...menuBarGauges],
      systemAlerts: { ...systemAlerts },
      closeLastWindowQuits,
      lastWindowKeep: [...lastWindowKeep],
      dismissNotifications,
      activityHistory,
      externalBrightness,
      speakToType,
      speakToTypeKey,
      speakToTypeMicrophone,
      speakToTypeEngine,
      speakToTypeVocabulary: [...speakToTypeVocabulary],
      speakToTypeHistory,
      speakToTypeSounds,
    };
  }

  /** Changes settings; the caller has checked them. */
  setSettings(patch: Partial<LauncherSettings>): void {
    this.data = { ...this.data, settings: { ...this.data.settings, ...patch } };
    this.file.write(this.data);
    this.tell('settings');
  }

  /** The names of the settings changed from how they start. */
  changedSettings(): string[] {
    return Object.keys(this.data.settings);
  }

  /**
   * What a backup carries of launcher.json: all of it but what belongs to
   * this Mac as it is now. Timers under way would be long over, its
   * displays, sound devices and what Hidden Switches and Background
   * Services put back are no other Mac's, and no file turns on quitting apps or mutes
   * microphones. A work session under way stays here, as no file starts
   * one; its lists and history go. The scripts
   * approved, their key and their folder are never carried, so that no
   * file can approve a script or turn script commands on.
   */
  backup(): Record<string, unknown> {
    const {
      jobs: _jobs,
      scriptApprovals: _approvals,
      quicklinkHolds: _holds,
      quicklinksFromFolder: _fromFolder,
      scriptKey: _key,
      displays: _displays,
      idleCloser: _idleCloser,
      sound: _sound,
      switches: _switches,
      services: _services,
      held: _held,
      workSessions: { running: _running, ...workSessions },
      settings: { scriptsFolder: _folder, ...settings },
      ...rest
    } = this.snapshot();
    return { ...rest, workSessions, settings };
  }

  /**
   * Keeps what restoring a backup came to, read as the file on disk is, so
   * that nothing unsound is kept. The settings, the timers, the displays'
   * arrangement, the apps quit when idle, a work session under way, sound,
   * what Hidden Switches and Background Services put back, what is paused and all to do with scripts stay as they
   * are here: settings are changed one by one, each put into effect. The walkthrough and the hints are the backup's
   * only if `progress` says so. Written at once.
   */
  restore(merged: object, progress: boolean): void {
    const read = readLauncherData({ ...merged, v: 1 });
    const {
      jobs,
      scriptApprovals,
      scriptKey,
      settings,
      hints,
      walkthrough,
      displays,
      idleCloser,
      sound,
      switches,
      services,
      held,
      workSessions,
      quicklinkHolds: holds,
      quicklinksFromFolder: fromFolder,
    } = this.data;
    this.data = {
      ...read,
      jobs,
      displays,
      idleCloser,
      sound,
      switches,
      services,
      held,
      workSessions: { ...read.workSessions, running: workSessions.running },
      scriptApprovals,
      ...(scriptKey !== undefined && { scriptKey }),
      settings,
      ...(!progress && { hints, walkthrough }),
    };
    if (scriptKey === undefined) delete this.data.scriptKey;
    // What waits for approval here stays held, whatever a backup says.
    if (holds === undefined) delete this.data.quicklinkHolds;
    else this.data.quicklinkHolds = holds;
    // And what came from the folder is still known to have.
    if (fromFolder === undefined) delete this.data.quicklinksFromFolder;
    else this.data.quicklinksFromFolder = fromFolder;
    this.file.write(this.data);
    this.file.flush();
    this.tell('all', 'replace');
  }

  /** The arrangement of the displays saved; none while empty. Read only. */
  displays(): readonly DisplayPlace[] {
    return this.data.displays;
  }

  /** Keeps it, or forgets it if it is empty or can't be trusted; written
   *  at once, as it is saved by hand. */
  saveDisplays(displays: readonly DisplayPlace[]): void {
    this.data = { ...this.data, displays: readDisplays(displays) ?? [] };
    this.file.write(this.data);
    this.file.flush();
  }

  /** What Idle App Closer keeps. Read only. */
  idleCloser(): Readonly<IdleCloserKept> {
    return this.data.idleCloser;
  }

  /** Keeps it, as it can be trusted; written at once, as it is chosen by
   *  hand. */
  saveIdleCloser(kept: IdleCloserKept): void {
    this.data = { ...this.data, idleCloser: readIdleCloser(kept) };
    this.file.write(this.data);
    this.file.flush();
  }

  /** What Work Sessions keeps. Read only. */
  workSessions(): Readonly<WorkSessionsKept> {
    return this.data.workSessions;
  }

  /** Keeps it, as it can be trusted; written at once, as a session must
   *  be found again if the core stops next. */
  saveWorkSessions(kept: WorkSessionsKept): void {
    this.data = { ...this.data, workSessions: readWorkSessions(kept) };
    this.file.write(this.data);
    this.file.flush();
    this.tell('workSessions');
  }

  /** What Sound keeps. Read only. */
  sound(): Readonly<SoundKept> {
    return this.data.sound;
  }

  /** Keeps it, as it can be trusted; written at once, as the microphones
   *  must be put back as they were even if the core stops next. */
  saveSound(kept: SoundKept): void {
    this.data = { ...this.data, sound: readSound(kept) };
    this.file.write(this.data);
    this.file.flush();
  }

  /** What Window Layouts keeps: the layouts saved and the person's own
   *  commands. Read only. */
  windowSets(): Readonly<WindowSets> {
    return this.data.windowSets;
  }

  /** Keeps them, checked as they would be read; written at once, as each
   *  is made by hand. */
  saveWindowSets(sets: WindowSets): void {
    this.data = { ...this.data, windowSets: readWindowSets(sets) };
    this.file.write(this.data);
    this.file.flush();
    this.tell('windowSets');
  }

  /** What Background Services keeps: how each was before Offlane first
   *  stopped or started it. Read only. */
  services(): readonly KeptService[] {
    return this.data.services ?? [];
  }

  /** Keeps them, checked as they would be read; written at once, as what
   *  runs on the Mac must be put back even if the core stops next. */
  saveServices(kept: readonly KeptService[]): void {
    this.data = { ...this.data, services: readKeptServices(kept) };
    this.file.write(this.data);
    this.file.flush();
  }

  /** What Slow Down and Pause hold now. Read only. */
  held(): readonly HeldProcess[] {
    return this.data.held ?? [];
  }

  /** Keeps them, checked as they would be read; written at once, before a
   *  process is paused, so a crash can never leave an app frozen. */
  saveHeld(held: readonly HeldProcess[]): void {
    this.data = { ...this.data, held: readHeld(held) };
    this.file.write(this.data);
    this.file.flush();
  }

  /** What Hidden Switches keeps: the values from before each key first
   *  changed. Read only. */
  switches(): readonly KeptSwitch[] {
    return this.data.switches ?? [];
  }

  /** Keeps them, checked as they would be read; written at once, as the
   *  Mac's settings must be put back even if the core stops next. */
  saveSwitches(kept: readonly KeptSwitch[]): void {
    this.data = { ...this.data, switches: readKeptSwitches(kept) };
    this.file.write(this.data);
    this.file.flush();
  }

  /** What Character Finder keeps. Read only. */
  characters(): Readonly<CharacterKept> {
    return this.data.characters;
  }

  /** Keeps it, as it can be trusted: only characters there are, and words
   *  that can be kept. */
  saveCharacters(characters: CharacterKept): void {
    this.data = {
      ...this.data,
      characters: characterKept(characters, charactersListed()),
    };
    this.file.write(this.data);
    this.tell('characters');
  }

  /** Forgets what use taught it, the calculations kept, the colours picked
   *  and the characters used lately (Settings › Launcher › Reset), keeping
   *  the settings: the skin tone and the person's own search words are
   *  theirs, not learnt. */
  clearLearning(): void {
    this.data = {
      ...this.data,
      frecency: {},
      affinity: {},
      kindAffinity: {},
      calcHistory: [],
      colours: [],
      characters: clearRecents(this.data.characters),
    };
    this.file.write(this.data);
    this.tell('characters');
  }

  /** Forgets everything (for Settings › Storage). */
  reset(): void {
    this.data = empty();
    this.file.write(this.data);
    this.file.flush();
    this.tell('all', 'replace');
  }
}

/**
 * Each prefix's table pruned, prefixes left empty dropped, and at most
 * 2,000 prefixes kept: those used most lately.
 */
/** The keys of two records, each once; never one an object has of its
 *  own kind, as both were read as launcher.json is. */
const keysOf = (
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])];

/**
 * Two tables of what use taught made one: an item in both has the two
 * scores added, each as of the later of their times, so uses on either
 * side count as they would have here. Made as pairs, so no key becomes an
 * object's prototype.
 */
function mergeTables(
  a: Readonly<FrecencyTable>,
  b: Readonly<FrecencyTable>,
  halfLife: number,
): FrecencyTable {
  const pairs: [string, [number, number]][] = [];
  for (const id of keysOf(a, b)) {
    const one = Object.hasOwn(a, id) ? a[id] : undefined;
    const two = Object.hasOwn(b, id) ? b[id] : undefined;
    const only = one && two ? undefined : (one ?? two);
    if (only) {
      pairs.push([id, [only[0], only[1]]]);
      continue;
    }
    if (!one || !two) continue;
    const time = Math.max(one[1], two[1]);
    pairs.push([
      id,
      [valueAt(one, time, halfLife) + valueAt(two, time, halfLife), time],
    ]);
  }
  return Object.fromEntries(pairs);
}

/**
 * Two lists of calculations made one, the latest first: the same one in
 * both is kept once, as of its latest use. Each one's time is its id, so a
 * time both lists hold for different ones is moved a moment earlier.
 */
function mergeCalcHistory(
  a: readonly CalcEntry[],
  b: readonly CalcEntry[],
): CalcEntry[] {
  const byExpression = new Map<string, CalcEntry>();
  for (const entry of [...a, ...b]) {
    const kept = byExpression.get(entry.expression);
    if (!kept || entry.at > kept.at) byExpression.set(entry.expression, entry);
  }
  const sorted = [...byExpression.values()].sort((x, y) => y.at - x.at);
  const out: CalcEntry[] = [];
  for (const entry of sorted.slice(0, MAX_CALC_HISTORY)) {
    const before = out.at(-1);
    const at = before && entry.at >= before.at ? before.at - 1 : entry.at;
    out.push({ ...entry, at });
  }
  return out;
}

function pruneAffinity(
  affinity: Record<string, FrecencyTable>,
  now: number,
): Record<string, FrecencyTable> {
  const kept = Object.entries(affinity)
    .map(
      ([key, table]) => [key, prune(table, now, AFFINITY_HALF_LIFE)] as const,
    )
    .filter(([, table]) => Object.keys(table).length > 0)
    .sort(([, a], [, b]) => latest(b) - latest(a))
    .slice(0, MAX_ENTRIES);
  return Object.fromEntries(kept);
}

const latest = (table: FrecencyTable) =>
  Math.max(...Object.values(table).map(([, time]) => time));

/**
 * What was read from disk, made safe to use: a file of another version, or
 * not an object at all, starts fresh; entries that aren't [score, time]
 * pairs are dropped. Never throws, so a bad file can't stop the launcher.
 */
export function readLauncherData(read: unknown): LauncherData {
  if (!isObject(read) || read.v !== 1) return empty();
  const data = empty();
  data.frecency = cleanTable(read.frecency);
  if (isObject(read.settings)) {
    const {
      enabled,
      hotkey,
      useFinderSelection,
      showInMenuBar,
      showOn,
      notifyRuns,
      clipboardHistory: clipboard,
      scriptsFolder,
      returnOnFile,
      saveResults,
      confirmSeconds,
      justNow,
      screenshotFinder,
      fileIndex,
      fileIndexFolders,
      fileIndexFullDisk,
      quitAllKeep,
      moveKeys,
      decimalSeparator,
      returnAfter,
      escapeKey,
      interfaceSize,
      slimStart,
      matchStrictness,
      faviconSource,
      noMatchRows,
      inputSource,
      bluetoothOffAsleep,
      windowGap,
      screenEdgeGap,
      gridColumns,
      gridRows,
      installFromDiskImages,
      menuBarGauges,
      systemAlerts,
      closeLastWindowQuits,
      lastWindowKeep,
      dismissNotifications,
      activityHistory,
      externalBrightness,
      speakToType,
      speakToTypeKey,
      speakToTypeMicrophone,
      speakToTypeEngine,
      speakToTypeVocabulary,
      speakToTypeHistory,
      speakToTypeSounds,
    } = read.settings;
    // Each of these is kept only where it was changed from how it starts,
    // and anything that isn't one of its choices is as it starts.
    if (isReturnAfter(returnAfter) && returnAfter !== 0) {
      data.settings.returnAfter = returnAfter;
    }
    if (isEscapeKey(escapeKey)) data.settings.escapeKey = escapeKey;
    if (isInterfaceSize(interfaceSize)) {
      data.settings.interfaceSize = interfaceSize;
    }
    if (slimStart === true) data.settings.slimStart = true;
    if (isStrictness(matchStrictness)) {
      data.settings.matchStrictness = matchStrictness;
    }
    // Nothing is asked for over the network unless a source was chosen.
    if (isFaviconSource(faviconSource) && faviconSource !== 'none') {
      data.settings.faviconSource = faviconSource;
    }
    const rows = readNoMatchRows(noMatchRows);
    if (rows.order.length > 0 || rows.hidden.length > 0) {
      data.settings.noMatchRows = rows;
    }
    if (isInputSourceId(inputSource)) data.settings.inputSource = inputSource;
    // Off is how it starts, and isn't kept.
    if (bluetoothOffAsleep === true) data.settings.bluetoothOffAsleep = true;
    // No gap is how they start, and isn't kept.
    if (isGap(windowGap) && windowGap > 0) data.settings.windowGap = windowGap;
    if (isGap(screenEdgeGap) && screenEdgeGap > 0) {
      data.settings.screenEdgeGap = screenEdgeGap;
    }
    // The grid as it starts isn't kept.
    if (isGridSide(gridColumns) && gridColumns !== DEFAULT_GRID.columns) {
      data.settings.gridColumns = gridColumns;
    }
    if (isGridSide(gridRows) && gridRows !== DEFAULT_GRID.rows) {
      data.settings.gridRows = gridRows;
    }
    if (installFromDiskImages === true) {
      data.settings.installFromDiskImages = true;
    }
    // None shown, and every alert on, are how they start, and aren't kept.
    const gauges = gaugesOf(menuBarGauges);
    if (gauges.length > 0) data.settings.menuBarGauges = gauges;
    const alerts = readAlertSettings(systemAlerts);
    if (Object.values(alerts).some((on) => !on)) {
      data.settings.systemAlerts = alerts;
    }
    if (closeLastWindowQuits === true) {
      data.settings.closeLastWindowQuits = true;
    }
    if (dismissNotifications === true) {
      data.settings.dismissNotifications = true;
    }
    // On is how it starts, and isn't kept.
    if (activityHistory === false) data.settings.activityHistory = false;
    if (externalBrightness === true) data.settings.externalBrightness = true;
    // Off, the key it starts with and the default input are how it starts,
    // and aren't kept.
    if (speakToType === true) data.settings.speakToType = true;
    if (isSpeakKey(speakToTypeKey)) {
      data.settings.speakToTypeKey = speakToTypeKey;
    }
    if (isMicrophoneUid(speakToTypeMicrophone)) {
      data.settings.speakToTypeMicrophone = speakToTypeMicrophone;
    }
    // The first engine that can, and no words, are how it starts.
    if (isSpeakEngineId(speakToTypeEngine)) {
      data.settings.speakToTypeEngine = speakToTypeEngine;
    }
    if (isVocabulary(speakToTypeVocabulary) && speakToTypeVocabulary.length) {
      data.settings.speakToTypeVocabulary = [...speakToTypeVocabulary];
    }
    // Its history and its sounds start on.
    if (speakToTypeHistory === false) {
      data.settings.speakToTypeHistory = false;
    }
    if (speakToTypeSounds === false) data.settings.speakToTypeSounds = false;
    const left = readExcluded(lastWindowKeep);
    if (left && left.length > 0) data.settings.lastWindowKeep = left;
    // A file from before there were sets has them as they start.
    if (moveKeys !== undefined) data.settings.moveKeys = readMoveKeys(moveKeys);
    if (typeof justNow === 'boolean') data.settings.justNow = justNow;
    // Off as it starts, and isn't kept.
    if (screenshotFinder === true) data.settings.screenshotFinder = true;
    // An index someone turned on before it was asked for in the launcher
    // is one they asked for: it is kept, and they are never asked.
    if (fileIndex === true) data.settings.fileIndex = true;
    if (fileIndexFullDisk === true) data.settings.fileIndexFullDisk = true;
    // None besides the home folder is how it starts, and isn't kept.
    const indexFolders = readIndexFolders(fileIndexFolders);
    if (indexFolders.length > 0) {
      data.settings.fileIndexFolders = indexFolders;
    }
    // The Region's own is the default, and isn't kept.
    if (isDecimalSetting(decimalSeparator) && decimalSeparator !== 'system') {
      data.settings.decimalSeparator = decimalSeparator;
    }
    const kept = readExcluded(quitAllKeep);
    if (kept && kept.length > 0) data.settings.quitAllKeep = kept;
    if (returnOnFile === 'open' || returnOnFile === 'actions') {
      data.settings.returnOnFile = returnOnFile;
    }
    if (saveResults === 'folder' || saveResults === 'beside') {
      data.settings.saveResults = saveResults;
    }
    if (confirmSeconds === 2 || confirmSeconds === 5) {
      data.settings.confirmSeconds = confirmSeconds;
    }
    if (isPath(scriptsFolder)) data.settings.scriptsFolder = scriptsFolder;
    if (isObject(clipboard) && typeof clipboard.enabled === 'boolean') {
      data.settings.clipboardHistory = {
        enabled: clipboard.enabled,
        retentionDays: isRetention(clipboard.retentionDays)
          ? clipboard.retentionDays
          : DEFAULT_CLIPBOARD.retentionDays,
        // Those never changed are the ones there are to start with.
        excludedApps: readExcluded(clipboard.excludedApps) ?? [
          ...DEFAULT_CLIPBOARD.excludedApps,
        ],
        tidyLinks: clipboard.tidyLinks === true,
        clearAfterMinutes: isExpiryMinutes(clipboard.clearAfterMinutes)
          ? clipboard.clearAfterMinutes
          : DEFAULT_CLIPBOARD.clearAfterMinutes,
        clearOnLock: clipboard.clearOnLock === true,
        // Anything else is the database, as it always was.
        persist: clipboard.persist === 'memory' ? 'memory' : 'disk',
      };
    }
    if (isShowOn(showOn)) data.settings.showOn = showOn;
    if (typeof notifyRuns === 'boolean') {
      data.settings.notifyRuns = notifyRuns;
    }
    if (typeof showInMenuBar === 'boolean') {
      data.settings.showInMenuBar = showInMenuBar;
    }
    if (typeof useFinderSelection === 'boolean') {
      data.settings.useFinderSelection = useFinderSelection;
    }
    if (typeof enabled === 'boolean') data.settings.enabled = enabled;
    if (isValidAccelerator(hotkey)) data.settings.hotkey = hotkey;
  }
  if (isObject(read.kindAffinity)) {
    for (const [kind, table] of Object.entries(read.kindAffinity)) {
      // A tool's id, or a tool's id and its choice: nothing else.
      const cleaned = Object.fromEntries(
        Object.entries(cleanTable(table)).filter(([key]) => KIND_KEY.test(key)),
      );
      if (isKind(kind) && Object.keys(cleaned).length > 0) {
        data.kindAffinity[kind] = cleaned;
      }
    }
  }
  if (Array.isArray(read.quicklinks)) {
    for (const entry of read.quicklinks as unknown[]) {
      if (data.quicklinks.length >= MAX_QUICKLINKS) break;
      const link = readQuicklink(entry, data.quicklinks);
      if (link) data.quicklinks.push(link);
    }
  }
  data.bindings = readBindings(
    read.bindings,
    data.quicklinks.flatMap(({ alias }) => alias ?? []),
  );
  data.jobs = readJobs(read.jobs);
  // Each part on its own: one that is wrong starts empty, the rest stay.
  if (isObject(read.pins)) {
    data.pins.items = readItemIds(read.pins.items, MAX_PINS);
    if (isObject(read.pins.actions)) {
      for (const [kind, keys] of Object.entries(read.pins.actions)) {
        const kept = readIds(keys, isActionKey, MAX_PINS);
        if (isKind(kind) && kind !== 'file' && kept.length > 0) {
          data.pins.actions[kind] = kept;
        }
      }
    }
  }
  if (isObject(read.hints)) {
    const { done, opens } = read.hints;
    data.hints = {
      done: readIds(done, isHintId, HINT_IDS.length),
      opens:
        typeof opens === 'number' && Number.isSafeInteger(opens) && opens >= 0
          ? Math.min(opens, HINT_OPENS)
          : 0,
    };
  }
  // A file from before there was a walkthrough keeps nothing of it: there,
  // whether the launcher was ever opened says how it starts.
  data.walkthrough =
    readWalkthrough(read.walkthrough) ?? startingWalkthrough(data.hints.opens);
  if (isObject(read.hidden)) {
    data.hidden.items = readItemIds(read.hidden.items, MAX_HIDDEN);
    data.hidden.actions = readIds(read.hidden.actions, isActionKey, MAX_HIDDEN);
  }
  if (isObject(read.scriptApprovals)) {
    const approvals = Object.entries(read.scriptApprovals).filter(
      ([file, hash]) =>
        isPath(file) && typeof hash === 'string' && SHA256.test(hash),
    );
    data.scriptApprovals = Object.fromEntries(
      approvals.slice(-MAX_APPROVALS),
    ) as Record<string, string>;
  }
  if (isObject(read.quicklinkHolds)) {
    // Only the holds of links that are here: one for a link that isn't is
    // made again as it is taken in, and never takes a kept one's place.
    const here = new Set(data.quicklinks.map(({ id }) => id));
    const holds = Object.entries(read.quicklinkHolds).filter(
      ([id, hash]) =>
        here.has(id) && typeof hash === 'string' && SHA256.test(hash),
    );
    data.quicklinkHolds = Object.fromEntries(
      holds.slice(-MAX_QUICKLINKS),
    ) as Record<string, string>;
  }
  if (Array.isArray(read.quicklinksFromFolder)) {
    const marked = [
      ...new Set(
        read.quicklinksFromFolder.filter(
          (id): id is string =>
            typeof id === 'string' && /^[a-z0-9-]{1,64}$/.test(id),
        ),
      ),
    ];
    // Past the most kept, the marks of links that are here stay first.
    const here = new Set(data.quicklinks.map(({ id }) => id));
    data.quicklinksFromFolder = (
      marked.length > MAX_QUICKLINKS * 2
        ? marked.filter((id) => here.has(id))
        : marked
    ).slice(-MAX_QUICKLINKS * 2);
  }
  if (
    typeof read.scriptKey === 'string' &&
    /^[A-Za-z0-9+/]{43}=$/.test(read.scriptKey)
  ) {
    data.scriptKey = read.scriptKey;
  }
  data.translate = readTranslateKept(read.translate);
  data.reshapes = readUsedReshapes(read.reshapes);
  if (read.characters !== undefined) {
    data.characters = characterKept(read.characters, charactersListed());
  }
  // Each scheme on its own: one that is badly formed is left out.
  data.schemes = schemeStateOf(read.schemes);
  data.displays = readDisplays(read.displays) ?? [];
  data.colours = readKeptColours(read.colours);
  data.idleCloser = readIdleCloser(read.idleCloser);
  data.workSessions = readWorkSessions(read.workSessions);
  data.sound = readSound(read.sound);
  data.windowSets = readWindowSets(read.windowSets);
  data.switches = readKeptSwitches(read.switches);
  data.services = readKeptServices(read.services);
  data.held = readHeld(read.held);
  if (Array.isArray(read.calcHistory)) {
    const seen = new Set<number>();
    for (const entry of read.calcHistory as unknown[]) {
      const answer = checkAnswer(entry);
      const at = isObject(entry) ? entry.at : undefined;
      if (!answer || typeof at !== 'number' || !Number.isSafeInteger(at)) {
        continue;
      }
      if (seen.has(at) || data.calcHistory.length >= MAX_CALC_HISTORY) continue;
      seen.add(at);
      data.calcHistory.push({ ...answer, at });
    }
    data.calcHistory.sort((a, b) => b.at - a.at);
  }
  if (isObject(read.affinity)) {
    for (const [key, table] of Object.entries(read.affinity)) {
      const cleaned = cleanTable(table);
      if (key.length <= 4 && Object.keys(cleaned).length > 0) {
        data.affinity[key] = cleaned;
      }
    }
  }
  return data;
}

function cleanTable(value: unknown): FrecencyTable {
  if (!isObject(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([id, entry]) => id.length <= MAX_ID && isEntry(entry),
    ),
  ) as FrecencyTable;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
