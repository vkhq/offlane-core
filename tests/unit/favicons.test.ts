// SPDX-License-Identifier: GPL-3.0-or-later
// A quicklink's site's own icon: where it is asked for, what is taken for
// one, and how it is kept. The network is a fake throughout.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  type FaviconSource,
  faviconHost,
  faviconKey,
  faviconKeyHost,
  faviconType,
  faviconUrl,
  isFaviconSource,
  isPublicHost,
  MAX_FAVICON_BYTES,
} from '../../shared/launcher/favicons';
import {
  FAVICON_FRESH_MS,
  FAVICON_RETRY_MS,
  Favicons,
  type FetchIcon,
  type IconResponse,
} from '../../src/launcher/features/favicons';

describe('the site a quicklink’s icon is for', () => {
  test('an https link’s host, with a port that isn’t the usual one', () => {
    assert.equal(
      faviconHost('https://www.example.com/a?b=c'),
      'www.example.com',
    );
    assert.equal(faviconHost('  https://Example.COM/  '), 'example.com');
    assert.equal(faviconHost('https://example.com:443/'), 'example.com');
    assert.equal(faviconHost('https://example.com:8443/x'), 'example.com:8443');
    // What is filled in later is in the path or the query, not the host.
    assert.equal(
      faviconHost('https://www.example.com/search?q={query}'),
      'www.example.com',
    );
  });

  test('none for anything that isn’t an https site', () => {
    for (const template of [
      'http://example.com/',
      'file:///Users/someone/Documents',
      '~/Documents',
      '/Applications',
      'dict://word',
      'mailto:someone@example.com',
      'https://{query}.example.com/',
      'https://user:secret@example.com/',
      'https://user@example.com/',
      'https://',
      'not a link',
      '',
    ]) {
      assert.equal(faviconHost(template), null, template);
    }
  });
});

describe('a host named to the proxy', () => {
  test('a site anyone can reach by name is', () => {
    for (const host of [
      'example.com',
      'www.example.co.uk',
      'a-b.example.org',
    ]) {
      assert.equal(isPublicHost(host), true, host);
    }
  });

  test('a machine on the person’s own network never is', () => {
    for (const host of [
      'localhost',
      'router',
      'nas.local',
      'printer.lan',
      'wiki.internal',
      'build.corp',
      'box.home.arpa',
      'thing.test',
      '192.168.1.1',
      '10.0.0.7',
      '127.0.0.1',
      '2130706433',
      '0x7f.0.0.1',
      'example.com:8443',
      '.example.com',
      'example.com.',
    ]) {
      assert.equal(isPublicHost(host), false, host);
      assert.equal(faviconUrl('proxy', host), null, host);
    }
  });
});

describe('where an icon is asked for', () => {
  test('nowhere while no source is chosen', () => {
    assert.equal(faviconUrl('none', 'example.com'), null);
  });

  test('the site itself, a private one too: it is the person’s own link', () => {
    assert.equal(
      faviconUrl('site', 'example.com'),
      'https://example.com/favicon.ico',
    );
    assert.equal(
      faviconUrl('site', 'nas.local:8443'),
      'https://nas.local:8443/favicon.ico',
    );
  });

  test('the proxy, by the site’s name alone', () => {
    const url = faviconUrl('proxy', 'www.example.com');
    assert.ok(url?.startsWith('https://'));
    assert.ok(url?.endsWith('/www.example.com.ico'));
    assert.equal(new URL(url ?? '').search, '');
  });

  test('only the three sources are sources', () => {
    for (const bad of ['google', 'Site', '', 1, null, undefined]) {
      assert.equal(isFaviconSource(bad), false, String(bad));
    }
  });

  test('a key names its host, and no other icon’s key does', () => {
    assert.equal(faviconKey('example.com'), 'favicon:example.com');
    assert.equal(faviconKeyHost('favicon:example.com'), 'example.com');
    assert.equal(faviconKeyHost('com.apple.Safari-12345'), null);
    assert.equal(faviconKeyHost(7), null);
  });
});

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.alloc(40, 1),
]);
const ICO = Buffer.concat([
  Buffer.from('00000100', 'hex'),
  Buffer.alloc(40, 2),
]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40, 3)]);
const JPEG = Buffer.concat([
  Buffer.from('ffd8ffe0', 'hex'),
  Buffer.alloc(40, 4),
]);

describe('what is taken for an icon', () => {
  test('a picture, by how its bytes start', () => {
    assert.equal(faviconType(PNG), 'image/png');
    assert.equal(faviconType(ICO), 'image/x-icon');
    assert.equal(faviconType(GIF), 'image/gif');
    assert.equal(faviconType(JPEG), 'image/jpeg');
  });

  test('nothing else: a page, an SVG, nothing, or too much', () => {
    assert.equal(
      faviconType(Buffer.from('<!doctype html><html>Not found')),
      null,
    );
    assert.equal(
      faviconType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
      null,
    );
    assert.equal(faviconType(Buffer.alloc(0)), null);
    assert.equal(faviconType(PNG.subarray(0, 8)), null);
    const huge = Buffer.concat([PNG, Buffer.alloc(MAX_FAVICON_BYTES)]);
    assert.equal(faviconType(huge), null);
  });
});

