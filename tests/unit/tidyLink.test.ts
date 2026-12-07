// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type ClipboardSource,
  ClipboardWatcher,
} from '../../src/launcher/features/clipboard/watcher';
import type { Clock } from '../../src/launcher/scheduler';
import { SECRET_MARKERS } from '../../shared/launcher/clipboard';
import { isTracking, tidyLink } from '../../shared/launcher/clipboard/tidyLink';

/** Links as copied, and as tidied; null where nothing is to be taken out. */
const LINKS: [string, string | null][] = [
  // Campaign parameters, anywhere.
  [
    'https://example.com/?utm_source=news&utm_medium=email',
    'https://example.com/',
  ],
  [
    'https://example.com/a?utm_campaign=spring&id=7',
    'https://example.com/a?id=7',
  ],
  [
    'https://example.com/a?id=7&utm_term=x&page=2',
    'https://example.com/a?id=7&page=2',
  ],
  ['https://example.com/a?UTM_Source=News', 'https://example.com/a'],
  ['https://example.com/a?utm_content=top#part', 'https://example.com/a#part'],
  ['http://example.com/a?utm_id=1', 'http://example.com/a'],
  ['https://example.com/a?mtm_campaign=x&b=1', 'https://example.com/a?b=1'],
  ['https://example.com/a?pk_campaign=x&pk_kwd=y', 'https://example.com/a'],
  [
    'https://example.com/a?hsa_acc=1&hsa_cam=2&c=3',
    'https://example.com/a?c=3',
  ],
  // Click identifiers.
  ['https://example.com/a?fbclid=IwAR0abc', 'https://example.com/a'],
  ['https://example.com/a?gclid=Cj0KCQ&x=1', 'https://example.com/a?x=1'],
  ['https://example.com/a?x=1&msclkid=abc', 'https://example.com/a?x=1'],
  ['https://example.com/a?dclid=1&gbraid=2&wbraid=3', 'https://example.com/a'],
  ['https://example.com/a?twclid=1&ttclid=2&yclid=3', 'https://example.com/a'],
  ['https://shop.example/p/1?srsltid=AfmBOo', 'https://shop.example/p/1'],
  // Mailings.
  ['https://example.com/a?mc_eid=1a2b&mc_cid=3c4d', 'https://example.com/a'],
  [
    'https://example.com/a?mkt_tok=abc&lang=en',
    'https://example.com/a?lang=en',
  ],
  [
    'https://example.com/a?_hsenc=p2&_hsmi=7&hsCtaTracking=x',
    'https://example.com/a',
  ],
  // Shared from an app.
  [
    'https://www.instagram.com/p/Cabc/?igshid=MzRl',
    'https://www.instagram.com/p/Cabc/',
  ],
  [
    'https://www.instagram.com/reel/Cabc/?igsh=MWx0',
    'https://www.instagram.com/reel/Cabc/',
  ],
  [
    'https://example.com/a?ref_src=twsrc%5Etfw&ref_url=https%3A%2F%2Fexample.org',
    'https://example.com/a',
  ],
  ['https://example.com/a?_ga=2.1.2&_gl=1*abc', 'https://example.com/a'],
  // Only on the sites that use them so.
  ['https://youtu.be/dQw4w9WgXcQ?si=AbCdEf', 'https://youtu.be/dQw4w9WgXcQ'],
  [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=AbCdEf&t=42',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42',
  ],
  [
    'https://music.youtube.com/watch?v=abc&feature=shared&list=PL1',
    'https://music.youtube.com/watch?v=abc&list=PL1',
  ],
  [
    'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=1234abcd',
    'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
  ],
  [
    'https://x.com/someone/status/1?s=20&t=AbC',
    'https://x.com/someone/status/1',
  ],
  [
    'https://twitter.com/someone/status/1?ref_src=twsrc&s=46',
    'https://twitter.com/someone/status/1',
  ],
  [
    'https://www.tiktok.com/@someone/video/1?is_from_webapp=1&sender_device=pc&lang=en',
    'https://www.tiktok.com/@someone/video/1?lang=en',
  ],
  [
    'https://www.reddit.com/r/mac/comments/1/a/?share_id=abc&context=3',
    'https://www.reddit.com/r/mac/comments/1/a/?context=3',
  ],
  [
    'https://www.linkedin.com/posts/a?trk=public_post&trackingId=abc',
    'https://www.linkedin.com/posts/a',
  ],
  [
    'https://www.facebook.com/a/posts/1?mibextid=abc&__cft__[0]=AZX&__tn__=%2CO',
    'https://www.facebook.com/a/posts/1',
  ],
  [
    'https://www.amazon.co.uk/dp/B000?ref_=abc&pf_rd_p=1&pd_rd_r=2&th=1',
    'https://www.amazon.co.uk/dp/B000?th=1',
  ],
  [
    'https://www.ebay.com/itm/1?mkevt=1&mkcid=1&mkrid=711&campid=5&var=9',
    'https://www.ebay.com/itm/1?var=9',
  ],
  [
    'https://www.google.com/search?q=offline+tools&ved=2ah&ei=abc&sxsrf=x',
    'https://www.google.com/search?q=offline+tools',
  ],
  // Written in an odd way, and left so.
  ['https://example.com/a?b=%zz&utm_source=x', 'https://example.com/a?b=%zz'],
  ['https://example.com/a?utm%5Fsource=x&b', 'https://example.com/a?b'],
  ['  https://example.com/a?fbclid=1\n', '  https://example.com/a\n'],
  [
    'https://EXAMPLE.com:8443/A%20b?c=d&utm_source=x#utm_source=kept',
    'https://EXAMPLE.com:8443/A%20b?c=d#utm_source=kept',
  ],
  // Nothing to take out.
  ['https://example.com/', null],
  ['https://example.com/a?b=c#d', null],
  ['https://example.com/a#?utm_source=x', null],
];

