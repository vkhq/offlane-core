// SPDX-License-Identifier: GPL-3.0-or-later
// Look Up: what is typed after ping, dig or whois is read only as a host's
// name or an address, never as an option or anything a shell would read;
// it is passed as one argument of its own, last, to a program named by its
// full path; nothing is run as the person types; and the answer is the
// program's own text, shown as it is. No program is run: the runner is a
// fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type PhraseMatch,
  readPhrase,
} from '../../../shared/launcher/systemPhrases';
import {
  isIpv6,
  LOOK_UP_SHOWN,
  lookUpProgram,
  lookUpText,
  readHost,
} from '../../../shared/system/lookUp';
import { CARDS } from '../../../src/launcher/system/cards';
import { lookUpFeature } from '../../../src/launcher/system/lookUp';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { RunProgram } from '../../../src/system/processes';
import { Views } from '../../../src/launcher/views';

const read = (text: string): PhraseMatch => {
  const match = readPhrase(CARDS, text, 'en-GB');
  assert.ok(match, text);
  return match;
};

describe('the host', () => {
  test('a name with a dot, localhost, or an address', () => {
    const hosts: [string, string][] = [
      ['example.com', 'example.com'],
      ['Example.COM', 'example.com'],
      ['mail.example.co.uk.', 'mail.example.co.uk'],
      ['xn--bcher-kva.example', 'xn--bcher-kva.example'],
      ['my-site.dev', 'my-site.dev'],
      ['localhost', 'localhost'],
      ['192.168.1.1', '192.168.1.1'],
      ['8.8.8.8', '8.8.8.8'],
      ['::1', '::1'],
      ['2001:db8::8a2e:370:7334', '2001:db8::8a2e:370:7334'],
    ];
    for (const [text, host] of hosts) assert.equal(readHost(text), host, text);
  });

  test('never an option, a path, a shell’s words or a plain word', () => {
    for (const text of [
      '',
      '-c 1000 example.com',
      '-oProxyCommand=id',
      '--help',
      '-x',
      '-example.com',
      'example-.com',
      'example.com; rm -rf ~',
      'example.com && id',
      '$(id).example.com',
      '`id`.example.com',
      'example.com/path',
      'https://example.com',
      'user@example.com',
      'exa mple.com',
      'a..b',
      '.com',
      'recipes',
      'word',
      '256.1.1.1',
      '1.2.3',
      '1.2.3.4.5',
      ':::1',
      '1::2::3',
      'bücher.example',
      `${'a'.repeat(64)}.com`,
      `${'a.'.repeat(130)}com`,
    ]) {
      assert.equal(readHost(text), null, text);
    }
    assert.ok(isIpv6('fe80:0:0:0:0:0:0:1'));
    assert.ok(!isIpv6('fe80:0:0:0:0:0:0'));
  });

  test('read only after the words that ask for it', () => {
    assert.deepEqual(read('ping example.com').blanks, { host: 'example.com' });
    assert.deepEqual(read('whois Example.com').blanks, { host: 'example.com' });
    assert.equal(read('dig 1.1.1.1').card, 'look-up');
    for (const text of [
      'ping',
      'example.com',
      'look up recipes',
      'ping -c 5 example.com',
      'dig example.com +short',
      'whois example.com | grep x',
    ]) {
      assert.notEqual(readPhrase(CARDS, text)?.card, 'look-up', text);
    }
  });
});

describe('the programs', () => {
  test('by their full paths, the host one argument of its own, last', () => {
    assert.deepEqual(lookUpProgram('ping', 'example.com'), {
      file: '/sbin/ping',
      args: ['-c', '4', '-t', '10', 'example.com'],
    });
    assert.deepEqual(lookUpProgram('ping', '::1'), {
      file: '/sbin/ping6',
      args: ['-c', '4', '::1'],
    });
    assert.deepEqual(lookUpProgram('dig', 'example.com'), {
      file: '/usr/bin/dig',
      args: ['+time=3', '+tries=2', 'example.com'],
    });
    assert.deepEqual(lookUpProgram('dig', '8.8.8.8').args.slice(-2), [
      '-x',
      '8.8.8.8',
    ]);
    assert.deepEqual(lookUpProgram('whois', 'example.com'), {
      file: '/usr/bin/whois',
      args: ['example.com'],
    });
  });

  test('their text is shown as it is, without control characters, and not all of a long one', () => {
    assert.equal(
      lookUpText('PING example.com\r\n\u001b[31mred\u0007\ttab\n'),
      'PING example.com\nred\ttab',
    );
    const long = lookUpText('x'.repeat(LOOK_UP_SHOWN + 10));
    assert.equal(long.length, LOOK_UP_SHOWN + 2);
  });
});

function setup(answer: () => Promise<{ stdout: string; code: number }>) {
  const ran: [string, readonly string[]][] = [];
  const run: RunProgram = async (file, args, options) => {
    assert.ok(options.timeoutMs > 0 && options.maxBytes > 0);
    ran.push([file, args]);
    return answer();
  };
  const feature = lookUpFeature({ run, views: new Views(() => {}) });
  return { feature, ran };
}

describe('the rows', () => {
  test('all three, the one asked for first; nothing run to make them', () => {
    const { feature, ran } = setup(async () => ({ stdout: '', code: 0 }));
    const rows = feature.rows(read('whois example.com'));
    assert.deepEqual(
      rows.map(({ title, command }) => [title, command]),
      [
        ['Who Owns example.com', 'whois example.com'],
        ['Ping example.com', 'ping -c 4 -t 10 example.com'],
        ['Look Up example.com', 'dig +time=3 +tries=2 example.com'],
      ],
    );
    assert.equal(
      feature.rows(read('nslookup example.com'))[0].title,
      'Look Up example.com',
    );
    assert.deepEqual(ran, []);
  });

  test('a row runs its program, and shows its text as a page', async () => {
    const { feature, ran } = setup(async () => ({
      stdout: '4 packets transmitted, 4 packets received',
      code: 0,
    }));
    const match = read('ping example.com');
    const [row] = feature.rows(match);
    const shown = await feature.run({ action: 'run' } as PhraseRun, match, row);
    assert.deepEqual(ran, [
      ['/sbin/ping', ['-c', '4', '-t', '10', 'example.com']],
    ]);
    assert.ok(shown.kind === 'push' && shown.view.type === 'detail');
    assert.equal(shown.view.title, 'Ping example.com');
    assert.equal(shown.view.markdown, '');
    assert.equal(shown.view.text, '4 packets transmitted, 4 packets received');
  });

  test('one that doesn’t finish, or says nothing, is said plainly', async () => {
    const slow = setup(() =>
      Promise.reject(new Error('ping didn’t finish (too slow)')),
    );
    const match = read('ping example.com');
    const [row] = slow.feature.rows(match);
    const said = await slow.feature.run(
      { action: 'run' } as PhraseRun,
      match,
      row,
    );
    assert.ok(
      said.kind === 'done' && said.toast && !said.toast.includes('ping'),
    );
    const quiet = setup(async () => ({ stdout: '\n', code: 1 }));
    assert.deepEqual(
      await quiet.feature.run({ action: 'run' } as PhraseRun, match, row),
      { kind: 'done', hide: false, toast: 'There was no answer' },
    );
  });
});
