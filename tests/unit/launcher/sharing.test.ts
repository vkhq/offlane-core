// SPDX-License-Identifier: GPL-3.0-or-later
// What I'm Sharing: the folders `sharing -l` lists are called shared only
// while something listens on port 445, those connected are counted by
// address, and nothing is changed. Nothing is run: the texts are recorded
// ones, with made-up names and addresses.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import {
  connectedTo,
  fileSharingOn,
  readSharePoints,
  SHARING_SETTING,
  shareText,
  sharingHeadline,
} from '../../../shared/system/sharing';
import { CARDS } from '../../../src/launcher/system/cards';
import { sharingSections } from '../../../src/launcher/system/sharing';

const LISTED = `List of Share Points
name:\t\tPublic
path:\t\t/Users/sam/Public
afp:\t{
\tname:\tSam's Public Folder
\tshared:\t1
\tguest access:\t1
\tinherit perms:\t0
}
smb:\t{
\tname:\tSam's Public Folder
\tshared:\t1
\tguest access:\t1
\tread-only:\t1
}

name:\t\tProjects
path:\t\t/Users/sam/Projects
smb:\t{
\tname:\tProjects
\tshared:\t1
\tguest access:\t0
\tread-only:\t0
}

name:\t\tOld
path:\t\t/Volumes/Old
`;

const NETSTAT_ON = `Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)
tcp4       0      0  192.168.1.21.445       192.168.1.30.51234     ESTABLISHED
tcp4       0      0  192.168.1.21.445       192.168.1.30.51240     ESTABLISHED
tcp6       0      0  fe80::1%en0.445        fe80::5%en0.50001      ESTABLISHED
tcp4       0      0  192.168.1.21.51000     192.168.1.30.445       ESTABLISHED
tcp4       0      0  *.445                  *.*                    LISTEN
tcp6       0      0  *.445                  *.*                    LISTEN
tcp4       0      0  127.0.0.1.3000         *.*                    LISTEN
`;

const NETSTAT_OFF = `Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)
tcp4       0      0  127.0.0.1.3000         *.*                    LISTEN
`;

describe('what is shared', () => {
  test('each folder, and how its SMB block says it is shared', () => {
    assert.deepEqual(readSharePoints(LISTED), [
      {
        name: 'Public',
        path: '/Users/sam/Public',
        shared: true,
        guest: true,
        readOnly: true,
      },
      {
        name: 'Projects',
        path: '/Users/sam/Projects',
        shared: true,
        guest: false,
        readOnly: false,
      },
      {
        name: 'Old',
        path: '/Volumes/Old',
        shared: false,
        guest: false,
        readOnly: false,
      },
    ]);
    assert.deepEqual(readSharePoints(''), []);
  });

  test('on only while port 445 listens, and those connected by address', () => {
    assert.equal(fileSharingOn(NETSTAT_ON), true);
    assert.equal(fileSharingOn(NETSTAT_OFF), false);
    // A connection this Mac made to another's port 445 isn't one to it.
    assert.deepEqual(connectedTo(NETSTAT_ON), ['192.168.1.30', 'fe80::5%en0']);
    assert.deepEqual(connectedTo(NETSTAT_OFF), []);
  });

  test('said plainly, guest access in words', () => {
    const [publicFolder, projects, old] = readSharePoints(LISTED);
    assert.equal(
      shareText(publicFolder, true),
      'Others can open it, without a password',
    );
    assert.equal(
      shareText(projects, true),
      'Others can change it, with a password',
    );
    assert.equal(shareText(old, true), 'Listed, but not shared');
    assert.equal(
      shareText(projects, false),
      'Would be shared, if File Sharing were on',
    );
    assert.deepEqual(sharingHeadline(true, 2, 1), {
      title: 'File Sharing Is On',
      subtitle: '2 folders are shared. 1 computer is connected',
    });
  });
});

describe('the list', () => {
  const opened: string[] = [];
  const deps = {
    openFolder: async (path: string) => {
      opened.push(path);
      return { kind: 'done', hide: true } as const;
    },
    openSetting: async (url: string) => {
      opened.push(url);
      return { kind: 'done', hide: true } as const;
    },
    home: '/Users/sam',
  };

  test('while File Sharing is off, says so first and calls nothing shared', () => {
    const [head, folders] = sharingSections(
      { folders: readSharePoints(LISTED), on: false, connected: 0 },
      deps,
    );
    assert.equal(head.rows[0].title, 'File Sharing Is Off');
    assert.equal(folders.title, 'Listed for Sharing');
    for (const row of folders.rows) {
      assert.doesNotMatch(row.subtitle ?? '', /can (open|change)/);
    }
  });

  test('rows open the folder or the setting, and change nothing', async () => {
    const [head, folders] = sharingSections(
      { folders: readSharePoints(LISTED), on: true, connected: 2 },
      deps,
    );
    assert.equal(
      head.rows[0].subtitle,
      '2 folders are shared. 2 computers are connected',
    );
    assert.equal(
      folders.rows[0].subtitle,
      '~/Public · Others can open it, without a password',
    );
    const offers = folders.rows[1].offers;
    assert.ok(offers.every((offer) => offer.asks === undefined));
    await offers[0].run('panel');
    await offers[1].run('panel');
    await head.rows[0].offers[0].run('panel');
    assert.deepEqual(opened, [
      '/Users/sam/Projects',
      SHARING_SETTING,
      SHARING_SETTING,
    ]);
  });

  test('the phrases', () => {
    for (const text of [
      'what am i sharing',
      'File Sharing',
      'shared folders',
      'who’s connected',
    ]) {
      assert.equal(readPhrase(CARDS, text)?.card, 'sharing', text);
    }
  });
});
