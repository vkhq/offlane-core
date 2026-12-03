// SPDX-License-Identifier: GPL-3.0-or-later
// The built core's one entry, dist/core.js: what a program that runs the
// core needs to put it together and reach its methods. Today that is the
// app's main, which loads this file into its own process with its own
// Electron; later the core's own process does the same. Everything here is
// the same whoever runs it: the core's tools, workers, fonts and native
// parts are found beside this file, never in the program that loads it.

import { version } from '../package.json';

/** The version of the core in this build, as its package names it. */
export const coreVersion: string = version;

export {
  composeCore,
  CORE_TOPICS,
  downloadStatus,
  SHUTDOWN_MS,
  type ComposeOptions,
  type Core,
  type CoreLauncher,
  type CoreLocal,
  type CoreWork,
  type ToolModules,
} from './compose';
export { bundledTools } from './tools/registry';
export { APP_ITSELF } from './tools/queue';
export { addCoreMethods } from './methods/core';
export { currentTarget } from './toolkits/catalog';
export { electronForCore } from './electron';
export type {
  CoreApp,
  CoreElectron,
  CoreFork,
  CoreKeychain,
  CoreShell,
} from './electron/types';
export { Registry, type RegistryOptions } from './api/registry';
export type { AuditEntry, CallContext, Method } from './api/method';
export { EventHub, type CoreEvent, type CoreListener } from './api/events';
export type {
  Choice,
  LauncherFace,
  LauncherImages,
  LauncherNotifier,
  LauncherPasteboard,
  LauncherService,
} from './launcher';
export type { CarryOut } from './launcher/effects';