const root = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'launcher-favicons-')),
);
after(() => rmSync(root, { recursive: true, force: true }));
let folder = 0;

const answer = (bytes: Uint8Array | null, ok = true): IconResponse => ({
  ok,
  body: bytes && {
    async *[Symbol.asyncIterator]() {
      // In two parts, as a network gives them.
      yield bytes.subarray(0, 10);
      yield bytes.subarray(10);
    },
  },
});

/** A cache over a fake network that says what was asked of it. */
function made(options: {
  source?: FaviconSource;
  templates?: string[];
  answers?: Record<string, IconResponse | Error>;
}) {
  const state = {
    source: options.source ?? ('site' as FaviconSource),
    templates: options.templates ?? [
      'https://example.com/',
      'https://nas.local/',
    ],
    now: Date.now(),
    asked: [] as string[],
    inits: [] as Parameters<FetchIcon>[1][],
    answers: options.answers ?? {},
  };
  const dir = path.join(root, `f${(folder += 1)}`);
  const fetch: FetchIcon = async (url, init) => {
    state.asked.push(url);
    state.inits.push(init);
    const given = state.answers[url] ?? answer(null, false);
    if (given instanceof Error) throw given;
    return given;
  };
  const favicons = new Favicons({
    dir,
    source: () => state.source,
    templates: () => state.templates,
    fetch,
    now: () => state.now,
  });
  return { favicons, state, dir };
}

const SITE = 'https://example.com/favicon.ico';
const KEY = faviconKey('example.com');
const dataUrl = (type: string, bytes: Buffer) =>
  `data:${type};base64,${bytes.toString('base64')}`;

