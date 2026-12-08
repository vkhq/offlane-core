// SPDX-License-Identifier: GPL-3.0-or-later
// Colour Schemes as the core keeps them: in the launcher's store, each
// change checked whole and told to whoever draws, and what a method's
// caller may ask.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { Schemes } from '../../../src/launcher/features/schemes';
import { LauncherStore } from '../../../src/launcher/store';
import {
  addLauncherMethods,
  type LauncherMethodsService,
} from '../../../src/methods/launcher';
import { errorCodes } from '../../../shared/core/errors';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  MAX_SCHEME_TEXT,
  type SchemeBody,
  schemeFileText,
  schemeLink,
} from '../../../shared/launcher/scheme';
import {
  BUILT_IN_SCHEMES,
  DEFAULT_SCHEME_ID,
} from '../../../shared/launcher/schemeBuiltIns';
import {
  MAX_CUSTOM_SCHEMES,
  type SchemesView,
} from '../../../shared/launcher/schemeList';
import { fakeLauncherService } from '../methods/launcherFake';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-schemes-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = () => path.join(dir, `launcher-${++n}.json`);

/** Written before their folder goes. */
const stores: LauncherStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.flush();
});

const [, midnight] = BUILT_IN_SCHEMES;
const mine = (name = 'Mine'): SchemeBody => ({
  name,
  light: midnight.light,
  dark: midnight.dark,
});
/** A scheme whose names can't be read on its dark panel. */
const dim = (): SchemeBody => ({
  ...mine(),
  dark: { ...midnight.dark, ink: '#444444' },
});

/** The schemes over a store of their own, with ids that count up. */
function make(filePath = newFile()) {
  const store = new LauncherStore(filePath, () => 1);
  stores.push(store);
  const told: SchemesView[] = [];
  let ids = 0;
  const schemes = new Schemes({
    store,
    changed: (view) => told.push(view),
    newId: () => `custom-${(ids += 1)}`,
  });
  return { store, schemes, told, filePath };
}

const kept = (filePath: string) =>
  (JSON.parse(readFileSync(filePath, 'utf8')) as { schemes: unknown }).schemes;

