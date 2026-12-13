// SPDX-License-Identifier: GPL-3.0-or-later
// Why Don't My Shortcuts Work: only the number of the process holding the
// keyboard is taken from what macOS says, the app above it is named, and it
// is quit only through the shared ender, for a press in the panel. Nothing
// is run: macOS's answer is a recorded one, and the ender is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import type { ProcessInfo } from '../../../shared/system/processes';
import {
  ACCESSIBILITY_SETTING,
  holderOf,
  readSecureInputPid,
} from '../../../shared/system/secureInput';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { secureInputFeature } from '../../../src/launcher/system/secureInput';
import type { EndNews } from '../../../src/system/endProcess';
import { Views } from '../../../src/launcher/views';

/** As macOS 27.2 printed it, with the names made up. */
const IOREG = (holder: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>IOConsoleLocked</key>
	<false/>
	<key>IOConsoleUsers</key>
	<array>
		<dict>
			<key>kCGSSessionAuditIDKey</key>
			<integer>100008</integer>
			<key>kCGSSessionGroupIDKey</key>
			<integer>20</integer>
			<key>kCGSSessionOnConsoleKey</key>
			<true/>
${holder}			<key>kCGSSessionUserNameKey</key>
			<string>sam</string>
			<key>kCGSessionLongUserNameKey</key>
			<string>Sam Example</string>
		</dict>
	</array>
</dict>
</plist>
`;
const HELD = IOREG(
  '\t\t\t<key>kCGSSessionSecureInputPID</key>\n\t\t\t<integer>812</integer>\n',
);

const proc = (over: Partial<ProcessInfo> & { pid: number }): ProcessInfo => ({
  ppid: 1,
  uid: 501,
  started: '2026-12-13T09:00:00',
  name: 'Code',
  app: 'Visual Studio Code',
  isApp: false,
  script: null,
  folder: null,
  system: false,
  own: false,
  ...over,
});

const APP = proc({ pid: 800, isApp: true, name: 'Electron' });
const HELPER = proc({ pid: 812, ppid: 800, name: 'Code Helper' });

describe('what macOS says', () => {
  test('only the number of the process holding the keyboard', () => {
    assert.equal(readSecureInputPid(HELD), 812);
    assert.equal(readSecureInputPid(IOREG('')), null);
    assert.equal(readSecureInputPid(''), null);
    assert.equal(
      readSecureInputPid(
        IOREG('<key>kCGSSessionSecureInputPID</key><integer>0</integer>\n'),
      ),
      null,
    );
  });

  test('the app above the process is named', () => {
    assert.equal(holderOf(812, [APP, HELPER]), APP);
    assert.equal(holderOf(800, [APP, HELPER]), APP);
    assert.equal(holderOf(9, [APP, HELPER]), null);
    // A process in no app, and a loop, give the process itself.
    const lone = proc({ pid: 5, ppid: 6, app: null, name: 'pinentry' });
    const loop = proc({ pid: 6, ppid: 5, app: null, name: 'gpg-agent' });
    assert.equal(holderOf(5, [lone, loop]), lone);
  });

  test('the phrases', () => {
    for (const text of [
      'shortcuts not working',
      'why don’t my shortcuts work?',
      'hotkeys dont work',
      'secure input',
    ]) {
      assert.equal(readPhrase(CARDS, text)?.card, 'secure-input', text);
    }
  });
});

describe('the list', () => {
  const setUp = (said: string) => {
    const patches: ViewPatch[] = [];
    const views = new Views((patch) => patches.push(patch));
    const list = new ReadList({ views, byHand: 'Only from the launcher' });
    const pressed: unknown[] = [];
    const opened: string[] = [];
    let listener: ((news: EndNews) => void) | null = null;
    const feature = secureInputFeature({
      read: async () => said,
      processes: async () => [APP, HELPER],
      appPath: (pid) => (pid === 800 ? '/Applications/Code.app' : null),
      showApp: async (path) => {
        opened.push(path);
        return { kind: 'done', hide: true };
      },
      ending: {
        hand: (one) => `ender-${one.pid}`,
        forceOffered: () => false,
        press: async (id, options) => {
          pressed.push([id, options]);
          return {
            answer: { kind: 'ending', name: 'Visual Studio Code' },
            said: { kind: 'done', hide: false, toast: 'Quitting' },
          };
        },
        listen: (heard) => {
          listener = heard;
          return () => {};
        },
      },
      openSetting: async (url) => {
        opened.push(url);
        return { kind: 'done', hide: true };
      },
      list,
    });
    const show = async () => {
      const match = readPhrase(CARDS, 'secure input');
      assert.ok(match);
      const [row] = feature.rows(match);
      await feature.run({ action: 'run' } as PhraseRun, match, row);
      await list.settled();
      const patch = patches.at(-1);
      assert.ok(patch?.op === 'set-items');
      return patch.payload.flatMap(({ items }) => items);
    };
    return { list, show, pressed, opened, news: () => listener };
  };

  test('names the app, and quits it only for a press in the panel', async () => {
    const { list, show, pressed, opened, news } = setUp(HELD);
    const [held] = await show();
    assert.equal(held.title, 'Visual Studio Code Is Holding the Keyboard');
    assert.deepEqual(held.actions, ['switch-to-app', 'end-process']);
    const run = (action: ProcessRun['action'], from: 'panel' | 'ai') =>
      list.run({ itemId: held.id, action } as ProcessRun, from);
    const refused = await run('end-process', 'ai');
    assert.ok(refused.kind === 'done' && refused.toast?.includes('launcher'));
    assert.deepEqual(pressed, []);
    await run('end-process', 'panel');
    assert.deepEqual(pressed, [['ender-800', { from: 'panel', force: false }]]);
    await run('switch-to-app', 'panel');
    assert.deepEqual(opened, ['/Applications/Code.app']);
    assert.ok(news(), 'it listens for how the ending went');
  });

  test('when nothing holds it, says so and offers the settings', async () => {
    const { list, show, opened } = setUp(IOREG(''));
    const rows = await show();
    assert.deepEqual(
      rows.map(({ title }) => title),
      [
        'Nothing Is Holding the Keyboard',
        'Keyboard Shortcuts',
        'Accessibility',
      ],
    );
    assert.deepEqual(rows[0].actions, []);
    await list.run(
      { itemId: rows[2].id, action: 'open' } as ProcessRun,
      'panel',
    );
    assert.deepEqual(opened, [ACCESSIBILITY_SETTING]);
  });
});
