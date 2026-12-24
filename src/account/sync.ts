// SPDX-License-Identifier: GPL-3.0-or-later
// What the account service keeps of a signed-in person beside the session:
// their profile and what their plan allows, read from their own documents,
// and this Mac's entry in their list of devices. It is looked at after a
// sign-in, as the core starts, when the Mac wakes with a look due, and
// every six hours. Firestore has no way to tell the core of a change over
// REST, so it is asked.
//
// One file is kept, `sync.json`, in the account's folder: who it is about,
// this Mac's device id for them, and what was last read, so a start with no
// network still knows it. It holds no token. Signing out removes it, with
// the device id: the next sign-in is a new device, and nothing on this Mac
// ties the two together. The entry on the service stays.
//
// The device id is random and made here. It is deliberately not any id the
// rest of Offlane has for this Mac, so nothing else Offlane sends can be
// tied to an account through it.
//
// Each document is read on its own, never as a list, and the ID token goes
// as the bearer, so the service's rules decide what is read and written.
//
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  AccountRestError,
  type DocumentPatch,
  type FirebaseRestConfig,
  getDocument,
  patchDocument,
} from './firebaseRest';
import type { RandomBytes } from './pkce';
import type { SessionTimers } from './session';
import { isAsideOf, judgeText, noteNewer, setAside } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';

export const SYNC_FILE = 'sync.json';

/** How often the documents are looked at while someone is signed in. */
export const SYNC_EVERY_MS = 6 * 60 * 60_000;
/** How long after a look that failed the next one is tried. */
export const SYNC_RETRY_MS = 30 * 60_000;
/** A Mac wakes often: no look is begun within this long of the last. */
export const WAKE_GAP_MS = 60_000;

/** No file of this kind is ever near this size. */
const MAX_FILE_BYTES = 64 * 1024;
const FORMAT = 1;

/** What the person's plan allows. */
export type Entitlements = {
  plan: 'free';
  features: string[];
  /** When it runs out, in milliseconds, or null where it doesn't. */
  validUntil: number | null;
};

/** What someone with no entitlements document has. */
export const FREE: Entitlements = {
  plan: 'free',
  features: [],
  validUntil: null,
};

/** Whether the person may use a feature. Nothing is held back for anyone
 *  yet, signed in or not, so the answer is always yes: this is the one
 *  place that changes when a plan first holds something back. */
export function allows(_entitlements: Entitlements, _feature: string): boolean {
  return true;
}

/** The person's profile document, as far as it is used. */
export type Profile = { email: string | null; name: string | null };

/** This Mac, as its entry in the person's devices says it. */
export type DeviceInfo = {
  os: string;
  arch: 'arm64' | 'x64';
  appVersion: string;
  coreVersion: string;
};

/** The fields of a device entry that are sent, in the order they are named
 *  to the service. The two times beside them are set by the service. */
export const DEVICE_FIELDS = [
  'os',
  'arch',
  'appVersion',
  'coreVersion',
] as const;

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Whose documents are asked for: an id of the sign-in service's own
 *  shape, as it becomes part of a document's name. */
const UID = /^[A-Za-z0-9_-]{1,128}$/;
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const textOrNull = (value: unknown, longest: number): string | null =>
  typeof value === 'string' && value !== '' && value.length <= longest
    ? value
    : null;

export const isDeviceId = (value: unknown): value is string =>
  typeof value === 'string' && DEVICE_ID.test(value);

const isVersion = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && SEMVER.test(value);

/** A new device id: 16 random bytes, as 22 letters, digits, `-` and `_`. */
export function newDeviceId(random: RandomBytes = randomBytes): string {
  return Buffer.from(random(16)).toString('base64url');
}

/** This Mac as an entry may say it, or null if any part is not what the
 *  service accepts: then nothing is sent, as it would only be refused. */
export function deviceInfo(raw: unknown): DeviceInfo | null {
  if (!isRecord(raw)) return null;
  const { os, arch, appVersion, coreVersion } = raw;
  if (typeof os !== 'string' || os.length < 1 || os.length > 40) return null;
  if (arch !== 'arm64' && arch !== 'x64') return null;
  if (!isVersion(appVersion) || !isVersion(coreVersion)) return null;
  return { os, arch, appVersion, coreVersion };
}

/** The two ways a device entry is written, the one to try first leading.
 *  A first write makes the entry, with both times set by the service; a
 *  later one changes the four fields and the time last seen, and leaves
 *  the time first seen as it is. Each says whether the entry must be there,
 *  so neither can do the other's work. */