describe('the colour schemes the core keeps', () => {
  test('a new install has Offlane’s own six, the first in use, dark', () => {
    const { schemes, told } = make();
    const view = schemes.view();
    assert.deepEqual(
      view.schemes.map(({ id }) => id),
      BUILT_IN_SCHEMES.map(({ id }) => id),
    );
    assert.ok(view.schemes.every(({ builtIn }) => builtIn));
    assert.equal(view.chosen, DEFAULT_SCHEME_ID);
    assert.equal(view.appearance, 'dark');
    // Asking changes nothing, and tells no one.
    assert.deepEqual(told, []);
  });

  test('a saved scheme is given an id, written at once, and told', () => {
    const { schemes, told, filePath } = make();
    const { view, id } = schemes.save(undefined, { ...mine(), id: 'offlane' });
    assert.equal(id, 'custom-1');
    assert.deepEqual(view.schemes.at(-1), {
      id: 'custom-1',
      ...mine(),
      builtIn: false,
    });
    // Saving doesn't put it in use.
    assert.equal(view.chosen, DEFAULT_SCHEME_ID);
    assert.deepEqual(told, [view]);
    assert.deepEqual(kept(filePath), {
      chosen: DEFAULT_SCHEME_ID,
      appearance: 'dark',
      custom: [{ id: 'custom-1', ...mine() }],
    });
  });

  test('what was kept is read back by the next run', () => {
    const first = make();
    const { id } = first.schemes.save(undefined, mine());
    first.schemes.switchTo({ id, appearance: 'system' });
    const again = make(first.filePath);
    assert.deepEqual(again.schemes.view(), first.schemes.view());
    assert.equal(again.schemes.view().chosen, id);
    assert.equal(again.schemes.view().appearance, 'system');
  });

  test('a scheme of the person’s own is changed in place', () => {
    const { schemes } = make();
    const { id } = schemes.save(undefined, mine());
    const saved = schemes.save(id, mine('Mine Too'));
    assert.equal(saved.id, id);
    assert.equal(saved.view.schemes.length, BUILT_IN_SCHEMES.length + 1);
    assert.equal(saved.view.schemes.at(-1)?.name, 'Mine Too');
  });

  test('text below 4.5:1 is refused on save, saying which, and nothing is kept', () => {
    const { schemes, told, filePath, store } = make();
    assert.throws(
      () => schemes.save(undefined, dim()),
      /^Error: Dark: Names on the panel have a contrast of \d\.\d:1\. They need at least 4\.5:1\.$/,
    );
    const { id } = schemes.save(undefined, mine());
    told.length = 0;
    assert.throws(() => schemes.save(id, dim()), /at least 4\.5:1/);
    assert.deepEqual(told, []);
    store.flush();
    assert.deepEqual(kept(filePath), {
      chosen: DEFAULT_SCHEME_ID,
      appearance: 'dark',
      custom: [{ id, ...mine() }],
    });
  });

  test('a scheme that is badly formed is refused', () => {
    const { schemes, told } = make();
    const { ink: _ink, ...short } = midnight.dark;
    const refused: unknown[] = [
      null,
      'Mine',
      { name: 'Mine' },
      { ...mine(), name: '' },
      { ...mine(), name: 'x'.repeat(41) },
      { ...mine(), dark: short },
      { ...mine(), dark: { ...midnight.dark, glow: '#ffffff' } },
      { ...mine(), light: { ...midnight.light, ink: 'red' } },
      { ...mine(), light: { ...midnight.light, ink: 'url(//example.com)' } },
    ];
    for (const raw of refused) {
      assert.throws(() => schemes.save(undefined, raw), JSON.stringify(raw));
    }
    assert.deepEqual(told, []);
    assert.equal(schemes.view().schemes.length, BUILT_IN_SCHEMES.length);
  });

  test('Offlane’s own can’t be changed or removed, nor one there isn’t', () => {
    const { schemes, told } = make();
    assert.throws(
      () => schemes.save('midnight', mine()),
      /can’t be changed\. Duplicate it first\./,
    );
    assert.throws(() => schemes.remove('midnight'), /can’t be removed/);
    for (const id of ['custom-9', '', null, 7, '__proto__']) {
      assert.throws(() => schemes.save(id, mine()), /no such colour scheme/);
      assert.throws(() => schemes.remove(id), /no such colour scheme/);
      assert.throws(() => schemes.switchTo({ id }), /no such colour scheme/);
    }
    assert.deepEqual(told, []);
  });

  test('removing the scheme in use leaves Offlane’s own in use, and nothing of it kept', () => {
    const { schemes, filePath } = make();
    const { id } = schemes.save(undefined, mine());
    schemes.switchTo({ id, appearance: 'light' });
    const view = schemes.remove(id);
    assert.equal(view.chosen, DEFAULT_SCHEME_ID);
    // Which set is used was the person's choice, not the scheme's.
    assert.equal(view.appearance, 'light');
    assert.ok(!view.schemes.some((scheme) => scheme.id === id));
    assert.deepEqual(kept(filePath), {
      chosen: DEFAULT_SCHEME_ID,
      appearance: 'light',
      custom: [],
    });
  });

  test('switching names a scheme, a set, or both, and both are checked first', () => {
    const { schemes, told } = make();
    assert.equal(schemes.switchTo({ id: 'forest' }).chosen, 'forest');
    assert.equal(
      schemes.switchTo({ appearance: 'system' }).appearance,
      'system',
    );
    assert.equal(schemes.view().chosen, 'forest');
    told.length = 0;
    assert.throws(() => schemes.switchTo({ id: 'sand', appearance: 'night' }));
    assert.throws(() => schemes.switchTo({ id: 'none', appearance: 'light' }));
    // Neither half of a refused switch was kept.
    assert.equal(schemes.view().chosen, 'forest');
    assert.equal(schemes.view().appearance, 'system');
    assert.deepEqual(told, []);
  });

  test('no more than fifty of the person’s own are kept', () => {
    const { schemes } = make();
    for (let at = 0; at < MAX_CUSTOM_SCHEMES; at += 1) {
      schemes.save(undefined, mine(`Mine ${at}`));
    }
    assert.throws(() => schemes.save(undefined, mine()), /Remove one first/);
    assert.throws(
      () => schemes.importFrom({ text: schemeFileText(mine()) }),
      /Remove one first/,
    );
    // The whole list is well inside what one answer may carry.
    assert.ok(JSON.stringify(schemes.view()).length < 256 * 1024);
  });
});

