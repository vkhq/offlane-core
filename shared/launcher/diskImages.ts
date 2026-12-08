// SPDX-License-Identifier: GPL-3.0-or-later
// Installing an app from a disk image: when a .dmg is opened and its volume
// holds one app, Offlane offers to copy it to Applications, eject the image
// and move it to the Trash. Which images and apps are offered, how two
// versions compare, and what the notification says are decided here; the
// core's feature does the rest. No Electron, Node or React imports, so the
// launcher page, the core and the unit tests all load it.

/** A disk image attached on this Mac, and where its volumes are. */
export interface AttachedImage {
  /** The image file's path. */
  image: string;
  /** Where its volumes are mounted, as /Volumes/Name. */
  mounts: string[];
}

/**
 * The images attached, from `hdiutil info -plist` read into plain values:
 * each image's path and the mount points of its volumes. Anything that
 * isn't as hdiutil writes it is passed over, so it never throws.
 */
export function readAttachedImages(info: unknown): AttachedImage[] {
  const images = isRecord(info) ? info.images : null;
  if (!Array.isArray(images)) return [];
  const attached: AttachedImage[] = [];
  for (const one of images) {
    if (!isRecord(one) || typeof one['image-path'] !== 'string') continue;
    const entities = Array.isArray(one['system-entities'])
      ? one['system-entities']
      : [];
    const mounts = entities.flatMap((entity) =>
      isRecord(entity) &&
      typeof entity['mount-point'] === 'string' &&
      entity['mount-point'].startsWith('/')
        ? [entity['mount-point']]
        : [],
    );
    attached.push({ image: one['image-path'], mounts });
  }
  return attached;
}

/** Whether an image is one this offers to install from: a .dmg file. */
export const isDiskImageFile = (file: string): boolean =>
  file.startsWith('/') && /\.dmg$/i.test(file);

/**
 * Whether an image shows a licence agreement before it opens, from
 * `hdiutil imageinfo -plist`; null where that can't be told. Such an image
 * is left to the system, as is one it can't tell about.
 */
export function readHasLicence(info: unknown): boolean | null {
  if (!isRecord(info) || !isRecord(info.Properties)) return null;
  const licence = info.Properties['Software License Agreement'];
  return typeof licence === 'boolean' ? licence : null;
}

/** One entry at the top of a volume, as the disk has it. */
export interface VolumeEntry {
  name: string;
  /** A folder, a file, or a link, such as the usual one to Applications. */
  kind: 'folder' | 'file' | 'link';
}

/** Why nothing is offered for a volume. */
export type VolumeRefusal = 'no-app' | 'several-apps' | 'installer';

/**
 * The one app at the top of a volume, by its name, or why none is offered:
 * there is none, there are several to choose from, or there is an
 * installer package, which is the system's to run. Hidden entries (the
 * window's background, its icon) and links are passed over.
 */
export function pickVolumeApp(
  entries: readonly VolumeEntry[],
): { app: string } | { refused: VolumeRefusal } {
  const shown = entries.filter(({ name }) => !name.startsWith('.'));
  if (shown.some(({ name, kind }) => kind !== 'link' && isInstaller(name))) {
    return { refused: 'installer' };
  }
  const apps = shown.filter(
    ({ name, kind }) => kind === 'folder' && isAppName(name),
  );
  if (apps.length === 0) return { refused: 'no-app' };
  if (apps.length > 1) return { refused: 'several-apps' };
  return { app: apps[0].name };
}

/** Whether a name is an app bundle's that can be copied as it is named. */
export const isAppName = (name: string): boolean =>
  /\.app$/i.test(name) &&
  name.length > 4 &&
  !name.startsWith('.') &&
  !/[/\0]/.test(name);

const isInstaller = (name: string) => /\.m?pkg$/i.test(name);

/**
 * How two versions compare: below 0 if `a` is older, above 0 if newer, and
 * 0 if they're the same. Numbers compare as numbers ("1.10" is after
 * "1.9"), missing parts count as 0 ("2" is "2.0"), and letters after a
 * number mark one before it ("1.0b2" comes before "1.0").
 */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    // A missing part is 0 beside a number; beside letters, the one without
    // them is the release, and after.
    const one = left[at] ?? (typeof right[at] === 'string' ? null : 0);
    const other = right[at] ?? (typeof left[at] === 'string' ? null : 0);
    if (one === other) continue;
    if (one === null) return 1;
    if (other === null) return -1;
    if (typeof one === 'number' && typeof other === 'number') {
      return sign(one - other);
    }
    // A number is after letters: "1.0.1" is after "1.0b".
    if (typeof one === 'number') return 1;
    if (typeof other === 'number') return -1;
    return one < other ? -1 : 1;
  }
  return 0;
}

const sign = (value: number) => (value === 0 ? 0 : value > 0 ? 1 : -1);

/** A version's numbers and runs of letters, in order. */
const versionParts = (version: string): Array<number | string> =>
  (version.toLowerCase().match(/\d+|[a-z]+/g) ?? []).map((part) =>
    /^\d/.test(part) ? Number(part) : part,
  );

