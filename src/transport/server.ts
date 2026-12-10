// SPDX-License-Identifier: GPL-3.0-or-later
// The core's listening socket: a Unix socket in the person's private folder,
// never a network port. It makes sure only one core listens, replaces a
// socket left behind by a crash, keeps its socket reachable for as long as
// the core runs, and turns each accepted connection into a stream of checked
// messages. Who a connection is, and what it may do, is decided beyond this
// file: here a peer is only let in or turned away, before anything it sends
// is read.

import { lstat, unlink } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';

import {
  WireError,
  type Message,
  type WireFault,
} from '../../shared/core/wire';
import {
  LOCK_NAME,
  prepareRunFolder,
  processAlive,
  releaseLock,
  takeLock,
  touchLock,
} from './folder';
import {
  encodeBinary,
  encodeMessage,
  MessageReader,
  type Incoming,
} from './frames';
import {
  admitPeer,
  type PeerInfo,
  type PeerRefusal,
  type VerifyPeer,
} from './peer';

/** Connections open at once, across every client. */
export const MAX_CONNECTIONS = 32;

/** How often the core checks its socket is still where clients look. */
export const WATCH_EVERY_MS = 60_000;

/** How long a core waits for another one that is starting to answer. */
export const START_WAIT_MS = 2_000;

/** How long the check passed in has to say who a peer is. */
export const VERIFY_PEER_MS = 2_000;

/** How long a closing connection has to send what it still holds. */
const FLUSH_MS = 1_000;

/**
 * The most a connection may leave unread before it is closed: a client that
 * keeps asking and never reads its answers would otherwise have the core
 * hold them all. Far above what a client that reads has waiting, even with
 * the largest binary answer on its way; events stop long before this (see
 * transport/events.ts).
 */
export const MAX_UNSENT_BYTES = 64 * 1024 * 1024;

export type ListenFault = 'already-running' | 'starting' | 'occupied';

const LISTEN_WORDS: Readonly<Record<ListenFault, string>> = {
  'already-running': "Offlane's background process is already running.",
  starting: "Another of Offlane's background processes is starting.",
  occupied:
    "Offlane's background process can't make its socket: something else is in its place.",
};

/** The core can't listen. The message never names the socket's path. */
export class ListenError extends Error {
  readonly fault: ListenFault;
  constructor(fault: ListenFault) {
    super(LISTEN_WORDS[fault]);
    this.name = 'ListenError';
    this.fault = fault;
  }
}

/**
 * Why a connection closed: the peer hung up, it sent something the wire
 * doesn't allow, this side closed it (the handshake, a limit, shutdown), or
 * its socket failed.
 */
export type CloseReason = 'peer' | 'frame' | 'server' | 'error';

/** One accepted, admitted connection, as whatever serves it sees it. */
export interface Connection {
  readonly peer: PeerInfo;
  readonly closed: boolean;
  /** Bytes written but not yet taken by the peer. */
  readonly unsent: number;
  /** Sends a message. False when the connection is already closing. */
  send(message: Message): boolean;
  /** Sends the binary frame that follows an answer announcing it. */
  sendBinary(bytes: Uint8Array): boolean;
  /**
   * Stops reading frames: every byte the peer sends from now on goes to
   * `onData` as it comes, for a client whose kind speaks another protocol
   * once it is let in. False, with nothing changed, when part of a frame has
   * already come: the peer spoke before it was let in. Frames can't be sent
   * after it; `write` sends bytes as they are.
   */
  switchToBytes(onData: (chunk: Buffer) => void): boolean;
  /** Sends text as it is, once the connection has left frames behind. */
  write(text: string): boolean;
  /** Stops reading, sends what is queued, then closes. */
  close(): void;
}

/** What serves a connection: told each message, then that it closed. */
export type ConnectionHandler = {
  message(incoming: Incoming): void;
  closed?(why: CloseReason, fault?: WireFault): void;
};