describe('a colour scheme brought in', () => {
  test('from a file’s text or a link is added, and never put in use', () => {
    const { schemes, told } = make();
    const fromFile = schemes.importFrom({ text: schemeFileText(mine()) });
    const fromLink = schemes.importFrom({ link: schemeLink(mine('Linked')) });
    assert.equal(fromFile.id, 'custom-1');
    assert.equal(fromLink.id, 'custom-2');
    assert.deepEqual(
      fromLink.view.schemes.slice(-2).map(({ name }) => name),
      ['Mine', 'Linked'],
    );
    assert.equal(fromLink.view.chosen, DEFAULT_SCHEME_ID);
    assert.equal(told.length, 2);
  });

  test('is refused, saying why, when it isn’t a readable scheme', () => {
    const { schemes, told } = make();
    const file = JSON.parse(schemeFileText(mine())) as Record<string, unknown>;
    const refused: [unknown, RegExp][] = [
      ['', /This file isn’t a colour scheme\./],
      ['{"name": ', /This file isn’t a colour scheme\./],
      [JSON.stringify(mine()), /This file isn’t a colour scheme\./],
      [JSON.stringify({ ...file, version: 2 }), /needs a newer Offlane/],
      [JSON.stringify({ ...file, dark: {} }), /Dark: the scheme is missing/],
      [JSON.stringify({ ...file, ...dim() }), /at least 4\.5:1/],
      [' '.repeat(MAX_SCHEME_TEXT + 1), /too large/],
      [undefined, /too large/],
      [{ name: 'Mine' }, /too large/],
    ];
    for (const [text, why] of refused) {
      assert.throws(() => schemes.importFrom({ text }), why);
    }
    const links: [unknown, RegExp][] = [
      ['https://example.com/', /This link isn’t a colour scheme\./],
      ['offlane://scheme/', /This link isn’t a colour scheme\./],
      ['offlane://scheme/!!!', /This link isn’t a colour scheme\./],
      ['offlane://scheme/e30', /This link isn’t a colour scheme\./],
      [schemeLink(mine()).slice(0, -40), /This link isn’t a colour scheme\./],
      [5, /This link isn’t a colour scheme\./],
      [
        // A scheme that can't be read, packed as a link packs one: made
        // here, as the function that makes links checks only its form.
        `offlane://scheme/${Buffer.from(JSON.stringify({ ...file, ...dim() })).toString('base64url')}`,
        /at least 4\.5:1/,
      ],
    ];
    for (const [link, why] of links) {
      assert.throws(() => schemes.importFrom({ link }), why);
    }
    assert.deepEqual(told, []);
    assert.equal(schemes.view().schemes.length, BUILT_IN_SCHEMES.length);
  });
});

describe('the launcher’s store and its schemes', () => {
  test('a file whose schemes are unsound keeps only the sound ones', () => {
    const filePath = newFile();
    writeFileSync(
      filePath,
      JSON.stringify({
        v: 1,
        schemes: {
          chosen: 'custom-gone',
          appearance: 'night',
          custom: [
            { id: 'custom-a', ...mine('A') },
            { id: 'custom-a', ...mine('A Again') },
            { id: 'midnight', ...mine('Not Midnight') },
            { id: '../b', ...mine('B') },
            { id: 'custom-c', name: 'C' },
            'custom-d',
            // Kept though it couldn't be saved now: it was allowed once.
            { id: 'custom-e', ...dim() },
          ],
        },
      }),
    );
    const { schemes } = make(filePath);
    const view = schemes.view();
    assert.deepEqual(
      view.schemes.filter(({ builtIn }) => !builtIn).map(({ id }) => id),
      ['custom-a', 'custom-e'],
    );
    assert.equal(view.chosen, DEFAULT_SCHEME_ID);
    assert.equal(view.appearance, 'dark');
  });

  test('a file from before there were schemes has a new install’s', () => {
    const filePath = newFile();
    writeFileSync(filePath, JSON.stringify({ v: 1, quicklinks: [] }));
    const { schemes } = make(filePath);
    assert.equal(schemes.view().schemes.length, BUILT_IN_SCHEMES.length);
    assert.equal(schemes.view().chosen, DEFAULT_SCHEME_ID);
  });

  test('Reset forgets the person’s schemes, and whoever draws is told', () => {
    const { schemes, store, told, filePath } = make();
    const { id } = schemes.save(undefined, mine());
    schemes.switchTo({ id, appearance: 'light' });
    told.length = 0;
    store.reset();
    schemes.forgotten();
    assert.deepEqual(kept(filePath), {
      chosen: DEFAULT_SCHEME_ID,
      appearance: 'dark',
      custom: [],
    });
    assert.equal(told.length, 1);
    assert.equal(told[0].chosen, DEFAULT_SCHEME_ID);
    assert.equal(told[0].schemes.length, BUILT_IN_SCHEMES.length);
  });

  test('a backup carries them, and restoring one leaves those here as they are', () => {
    const { schemes, store } = make();
    const { id } = schemes.save(undefined, mine());
    schemes.switchTo({ id });
    assert.deepEqual(store.backup().schemes, store.schemes());
    const here = store.snapshot();
    store.restore({ ...here, quicklinks: [] }, false);
    assert.equal(schemes.view().chosen, id);
  });
});