describe('tidying a link', () => {
  test('tracking parameters go, and nothing else changes', () => {
    assert.ok(LINKS.length >= 40);
    for (const [copied, tidied] of LINKS) {
      assert.equal(tidyLink(copied), tidied, copied);
    }
  });

  test('a tidied link has nothing left to tidy', () => {
    for (const [, tidied] of LINKS) {
      if (tidied) assert.equal(tidyLink(tidied), null, tidied);
    }
  });

  test('a link inside text is left alone', () => {
    for (const text of [
      'see https://example.com/a?utm_source=x',
      'https://example.com/a?utm_source=x is the one',
      'https://example.com/a?utm_source=x\nhttps://example.com/b?utm_source=x',
      'https://example.com/a?utm_source=x and more',
    ]) {
      assert.equal(tidyLink(text), null, text);
    }
  });

  test('what isn’t a web link is left alone', () => {
    for (const text of [
      '',
      'utm_source=x',
      'example.com/a?utm_source=x',
      'ftp://example.com/a?utm_source=x',
      'mailto:someone@example.com?utm_source=x',
      'file:///a?utm_source=x',
      `https://example.com/?utm_source=${'x'.repeat(5000)}`,
    ]) {
      assert.equal(tidyLink(text), null, text.slice(0, 60));
    }
  });

  test('parameters a site needs are kept', () => {
    for (const link of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42&list=PL1&index=3',
      'https://www.google.com/search?q=utm_source',
      'https://duckduckgo.example/?q=fbclid&ia=web',
      // Names that follow a visit on one site are ordinary on another.
      'https://example.com/a?si=1&s=2&t=3&ref=main&source=feed&feature=x',
      'https://github.example/o/r/blob/main/a.ts?ref=v2',
      'https://example.com/a?form=contact&sr=1&qid=2&spm=3',
      // A site whose name only ends like a listed one.
      'https://notyoutube.com/watch?v=1&si=2',
      'https://x.com.example.org/a?s=20',
    ]) {
      assert.equal(tidyLink(link), null, link);
    }
    assert.equal(
      tidyLink('https://www.youtube.com/watch?v=abc&q=x&utm_source=y'),
      'https://www.youtube.com/watch?v=abc&q=x',
    );
  });

  test('a name is told on its site only', () => {
    assert.equal(isTracking('si', 'youtu.be'), true);
    assert.equal(isTracking('si', 'm.youtube.com'), true);
    assert.equal(isTracking('si', 'example.com'), false);
    assert.equal(isTracking('v', 'www.youtube.com'), false);
    assert.equal(isTracking('utm_anything', 'example.com'), true);
    assert.equal(isTracking('utm', 'example.com'), false);
    assert.equal(isTracking('pd_rd_w', 'www.amazon.de'), true);
    assert.equal(isTracking('pd_rd_w', 'example.com'), false);
  });
});