export type ListenOptions = {
  /** The person's user id: only their own processes are let in. */
  uid: number;
  /** A packaged core also turns away code it doesn't recognise. */
  packaged: boolean;
  verifyPeer: VerifyPeer;
  /** Called for each admitted connection, before any of it is read. */
  onConnection: (connection: Connection) => ConnectionHandler;
  /**
   * Another core answers at the socket's path now. This core can no longer
   * be reached and should shut down; the socket and lock are left to the
   * other one.
   */
  onLost: () => void;
  /** Runs once, when the socket's folder is first made. */
  onMade?: (dir: string) => Promise<void>;
  /**
   * Runs once this core holds the lock beside the socket, before it listens:
   * the place for what a client must find the moment the socket answers. A
   * core that finds another running never gets this far. It is waited for,
   * so it must not take long; if it fails, the core listens all the same.
   */
  beforeListening?: () => Promise<void>;
  /** Told what went wrong in the background, for the core's log. */
  log?: (line: string) => void;
  /** Told each time a peer is turned away, after it is logged. */
  onTurnedAway?: (why: PeerRefusal) => void;
  maxConnections?: number;
  watchEveryMs?: number;
  startWaitMs?: number;
  verifyPeerMs?: number;
  /** For tests: how much a connection may leave unread. */
  maxUnsentBytes?: number;
  /** For tests: this process's id, and whether another process lives. */
  pid?: number;
  alive?: (pid: number) => boolean;
};

/** What the last check of the socket found. */
export type SocketCheck = 'ok' | 'rebound' | 'taken' | 'failed' | 'closed';

export interface CoreServer {
  /** Connections open now, including those still being checked. */
  readonly connections: number;
  /** Checks the socket now, as the minute's timer does. */
  check(): Promise<SocketCheck>;
  /** Closes every connection and stops listening. */
  close(): Promise<void>;
}

const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code;

/**
 * Whether something accepts connections at this path. Anything but a
 * connection made, within the time, counts as no.
 */
export function answers(file: string, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(file);
    const finish = (yes: boolean) => {
      clearTimeout(timer);
      probe.destroy();
      resolve(yes);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });
}

