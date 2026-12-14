// SPDX-License-Identifier: GPL-3.0-or-later
// The cases for the rules in electron.yml, for `semgrep --test`: a line under
// `ruleid:` must be found by that rule, a line under `ok:` must not. This
// file is never built or run; it only has to parse. Some cases are what the
// linter warns of too, which is the point of them.
/* oxlint-disable no-eval */
import { BrowserWindow, ipcMain, shell } from 'electron';
import * as electron from 'electron';
import { exec, execFile, execSync, spawn } from 'node:child_process';
import * as childProcess from 'child_process';
import { exec as run, spawn as start } from 'child_process';

declare const folder: string;
declare const name: string;
declare const names: string[];
declare const page: Electron.WebContents;

const LIST = 'ls -1';
const SCRIPT = 'document.title';

// webPreferences

new BrowserWindow({
  // ruleid: electron-node-integration
  webPreferences: { nodeIntegration: true, preload: 'preload.js' },
});
// ruleid: electron-node-integration
const inWorker = { nodeIntegrationInWorker: true };
// ok: electron-node-integration
const withoutNode = { nodeIntegration: false, sandbox: true };

// ruleid: electron-context-isolation-off
const shared = { contextIsolation: false };
// ok: electron-context-isolation-off
const isolated = { contextIsolation: true };

// ruleid: electron-sandbox-off
const unboxed = { sandbox: false };
// ok: electron-sandbox-off
const boxed = { sandbox: true };

// ruleid: electron-web-security-off
const open = { webSecurity: false };
// ok: electron-web-security-off
const guarded = { webSecurity: true };

// Text run as code

// ruleid: dynamic-code
eval(name);
// ruleid: dynamic-code
const made = new Function('a', name);
// ok: dynamic-code
const parsed = JSON.parse(name);

// Code sent into a page

// ruleid: execute-javascript-not-constant
void page.executeJavaScript(`document.title = ${JSON.stringify(name)}`);
// ruleid: execute-javascript-not-constant
void page.executeJavaScript(name);
// ok: execute-javascript-not-constant
void page.executeJavaScript('document.title');
// ok: execute-javascript-not-constant
void page.executeJavaScript(SCRIPT);

// Commands through the shell

// ruleid: shell-command-not-constant
exec(`ls ${folder}`);
// ruleid: shell-command-not-constant
execSync('ls ' + folder);
// ruleid: shell-command-not-constant
childProcess.execSync(name);
// ok: shell-command-not-constant
exec('ls -1');
// ok: shell-command-not-constant
execSync(LIST);
// ok: shell-command-not-constant
const found = /^ls (.*)$/.exec(name);
// ruleid: shell-command-not-constant
spawn(name, { shell: true });
// ruleid: shell-command-not-constant
spawn('ls', ['-1', folder], { shell: true });
// ruleid: shell-command-not-constant
execFile('ls', [`${folder}`], { shell: true });
// ruleid: shell-command-not-constant
childProcess.spawnSync('ls', names, { shell: true });
// ok: shell-command-not-constant
spawn('ls', ['-1', LIST], { shell: true });
// ok: shell-command-not-constant
spawn('ls', ['-1', folder]);
// ok: shell-command-not-constant
execFile('ls', [folder], { shell: false });
// ruleid: shell-command-not-constant
run(`ls ${folder}`);
// ruleid: shell-command-not-constant
start('ls', [folder], { shell: true });
// ok: shell-command-not-constant
run(LIST);
// ok: shell-command-not-constant
start('ls', [folder]);

// A page asking the Mac to open something