describe('the icons kept', () => {
  test('no source chosen: no link has a key, nothing can be asked for, and nothing is fetched', async () => {
    const { favicons, state, dir } = made({ source: 'none' });
    assert.equal(favicons.keyOf('https://example.com/'), undefined);
    await assert.rejects(favicons.get([KEY]), /Not a site/);
    assert.deepEqual(await favicons.get([]), {});
    assert.deepEqual(state.asked, []);
    assert.equal(existsSync(dir), false);
  });

  test('the site is asked once, with nothing of the person’s, and its icon kept', async () => {
    const { favicons, state, dir } = made({ answers: { [SITE]: answer(ICO) } });
    assert.equal(favicons.keyOf('https://example.com/x?q={query}'), KEY);
    const icons = await favicons.get([KEY, KEY]);
    assert.deepEqual(icons, { [KEY]: dataUrl('image/x-icon', ICO) });
    assert.deepEqual(state.asked, [SITE]);
    const [init] = state.inits;
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.deepEqual(Object.keys(init.headers), ['accept']);
    // Asked again, it comes from memory; by another launch, from the folder.
    assert.deepEqual(await favicons.get([KEY]), icons);
    assert.equal(readdirSync(dir).length, 1);
    const next = new Favicons({
      dir,
      source: () => 'site',
      templates: () => state.templates,
      fetch: async () => assert.fail('asked again'),
    });
    assert.deepEqual(await next.get([KEY]), icons);
    assert.deepEqual(state.asked, [SITE]);
  });

  test('two asks at once make one request', async () => {
    const { favicons, state } = made({ answers: { [SITE]: answer(PNG) } });
    const [a, b] = await Promise.all([
      favicons.get([KEY]),
      favicons.get([KEY]),
    ]);
    assert.deepEqual(a, b);
    assert.equal(state.asked.length, 1);
  });

  test('a site that isn’t a saved link’s is refused whole, as is another kind of key', async () => {
    const { favicons, state } = made({ answers: { [SITE]: answer(PNG) } });
    await assert.rejects(
      favicons.get([KEY, faviconKey('elsewhere.example.org')]),
      /Not a site/,
    );
    await assert.rejects(favicons.get(['com.apple.Safari-1']), /Not a site/);
    await assert.rejects(
      favicons.get([faviconKey('example.com/../../etc')]),
      /Not a site/,
    );
    assert.deepEqual(state.asked, []);
  });

  test('what isn’t a picture is no icon: a page, an error, too much, no answer', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_FAVICON_BYTES)]);
    const cases: (IconResponse | Error)[] = [
      answer(Buffer.from('<!doctype html><html>Not found</html>')),
      answer(PNG, false),
      answer(big),
      answer(null),
      new Error('getaddrinfo ENOTFOUND'),
    ];
    for (const given of cases) {
      const { favicons, dir } = made({ answers: { [SITE]: given } });
      assert.deepEqual(await favicons.get([KEY]), {});
      assert.equal(existsSync(dir), false);
    }
  });

  test('a site that gave none is left alone for a while, then asked again', async () => {
    const { favicons, state } = made({});
    assert.deepEqual(await favicons.get([KEY]), {});
    assert.deepEqual(await favicons.get([KEY]), {});
    assert.equal(state.asked.length, 1);
    state.now += FAVICON_RETRY_MS;
    state.answers[SITE] = answer(GIF);
    assert.deepEqual(await favicons.get([KEY]), {
      [KEY]: dataUrl('image/gif', GIF),
    });
    assert.equal(state.asked.length, 2);
  });

  test('an old icon is asked for again, and still used if the site doesn’t answer', async () => {
    const { favicons, state, dir } = made({ answers: { [SITE]: answer(PNG) } });
    await favicons.get([KEY]);
    const [name] = readdirSync(dir);
    const old = new Date(Date.now() - FAVICON_FRESH_MS - 60_000);
    utimesSync(path.join(dir, name), old, old);
    const later = (answers: Record<string, IconResponse>) => {
      const asked: string[] = [];
      const next = new Favicons({
        dir,
        source: () => 'site',
        templates: () => state.templates,
        fetch: async (url) => {
          asked.push(url);
          return answers[url] ?? answer(null, false);
        },
      });
      return { next, asked };
    };
    // The site is down: the old one is shown.
    const down = later({});
    assert.deepEqual(await down.next.get([KEY]), {
      [KEY]: dataUrl('image/png', PNG),
    });
    assert.deepEqual(down.asked, [SITE]);
    // The site has a new one: that is shown, and kept.
    const up = later({ [SITE]: answer(JPEG) });
    assert.deepEqual(await up.next.get([KEY]), {
      [KEY]: dataUrl('image/jpeg', JPEG),
    });
    assert.deepEqual(await later({}).next.get([KEY]), {
      [KEY]: dataUrl('image/jpeg', JPEG),
    });
  });

  test('the proxy is asked only about public sites, and never the site itself', async () => {
    const proxied = faviconUrl('proxy', 'example.com') ?? '';
    const { favicons, state } = made({
      source: 'proxy',
      answers: { [proxied]: answer(PNG) },
    });
    assert.equal(favicons.keyOf('https://example.com/'), KEY);
    // A machine on the person's own network is never named to it.
    assert.equal(favicons.keyOf('https://nas.local/'), undefined);
    await assert.rejects(favicons.get([faviconKey('nas.local')]), /Not a site/);
    assert.deepEqual(await favicons.get([KEY]), {
      [KEY]: dataUrl('image/png', PNG),
    });
    assert.deepEqual(state.asked, [proxied]);
  });

  test('clearing deletes every icon, and one on its way is dropped, not kept', async () => {
    let release: (response: IconResponse) => void = () => {};
    const waiting = new Promise<IconResponse>((resolve) => (release = resolve));
    const { favicons, state, dir } = made({ answers: { [SITE]: answer(PNG) } });
    await favicons.get([KEY]);
    assert.equal(readdirSync(dir).length, 1);
    await favicons.clear();
    assert.equal(existsSync(dir), false);
    // Asked for again, then everything is deleted while the site answers.
    const slow = new Favicons({
      dir,
      source: () => 'site',
      templates: () => state.templates,
      fetch: () => waiting,
    });
    const late = slow.get([KEY]);
    await slow.clear();
    release(answer(PNG));
    assert.deepEqual(await late, {});
    assert.equal(existsSync(dir), false);
  });

  test('a link deleted leaves no icon of its site behind', async () => {
    const other = 'https://other.example.org/favicon.ico';
    const { favicons, state, dir } = made({
      templates: ['https://example.com/', 'https://other.example.org/a'],
      answers: { [SITE]: answer(PNG), [other]: answer(ICO) },
    });
    await favicons.get([KEY, faviconKey('other.example.org')]);
    assert.equal(readdirSync(dir).length, 2);
    state.templates = ['https://example.com/'];
    await favicons.prune();
    assert.equal(readdirSync(dir).length, 1);
    assert.deepEqual(await favicons.get([KEY]), {
      [KEY]: dataUrl('image/png', PNG),
    });
    await assert.rejects(
      favicons.get([faviconKey('other.example.org')]),
      /Not a site/,
    );
    // With no source any more, none is kept at all.
    state.source = 'none';
    await favicons.prune();
    assert.deepEqual(readdirSync(dir), []);
  });

  test('without a way to ask, nothing is asked and nothing fails', async () => {
    const favicons = new Favicons({
      dir: path.join(root, 'nofetch'),
      source: () => 'site',
      templates: () => ['https://example.com/'],
    });
    assert.deepEqual(await favicons.get([KEY]), {});
  });
});
