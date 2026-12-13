// SPDX-License-Identifier: GPL-3.0-or-later
// VPN: what `scutil --nc list` printed, read from fixed texts; the
// arguments a VPN is connected with, by its id alone; and the list, whose
// rows connect or disconnect only when pressed twice in the panel, never
// from a link, a hotkey, a script or an AI app. scutil is a fake: nothing
// here connects anything.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView, ViewPatch } from '../../../shared/launcher/views';
import type { EndFrom } from '../../../shared/system/endProcess';
import {
  readVpnList,
  type Vpn,
  vpnArgs,
  vpnMoveOf,
  vpnSettled,
  vpnText,
  VPN_SETTING,
} from '../../../shared/system/vpn';
import { VPN_BY_HAND, VpnList } from '../../../src/launcher/features/vpn';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';

const OFFICE = '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0';
const HOME = 'A1B2C3D4-E5F6-0718-293A-4B5C6D7E8F90';
const OLD = '11111111-2222-3333-4444-555555555555';

const LIST = `Available network connection services in the current set (*=enabled):
* (Disconnected)   ${OFFICE} IPSec              "Office"                         [IPSec]
* (Connected)      ${HOME} VPN (com.example.vpn) "Home"  [VPN:com.example.vpn]
  (Disconnected)   ${OLD} PPP --> L2TP       "Office"    [PPP/L2TP]
not a line
`;

describe('reading what scutil printed', () => {
  test('each VPN with its id, state and kind', () => {
    assert.deepEqual(readVpnList(LIST), [
      {
        id: OFFICE,
        name: 'Office',
        state: 'disconnected',
        kind: 'IPSec',
        enabled: true,
      },
      {
        id: HOME,
        name: 'Home',
        state: 'connected',
        kind: 'App',
        enabled: true,
      },
      {
        id: OLD,
        name: 'Office',
        state: 'disconnected',
        kind: 'L2TP',
        enabled: false,
      },
    ]);
    assert.deepEqual(readVpnList(''), []);
  });

  test('two of the same name are told apart', () => {
    const vpns = readVpnList(LIST);
    assert.equal(vpnText(vpns[0], vpns), 'Not connected · IPSec · 0F1E2D3C');
    assert.equal(
      vpnText(vpns[2], vpns),
      'Not connected · L2TP · Turned off in Settings · 11111111',
    );
    assert.equal(vpnText(vpns[1], vpns), 'Connected · App');
  });

  test('asked for by its id alone, never its name', () => {
    assert.deepEqual(vpnArgs('connect', OFFICE), ['--nc', 'start', OFFICE]);
    assert.deepEqual(vpnArgs('disconnect', HOME), ['--nc', 'stop', HOME]);
    assert.equal(vpnArgs('connect', 'Office'), null);
    assert.equal(vpnArgs('connect', `-${OFFICE}`), null);
  });

  test('↵ connects what isn’t, and has settled once it is', () => {
    assert.equal(vpnMoveOf('disconnected'), 'connect');
    assert.equal(vpnMoveOf('connecting'), 'disconnect');
    assert.equal(vpnSettled('connect', 'connecting'), null);
    assert.equal(vpnSettled('connect', 'connected'), true);
    assert.equal(vpnSettled('connect', 'disconnected'), false);
    assert.equal(vpnSettled('disconnect', 'disconnected'), true);
  });

  test('its phrases are read as its card', () => {
    for (const text of ['vpn', 'Connect VPN', 'scutil --nc list']) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'vpn', text);
    }
  });
});

function setup() {
  let vpns: Vpn[] = readVpnList(LIST);
  const runs: string[][] = [];
  const opened: string[] = [];
  const patches: ViewPatch[] = [];
  let time = 0;
  const list = new VpnList({
    list: async () => vpns,
    scutil: async (args) => {
      runs.push([...args]);
      return true;
    },
    openSetting: async (url) => {
      opened.push(url);
      return { kind: 'done', hide: true };
    },
    views: new Views((patch) => patches.push(patch)),
    now: () => time,
    wait: async () => {
      // Each second, the VPN asked for gets on.
      vpns = vpns.map((one) =>
        one.id === OFFICE ? { ...one, state: 'connected' } : one,
      );
      time += 1000;
    },
  });
  return { list, runs, opened, patches };
}

const listOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'list');
  return result.view as ListView;
};

const press = (
  list: VpnList,
  row: LauncherItem,
  from: EndFrom = 'panel',
  action = row.actions[0],
) => list.run({ itemId: row.id, action, query: '' } as ProcessRun, from);

const toastOf = (result: RunResult) =>
  result.kind === 'done' ? result.toast : undefined;

describe('the list', () => {
  test('each VPN under a new id, and its settings', async () => {
    const one = setup();
    const view = listOf(await one.list.open());
    const [vpns, settings] = view.sections;
    assert.deepEqual(
      vpns.items.map(({ title }) => title),
      ['Office', 'Home', 'Office'],
    );
    for (const row of vpns.items) assert.match(row.id, /^process:/);
    assert.equal(one.list.actions(vpns.items[1].id)[0].title, 'Disconnect');
    await press(one.list, settings.items[0]);
    assert.deepEqual(one.opened, [VPN_SETTING]);
  });

  test('connects when pressed twice, and shows it connected', async () => {
    const one = setup();
    const office = listOf(await one.list.open()).sections[0].items[0];
    assert.equal(
      toastOf(await press(one.list, office)),
      'Press ↵ again to connect to Office',
    );
    assert.deepEqual(one.runs, []);
    assert.equal(
      toastOf(await press(one.list, office)),
      'Connecting to Office…',
    );
    assert.deepEqual(one.runs, [['--nc', 'start', OFFICE]]);
    await new Promise((done) => setImmediate(done));
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'set-items');
    assert.equal(
      last.payload[0].items[0].subtitle,
      'Connected · IPSec · 0F1E2D3C',
    );
  });

  test('never from a link, a hotkey, a script or an AI app', async () => {
    const one = setup();
    const office = listOf(await one.list.open()).sections[0].items[0];
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      assert.equal(toastOf(await press(one.list, office, from)), VPN_BY_HAND);
      assert.equal(toastOf(await press(one.list, office, from)), VPN_BY_HAND);
    }
    assert.deepEqual(one.runs, []);
  });

  test('once the panel has hidden, no row runs', async () => {
    const one = setup();
    const office = listOf(await one.list.open()).sections[0].items[0];
    one.list.clear();
    assert.equal(one.list.has(office.id), false);
    await assert.rejects(press(one.list, office));
  });
});