declare function log(text: string): void;
declare function isReady(value: unknown): boolean;
declare function withTimeout<T>(work: Promise<T>, ms: number): Promise<T>;
declare function openableLink(value: unknown): value is string;
declare function isSettingsAction(value: unknown): value is 'privacy';
declare function privacyPaneParam(value: unknown): string;
declare function openNeedSettings(
  open: (address: string) => Promise<void>,
  need: unknown,
): Promise<void>;
declare function openExternal(address: string): Promise<void>;
declare const deps: { openExternal(address: string): Promise<void> };
declare const screen: {
  handle(channel: string, fn: (...args: string[]) => unknown): void;
};
declare function fromOrigin(
  origin: string,
  ipc: typeof ipcMain,
): { handle(channel: string, fn: (...args: string[]) => unknown): void };
declare function handle(
  channel: string,
  fn: (...args: string[]) => unknown,
): void;
declare function handleFrom(
  channel: string,
  fn: (sender: Electron.WebContents, ...args: string[]) => unknown,
): void;
const SETTINGS_URLS = { privacy: 'x-apple.systempreferences:' };

// Found: the address goes to shell.openExternal unchecked.
ipcMain.handle('open-link', async (_event, url: string) => {
  // ruleid: open-external-from-ipc
  await shell.openExternal(url);
});
ipcMain.on('open-link', (_event, kind: string, address: string) => {
  // ruleid: open-external-from-ipc
  void electron.shell.openExternal(`https://${address}`);
});
ipcMain.handle('open-link', (_event, url: string) =>
  // ruleid: open-external-from-ipc
  shell.openExternal(url),
);
ipcMain.handle('open-link', function (_event, url: string) {
  // ruleid: open-external-from-ipc
  return shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, { url }: { url: string }) =>
  // ruleid: open-external-from-ipc
  shell.openExternal(url),
);
ipcMain.handle('open-link', (_event, { url }) =>
  // ruleid: open-external-from-ipc
  shell.openExternal(url),
);
ipcMain.handle('open-link', (_event, url: string) => {
  const address = url;
  // ruleid: open-external-from-ipc
  return shell.openExternal(address);
});
ipcMain.handle('open-link', (_event, url: string) => {
  if (url.length) log('opening');
  // ruleid: open-external-from-ipc
  return shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, url: string) => {
  if (url) {
    log('opening');
  }
  // ruleid: open-external-from-ipc
  return shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, url: string) => {
  if (!url) return;
  // ruleid: open-external-from-ipc
  return shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, url: string) => {
  if (openableLink(url)) log('opening');
  // ruleid: open-external-from-ipc
  return shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, url: string) => {
  if (openableLink(url)) log('opening');
  // ruleid: open-external-from-ipc
  else void shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, url: string) =>
  // ruleid: open-external-from-ipc
  shell.openExternal(String(url)),
);
ipcMain.handle('open-link', (_event, url: string) => {
  // ruleid: open-external-from-ipc
  if (isReady(folder)) return shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, url: string) => {
  // ruleid: open-external-from-ipc
  if (names.includes(name)) void shell.openExternal(url);
});
ipcMain.handle(
  'open-link',
  // ruleid: open-external-from-ipc
  (_event, url: string) => isReady(folder) && shell.openExternal(url),
);
ipcMain.handle('open-link', (_event, url: string) =>
  // ruleid: open-external-from-ipc
  Boolean(url) ? shell.openExternal(url) : null,
);
ipcMain.handle('open-link', (_event, url: string) => {
  if (!Boolean(url)) return;
  // ruleid: open-external-from-ipc
  return shell.openExternal(url);
});
ipcMain.handle('open-link', (_event, url: string) =>
  // ruleid: open-external-from-ipc
  withTimeout(shell.openExternal(url), 5000),
);
function openLink(_event: unknown, url: string) {
  // ruleid: open-external-from-ipc
  return shell.openExternal(url);
}
ipcMain.handle('open-link', openLink);
// ruleid: open-external-from-ipc
handle('open-link', (url) => shell.openExternal(url));
// ruleid: open-external-from-ipc
handleFrom('open-link', (_sender, url) => shell.openExternal(url));
// ruleid: open-external-from-ipc
screen.handle('open-link', (url) => shell.openExternal(url));
fromOrigin('app://offlane', ipcMain).handle('open-link', (url) =>
  // ruleid: open-external-from-ipc
  shell.openExternal(url),
);

