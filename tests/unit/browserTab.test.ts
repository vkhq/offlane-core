import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { BrowserTabs, NO_BROWSER } from '../../src/launcher/browserTab';
import type { FrontApp } from '../../src/native/launcher';
import {
  aliasFor,
  BROWSER_IDS,
  browserFor,
  canKeep,
  domainOf,
  linkOf,
  readTab,
} from '../../shared/launcher/browserTab';

const REFUSED =
  'execution error: Not authorized to send Apple events to Safari. (-1743)\n';

describe('which browsers', () => {
  test('Safari and Chromium browsers, each with its own words', () => {
    const safari = browserFor('com.apple.Safari');
    assert.equal(safari?.name, 'Safari');
    assert.match(safari.script, /^tell application id "com\.apple\.Safari"\n/);
    assert.match(safari.script, /URL of front document/);
    assert.match(safari.script, /name of front document/);
    const chrome = browserFor('com.google.Chrome');
    assert.equal(chrome?.name, 'Google Chrome');
    assert.match(chrome.script, /^tell application id "com\.google\.Chrome"\n/);
    assert.match(chrome.script, /active tab of front window/);
    assert.match(chrome.script, /title of shown/);
    for (const id of ['com.microsoft.edgemac', 'com.brave.Browser']) {
      assert.match(browserFor(id)?.script ?? '', /active tab of front window/);
    }
  });

  test('anything else is no browser', () => {
    for (const id of [
      'com.apple.finder',
      'com.apple.safari',
      '',
      'constructor',
      '__proto__',
      'toString',
      null,
      undefined,
    ]) {
      assert.equal(browserFor(id), null, String(id));
    }
  });

  test('each script names its own browser, and nothing else', () => {
    for (const id of BROWSER_IDS) {
      const script = browserFor(id)?.script ?? '';
      assert.deepEqual(
        [...script.matchAll(/"([^"]*)"/g)]
          .map(([, quoted]) => quoted)
          .filter(Boolean),
        [id],
        id,
      );
      // Its page and its title, apart.
      assert.match(script, /\(character id 0\)/);
    }
  });

  test('the scripts compile', { skip: process.platform !== 'darwin' }, () => {
    // Only Safari's: the others are compiled with their own app's words,
    // which only an installed one has.
    const dir = mkdtempSync(path.join(tmpdir(), 'tab-scripts-'));
    try {
      execFileSync('/usr/bin/osacompile', [
        '-o',
        path.join(dir, 'one.scpt'),
        '-e',
        browserFor('com.apple.Safari')?.script ?? '',
      ]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('reading the answer', () => {
  test('the address, the title and where it is from', () => {
    assert.deepEqual(readTab('https://www.example.com/a b?c\0A Page'), {
      url: 'https://www.example.com/a%20b?c',
      title: 'A Page',
      domain: 'example.com',
    });
    assert.deepEqual(readTab('http://Example.org\0'), {
      url: 'http://example.org/',
      title: '',
      domain: 'example.org',
    });
    assert.deepEqual(readTab('file:///Users/x/a.html'), {
      url: 'file:///Users/x/a.html',
      title: '',
      domain: '',
    });
  });

  test('a title is put on one line, safe to show', () => {
    const tab = readTab('https://e.com\0  Two\nlines and\ttabs ‮gpj.exe  ');
    assert.equal(tab?.title, 'Two lines and tabs gpj.exe');
    const long = readTab(`https://e.com\0${'a'.repeat(499)}😀more`);
    // Never half of a character made of two.
    assert.equal(long?.title, 'a'.repeat(499));
  });

  test('no page open is none', () => {
    for (const output of ['', '\0Title', '   ', 'not a url\0x']) {
      assert.equal(readTab(output), null, JSON.stringify(output));
    }
  });

  test('domains', () => {
    assert.equal(domainOf('https://www.bbc.co.uk/news'), 'bbc.co.uk');
    assert.equal(domainOf('https://wwwx.com/'), 'wwwx.com');
    assert.equal(domainOf('https://münchen.de/'), 'xn--mnchen-3ya.de');
    assert.equal(domainOf('file:///tmp/x'), '');
    assert.equal(domainOf('chrome://settings'), '');
    assert.equal(domainOf('nonsense'), '');
  });
});

describe('a quicklink from a tab', () => {
  const tab = (url: string, title = '', domain = domainOf(url)) => ({
    url,
    title,
    domain,
  });

  test('its link, braces encoded', () => {
    assert.equal(
      linkOf(tab('https://e.com/?q={query}&x={a}')),
      'https://e.com/?q=%7Bquery%7D&x=%7Ba%7D',
    );
    assert.equal(linkOf(tab('https://e.com/a')), 'https://e.com/a');
  });

  test('only a web page or a file is kept', () => {
    assert.ok(canKeep(tab('https://e.com/')));
    assert.ok(canKeep(tab('http://e.com/')));
    assert.ok(canKeep(tab('file:///tmp/a.html')));
    for (const url of ['about:blank', 'chrome://newtab/', 'javascript:x']) {
      assert.ok(!canKeep(tab(url)), url);
    }
  });

  test('its alias, from the title or else the domain', () => {
    assert.equal(aliasFor(tab('https://e.com/', 'A Page')), 'A Page');
    assert.equal(aliasFor(tab('https://e.com/', '  — “Quoted”  ')), 'Quoted”');
    assert.equal(aliasFor(tab('https://www.e.com/', '')), 'e.com');
    assert.equal(aliasFor(tab('https://www.e.com/', '•••')), 'e.com');
    assert.equal(aliasFor(tab('file:///a', '')), '');
    const words = 'Words of a very long title that goes on and on';
    assert.equal(
      aliasFor(tab('https://e.com/', words)),
      'Words of a very long title that goes on',
    );
    const oneWord = 'x'.repeat(39) + '😀😀';
    assert.equal(aliasFor(tab('https://e.com/', oneWord)), 'x'.repeat(39));
  });
});

describe('asking the browser in front', () => {
  const app = (bundleId: string): FrontApp => ({
    pid: 7,
    bundleId,
    name: 'App',
  });
  /** A reader whose scripts are noted, and answered with `answer`. */
  const reader = (
    front: FrontApp | null | (() => never),
    answer: { stdout: string; failure: string | null },
  ) => {
    const ran: { script: string; timeout: number }[] = [];
    const tabs = new BrowserTabs({
      front: typeof front === 'function' ? front : () => front,
      run: async (script, timeout) => {
        ran.push({ script, timeout });
        return answer;
      },
    });
    return { tabs, ran };
  };
  const ok = (stdout: string) => ({ stdout, failure: null });

  test('the tab, from the script for that browser', async () => {
    const { tabs, ran } = reader(
      app('com.apple.Safari'),
      ok('https://e.com/\0A Page\n'),
    );
    assert.deepEqual(await tabs.read(), {
      kind: 'tab',
      tab: { url: 'https://e.com/', title: 'A Page', domain: 'e.com' },
    });
    assert.deepEqual(ran, [
      {
        script: browserFor('com.apple.Safari')?.script,
        // Long enough for the person to answer macOS's question.
        timeout: 60_000,
      },
    ]);
  });

  test('no browser in front is a plain error, and nothing is run', async () => {
    for (const front of [
      null,
      app('com.apple.finder'),
      () => {
        throw new Error('native gone');
      },
    ]) {
      const { tabs, ran } = reader(front, ok('https://e.com/'));
      await assert.rejects(tabs.read(), { message: NO_BROWSER });
      assert.deepEqual(ran, []);
    }
  });

  test('a browser macOS won’t let Offlane ask is named', async () => {
    const { tabs } = reader(app('com.google.Chrome'), {
      stdout: '',
      failure: REFUSED,
    });
    assert.deepEqual(await tabs.read(), {
      kind: 'refused',
      browser: 'Google Chrome',
    });
  });

  test('one that fails, or has no page, says so without details', async () => {
    const failed = reader(app('com.brave.Browser'), {
      stdout: '',
      failure: 'execution error: /Users/x secret (-1728)',
    }).tabs;
    await assert.rejects(failed.read(), {
      message: 'Brave Browser didn’t answer',
    });
    const empty = reader(app('com.apple.Safari'), ok('\n')).tabs;
    await assert.rejects(empty.read(), {
      message: 'Safari has no page open',
    });
  });
});