/** A clipboard that counts its changes, as macOS does, or doesn't. */
class FakeClipboard implements ClipboardSource {
  private held = '';
  count = 0;
  counted = true;
  markers = new Set<string>();
  /** Runs once, as the next read ends: another app copying meanwhile. */
  afterRead: (() => void) | null = null;
  get text() {
    return this.held;
  }
  set text(text: string) {
    this.held = text;
    this.count += 1;
  }
  has = async (format: string) => this.markers.has(format);
  readText = async () => {
    const text = this.held;
    const then = this.afterRead;
    this.afterRead = null;
    then?.();
    return text;
  };
  readImage = async () => null;
  changeCount = () => (this.counted ? this.count : null);
}

const clock: Clock = { now: () => 0, wait: () => () => {} };

function setUp({ on = true, counted = true } = {}) {
  const source = new FakeClipboard();
  source.counted = counted;
  const kept: { text: string; kind: string }[] = [];
  const written: string[] = [];
  const state = { on, fails: false, refuses: false, excluded: false };
  const watcher = new ClipboardWatcher({
    source,
    history: {
      mac: (kind, content) => `${kind}:${content.toString()}`,
      addText: (text, kind) => {
        kept.push({ text, kind });
        return kept.length;
      },
      addImage: async () => 0,
    },
    thumbnail: async () => {
      throw new Error('not a picture');
    },
    frontApp: () => ({ bundleId: 'com.example.browser', name: 'Browser' }),
    excluded: () => state.excluded,
    tidy: {
      on: () => state.on,
      write: async (text) => {
        if (state.fails) throw new Error('no clipboard');
        if (state.refuses) return false;
        written.push(text);
        source.text = text;
        return true;
      },
    },
    clock,
  });
  /** Starts it, with nothing on the clipboard: what follows is copied. */
  const begin = async () => {
    watcher.start();
    await watcher.look();
  };
  return { source, kept, written, state, watcher, begin };
}

const TRACKED = 'https://example.com/a?id=7&utm_source=news';
const TIDY = 'https://example.com/a?id=7';

