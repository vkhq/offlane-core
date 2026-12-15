// SPDX-License-Identifier: GPL-3.0-or-later
// The hidden windows pages are printed to PDF in (see ../pdf/print.ts,
// which decides what a page may do; this only asks it).
//
// A page is a document's, so anyone's. Its window runs no script, has no
// preload and no Node, and is sandboxed and isolated. It has a session of
// its own, in memory only, cleared after each print, with no cache, so
// nothing a page leaves is kept or seen by the next. Every request it
// makes is put to the guard and cancelled unless allowed, by two walls of
// their own: the session's request filter, and handlers that answer its
// file and web addresses in its place. What Chromium would connect to
// without asking either (a hint to connect early to a site) meets a proxy
// that is nowhere, so it reaches no one. Going elsewhere, opening windows,
// downloading and asking for permissions are refused.
import {
  app,
  BrowserWindow,
  net,
  session as sessions,
  type Session,
} from 'electron';

import type {
  Paper,
  PrintGuard,
  PrintWindow,
  PrintWindows,
} from '../pdf/print';

/** The print windows' session: without `persist:`, kept in memory only. */
const PARTITION = 'offlane-print';

/** A proxy at a port nothing serves, with no exception for this Mac's own
 *  addresses, so a connection Chromium makes for a page goes nowhere. */
const NO_PROXY = 'socks5://127.0.0.1:9';

/** A browser's own margins when printing: a centimetre, in inches. */
const MARGIN = 1 / 2.54;

/** What every address the guard refuses is answered with. */
const refused = () => new Response(null, { status: 403 });

/** The window printing now and its page's guard: one at a time, as the
 *  printer prints. Requests from any other are refused. */
let current: { guard: PrintGuard; contents: number } | null = null;

/** The guard's answer for `url`, asked from page `contents` (unknown for
 *  the protocol handlers, which aren't told). */
function allowsLoad(url: string, contents?: number): boolean {
  if (!current) return false;
  if (contents !== undefined && contents !== current.contents) return false;
  return current.guard.allows({ kind: 'load', url });
}

let made: Promise<Session> | null = null;
/** The schemes the print session answers itself. */
const handled = new Set<string>();
/** The last print's session being cleared, which the next waits for. */
let clearing: Promise<unknown> = Promise.resolve();

/** The print windows' session, set up the first time it is needed. */
function printSession(): Promise<Session> {
  made ??= setUp().catch((error: unknown) => {
    made = null;
    throw error;
  });
  return made;
}

/** Whether the core has said it stays when its windows close. */
let staying = false;

async function setUp(): Promise<Session> {
  // Electron quits when its last window closes unless something listens
  // for that. A print's window is the core's only one, so without this the
  // core, and every job it runs, would end with the first print.
  if (!staying) {
    app.on('window-all-closed', () => {});
    staying = true;
  }
  const ses = sessions.fromPartition(PARTITION, { cache: false });
  ses.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !allowsLoad(details.url, details.webContentsId) }),
  );
  // A file the guard allows is read as Chromium would read it; anything
  // else is refused, whatever the request filter did. Each is handled once,
  // should setting up be tried again after failing part of the way.
  const handle = (
    scheme: string,
    answer: (request: Request) => Response | Promise<Response>,
  ) => {
    if (handled.has(scheme)) return;
    ses.protocol.handle(scheme, answer);
    handled.add(scheme);
  };
  handle('file', (request) =>
    allowsLoad(request.url)
      ? net.fetch(request.url, { bypassCustomProtocolHandlers: true })
      : refused(),
  );
  for (const scheme of ['http', 'https', 'ws', 'wss']) handle(scheme, refused);
  ses.setPermissionRequestHandler((_contents, permission, callback) => {
    current?.guard.allows({ kind: 'permission', name: permission });
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event, item) => {
    current?.guard.allows({ kind: 'download', url: item.getURL() });
    event.preventDefault();
  });
  ses.setSpellCheckerEnabled(false);
  await ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: NO_PROXY,
    // Chromium connects to this Mac's own addresses directly unless told
    // otherwise.
    proxyBypassRules: '<-loopback>',
  });
  return ses;
}

/** Opens a hidden window for one page, which `guard` holds to. */
export const printWindows: PrintWindows = (guard) => {
  let window: BrowserWindow | null = null;
  let closed = false;
  /** Rejects whatever is waiting on the page when its renderer dies. */
  let gone: ((error: Error) => void) | null = null;

  const open = async (): Promise<BrowserWindow> => {
    const ses = await printSession();
    await clearing;
    if (closed) throw new Error('Closed');
    const made = new BrowserWindow({
      show: false,
      width: 816,
      height: 1056,
      skipTaskbar: true,
      webPreferences: {
        session: ses,
        javascript: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        plugins: false,
        webgl: false,
        enableWebSQL: false,
        spellcheck: false,
        navigateOnDragDrop: false,
        disableDialogs: true,
        autoplayPolicy: 'document-user-activation-required',
      },
    });
    const contents = made.webContents;
    current = { guard, contents: contents.id };
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(({ url }) => {
      guard.allows({ kind: 'window', url });
      return { action: 'deny' };
    });
    // Loading the page itself is the core's, and none of these; anything
    // after is the page's own doing.
    const stay = (event: { preventDefault(): void; url: string }) => {
      if (!guard.allows({ kind: 'navigate', url: event.url })) {
        event.preventDefault();
      }
    };
    contents.on('will-navigate', stay);
    contents.on('will-frame-navigate', stay);
    contents.on('will-redirect', stay);
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.on('render-process-gone', () =>
      gone?.(new Error('The page ended')),
    );
    window = made;
    return made;
  };

  /** `work` on the page, given up if its renderer dies meanwhile. */
  const onPage = <T>(work: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      gone = reject;
      work.then(resolve, reject);
    });

  const printWindow: PrintWindow = {
    load: async (file) => {
      const made = await open();
      await onPage(made.loadFile(file));
    },
    print: async (paper: Paper) => {
      if (!window || closed) throw new Error('Closed');
      return onPage(
        window.webContents.printToPDF({
          pageSize: paper,
          printBackground: true,
          margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
          preferCSSPageSize: false,
          displayHeaderFooter: false,
        }),
      );
    },
    close: () => {
      if (closed) return;
      closed = true;
      if (window && current?.contents === window.webContents.id) {
        current = null;
      }
      if (window && !window.isDestroyed()) window.destroy();
      window = null;
      // Nothing the page stored or was sent is kept for the next.
      clearing = printSession()
        .then((ses) => Promise.all([ses.clearData(), ses.clearCache()]))
        .catch((error: unknown) =>
          console.warn('[print] session not cleared:', error),
        );
    },
  };
  return printWindow;
};