/** What an app's bundle says of itself. */
export interface BundleFacts {
  bundleId: string | null;
  /** The version as Finder shows it, and the build. */
  version: string | null;
  build: string | null;
}

/** An app's facts from its Info.plist's keys; null for what isn't there. */
export function readBundleFacts(plist: unknown): BundleFacts {
  const keys = isRecord(plist) ? plist : {};
  const text = (key: string) => {
    const value = keys[key];
    return typeof value === 'string' && value.trim() && value.length <= 128
      ? value.trim()
      : null;
  };
  return {
    bundleId: text('CFBundleIdentifier'),
    version: text('CFBundleShortVersionString'),
    build: text('CFBundleVersion'),
  };
}

/**
 * How an image's app compares with the one installed: by the version as
 * Finder shows it, then by the build. Null where neither says, so it can't
 * be told.
 */
export function compareBundles(
  found: BundleFacts,
  installed: BundleFacts,
): number | null {
  if (found.version && installed.version) {
    const order = compareVersions(found.version, installed.version);
    if (order !== 0 || !found.build || !installed.build) return order;
  }
  if (found.build && installed.build) {
    return compareVersions(found.build, installed.build);
  }
  return null;
}

/** Why an app isn't offered, against what is installed. */
export type InstallRefusal =
  | 'no-bundle-id'
  | 'own'
  | 'other-app'
  | 'same'
  | 'newer';

/** What installing would do: copy it in, replace an older copy, or not. */
export type InstallPlan =
  | { kind: 'install' }
  /** `installed` is the version there now, where it says. */
  | { kind: 'replace'; installed: string | null }
  | { kind: 'refused'; why: InstallRefusal };

/**
 * What installing an image's app would do, given the app of the same name
 * in Applications, if there is one. Offlane itself updates itself and is
 * never replaced from here. A different app of the same name, the same
 * version, or a newer one is left as it is. One whose order can't be told
 * is offered as a replacement, which the person is asked about.
 */
export function planInstall(
  found: BundleFacts,
  installed: BundleFacts | null,
  ownBundleId: string,
): InstallPlan {
  if (!found.bundleId) return { kind: 'refused', why: 'no-bundle-id' };
  if (found.bundleId === ownBundleId) return { kind: 'refused', why: 'own' };
  if (!installed) return { kind: 'install' };
  if (installed.bundleId !== found.bundleId) {
    return { kind: 'refused', why: 'other-app' };
  }
  const order = compareBundles(found, installed);
  if (order === 0) return { kind: 'refused', why: 'same' };
  if (order !== null && order < 0) return { kind: 'refused', why: 'newer' };
  return { kind: 'replace', installed: installed.version };
}

/** Whether two plans ask the same of the person: one clicked is carried
 *  out only if it still is what was offered. */
export const samePlan = (a: InstallPlan, b: InstallPlan): boolean =>
  a.kind === b.kind &&
  (a.kind !== 'replace' ||
    (b.kind === 'replace' && a.installed === b.installed));

/** The notification that offers it: its title, sentence and one button. */
export interface InstallOffer {
  title: string;
  body: string;
  button: string;
}

/** An app's name as Finder shows it: its file name without ".app". */
export const appNameOf = (file: string): string => file.replace(/\.app$/i, '');

/**
 * What the notification says for a plan that can be carried out: what is
 * copied, what it replaces, and that the image goes once it's done.
 * `running` is whether the copy installed now runs, and must quit first.
 */
export function offerText(
  app: string,
  found: BundleFacts,
  plan: Exclude<InstallPlan, { kind: 'refused' }>,
  running: boolean,
): InstallOffer {
  const name = appNameOf(app);
  const version = found.version ? ` ${found.version}` : '';
  const after = 'The disk image is then ejected and moved to the Trash.';
  if (plan.kind === 'install') {
    return {
      title: `Install ${name}?`,
      body: `Copies ${name}${version} to Applications. ${after}`,
      button: 'Install',
    };
  }
  const older = plan.installed ? ` ${plan.installed}` : '';
  const quits = running ? ` ${name} quits first.` : '';
  return {
    title: `Replace ${name}?`,
    body: `Replaces ${name}${older} in Applications with${version || ' this copy'}.${quits} ${after}`,
    button: 'Replace',
  };
}

/** What is said once an install ends, by what was left undone. */
export function installedText(
  app: string,
  ejected: boolean,
  trashed: boolean,
): { title: string; body: string } {
  const name = appNameOf(app);
  const title = `${name} Installed`;
  if (!ejected) {
    return {
      title,
      body: 'It’s in Applications. The disk image couldn’t be ejected, so it was kept.',
    };
  }
  if (!trashed) {
    return {
      title,
      body: 'It’s in Applications. The disk image couldn’t be moved to the Trash.',
    };
  }
  return { title, body: 'It’s in Applications.' };
}

/** How the person is told a plan changed between offer and click, or
 *  can no longer be carried out. */
export const REFUSAL_TEXT: Record<InstallRefusal, string> = {
  'no-bundle-id': 'It doesn’t say what app it is.',
  own: 'Offlane updates itself.',
  'other-app': 'A different app with that name is in Applications.',
  same: 'This version is already in Applications.',
  newer: 'A newer version is already in Applications.',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
