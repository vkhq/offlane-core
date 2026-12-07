// SPDX-License-Identifier: GPL-3.0-or-later
// The icons of the sites quicklinks go to: asked for where Settings ›
// Launcher says (the site itself, or a proxy), kept in
// userData/launcher/favicons/, and given to a face as data: URLs with the
// launcher's other icons. The one owner of that folder. Nothing is asked for
// while the source is "none", and choosing another source, or none, deletes
// every icon kept. Only a site a quicklink goes to now can be asked for, so
// a face can't make the core fetch anything else. No Electron import: fetch
// is passed in, so unit tests can load this with a fake.
import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  type FaviconSource,
  faviconHost,
  faviconKey,
  faviconKeyHost,
  faviconType,
  faviconUrl,
  MAX_FAVICON_BYTES,
} from '../../../shared/launcher/favicons';

/** What an answer to a request for an icon has to have. */
export interface IconResponse {
  ok: boolean;
  /** Its bytes, as they arrive; null for an answer with none. */
  body: AsyncIterable<Uint8Array> | null;
}

/** Asks for an icon: the global fetch, or a test's. No cookie or anything
 *  else of the person's goes with it. */
export type FetchIcon = (
  url: string,
  init: {
    signal: AbortSignal;
    redirect: 'follow';
    credentials: 'omit';
    referrerPolicy: 'no-referrer';
    headers: Record<string, string>;
  },
) => Promise<IconResponse>;

/** How long a site is given to answer: a row waits for its icon no longer. */
export const FAVICON_WAIT_MS = 4000;

/** How long an icon is used before it is asked for again. */
export const FAVICON_FRESH_MS = 30 * 24 * 60 * 60 * 1000;

/** How long a site that gave no icon is left alone, so that a slow or
 *  broken one doesn't hold every show up. Kept in memory only. */
export const FAVICON_RETRY_MS = 60 * 60 * 1000;

export interface FaviconDeps {
  /** userData/launcher/favicons. */
  dir: string;
  /** Where icons come from, as Settings says now. */
  source: () => FaviconSource;
  /** The links saved now, as templates: only their sites can be asked. */
  templates: () => readonly string[];
  /** None outside a running core: then nothing is asked for. */
  fetch?: FetchIcon;
  now?: () => number;
}

const fileOf = (host: string) =>
  `${createHash('sha256').update(host).digest('hex').slice(0, 32)}.icon`;