// Not found: a check decides whether the call happens.
ipcMain.handle('open-link', async (_event, url: string) => {
  if (!url.startsWith('https://')) return;
  // ok: open-external-from-ipc
  await shell.openExternal(url);
});
ipcMain.handle('open-link', async (_event, url: string) => {
  if (new URL(url).protocol !== 'https:') return;
  // ok: open-external-from-ipc
  await shell.openExternal(url);
});
ipcMain.handle('open-link', async (_event, url: string) => {
  if (url.startsWith('https://')) {
    // ok: open-external-from-ipc
    await shell.openExternal(url);
  }
});
ipcMain.on(
  'open-link',
  (_event, url: string) =>
    // ok: open-external-from-ipc
    url.startsWith('https://') && shell.openExternal(url),
);
ipcMain.handle('open-link', (_event, url: string) =>
  // ok: open-external-from-ipc
  openableLink(url) ? shell.openExternal(url) : false,
);
ipcMain.handle('open-link', (_event, { url }: { url: string }) => {
  const address = url;
  if (!openableLink(address)) throw new Error('That link can’t be opened.');
  // ok: open-external-from-ipc
  return shell.openExternal(address);
});
ipcMain.handle('open-settings', async (_event) => {
  // ok: open-external-from-ipc
  await shell.openExternal('x-apple.systempreferences:');
});
ipcMain.handle('open-settings', (_event, pane: string) =>
  // ok: open-external-from-ipc
  shell.openExternal(privacyPaneParam(pane)),
);
function notRegistered(_event: unknown, url: string) {
  // ok: open-external-from-ipc
  return shell.openExternal(url);
}
handleFrom('open-link', (_sender, url) => {
  if (!url.startsWith('https://')) throw new Error('Not a web address');
  // ok: open-external-from-ipc
  return shell.openExternal(url);
});

// The app's own openExternal: a warning when unchecked.
// ruleid: open-external-from-ipc-app
handle('open-link', (url) => deps.openExternal(url));
// ruleid: open-external-from-ipc-app
handleFrom('open-link', (_sender, url) => openExternal(url));
// ruleid: open-external-from-ipc-app
screen.handle('open-link', (url) => deps.openExternal(url));
ipcMain.handle('open-link', (_event, url: string) =>
  // ruleid: open-external-from-ipc-app
  deps.openExternal(url),
);
handleFrom('open-link', (_sender, { url }: { url: string }) =>
  // ruleid: open-external-from-ipc-app
  deps.openExternal(url),
);

// The app's present ways of checking, none of which is found.
screen.handle('open-link', (href: unknown) => {
  if (!openableLink(href)) throw new Error('That link can’t be opened.');
  // ok: open-external-from-ipc-app
  return deps.openExternal(href);
});
fromOrigin('app://offlane', ipcMain).handle('open-settings', (action) => {
  if (!isSettingsAction(action)) throw new Error('Unknown settings.');
  // ok: open-external-from-ipc-app
  return deps.openExternal(SETTINGS_URLS[action]);
});
// ok: open-external-from-ipc-app
handle('open-settings', (pane) => deps.openExternal(privacyPaneParam(pane)));
// ok: open-external-from-ipc-app
handle('open-settings', (need) => openNeedSettings(deps.openExternal, need));
handleFrom('open-link', async (_sender, id) => {
  const address = await lookUp(id);
  if (address === null) throw new Error('That link can’t be opened.');
  // ok: open-external-from-ipc-app
  await openExternal(address);
});
// ok: open-external-from-ipc-app
handleFrom('open-link', (sender) => openExternal(sender.getURL()));
declare function lookUp(id: string): Promise<string | null>;

export {
  boxed,
  found,
  guarded,
  inWorker,
  isolated,
  made,
  notRegistered,
  open,
  parsed,
  shared,
  unboxed,
  withoutNode,
};
