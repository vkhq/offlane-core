// SPDX-License-Identifier: GPL-3.0-or-later
// Servers I Know and Copy My SSH Key: only Host lines' names are read from
// the settings, a host opens only by a name they hold, and only a ".pub"
// file whose text reads as a public key is ever copied: never a private
// key, whatever its name, and never through a link. The folder is a
// temporary one made here.
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  hostText,
  readPublicKey,
  readServer,
  readSshHosts,
  sshUrl,
} from '../../../shared/system/ssh';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { ReadList } from '../../../src/launcher/system/readList';
import { serversFeature } from '../../../src/launcher/system/servers';
import { sshKeyFeature } from '../../../src/launcher/system/sshKey';
import { Views } from '../../../src/launcher/views';
import { readPublicKeys, readSshConfig } from '../../../src/system/ssh';

const ED25519 =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHq3Zz4lXjYb7S1b5y0bX9Kp0p8gq3jYwzv1c6t0yP2m someone@laptop';
const RSA = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7 work';
// A private key's shape, made up and put together here, so nothing that
// looks like a real one is written in this file.
const PRIVATE = [
  ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' '),
  'not-a-key',
  ['-----END', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' '),
  '',
].join('\n');

const CONFIG = `# My servers
Host staging stage
  HostName 10.0.0.5
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519

Host *.internal !bad
  User nobody

Host=prod
    HostName "prod.example.com"   # the live one
Host -oProxyCommand=id
Match host x
  User ignored
Include ~/.ssh/more
`;

describe('the settings', () => {
  test('only Host lines’ names, with what each names', () => {
    const hosts = readSshHosts(CONFIG);
    assert.deepEqual(hosts, [
      { name: 'staging', address: '10.0.0.5', user: 'deploy', port: '2222' },
      { name: 'stage', address: '10.0.0.5', user: 'deploy', port: '2222' },
      { name: 'prod', address: 'prod.example.com' },
    ]);
    assert.equal(hostText(hosts[0]), 'deploy@10.0.0.5:2222');
    assert.equal(hostText({ name: 'x' }), 'x');
  });

  test('a name opens by itself, never as an option', () => {
    assert.equal(sshUrl('staging'), 'ssh://staging');
    for (const name of [
      '-oProxyCommand=id',
      'a b',
      'a;b',
      'user@host',
      '',
      'key',
    ]) {
      assert.equal(readServer(name), null, name);
      assert.equal(sshUrl(name), null, name);
    }
  });
});

describe('a public key', () => {
  test('only one line of a known kind', () => {
    assert.deepEqual(readPublicKey(`${ED25519}\n`), {
      kind: 'ssh-ed25519',
      key: ED25519,
    });
    assert.equal(readPublicKey(PRIVATE), null);
    assert.equal(readPublicKey(`${ED25519}\n${RSA}\n`), null);
    assert.equal(readPublicKey('hello world'), null);
    assert.equal(readPublicKey('ssh-ed25519 notbase64!'), null);
    assert.equal(readPublicKey('PRIVATE AAAAC3Nz'), null);
  });
});

describe('the folder', () => {
  let folder = '';
  before(async () => {
    folder = realpathSync(await mkdtemp(path.join(tmpdir(), 'ssh-')));
    await writeFile(path.join(folder, 'id_ed25519.pub'), `${ED25519}\n`);
    await writeFile(path.join(folder, 'id_rsa.pub'), `${RSA}\n`);
    await writeFile(path.join(folder, 'id_ed25519'), PRIVATE);
    // A private key with a public key's name.
    await writeFile(path.join(folder, 'mistake.pub'), PRIVATE);
    // A link to the private key, with a public key's name.
    await symlink(
      path.join(folder, 'id_ed25519'),
      path.join(folder, 'linked.pub'),
    );
    await writeFile(path.join(folder, 'config'), CONFIG);
  });
  after(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  test('only public keys, newest kind first', async () => {
    assert.deepEqual(await readPublicKeys(folder), [
      { file: 'id_ed25519.pub', kind: 'ssh-ed25519', key: ED25519 },
      { file: 'id_rsa.pub', kind: 'ssh-rsa', key: RSA },
    ]);
    assert.deepEqual(await readPublicKeys(path.join(folder, 'none')), []);
  });

  test('the settings file, or nothing', async () => {
    assert.equal(await readSshConfig(folder), CONFIG);
    assert.equal(await readSshConfig(path.join(folder, 'none')), '');
  });
});

describe('the rows', () => {
  const done = { kind: 'done', hide: true } as const;

  test('ssh and a name opens it only if the settings name it', async () => {
    const opened: string[] = [];
    let read = 0;
    const list = new ReadList({ views: new Views(() => {}), byHand: 'No' });
    const feature = serversFeature({
      hosts: async () => {
        read += 1;
        return readSshHosts(CONFIG);
      },
      open: async (url) => {
        opened.push(url);
        return done;
      },
      copy: () => done,
      list,
    });
    const known = readPhrase(CARDS, 'ssh staging');
    assert.equal(known?.card, 'servers');
    assert.equal(readPhrase(CARDS, 'ssh key')?.card, 'ssh-key');
    const [row] = feature.rows(known);
    assert.equal(row.title, 'Open staging in Terminal');
    assert.equal(read, 0);
    await feature.run({ action: 'open' } as PhraseRun, known, row);
    assert.deepEqual(opened, ['ssh://staging']);
    const unknown = readPhrase(CARDS, 'ssh elsewhere');
    assert.ok(unknown);
    const pushed = await feature.run(
      { action: 'open' } as PhraseRun,
      unknown,
      feature.rows(unknown)[0],
    );
    assert.equal(pushed.kind, 'push');
    assert.deepEqual(opened, ['ssh://staging']);
  });

  test('one key is copied; several are listed', async () => {
    const copied: string[] = [];
    const patches: ViewPatch[] = [];
    const list = new ReadList({
      views: new Views((patch) => patches.push(patch)),
      byHand: 'No',
    });
    let keys = [{ file: 'id_ed25519.pub', kind: 'ssh-ed25519', key: ED25519 }];
    const feature = sshKeyFeature({
      keys: async () => keys,
      copy: (text) => {
        copied.push(text);
        return done;
      },
      list,
    });
    const match = readPhrase(CARDS, 'copy my ssh key');
    assert.equal(match?.card, 'ssh-key');
    const [row] = feature.rows(match);
    await feature.run({ action: 'copy-result' } as PhraseRun, match, row);
    assert.deepEqual(copied, [ED25519]);
    keys = [...keys, { file: 'id_rsa.pub', kind: 'ssh-rsa', key: RSA }];
    const pushed = await feature.run(
      { action: 'copy-result' } as PhraseRun,
      match,
      row,
    );
    assert.equal(pushed.kind, 'push');
    await list.settled();
    const patch = patches[0];
    assert.ok(patch.op === 'set-items');
    assert.deepEqual(
      patch.payload[0].items.map(({ title, subtitle }) => [title, subtitle]),
      [
        ['id_ed25519.pub', 'Ed25519'],
        ['id_rsa.pub', 'RSA'],
      ],
    );
    keys = [];
    const none = await feature.run(
      { action: 'copy-result' } as PhraseRun,
      match,
      row,
    );
    assert.ok(none.kind === 'done' && !none.hide);
  });
});
