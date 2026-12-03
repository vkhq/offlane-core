// SPDX-License-Identifier: GPL-3.0-or-later
// The app, as the core's work sees it (see types.ts).
import { app } from 'electron';

import type { CoreApp } from './types';

export function coreApp(): CoreApp {
  return {
    version: () => app.getVersion(),
    home: app.getPath('home'),
    downloads: app.getPath('downloads'),
    logs: app.getPath('logs'),
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    locale: () => app.getSystemLocale(),
    preferredLanguages: () => app.getPreferredSystemLanguages(),
    systemVersion: () => process.getSystemVersion(),
    appForLink: async (url) => {
      const info = await app.getApplicationInfoForProtocol(url);
      return {
        name: info.name.replace(/\.app$/, ''),
        path: info.path,
        icon: () => info.icon.resize({ width: 36, height: 36 }).toDataURL(),
      };
    },
    quit: () => app.quit(),
  };
}