const waitForAnswer = async (file: string, ms: number): Promise<boolean> => {
  const until = Date.now() + ms;
  for (;;) {
    if (await answers(file, Math.max(1, until - Date.now()))) return true;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

/** Removes a socket left at the path; refuses to remove anything else. */
const clearStale = async (file: string) => {
  let stat;
  try {
    stat = await lstat(file);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) throw new ListenError('occupied');
  await unlink(file).catch((error: unknown) => {
    if (codeOf(error) !== 'ENOENT') throw error;
  });
};

type Identity = { dev: number; ino: number };

const identityOf = async (file: string): Promise<Identity | null> => {
  try {
    const stat = await lstat(file);
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw error;
  }
};

const sameFile = (a: Identity | null, b: Identity | null) =>
  a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;

/**
 * Binds a listener at the path with a umask of 077, so the socket is the
 * person's alone even before the folder around it is considered. Node binds
 * a Unix socket within the call to `listen`, so the umask is put back
 * straight after and no other file of the process is made under it.
 * Connections arrive paused: nothing a peer sends is read before it is let in.
 */
const bind = (file: string, onSocket: (socket: Socket) => void) =>
  new Promise<Server>((resolve, reject) => {
    const listener = createServer({ pauseOnConnect: true }, onSocket);
    listener.once('error', reject);
    const before = process.umask(0o077);
    try {
      listener.listen(file, () => {
        listener.off('error', reject);
        listener.on('error', () => {
          // An accept that fails leaves the listener working; there is no
          // one to tell but the next check of the socket.
        });
        resolve(listener);
      });
    } finally {
      process.umask(before);
    }
  });

/**
 * Starts listening at `file`, inside a folder that `prepareRunFolder` makes
 * and checks. The order follows the one rule that keeps two cores from both
 * listening: a socket that answers means a core is running, so this one
 * stops; only while holding the lock beside it does a core remove a socket
 * that doesn't answer, and it looks once more first.
 */
export async function listen(
  file: string,
  options: ListenOptions,
): Promise<CoreServer> {
  const dir = path.dirname(file);
  const lockFile = path.join(dir, LOCK_NAME);
  const pid = options.pid ?? process.pid;
  const alive = options.alive ?? processAlive;
  const max = options.maxConnections ?? MAX_CONNECTIONS;
  const log = options.log ?? (() => {});

  await prepareRunFolder(dir, { uid: options.uid, onMade: options.onMade });
  if (await answers(file)) throw new ListenError('already-running');

  const lock = await takeLock(lockFile, { pid, alive });
  if (!lock.held) {
    if (await waitForAnswer(file, options.startWaitMs ?? START_WAIT_MS)) {
      throw new ListenError('already-running');
    }
    throw new ListenError('starting');
  }

  const live = new Set<SocketConnection>();
  let closing = false;
  let lost = false;

  const onSocket = (socket: Socket) => {
    socket.on('error', () => {
      // The 'close' that follows does the cleaning up.
    });
    if (closing || live.size >= max) {
      socket.destroy();
      return;
    }
    const connection = new SocketConnection(
      socket,
      options.maxUnsentBytes ?? MAX_UNSENT_BYTES,
      log,
    );
    live.add(connection);
    socket.once('close', () => live.delete(connection));
    void admit(connection, socket).catch(() => connection.destroy('error'));
  };

  const admit = async (connection: SocketConnection, socket: Socket) => {
    const found = await verifyWithin(
      options.verifyPeer,
      socket,
      options.verifyPeerMs ?? VERIFY_PEER_MS,
    );
    if (connection.closed) return;
    const verdict = admitPeer(found, {
      uid: options.uid,
      packaged: options.packaged,
    });
    if (!verdict.admitted) {
      log(
        `A connection was turned away: ${verdict.why}${
          verdict.note ? ` (${verdict.note})` : ''
        }.`,
      );
      connection.destroy('server');
      try {
        options.onTurnedAway?.(verdict.why);
      } catch (error) {
        log(`Telling of a connection turned away failed: ${String(error)}`);
      }
      return;
    }
    if (closing) {
      connection.destroy('server');
      return;
    }
    connection.start(verdict.peer, options.onConnection, log);
  };

  let listener: Server;
  let identity: Identity | null;
  try {
    // Before the last look at the socket, so that look and the binding
    // stay as close together as they were.
    try {
      await options.beforeListening?.();
    } catch (error) {
      log(`Getting ready to listen failed: ${describe(error)}`);
    }
    if (await answers(file)) throw new ListenError('already-running');
    await clearStale(file);
    listener = await bind(file, onSocket);
    identity = await identityOf(file);
  } catch (error) {
    await releaseLock(lockFile, pid);
    throw error;
  }

  let checking: Promise<SocketCheck> | null = null;

  const keepLock = async (): Promise<boolean> => {
    try {
      await touchLock(lockFile);
      return true;
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
    }
    // Cleared with the rest of a temporary folder: take it again.
    return (await takeLock(lockFile, { pid, alive })).held;
  };

  const runCheck = async (): Promise<SocketCheck> => {
    if (closing) return 'closed';
    if (lost) return 'taken';
    try {
      const now = await identityOf(file);
      if (sameFile(now, identity)) {
        await keepLock();
        return 'ok';
      }
      if (now !== null && (await answers(file))) {
        // Another core listens where clients look. Its socket must not be
        // touched: closing this listener would remove whatever is at the
        // path, so it is left open, unreachable, until this process exits.
        lost = true;
        listener.unref();
        try {
          options.onLost();
        } catch (error) {
          log(`Letting go of the socket failed: ${describe(error)}`);
        }
        return 'taken';
      }
      await prepareRunFolder(dir, { uid: options.uid });
      if (!(await keepLock())) {
        log('The socket went, and another core holds the lock.');
        return 'failed';
      }
      // Closed first, since closing removes what is at the path, and the
      // path is about to hold the new socket.
      listener.close();
      await clearStale(file);
      listener = await bind(file, onSocket);
      identity = await identityOf(file);
      log('The socket went missing and was made again.');
      return 'rebound';
    } catch (error) {
      log(`The socket couldn't be checked: ${describe(error)}`);
      return 'failed';
    }
  };

  const check = (): Promise<SocketCheck> => {
    checking ??= runCheck().finally(() => {
      checking = null;
    });
    return checking;
  };

  const timer = setInterval(() => {
    void check().catch(() => {});
  }, options.watchEveryMs ?? WATCH_EVERY_MS);
  timer.unref();

  return {
    get connections() {
      return live.size;
    },
    check,
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(timer);
      await checking?.catch(() => {});
      for (const connection of live) connection.destroy('server');
      if (lost) return;
      const now = await identityOf(file).catch(() => null);
      if (sameFile(now, identity)) {
        await new Promise<void>((resolve) => {
          listener.close(() => resolve());
        });
      } else {
        // Something else is at the path now; closing would remove it.
        listener.unref();
      }
      await releaseLock(lockFile, pid);
    },
  };
}

const describe = (error: unknown) =>
  error instanceof Error ? error.message : 'unknown';

const verifyWithin = async (
  verify: VerifyPeer,
  socket: Socket,
  ms: number,
): Promise<unknown> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => verify(socket)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

class SocketConnection implements Connection {
  readonly #socket: Socket;
  readonly #maxUnsent: number;
  readonly #log: (line: string) => void;
  #peer: PeerInfo | null = null;
  #handler: ConnectionHandler | null = null;
  #reader: MessageReader | null = null;
  /** Where bytes go once the connection has left frames behind. */
  #bytes: ((chunk: Buffer) => void) | null = null;
  #closed = false;
  #why: CloseReason | null = null;
  #fault: WireFault | undefined;

  constructor(socket: Socket, maxUnsent: number, log: (line: string) => void) {
    this.#socket = socket;
    this.#maxUnsent = maxUnsent;
    this.#log = log;
    socket.once('close', (hadError) => {
      this.#closed = true;
      const why = this.#why ?? (hadError ? 'error' : 'peer');
      const handler = this.#handler;
      this.#handler = null;
      try {
        handler?.closed?.(why, this.#fault);
      } catch {
        // A failing close handler must not take the core with it.
      }
    });
  }

  get peer(): PeerInfo {
    if (!this.#peer) throw new Error('This connection was not let in.');
    return this.#peer;
  }

  get closed() {
    return this.#closed;
  }

  get unsent() {
    return this.#socket.writableLength;
  }

  /** Hands the admitted connection on, then starts reading it. */
  start(
    peer: PeerInfo,
    onConnection: (connection: Connection) => ConnectionHandler,
    log: (line: string) => void,
  ) {
    this.#peer = peer;
    try {
      this.#handler = onConnection(this);
    } catch (error) {
      log(`A connection couldn't be served: ${describe(error)}`);
      this.destroy('error');
      return;
    }
    if (this.#closed) return;
    const reader = new MessageReader('core');
    this.#reader = reader;
    this.#socket.on('data', (chunk: Buffer) => {
      if (this.#bytes) {
        try {
          this.#bytes(chunk);
        } catch (error) {
          log(`Bytes couldn't be handled: ${describe(error)}`);
          this.destroy('error');
        }
        return;
      }
      let incoming: Incoming[];
      try {
        incoming = reader.push(chunk);
      } catch (error) {
        if (error instanceof WireError) this.#fault = error.fault;
        this.destroy('frame');
        return;
      }
      for (const message of incoming) {
        // A message may close the connection; what came after it in the
        // same chunk is then dropped unread.
        if (this.#closed || !this.#handler) return;
        try {
          this.#handler.message(message);
        } catch (error) {
          log(`A message couldn't be handled: ${describe(error)}`);
          this.destroy('error');
          return;
        }
      }
    });
    this.#socket.resume();
  }

  send(message: Message): boolean {
    if (this.#closed || this.#bytes) return false;
    this.#socket.write(encodeMessage(message));
    return this.#within();
  }

  sendBinary(bytes: Uint8Array): boolean {
    if (this.#closed || this.#bytes) return false;
    this.#socket.write(encodeBinary(bytes));
    return this.#within();
  }

  /**
   * Whether the peer is still reading. One that has left too much unread is
   * cut off at once, dropping what waits: it isn't reading it anyway.
   */
  #within(): boolean {
    if (this.#socket.writableLength <= this.#maxUnsent) return true;
    this.#log('A connection left too much unread; it is closed.');
    this.destroy('server');
    return false;
  }

  switchToBytes(onData: (chunk: Buffer) => void): boolean {
    if (this.#closed || !this.#reader || this.#reader.partial) return false;
    this.#bytes = onData;
    return true;
  }

  write(text: string): boolean {
    if (this.#closed || !this.#bytes) return false;
    this.#socket.write(text);
    return this.#within();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#why ??= 'server';
    // Whatever else the peer sends is read and dropped, so its hanging up
    // is seen and the socket closes as soon as both ends are done.
    this.#socket.removeAllListeners('data');
    this.#socket.resume();
    this.#socket.end();
    // A peer that stops reading would keep the socket open for ever.
    setTimeout(() => this.#socket.destroy(), FLUSH_MS).unref();
  }

  destroy(why: CloseReason) {
    this.#why ??= why;
    this.#closed = true;
    this.#socket.destroy();
  }
}
