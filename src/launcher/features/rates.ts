// SPDX-License-Identifier: GPL-3.0-or-later
// The exchange rates the calculator converts money with, kept in
// userData/launcher/rates.json: the one owner of that file. They are asked
// of the European Central Bank at most once a day, when the launcher is
// shown, and the copy on disk is used for as long as nothing newer can be
// had, so money is converted offline too, by rates whose day is said. The
// request carries nothing of the person's: no cookie, no query, only the
// address of a public file. No Electron import: fetch is passed in, so unit
// tests can load this with a fake.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  checkRates,
  MAX_RATES_BYTES,
  type Rates,
  RATES_URL,
  ratesDue,
  readRatesXml,
} from '../../../shared/launcher/calc/rates';

/** What an answer to a request for the rates has to have. */
export interface RatesResponse {
  ok: boolean;
  /** Its bytes, as they arrive; null for an answer with none. */
  body: AsyncIterable<Uint8Array> | null;
}

/** Asks for the rates: the global fetch, or a test's. */
export type FetchRates = (
  url: string,
  init: {
    signal: AbortSignal;
    redirect: 'error';
    credentials: 'omit';
    referrerPolicy: 'no-referrer';
    headers: Record<string, string>;
  },
) => Promise<RatesResponse>;

/** How long the bank is given to answer. */
export const RATES_WAIT_MS = 10_000;

export interface RatesDeps {
  /** userData/launcher/rates.json. */
  file: string;
  /** None outside a running core: then nothing is asked for. */
  fetch?: FetchRates;
  now?: () => number;
}

/** The file as it is kept. */
interface Kept {
  v: 1;
  /** When these rates were fetched (ms). */
  fetchedAt: number;
  rates: Rates;
}

/** An answer's text, or null once there is more than the file ever has. */
async function readBody(response: RatesResponse): Promise<string | null> {
  if (!response.ok || !response.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_RATES_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class ExchangeRates {
  private readonly now: () => number;

  private held: Kept | null = null;

  /** The file being read, once: everything else waits for it. */
  private loading: Promise<void> | null = null;

  /** The ask under way, so two shows make one request. */
  private asking: Promise<void> | null = null;

  /** When the bank was last asked and gave nothing. Kept in memory only. */
  private askedAt: number | null = null;

  /** Counts the times everything was deleted: rates that arrive late
   *  aren't written back. */
  private cleared = 0;

  constructor(private readonly deps: RatesDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The rates held now; null until some have been read or fetched. */
  current(): Rates | null {
    return this.held?.rates ?? null;
  }

  /** Reads the file, the first time it is asked for. */
  load(): Promise<void> {
    this.loading ??= this.read();
    return this.loading;
  }

  private async read(): Promise<void> {
    const cleared = this.cleared;
    let kept: unknown;
    try {
      kept = JSON.parse(await readFile(this.deps.file, 'utf8'));
    } catch {
      // Not there yet, or not what was written: asked for again.
      return;
    }
    if (cleared !== this.cleared || this.held) return;
    const { v, fetchedAt, rates } = (kept ?? {}) as Record<string, unknown>;
    const checked = checkRates(rates);
    if (v !== 1 || !checked) return;
    this.held = {
      v: 1,
      fetchedAt:
        typeof fetchedAt === 'number' && Number.isFinite(fetchedAt)
          ? fetchedAt
          : 0,
      rates: checked,
    };
  }

  /**
   * Asks for today's rates if those held are a day old or there are none,
   * and never sooner than an hour after an ask that got nothing. Resolves
   * when it is done either way; with no network, the rates held stay.
   */
  refresh(): Promise<void> {
    this.asking ??= this.ask().finally(() => {
      this.asking = null;
    });
    return this.asking;
  }

  private async ask(): Promise<void> {
    await this.load();
    const { fetch } = this.deps;
    if (!fetch) return;
    if (!ratesDue(this.now(), this.held?.fetchedAt ?? null, this.askedAt)) {
      return;
    }
    const cleared = this.cleared;
    let rates: Rates | null = null;
    try {
      const response = await fetch(RATES_URL, {
        signal: AbortSignal.timeout(RATES_WAIT_MS),
        // The file is where it is: an answer from elsewhere isn't it.
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { accept: 'application/xml, text/xml' },
      });
      const xml = await readBody(response);
      rates = xml === null ? null : readRatesXml(xml);
    } catch {
      // No network, too slow, or not the file: the rates held are used.
    }
    if (cleared !== this.cleared) return;
    if (!rates) {
      this.askedAt = this.now();
      return;
    }
    this.askedAt = null;
    this.held = { v: 1, fetchedAt: this.now(), rates };
    await this.save(this.held, cleared).catch((error) =>
      console.warn('[launcher] The exchange rates couldn’t be saved:', error),
    );
  }

  /** Written to a temp file, then renamed, so half a file is never read.
   *  Only the person can read it. */
  private async save(kept: Kept, cleared: number): Promise<void> {
    const { file } = this.deps;
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(kept), { mode: 0o600 });
    await rename(temp, file);
    // Deleted while it was being written: it isn't left behind.
    if (cleared !== this.cleared) await rm(file, { force: true });
  }

  /** Deletes the rates kept, in memory and on disk: the launcher's data is
   *  being reset. They are asked for again the next time it is shown. */
  async clear(): Promise<void> {
    this.cleared += 1;
    this.held = null;
    this.askedAt = null;
    // The file is gone: there is nothing left to read first.
    this.loading = Promise.resolve();
    await rm(this.deps.file, { force: true });
    await rm(`${this.deps.file}.${process.pid}.tmp`, { force: true });
  }
}
