// SPDX-License-Identifier: GPL-3.0-or-later
// A made-up home folder for the speed bench: about as many files and folders
// as a full one, spread over folders the way a person's are, with names
// drawn from everyday words and real extensions. It is worked out from a
// seed alone, so every run, on any machine, gets the same tree with the
// same names, sizes of folder and dates; nothing about it is real.
//
// planHome() only works the tree out, in memory, and touches nothing;
// writeHome() makes it on disk, empty files with the dates planned, inside
// a folder the bench made for it.

import { mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** How many files and folders the bench's home holds by default: the size
 *  the files view is to stay quick at. */
export const HOME_ENTRIES = 500_000;

/** One file or folder of the home, by its path from the home folder. */
export interface PlannedEntry {
  path: string;
  folder: boolean;
  /** When it last changed, in ms since 1970. */
  mtime: number;
}

export interface HomePlan {
  seed: number;
  /** Every entry, each folder before anything inside it. */
  entries: PlannedEntry[];
}

/** The newest date in a home: the plan never looks at the clock, so the
 *  "recent" files are recent to this, whenever the bench runs. */
export const PLAN_NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
/** How far back the other files go. */
const OLDEST_DAYS = 3 * 365;
/** About one file in a hundred changed in the last week. */
const RECENT_SHARE = 0.01;
/** About one name in a hundred and fifty is a report of some kind, so a
 *  search for "report" finds a few thousand, as it would in a real home. */
const REPORT_SHARE = 1 / 150;
/** Folders stop this deep below the home. */
const DEEPEST = 9;

/** The folders every Mac's home folder has, and a few most people add. */
const TOP = [
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Movies',
  'Music',
  'Projects',
  'Work',
  'Photos Export',
  'Archive',
];

const WORDS = [
  'invoice',
  'budget',
  'notes',
  'draft',
  'final',
  'summary',
  'plan',
  'meeting',
  'holiday',
  'trip',
  'receipt',
  'contract',
  'letter',
  'resume',
  'photo',
  'scan',
  'design',
  'logo',
  'mockup',
  'sketch',
  'chart',
  'data',
  'export',
  'backup',
  'archive',
  'project',
  'client',
  'proposal',
  'quote',
  'agenda',
  'minutes',
  'review',
  'feedback',
  'slides',
  'deck',
  'talk',
  'recipe',
  'garden',
  'house',
  'kitchen',
  'car',
  'insurance',
  'tax',
  'bank',
  'statement',
  'payslip',
  'pension',
  'school',
  'homework',
  'essay',
  'thesis',
  'paper',
  'chapter',
  'book',
  'novel',
  'poem',
  'song',
  'demo',
  'mix',
  'track',
  'video',
  'clip',
  'family',
  'wedding',
  'birthday',
  'party',
  'beach',
  'mountain',
  'city',
  'london',
  'paris',
  'berlin',
  'tokyo',
  'spring',
  'summer',
  'autumn',
  'winter',
  'january',
  'march',
  'june',
  'october',
  'weekly',
  'monthly',
  'annual',
  'q1',
  'q2',
  'q3',
  'q4',
  'v1',
  'v2',
  'v3',
  'old',
  'new',
  'copy',
  'temp',
  'misc',
  'index',
  'readme',
  'config',
  'setup',
  'install',
  'guide',
  'manual',
  'spec',
  'source',
  'test',
  'sample',
  'template',
  'form',
  'application',
  'visa',
  'passport',
  'ticket',
  'booking',
  'hotel',
  'flight',
  'map',
  'route',
  'workout',
  'diet',
  'health',
  'doctor',
  'dentist',
  'vet',
  'dog',
  'cat',
  'baby',
  'kids',
  'garage',
  'bike',
  'boat',
  'camera',
  'phone',
  'laptop',
  'screen',
  'shot',
  'icon',
  'banner',
  'poster',
  'flyer',
  'menu',
  'price',
  'list',
  'inventory',
  'order',
  'shipping',
  'return',
  'warranty',
  'manual',
  'sales',
  'marketing',
  'team',
  'hiring',
  'interview',
  'offer',
  'policy',
  'report',
  'analysis',
  'forecast',
  'results',
  'survey',
  'study',
];

/** Extensions, each with how often it comes, out of their total. */
const EXTENSIONS: readonly [string, number][] = [
  ['pdf', 12],
  ['jpg', 14],
  ['png', 8],
  ['heic', 6],
  ['txt', 6],
  ['md', 5],
  ['docx', 6],
  ['xlsx', 4],
  ['pptx', 2],
  ['csv', 3],
  ['pages', 2],
  ['numbers', 1],
  ['key', 1],
  ['mov', 3],
  ['mp4', 3],
  ['mp3', 3],
  ['m4a', 2],
  ['zip', 3],
  ['dmg', 1],
  ['json', 4],
  ['ts', 4],
  ['js', 3],
  ['html', 2],
  ['svg', 2],
  ['psd', 1],
];
const EXTENSION_TOTAL = EXTENSIONS.reduce((sum, [, weight]) => sum + weight, 0);

/** A small, fast generator of numbers in [0, 1) from a 32-bit seed, the
 *  same everywhere (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Works out a home of exactly `entries` files and folders from `seed`. The
 * top folders come first; then each folder, in the order made, is given
 * files and folders of its own, fewer folders the deeper it is, until the
 * count is reached. Names never repeat within a folder.
 */
export function planHome(
  seed: number,
  entries: number = HOME_ENTRIES,
): HomePlan {
  if (!Number.isInteger(entries) || entries < TOP.length) {
    throw new Error(`A home needs at least ${TOP.length} entries.`);
  }
  const random = seededRandom(seed);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(random() * list.length)] as T;
  const between = (low: number, high: number) =>
    low + Math.floor(random() * (high - low + 1));

  const planned: PlannedEntry[] = [];
  /** Folders still to fill, each with its depth and the names it has. */
  const waiting: { path: string; depth: number; names: Set<string> }[] = [];
  let next = 0;

  const oldDate = () => PLAN_NOW - (7 + random() * (OLDEST_DAYS - 7)) * DAY_MS;
  const date = () =>
    random() < RECENT_SHARE ? PLAN_NOW - random() * 7 * DAY_MS : oldDate();

  const unique = (names: Set<string>, wanted: string, extension: string) => {
    let name = `${wanted}${extension}`;
    for (let n = 2; names.has(name.toLowerCase()); n += 1) {
      name = `${wanted} ${n}${extension}`;
    }
    names.add(name.toLowerCase());
    return name;
  };

  const words = () => {
    const count = between(1, 3);
    const chosen: string[] = [];
    for (let i = 0; i < count; i += 1) chosen.push(pick(WORDS));
    if (random() < REPORT_SHARE) chosen.unshift('report');
    const joiner = pick([' ', ' ', '-', '_', '']);
    let name = chosen.join(joiner);
    const style = random();
    if (style < 0.35) {
      // Title Case, as names typed in the Finder often are.
      name = name.replace(
        /(^|[ _-])([a-z])/g,
        (_, before: string, letter) =>
          `${before}${(letter as string).toUpperCase()}`,
      );
    } else if (style < 0.4) {
      name = name.toUpperCase();
    }
    if (random() < 0.15) name = `${name} ${between(2015, 2026)}`;
    return name;
  };

  const extension = () => {
    let left = random() * EXTENSION_TOTAL;
    for (const [ext, weight] of EXTENSIONS) {
      left -= weight;
      if (left < 0) return `.${ext}`;
    }
    return '.txt';
  };

  const add = (entry: PlannedEntry, depth: number) => {
    planned.push(entry);
    if (entry.folder) {
      waiting.push({ path: entry.path, depth, names: new Set() });
    }
  };

  for (const name of TOP) {
    add({ path: name, folder: true, mtime: oldDate() }, 1);
  }

  while (planned.length < entries) {
    let parent = waiting[next];
    if (!parent) {
      // Every folder is full but the count isn't reached: start filling
      // them again from the first, which only very small homes need.
      next = 0;
      parent = waiting[next];
      if (!parent) break;
    }
    next += 1;
    const folders =
      parent.depth >= DEEPEST
        ? 0
        : between(parent.depth <= 2 ? 3 : 0, parent.depth <= 2 ? 8 : 4);
    const files = between(2, 40);
    for (let i = 0; i < folders && planned.length < entries; i += 1) {
      const name = unique(parent.names, words(), '');
      add(
        { path: `${parent.path}/${name}`, folder: true, mtime: oldDate() },
        parent.depth + 1,
      );
    }
    for (let i = 0; i < files && planned.length < entries; i += 1) {
      const name = unique(parent.names, words(), extension());
      add(
        { path: `${parent.path}/${name}`, folder: false, mtime: date() },
        parent.depth + 1,
      );
    }
    // A folder that got no folders of its own, near the top, could leave
    // the queue empty before the count is reached; one is always added.
    if (next >= waiting.length && planned.length < entries && folders === 0) {
      const name = unique(parent.names, words(), '');
      add(
        { path: `${parent.path}/${name}`, folder: true, mtime: oldDate() },
        Math.min(parent.depth + 1, DEEPEST - 1),
      );
    }
  }
  return { seed, entries: planned };
}

/**
 * Makes `plan` inside `root`, which must exist and be empty: each folder,
 * each file empty, and then each date as planned, folders last, as adding
 * to a folder changes its date.
 */
export async function writeHome(root: string, plan: HomePlan): Promise<void> {
  for (const entry of plan.entries) {
    const full = path.join(root, entry.path);
    if (entry.folder) await mkdir(full);
    else await writeFile(full, '', { flag: 'wx' });
  }
  for (const entry of plan.entries) {
    if (entry.folder) continue;
    const at = new Date(entry.mtime);
    await utimes(path.join(root, entry.path), at, at);
  }
  for (let i = plan.entries.length - 1; i >= 0; i -= 1) {
    const entry = plan.entries[i];
    if (!entry?.folder) continue;
    const at = new Date(entry.mtime);
    await utimes(path.join(root, entry.path), at, at);
  }
}