describe('the watcher tidying links', () => {
  for (const counted of [true, false]) {
    const how = counted ? 'with a change count' : 'without a change count';
    test(`a copied link is written back tidied, once, and kept once (${how})`, async () => {
      const { source, kept, written, watcher, begin } = setUp({ counted });
      await begin();
      source.text = TRACKED;
      await watcher.look();
      assert.equal(source.text, TIDY);
      assert.deepEqual(written, [TIDY]);
      assert.deepEqual(kept, [{ text: TIDY, kind: 'link' }]);
      // The tidied link on the clipboard isn't a new copy.
      await watcher.look();
      await watcher.look();
      assert.deepEqual(written, [TIDY]);
      assert.equal(kept.length, 1);
      // The same link copied again is tidied again.
      source.text = TRACKED;
      await watcher.look();
      await watcher.look();
      assert.deepEqual(written, [TIDY, TIDY]);
      assert.equal(source.text, TIDY);
    });

    test(`a newer copy is never written over (${how})`, async () => {
      const { source, kept, written, watcher, begin } = setUp({ counted });
      await begin();
      source.text = TRACKED;
      // Something else is copied as the link is read.
      source.afterRead = () => {
        source.text = 'copied just after';
      };
      await watcher.look();
      assert.deepEqual(written, []);
      assert.equal(source.text, 'copied just after');
      await watcher.look();
      assert.deepEqual(
        kept.map(({ text }) => text),
        [TRACKED, 'copied just after'],
      );
    });
  }

  test('off, a copied link is kept as it was copied', async () => {
    const { source, kept, written, state, watcher, begin } = setUp({
      on: false,
    });
    await begin();
    source.text = TRACKED;
    await watcher.look();
    assert.equal(source.text, TRACKED);
    assert.deepEqual(written, []);
    assert.deepEqual(kept, [{ text: TRACKED, kind: 'link' }]);
    // Turned on: the next copy is tidied, without starting again.
    state.on = true;
    source.text = 'https://example.com/b?fbclid=1';
    await watcher.look();
    assert.equal(source.text, 'https://example.com/b');
  });

  test('a link with nothing to take out isn’t written back', async () => {
    const { source, kept, written, watcher, begin } = setUp();
    await begin();
    source.text = 'https://www.youtube.com/watch?v=abc&t=42';
    await watcher.look();
    assert.deepEqual(written, []);
    assert.equal(kept.length, 1);
  });

  test('a link inside text is kept as it is', async () => {
    const { source, kept, written, watcher, begin } = setUp();
    await begin();
    source.text = `Read this: ${TRACKED}`;
    await watcher.look();
    assert.deepEqual(written, []);
    assert.deepEqual(kept, [{ text: `Read this: ${TRACKED}`, kind: 'text' }]);
  });

  test('the link there as it starts is left alone', async () => {
    const { source, kept, written, watcher } = setUp();
    source.text = TRACKED;
    watcher.start();
    await watcher.look();
    await watcher.look();
    assert.equal(source.text, TRACKED);
    assert.deepEqual(written, []);
    assert.equal(kept.length, 0);
  });

  test('a link marked secret is neither read nor tidied', async () => {
    const { source, kept, written, watcher, begin } = setUp();
    await begin();
    source.markers.add(SECRET_MARKERS[0]);
    source.text = TRACKED;
    await watcher.look();
    assert.equal(source.text, TRACKED);
    assert.deepEqual(written, []);
    assert.equal(kept.length, 0);
  });

  test('a link copied in an ignored app is left alone', async () => {
    const { source, kept, written, state, watcher, begin } = setUp();
    await begin();
    state.excluded = true;
    source.text = TRACKED;
    await watcher.look();
    assert.equal(source.text, TRACKED);
    assert.deepEqual(written, []);
    assert.equal(kept.length, 0);
  });

  test('while paused, a link is left alone', async () => {
    const { source, kept, written, watcher, begin } = setUp();
    await begin();
    watcher.pause();
    source.text = TRACKED;
    await watcher.look();
    assert.equal(source.text, TRACKED);
    assert.deepEqual(written, []);
    assert.equal(kept.length, 0);
  });

  test('a link that can’t be written back is kept as copied, and not tried again', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    for (const failure of ['fails', 'refuses'] as const) {
      const { source, kept, written, state, watcher, begin } = setUp();
      await begin();
      state[failure] = true;
      source.text = TRACKED;
      await watcher.look();
      await watcher.look();
      assert.equal(source.text, TRACKED, failure);
      assert.deepEqual(written, [], failure);
      assert.deepEqual(kept, [{ text: TRACKED, kind: 'link' }], failure);
      // Written after all, late: it still isn't a new copy.
      source.text = TIDY;
      await watcher.look();
      assert.equal(kept.length, 1, failure);
      // Copied by hand later, it is.
      source.text = 'something else';
      await watcher.look();
      source.text = TIDY;
      await watcher.look();
      assert.deepEqual(
        kept.map(({ text }) => text),
        [TRACKED, 'something else', TIDY],
        failure,
      );
    }
    // The error's message is logged, never the link.
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(
      errors.mock.calls.some(({ arguments: said }) =>
        said.join(' ').includes('example.com'),
      ),
      false,
    );
  });

  test('stopped while the link is written back, nothing is kept', async () => {
    const { source, kept, watcher, begin } = setUp();
    await begin();
    source.text = TRACKED;
    source.afterRead = () => queueMicrotask(() => watcher.stop());
    await watcher.look();
    assert.equal(kept.length, 0);
  });
});