export function deviceWrites(
  info: DeviceInfo,
  registered: boolean,
): [DocumentPatch, DocumentPatch] {
  const fields = {
    os: info.os,
    arch: info.arch,
    appVersion: info.appVersion,
    coreVersion: info.coreVersion,
  };
  const first: DocumentPatch = {
    fields,
    updateMask: DEVICE_FIELDS,
    serverTimestamps: ['firstSeen', 'lastSeen'],
    exists: false,
  };
  const later: DocumentPatch = {
    fields,
    updateMask: DEVICE_FIELDS,
    serverTimestamps: ['lastSeen'],
    exists: true,
  };
  return registered ? [later, first] : [first, later];
}

/** The service's words for "that write was the wrong one of the two": the
 *  entry was there, or wasn't. Its rules can answer before its own check
 *  does, as a first write over an entry reads to them as a change to the
 *  time first seen, so a refusal by the rules counts too. */
const OTHER_WRITE: ReadonlySet<string> = new Set([
  'ALREADY_EXISTS',
  'NOT_FOUND',
  'FAILED_PRECONDITION',
  'PERMISSION_DENIED',
]);

/** Whether a failed device write is worth trying the other way. */
export function tryOtherWrite(error: unknown): boolean {
  return (
    error instanceof AccountRestError &&
    error.code !== null &&
    OTHER_WRITE.has(error.code)
  );
}

/** What an entitlements document allows. One that isn't there is the free
 *  plan, and so is any part of one that isn't as expected. */
export function parseEntitlements(
  doc: Record<string, unknown> | null,
): Entitlements {
  if (doc === null) return { ...FREE };
  const features = Array.isArray(doc.features)
    ? doc.features
        .filter(
          (name: unknown): name is string =>
            typeof name === 'string' && name !== '' && name.length <= 100,
        )
        .slice(0, 100)
    : [];
  const until: unknown = doc.validUntil;
  const validUntil =
    until instanceof Date
      ? until.getTime()
      : typeof until === 'number' && Number.isFinite(until)
        ? until
        : null;
  // Only the free plan exists so far, whatever the document names.
  return { plan: 'free', features, validUntil };
}

/** A profile document's name and email, or null where there is none. */
export function parseProfile(
  doc: Record<string, unknown> | null,
): Profile | null {
  if (doc === null) return null;
  return {
    email: textOrNull(doc.email, 320),
    name: textOrNull(doc.name, 500),
  };
}

/** Whether a look is begun as the Mac wakes: when the last one failed or
 *  is six hours old, since timers don't count the time asleep, but never
 *  right after another. */
export function dueOnWake(times: {
  now: number;
  /** When a look was last begun, and when one last worked. */
  lastTry: number | null;
  lastOk: number | null;
}): boolean {
  const { now, lastTry, lastOk } = times;
  if (lastTry !== null && now - lastTry < WAKE_GAP_MS && now >= lastTry)
    return false;
  if (lastOk === null || lastTry === null || lastTry > lastOk) return true;
  return now - lastOk >= SYNC_EVERY_MS || now < lastOk;
}

/** What is kept, in memory and in `sync.json`. */
export type Kept = {
  uid: string;
  deviceId: string;
  /** Whether this Mac's entry is known to be on the service. */
  registered: boolean;
  entitlements: Entitlements;
  profile: Profile | null;
  /** When the service last answered all of it, or null if never. */
  syncedAt: number | null;
};

/** What `sync.json`'s text holds, or null if it isn't one. It is built
 *  again field by field, so nothing else in the file is passed on. */
export function parseKept(text: string): Kept | null {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(file) || file.v !== FORMAT) return null;
  const { uid, deviceId, registered, entitlements, profile, syncedAt } = file;
  if (typeof uid !== 'string' || !UID.test(uid) || !isDeviceId(deviceId))
    return null;
  if (typeof registered !== 'boolean') return null;
  if (
    syncedAt !== null &&
    (typeof syncedAt !== 'number' || !Number.isFinite(syncedAt) || syncedAt < 0)
  )
    return null;
  return {
    uid,
    deviceId,
    registered,
    entitlements: parseEntitlements(
      isRecord(entitlements) ? entitlements : null,
    ),
    profile: parseProfile(isRecord(profile) ? profile : null),
    syncedAt,
  };
}

const keptText = (kept: Kept): string => JSON.stringify({ v: FORMAT, ...kept });

