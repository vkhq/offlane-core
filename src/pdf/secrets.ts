// The passwords of PDFs, held in main's memory only and never written down.
//
// A locked PDF is unlocked once: the password that opened it is kept here,
// by the window that opened it, the open PDF's id and its file's token, for
// as long as that PDF is open. Opening the same file again in that window
// uses it without asking, and closing the PDF, or its window going, lets it
// go.
//
// A run never carries a password. The page asks for a ticket instead: a
// random name for one password, good for one run, in the window that asked,
// for a minute. Main claims the ticket as the run starts, checking that the
// window starting it is the one it was given to, and the tool's handler
// then takes the password once, when it needs it. A ticket used, too old or
// from another window is worth nothing.
//
// Trying passwords is slowed: one try at a time per window, at most one
// every 300 ms, so a page can't guess its way in quickly.
//
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';

import type { PdfId } from '../../shared/pdf/types';
import { isSecretTicket } from '../../shared/tools';
import { PdfError } from './messages';

/** How long a ticket is good for once given, before a run claims it. */
export const TICKET_LIFE_MS = 60_000;
/** How long a claimed ticket waits for its run to take it: a run may wait
 *  its turn in the queue behind others. */
export const CLAIMED_LIFE_MS = 6 * 60 * 60_000;
/** The least time between two tries of a password in one window. */
export const TRY_GAP_MS = 300;
/** The most tickets one window may hold unclaimed; the oldest go first. */
export const MAX_TICKETS = 50;

/** Said when a password is tried while the last is still being tried. */
export const TOO_FAST = 'One moment: the last password is still being tried.';

interface Kept {
  owner: number;
  token: string;
  password: string;
}

interface Ticket {
  owner: number;
  password: string;
  /** When it stops being good. */
  until: number;
  claimed: boolean;
}

export type SecretsDeps = {
  /** The time now, in milliseconds; tests pass their own. */
  now?: () => number;
  /** Waits `ms`; tests pass their own. */
  wait?: (ms: number) => Promise<void>;
  /** Makes a new ticket's random part; tests pass their own. */
  newTicket?: () => string;
};

const randomTicket = () => `secret:${randomBytes(24).toString('base64url')}`;

export class PdfSecrets {
  private kept = new Map<PdfId, Kept>();
  private tickets = new Map<string, Ticket>();
  private tries = new Map<number, { next: number; waiting: boolean }>();

  constructor(private deps: SecretsDeps = {}) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  // Passwords of open PDFs.

  /** Keeps the password that opened the PDF `id`, of the file `token`, in
   *  the window `owner`. */
  keep(owner: number, id: PdfId, token: string, password: string) {
    this.kept.set(id, { owner, token, password });
  }

  /** The password that opened the PDF `id`, if the window `owner` has it
   *  open; else null. */
  forDoc(owner: number, id: PdfId): string | null {
    const kept = this.kept.get(id);
    return kept && kept.owner === owner ? kept.password : null;
  }

  /** A password that opened the file `token` in the window `owner`, under
   *  any id; else null. */
  forToken(owner: number, token: string): string | null {
    for (const kept of this.kept.values()) {
      if (kept.owner === owner && kept.token === token) return kept.password;
    }
    return null;
  }

  /** Lets go of the password of the PDF `id`: it closed. */
  drop(id: PdfId) {
    this.kept.delete(id);
  }

  /**
   * Lets go of everything the window `owner` was holding: its page went. A
   * ticket already claimed by a run stays, as the run carries on without
   * its page.
   */
  dropWindow(owner: number) {
    for (const [id, kept] of this.kept) {
      if (kept.owner === owner) this.kept.delete(id);
    }
    for (const [name, ticket] of this.tickets) {
      if (ticket.owner === owner && !ticket.claimed) this.tickets.delete(name);
    }
    this.tries.delete(owner);
  }

  // Tickets.

  /** A ticket for `password`, for one run in the window `owner`. */
  ticket(owner: number, password: string): string {
    this.sweep();
    const mine = [...this.tickets].filter(
      ([, ticket]) => ticket.owner === owner && !ticket.claimed,
    );
    // Oldest first, as a Map keeps its order, leaving room for this one.
    const over = Math.max(0, mine.length - MAX_TICKETS + 1);
    for (const [name] of mine.slice(0, over)) {
      this.tickets.delete(name);
    }
    let name = (this.deps.newTicket ?? randomTicket)();
    while (this.tickets.has(name) || !isSecretTicket(name)) {
      name = randomTicket();
    }
    this.tickets.set(name, {
      owner,
      password,
      until: this.now() + TICKET_LIFE_MS,
      claimed: false,
    });
    return name;
  }

  /**
   * Claims `ticket` for a run the window `owner` is starting: it must be
   * that window's, good, and not claimed before. Whether it was.
   */
  claim(owner: number, ticket: unknown): boolean {
    this.sweep();
    if (!isSecretTicket(ticket)) return false;
    const held = this.tickets.get(ticket);
    if (!held || held.owner !== owner || held.claimed) return false;
    held.claimed = true;
    held.until = this.now() + CLAIMED_LIFE_MS;
    return true;
  }

  /** The password a claimed `ticket` stands for, once: it is gone after.
   *  Null for one that isn't claimed, or is no longer good. */
  take(ticket: unknown): string | null {
    this.sweep();
    if (!isSecretTicket(ticket)) return null;
    const held = this.tickets.get(ticket);
    if (!held?.claimed) return null;
    this.tickets.delete(ticket);
    return held.password;
  }

  /** Lets go of every ticket past its time. */
  private sweep() {
    const now = this.now();
    for (const [name, ticket] of this.tickets) {
      if (ticket.until <= now) this.tickets.delete(name);
    }
  }

  // Tries.

  /**
   * Waits until the window `owner` may try a password: at once if none was
   * tried lately, else 300 ms after the last. A try asked for while one is
   * already waiting is refused, so a page can't pile them up.
   */
  async pace(owner: number): Promise<void> {
    const now = this.now();
    let state = this.tries.get(owner);
    if (!state) {
      state = { next: 0, waiting: false };
      this.tries.set(owner, state);
    }
    if (state.waiting) throw new PdfError(TOO_FAST);
    const wait = state.next - now;
    state.next = Math.max(now, state.next) + TRY_GAP_MS;
    if (wait <= 0) return;
    state.waiting = true;
    try {
      await (this.deps.wait ?? sleep)(wait);
    } finally {
      state.waiting = false;
    }
  }

  /** How many passwords and tickets are held: for tests. */
  counts(): { kept: number; tickets: number } {
    this.sweep();
    return { kept: this.kept.size, tickets: this.tickets.size };
  }
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

let shared: PdfSecrets | null = null;

/** The app's one store of PDF passwords, made on first use. */
export function pdfSecrets(): PdfSecrets {
  shared ??= new PdfSecrets();
  return shared;
}

/** Said when a run's ticket for a password is no longer good. */
export const TICKET_GONE = 'That password is no longer at hand. Type it again.';

/**
 * The password a run's password option names by `ticket`, for a tool's
 * handler: taken once, as the run needs it. Throws words for the person
 * if the ticket is used, too old or wasn't claimed by the run.
 */
export function takeSecret(ticket: unknown): string {
  const password = pdfSecrets().take(ticket);
  if (password === null) throw new PdfError(TICKET_GONE);
  return password;
}
