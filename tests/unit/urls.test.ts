import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { CopiedLink } from '../../main/launcher/service/copiedLink';
import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import {
  asWebLink,
  COPIED_LINK_ID,
  copiedLinkItem,
  hostOf,
  offersLink,
} from '../../shared/launcher/urls';

const video = 'https://www.youtube.com/watch?v=abc';

describe('asWebLink', () => {
  test('takes one http(s) link, spaces around it aside', () => {
    assert.equal(asWebLink(video), video);
    assert.equal(asWebLink(`  ${video}\n`), video);
    assert.equal(asWebLink('HTTP://Example.com'), 'http://example.com/');
    assert.equal(
      asWebLink('https://example.com/é?q=a+b#t'),
      'https://example.com/%C3%A9?q=a+b#t',
    );
  });

  test('refuses anything else', () => {
    for (const text of [
      '',
      'hello',
      'youtube.com/watch',
      'ftp://example.com/a',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://',
      `${video}\n${video}`,
      `look: ${video}`,
      `${video} and more`,
      `https://example.com/${'a'.repeat(2048)}`,
      ' '.repeat(5000) + video,
    ]) {
      assert.equal(asWebLink(text), null, text.slice(0, 60));
    }
  });

  test('hostOf', () => {
    assert.equal(hostOf(video), 'youtube.com');
    assert.equal(
      hostOf('https://user:pw@m.example.com:8080/a'),
      'm.example.com',
    );
  });
});

describe('offersLink', () => {
  const item = copiedLinkItem('youtube.com');
  test('with nothing typed, for "dl", and for the start of its name', () => {
    for (const query of [
      '',
      '  ',
      'dl',
      'DL',
      'do',
      'download',
      'Download Video',
      'download video from you',
    ]) {
      assert.ok(offersLink(query, item), query);
    }
    for (const query of ['d', 'video', 'downloads', 'youtube', 'dlx']) {
      assert.ok(!offersLink(query, item), query);
    }
  });

  test('the row holds the site only, not the link', () => {
    assert.equal(item.title, 'Download Video from youtube.com');
    assert.ok(!JSON.stringify(item).includes('watch'));
  });
});

describe('CopiedLink', () => {
  const make = (text: string | Error, on = true) => {
    const found: string[] = [];
    const reads = { count: 0 };
    const state = { on };
    const copied = new CopiedLink(
      async () => {
        reads.count += 1;
        if (text instanceof Error) throw text;
        return text;
      },
      () => state.on,
      (link) => found.push(link),
    );
    return { copied, found, reads, state };
  };

  test('offers a copied link until the launcher hides', async () => {
    const { copied, found } = make(video);
    await copied.look();
    assert.deepEqual(found, [video]);
    assert.equal(copied.lookup(COPIED_LINK_ID), video);
    assert.equal(copied.lookup('context:other'), null);
    copied.clear();
    assert.equal(copied.lookup(COPIED_LINK_ID), null);
  });

  test('with Download Video off, the clipboard isn’t even read', async () => {
    const { copied, found, reads } = make(video, false);
    await copied.look();
    assert.deepEqual([found, reads.count], [[], 0]);
  });

  test('turned off since, the link can’t be run', async () => {
    const { copied, state } = make(video);
    await copied.look();
    state.on = false;
    assert.equal(copied.lookup(COPIED_LINK_ID), null);
  });

  test('other text, or a clipboard that can’t be read, offers nothing', async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const text of ['my password', new Error('denied')]) {
        const { copied, found } = make(text);
        await copied.look();
        assert.deepEqual(found, []);
      }
    } finally {
      console.warn = warn;
    }
  });

  test('a read that ends after the launcher hid is dropped', async () => {
    const { copied, found } = make(video);
    const looking = copied.look();
    copied.clear();
    await looking;
    assert.deepEqual(found, []);
    assert.equal(copied.lookup(COPIED_LINK_ID), null);
  });
});

describe('running the copied link', () => {
  const request = { itemId: COPIED_LINK_ID, action: 'open', query: '' };
  test('only while main offers it, and only Open', () => {
    const known = new Set([COPIED_LINK_ID]);
    assert.deepEqual(checkRunRequest(request, new Set(), known), {
      kind: 'context',
      ...request,
    });
    assert.equal(checkRunRequest(request, new Set()), null);
    assert.equal(
      checkRunRequest({ ...request, action: 'trash' }, new Set(), known),
      null,
    );
    assert.deepEqual(
      describeActions({ kind: 'context', itemId: COPIED_LINK_ID }),
      [
        {
          id: 'open',
          title: 'Open in Download Video',
          group: 'main',
          shortcut: '↵',
        },
      ],
    );
  });
});