const dataUrl = (type: string, bytes: Uint8Array) =>
  `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;

/** An answer's bytes, or null once there are more than an icon has. */
async function readBody(response: IconResponse): Promise<Uint8Array | null> {
  if (!response.ok || !response.body) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > MAX_FAVICON_BYTES) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export class Favicons {
  /** Icons read or fetched this session, by host; null for a site that gave
   *  none, with when that was. */
  private readonly memory = new Map<
    string,
    { url: string | null; at: number }
  >();
  /** Icons being read or fetched now, so two asks make one request. */
  private readonly pending = new Map<string, Promise<string | null>>();
  /** Rises each time everything is deleted: an icon that arrives for an
   *  older count is dropped, not kept. */
  private cleared = 0;

  constructor(private readonly deps: FaviconDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The sites whose icons can be asked for now. */
  private hosts(): Set<string> {
    const source = this.deps.source();
    const hosts = new Set<string>();
    if (source === 'none') return hosts;
    for (const template of this.deps.templates()) {
      const host = faviconHost(template);
      if (host && faviconUrl(source, host)) hosts.add(host);
    }
    return hosts;
  }

  /** The key a quicklink's icon is asked for by; none while no source is
   *  chosen, or for a link with no site this source is asked about. */
  keyOf(template: string): string | undefined {
    const source = this.deps.source();
    const host = source === 'none' ? null : faviconHost(template);
    return host && faviconUrl(source, host) ? faviconKey(host) : undefined;
  }

  /** Whether a key is a site's icon's, whatever site: these are asked of
   *  here, the rest of the app icons. */
  static owns(key: unknown): key is string {
    return faviconKeyHost(key) !== null;
  }

  /**
   * The icons for `keys` (untrusted, from a face), as data URLs by key; a
   * site that gave none is left out, and its row keeps its symbol. A key
   * that isn't a saved link's site is refused whole.
   */
  async get(keys: readonly string[]): Promise<Record<string, string>> {
    const allowed = this.hosts();
    const hosts = [...new Set(keys)].map((key) => {
      const host = faviconKeyHost(key);
      if (host === null || !allowed.has(host)) {
        throw new Error('Not a site the launcher has a link to');
      }
      return host;
    });
    const urls = await Promise.all(hosts.map((host) => this.icon(host)));
    const icons: Record<string, string> = {};
    hosts.forEach((host, at) => {
      const url = urls[at];
      if (url) icons[faviconKey(host)] = url;
    });
    return icons;
  }

  /** Deletes every icon kept: the source changed, or the launcher was
   *  reset. One on its way is dropped as it arrives. */
  async clear(): Promise<void> {
    this.cleared += 1;
    this.memory.clear();
    await rm(this.deps.dir, { recursive: true, force: true });
  }

  /** Deletes the icons of sites no link goes to any more, so that deleting
   *  a link leaves nothing of it behind. */
  async prune(): Promise<void> {
    const hosts = this.hosts();
    for (const host of this.memory.keys()) {
      if (!hosts.has(host)) this.memory.delete(host);
    }
    const kept = new Set([...hosts].map(fileOf));
    const files = await readdir(this.deps.dir).catch(() => [] as string[]);
    await Promise.all(
      files
        .filter((name) => !kept.has(name))
        .map((name) => rm(path.join(this.deps.dir, name), { force: true })),
    );
  }

  private icon(host: string): Promise<string | null> {
    const known = this.memory.get(host);
    if (
      known &&
      (known.url !== null || this.now() - known.at < FAVICON_RETRY_MS)
    ) {
      return Promise.resolve(known.url);
    }
    let running = this.pending.get(host);
    if (!running) {
      const cleared = this.cleared;
      running = this.load(host, cleared)
        .catch((error) => {
          console.warn('[launcher] A site’s icon couldn’t be had:', error);
          return null;
        })
        .then((url) => {
          if (cleared === this.cleared) {
            this.memory.set(host, { url, at: this.now() });
          }
          return cleared === this.cleared ? url : null;
        })
        .finally(() => this.pending.delete(host));
      this.pending.set(host, running);
    }
    return running;
  }

  /** From the folder while it is fresh, else asked for and saved; an old
   *  one is used when the site doesn't answer now. */
  private async load(host: string, cleared: number): Promise<string | null> {
    const file = path.join(this.deps.dir, fileOf(host));
    const saved = await readFile(file).catch(() => null);
    const type = saved && faviconType(saved);
    const old = saved && type ? dataUrl(type, saved) : null;
    if (old) {
      const { mtimeMs } = await stat(file);
      const age = this.now() - mtimeMs;
      if (age >= 0 && age < FAVICON_FRESH_MS) return old;
    }
    const fetched = await this.ask(host);
    if (!fetched) return old;
    // Deleted meanwhile: what arrives late isn't written back.
    if (cleared === this.cleared) {
      await this.save(file, fetched.bytes).catch((error) =>
        console.warn('[launcher] A site’s icon couldn’t be saved:', error),
      );
    }
    return dataUrl(fetched.type, fetched.bytes);
  }

  /** Asks the source for a site's icon; null unless a picture came. */
  private async ask(
    host: string,
  ): Promise<{ type: string; bytes: Uint8Array } | null> {
    const url = faviconUrl(this.deps.source(), host);
    if (!url || !this.deps.fetch) return null;
    try {
      const response = await this.deps.fetch(url, {
        signal: AbortSignal.timeout(FAVICON_WAIT_MS),
        redirect: 'follow',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { accept: 'image/*' },
      });
      const bytes = await readBody(response);
      const type = bytes && faviconType(bytes);
      return bytes && type ? { type, bytes } : null;
    } catch {
      // Not there, too slow, or no network: its row keeps its symbol.
      return null;
    }
  }

  /** Written to a temp file, then renamed, so a half-written icon is never
   *  read. Only the person can read the folder. */
  private async save(file: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, bytes, { mode: 0o600 });
    await rename(temp, file);
  }
}