export type AccountSyncDeps = {
  /** The account's own folder. Only `sync.json` in it is written here. */
  dir: string;
  rest: FirebaseRestConfig;
  /** The id of whoever is signed in with a session that still works, or
   *  null. */
  who: () => string | null;
  /** An ID token good for a request made now. */
  idToken: () => Promise<string>;
  /** This Mac, for its device entry. Checked before it is sent. */
  device: () => unknown;
  /** For tests: a fixed clock, timers run by hand, and a known id. */
  now?: () => number;
  timers?: SessionTimers;
  random?: RandomBytes;
};

const realTimers: SessionTimers = {
  // A look that is waiting never keeps the core from quitting.
  set: (fn, ms) => setTimeout(fn, ms).unref(),
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export class AccountSync {
  private kept: Kept | null = null;
  /** Set when the file is a newer Offlane's: it is left as it is, and what
   *  is learnt is kept for this run only. */
  private held = false;
  /** Counts forgettings: a look begun before one changes nothing after. */
  private epoch = 0;
  private timer: unknown = null;
  private stopped = false;
  private lastTry: number | null = null;
  private inFlight: { uid: string; epoch: number; done: Promise<void> } | null =
    null;
  /** The last look begun, until all of it is done. */
  private lastRun: Promise<void> = Promise.resolve();
  /** The last change to the file, so the next waits for it. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly timers: SessionTimers;
  private readonly file: string;

  constructor(private readonly deps: AccountSyncDeps) {
    this.now = deps.now ?? Date.now;
    this.timers = deps.timers ?? realTimers;
    this.file = path.join(deps.dir, SYNC_FILE);
  }

  /** What the signed-in person's plan allows, as last read: the free plan
   *  for anyone else. */
  entitlements(): Entitlements {
    const { kept } = this;
    return kept && kept.uid === this.deps.who() ? kept.entitlements : FREE;
  }

  /** The signed-in person's profile as last read, or null. */
  profile(): Profile | null {
    const { kept } = this;
    return kept && kept.uid === this.deps.who() ? kept.profile : null;
  }

  /** Looks now, if someone is signed in: reads their profile and
   *  entitlements and writes this Mac's device entry. One look at a time
   *  for a person; a second asker joins it. Never fails: a look that
   *  couldn't be done keeps what was last read and is tried again later. */
  run(): Promise<void> {
    const uid = this.deps.who();
    if (uid === null || !UID.test(uid)) {
      // Nobody to look for, so nothing waits either.
      this.clearTimer();
      return Promise.resolve();
    }
    const before = this.inFlight;
    if (before && before.uid === uid && before.epoch === this.epoch)
      return before.done;
    const epoch = this.epoch;
    const done: Promise<void> = (before?.done ?? Promise.resolve())
      .then(() => this.once(uid, epoch))
      .catch(() => {})
      .finally(() => {
        if (this.inFlight?.done === done) this.inFlight = null;
      });
    this.inFlight = { uid, epoch, done };
    this.lastRun = done;
    return done;
  }

  /** Called when the Mac wakes: looks if a look is due. */
  wake(): Promise<void> {
    if (this.deps.who() === null) return Promise.resolve();
    const due = dueOnWake({
      now: this.now(),
      lastTry: this.lastTry,
      lastOk: this.kept?.syncedAt ?? null,
    });
    return due ? this.run() : Promise.resolve();
  }

  /** Forgets everything, as on signing out: what was read, the device id,
   *  the file and the timer. The entry on the service stays. */
  async forget(): Promise<void> {
    this.epoch += 1;
    this.clearTimer();
    this.kept = null;
    this.lastTry = null;
    try {
      await this.inTurn(async () => {
        await rm(`${this.file}.tmp`, { force: true });
        await rm(this.file, { force: true });
        // And any copy set aside as it couldn't be read: nothing of the
        // account is left behind.
        const base = path.basename(this.file);
        for (const name of await readdir(this.deps.dir).catch(() => [])) {
          if (isAsideOf(name, base)) {
            await rm(path.join(this.deps.dir, name), { force: true });
          }
        }
      });
      this.held = false;
    } catch {
      // The disk's own error names a path.
      throw new Error('Your account couldn’t be removed from this Mac.');
    }
  }

  /** Keeps what is learnt for this run only, as the sign-in the file
   *  belongs to is a newer Offlane's and is left as it is. Forgetting, on
   *  signing out, ends it. */
  hold(): void {
    this.held = true;
  }

  /** Stops the timer, as when the core quits. Nothing is forgotten. */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  /** Waits for writes to the file alone, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.queue);
  }

  /** Waits until nothing begun is still under way. For tests. */
  async settled(): Promise<void> {
    for (;;) {
      const { lastRun, queue } = this;
      await lastRun;
      await queue;
      if (this.lastRun === lastRun && this.queue === queue) return;
    }
  }

  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    this.clearTimer();
    if (this.stopped) return;
    this.timer = this.timers.set(() => {
      this.timer = null;
      void this.run();
    }, ms);
  }

  /** Whether a look begun for `uid` under `epoch` is no longer wanted:
   *  they signed out, or someone else signed in. */
  private over(uid: string, epoch: number): boolean {
    return epoch !== this.epoch || this.deps.who() !== uid;
  }

  /** Writes the file whole: beside it first, then moved into place. Only
   *  the person can read it. Not being able to is not a failed look: what
   *  was read is still known until the core quits. */
  private save(epoch: number): Promise<void> {
    return this.inTurn(async () => {
      const { kept } = this;
      if (epoch !== this.epoch || kept === null || this.held) return;
      await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
      const beside = `${this.file}.tmp`;
      await writeFile(beside, keptText(kept), { mode: 0o600 });
      await rename(beside, this.file);
    }).catch(() => {});
  }

  /** What is kept for `uid`: from memory, else from the file, else new,
   *  with a device id made now. A file about someone else, or a broken
   *  one, is not used and is written over. */
  private async load(uid: string, epoch: number): Promise<Kept | null> {
    if (this.kept?.uid === uid) return this.kept;
    let found: Kept | null = null;
    let data: Buffer | null = null;
    try {
      data = await this.inTurn(() => readFile(this.file));
    } catch {
      // No file, or one the disk refused: begun anew.
    }
    if (data !== null) {
      const text = data.length <= MAX_FILE_BYTES ? data.toString('utf8') : '';
      const judged = judgeText(text, { marker: 'v' });
      // A newer Offlane's is left as it is; one that can't be read is set
      // aside before a new one takes its place.
      if (judged.state === 'newer') {
        noteNewer(this.file);
        this.held = true;
      } else if (judged.state === 'unreadable') {
        await this.inTurn(() => setAside(this.file));
      } else {
        found = parseKept(text);
      }
    }
    if (epoch !== this.epoch) return null;
    this.kept =
      found?.uid === uid
        ? found
        : {
            uid,
            deviceId: newDeviceId(this.deps.random),
            registered: false,
            entitlements: { ...FREE },
            profile: null,
            syncedAt: null,
          };
    // Kept before anything is sent, so the id that reaches the service is
    // the one this Mac goes on using.
    if (found?.uid !== uid) await this.save(epoch);
    return epoch === this.epoch ? this.kept : null;
  }

  private async once(uid: string, epoch: number): Promise<void> {
    if (this.over(uid, epoch)) return;
    this.clearTimer();
    this.lastTry = this.now();
    let wait: number | null = SYNC_RETRY_MS;
    try {
      const kept = await this.load(uid, epoch);
      if (kept === null || this.over(uid, epoch)) return;
      const idToken = await this.deps.idToken();
      if (this.over(uid, epoch)) return;
      const { rest } = this.deps;
      const [profile, entitlements] = await Promise.all([
        getDocument(rest, `users/${uid}`, idToken),
        getDocument(rest, `entitlements/${uid}`, idToken),
      ]);
      if (this.over(uid, epoch)) return;
      kept.profile = parseProfile(profile);
      kept.entitlements = parseEntitlements(entitlements);
      await this.writeDevice(kept, idToken);
      if (this.over(uid, epoch)) return;
      kept.syncedAt = this.now();
      await this.save(epoch);
      wait = SYNC_EVERY_MS;
    } catch (error) {
      // A session that is over is not tried again: the next sign-in looks.
      if (error instanceof AccountRestError && error.kind === 'signInAgain')
        wait = null;
      // What was read before the failure is kept, the rest stays as it was.
      if (!this.over(uid, epoch)) await this.save(epoch);
    }
    if (wait !== null && !this.over(uid, epoch)) this.schedule(wait);
  }

  /** Writes this Mac's entry: the way that fits what is known of it, and
   *  once the other way if the service says the entry was, or wasn't,
   *  there after all. */
  private async writeDevice(kept: Kept, idToken: string): Promise<void> {
    const info = deviceInfo(this.deps.device());
    if (info === null) return;
    const { rest } = this.deps;
    const at = `users/${kept.uid}/devices/${kept.deviceId}`;
    const [first, second] = deviceWrites(info, kept.registered);
    try {
      await patchDocument(rest, at, first, idToken);
    } catch (error) {
      if (!tryOtherWrite(error)) throw error;
      await patchDocument(rest, at, second, idToken);
    }
    kept.registered = true;
  }
}