describe('colour schemes as methods', () => {
  const context = (principal: Principal): CallContext => ({
    principal,
    scopes: scopesFor(principal),
    owner: ownerKey('c1', principal.kind === 'app' ? 1 : principal.kind),
    signal: new AbortController().signal,
    audit: () => {},
  });
  const app = context({ kind: 'app' });

  /** The methods over real schemes, the rest of the service a stand-in. */
  function served() {
    const { schemes, told } = make();
    const fake = fakeLauncherService();
    const service: LauncherMethodsService = Object.create(fake.service);
    service.schemes = schemes;
    const registry = new Registry({ hidden: ['/Users/someone'] });
    addLauncherMethods(registry, { service, screens: fake.screens });
    const call = async (name: string, params?: unknown) => {
      const outcome = await registry.call(name, app, params);
      if ('error' in outcome) throw new Error(outcome.error.message);
      return outcome.result;
    };
    return { registry, call, told };
  }

  test('list, save, switch, import and delete, each answering the list', async () => {
    const { call, told } = served();
    const listed = (await call('launcher.schemes.list')) as SchemesView;
    assert.equal(listed.schemes.length, BUILT_IN_SCHEMES.length);
    const saved = (await call('launcher.schemes.save', {
      scheme: mine(),
    })) as { view: SchemesView; id: string };
    assert.match(saved.id, /^custom-/);
    const changed = (await call('launcher.schemes.save', {
      id: saved.id,
      scheme: mine('Renamed'),
    })) as { view: SchemesView; id: string };
    assert.equal(changed.view.schemes.at(-1)?.name, 'Renamed');
    const switched = (await call('launcher.schemes.switch', {
      id: saved.id,
      appearance: 'light',
    })) as SchemesView;
    assert.equal(switched.chosen, saved.id);
    assert.equal(switched.appearance, 'light');
    const brought = (await call('launcher.schemes.import', {
      link: schemeLink(mine('Linked')),
    })) as { view: SchemesView; id: string };
    assert.equal(brought.view.chosen, saved.id);
    const fromFile = (await call('launcher.schemes.import', {
      text: schemeFileText(mine('Filed')),
    })) as { view: SchemesView; id: string };
    assert.equal(fromFile.view.schemes.at(-1)?.name, 'Filed');
    const after = (await call('launcher.schemes.delete', {
      id: saved.id,
    })) as SchemesView;
    assert.equal(after.chosen, DEFAULT_SCHEME_ID);
    assert.deepEqual(await call('launcher.schemes.list'), after);
    // Every change was told; the asking wasn't.
    assert.equal(told.length, 6);
  });

  test('a refusal reaches the caller as a sentence, and as nothing else', async () => {
    const { registry } = served();
    const refusals: [string, unknown, RegExp][] = [
      ['launcher.schemes.save', { scheme: dim() }, /^Dark: Names on the panel/],
      [
        'launcher.schemes.save',
        { id: 'sand', scheme: mine() },
        /^Offlane’s own colour schemes can’t be changed/,
      ],
      [
        'launcher.schemes.delete',
        { id: 'sand' },
        /^Offlane’s own colour schemes can’t be removed\.$/,
      ],
      [
        'launcher.schemes.switch',
        { id: 'custom-none' },
        /^There is no such colour scheme\.$/,
      ],
      [
        'launcher.schemes.import',
        { text: 'x'.repeat(MAX_SCHEME_TEXT + 1) },
        /^This file is too large to be a colour scheme\.$/,
      ],
      [
        'launcher.schemes.import',
        { link: 'offlane://run/tool:compress-video' },
        /^This link isn’t a colour scheme\.$/,
      ],
    ];
    for (const [name, params, why] of refusals) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, name);
      assert.match(outcome.error.message, why);
    }
  });

  test('a grant is refused each one, before its params are looked at', async () => {
    const { registry, told } = served();
    const grant = context({ kind: 'grant', grant: 'g1', name: 'An AI App' });
    const asked: [string, unknown][] = [
      ['launcher.schemes.list', undefined],
      ['launcher.schemes.save', { scheme: mine() }],
      ['launcher.schemes.delete', { id: 'custom-1' }],
      ['launcher.schemes.import', { text: schemeFileText(mine()) }],
      ['launcher.schemes.switch', { id: 'midnight' }],
      // Bad params are refused as forbidden too, not as bad params.
      ['launcher.schemes.switch', { id: 5 }],
    ];
    for (const [name, params] of asked) {
      const outcome = await registry.call(name, grant, params);
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(told, []);
  });
});
