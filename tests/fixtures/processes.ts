// SPDX-License-Identifier: GPL-3.0-or-later
// What macOS's `ps` prints for a few processes, in the C locale: its table
// of numbers, owners, start times and programs, and its command lines. The
// people and paths are made up.

export const PS_TABLE = [
  '    1     0     0 Mon Dec  1 08:00:00 2026 ??       /sbin/launchd',
  '  401     1   501 Mon Dec  1 08:00:05 2026 ??       /System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter',
  '  482     1     0 Mon Dec  1 08:00:03 2026 ??       /usr/sbin/cupsd',
  '  612     1   501 Sat Dec 13 09:00:00 2026 ??       /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  '  615   612   501 Sat Dec 13 09:00:01 2026 ??       /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)',
  '  700     1   501 Sat Dec 13 08:00:00 2026 ??       /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
  '  701   700     0 Sat Dec 13 08:00:01 2026 ttys001  login',
  '  702   701   501 Sat Dec 13 08:00:01 2026 ttys001  -zsh',
  '  800   702   501 Sat Dec 13 11:35:00 2026 ttys001  node',
  '  801   800   501 Sat Dec 13 11:35:02 2026 ttys001  /Users/someone/.nvm/versions/node/v22.0.0/bin/node',
  '  900   702   501 Sat Dec 13 10:00:00 2026 ttys001  /opt/homebrew/opt/postgresql@16/bin/postgres',
  '  910   702   501 Sat Dec 13 10:05:00 2026 ttys001  /usr/bin/python3',
  ' 1010   702   501 Sat Dec 13 11:40:00 2026 ttys001  (ls)',
  '  950     1   501 Sat Dec 13 07:00:00 2026 ??       /Applications/Offlane.app/Contents/MacOS/Offlane',
  '',
].join('\n');

export const PS_ARGS = [
  '    1 /sbin/launchd',
  '  401 /System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter',
  '  482 (cupsd)',
  '  612 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  '  615 /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility --secret=abc',
  '  700 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
  '  701 login -pfl someone /bin/bash -c exec -la zsh /bin/zsh',
  '  702 -zsh',
  '  800 node /Users/someone/web/node_modules/.bin/next dev --port 3000',
  '  801 /Users/someone/.nvm/versions/node/v22.0.0/bin/node /Users/someone/web/node_modules/next/dist/server/lib/start-server.js',
  '  900 /opt/homebrew/opt/postgresql@16/bin/postgres -D /opt/homebrew/var/postgresql@16',
  '  910 /usr/bin/python3 -m http.server 8000 --token=hunter2',
  '  950 /Applications/Offlane.app/Contents/MacOS/Offlane',
  '',
].join('\n');
