// SPDX-License-Identifier: GPL-3.0-or-later
// Copy Text from Screen: which links in a code may be opened, what is
// copied and what is offered for text only, a code only, both and neither,
// the helper's code reader's checks, and the feature with a pretend
// selection in a real temporary folder: the picture is gone after a
// reading that worked, one cancelled and one that failed; nothing is taken
// without Screen Recording; and a row does only what it offers.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  checkHelperRequest,
  checkHelperResult,
} from '../../shared/helper/checks';
import type { FoundCode } from '../../shared/helper/protocol';
import {
  APP_COMMANDS,
  checkItemId,
  checkRunRequest,
} from '../../shared/launcher/commands';
import {
  codeContent,
  MAX_OFFERED_CODES,
  offerView,
  rowActions,
  SCREEN_ALLOW_ID,
  SCREEN_TEXT_COMMAND,
  SCREEN_TEXT_ROW_ID,
  screenCodeId,
  screenCodeOf,
  screenNote,
  screenOutcome,
} from '../../shared/launcher/screenText';
import type { OverlayView } from '../../shared/launcher/overlay';
import type { RunResult } from '../../shared/launcher/types';
import type { LauncherView, ListView } from '../../shared/launcher/views';
import {
  ScreenText,
  type ScreenTextDeps,
} from '../../src/launcher/features/screenText';
import type { ReadOutcome } from '../../src/launcher/screenshots/queue';

const box: FoundCode['box'] = [0.1, 0.1, 0.2, 0.2];
const qr = (text: string): FoundCode => ({ type: 'qr', text, box });
const barcode = (text: string): FoundCode => ({ type: 'barcode', text, box });

describe('which codes may be opened as links', () => {
  test('a whole web address is a link, as the parser writes it', () => {
    assert.deepEqual(codeContent('https://example.com/a?b=c'), {
      kind: 'link',
      url: 'https://example.com/a?b=c',
      host: 'example.com',
    });
    assert.deepEqual(codeContent('  HTTP://Example.COM  '), {
      kind: 'link',
      url: 'http://example.com/',
      host: 'example.com',
    });
  });

  test('a name in another script shows as what it really opens', () => {
    const content = codeContent('https://\u0430pple.com/');
    assert.equal(content.kind, 'link');
    assert.ok(content.kind === 'link' && content.host.startsWith('xn--'));
  });

  test('anything else is only copied', () => {
    for (const text of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'mailto:someone@example.com',
      'tel:+441234567890',
      'WIFI:S:Home;T:WPA;P:secret;;',
      'smb://server/share',
      'example.com',
      'https://user:pass@example.com/',
      'https://bank.example@evil.example/',
      'https://example.com/a b',
      'https://example.com/\nhttps://evil.example/',
      'https://example.com/\u202e',
      `https://example.com/${'a'.repeat(3000)}`,
      'https://',
      '',
      '4006381333931',
    ]) {
      assert.deepEqual(codeContent(text), { kind: 'text' }, text);
    }
  });
});

describe('what is done with what was read', () => {
  test('text only is copied', () => {
    assert.deepEqual(screenOutcome({ text: ' Hello\nthere ', codes: [] }), {
      kind: 'copy',
      text: 'Hello\nthere',
      what: 'text',
    });
  });

  test('one code that isn’t a link is copied', () => {
    assert.deepEqual(
      screenOutcome({ text: '', codes: [barcode('4006381333931')] }),
      { kind: 'copy', text: '4006381333931', what: 'barcode' },
    );
  });

  test('a link is offered, never opened or copied by itself', () => {
    const outcome = screenOutcome({
      text: '',
      codes: [qr('https://example.com/')],
    });
    assert.equal(outcome.kind, 'offer');
  });

  test('text and a code, or several codes, are offered', () => {
    assert.deepEqual(screenOutcome({ text: 'Scan me', codes: [qr('Hello')] }), {
      kind: 'offer',
      text: 'Scan me',
      codes: [qr('Hello')],
    });
    assert.equal(
      screenOutcome({ text: null, codes: [qr('a'), barcode('1')] }).kind,
      'offer',
    );
  });

  test('at most twenty codes are offered, and long text is cut in view', () => {
    const many = Array.from({ length: 30 }, (_, place) => qr(`code ${place}`));
    const outcome = screenOutcome({ text: 'x'.repeat(10_000), codes: many });
    assert.ok(outcome.kind === 'offer');
    assert.equal(outcome.codes.length, MAX_OFFERED_CODES);
    // What is copied is whole; what is shown is cut.
    assert.equal(outcome.text?.length, 10_000);
    const view = offerView(outcome);
    assert.ok(JSON.stringify(view).length < 200_000);
    assert.equal(view.sections[1].items[0].detail?.text?.length, 4000);
  });

  test('neither says so; with no engine to read text, that is said', () => {
    assert.deepEqual(screenOutcome({ text: ' \n ', codes: [] }), {
      kind: 'nothing',
    });
    assert.deepEqual(screenOutcome({ text: '', codes: null }), {
      kind: 'nothing',
    });
    assert.deepEqual(screenOutcome({ text: null, codes: [] }), {
      kind: 'no-engine',
    });
    // A code is still offered where text can't be read.
    assert.deepEqual(screenOutcome({ text: null, codes: [qr('x')] }), {
      kind: 'copy',
      text: 'x',
      what: 'qr',
    });
  });

  test('notes are short, and say what was copied', () => {
    const title = (view: OverlayView) =>
      view.content.kind === 'hud' ? view.content.title : '';
    assert.equal(title(screenNote({ kind: 'nothing' })), 'No Text Found');
    assert.equal(
      title(screenNote({ kind: 'copy', text: 'a', what: 'text' })),
      'Text Copied',
    );
    assert.equal(
      title(screenNote({ kind: 'copy', text: '1', what: 'barcode' })),
      'Barcode Copied',
    );
  });
});

describe('the view of what was found', () => {
  test('a link’s row shows it whole, with its site', () => {
    const view = offerView({
      kind: 'offer',
      text: 'Menu',
      codes: [qr('https://example.com/menu'), barcode('123')],
    });
    const [codes, text] = view.sections;
    assert.equal(codes.items[0].title, 'https://example.com/menu');
    assert.equal(codes.items[0].subtitle, 'QR Code · Opens example.com');
    assert.deepEqual(codes.items[0].actions, ['open-link', 'copy-screen-text']);
    assert.deepEqual(codes.items[1].actions, ['copy-screen-text']);
    assert.equal(text.items[0].id, SCREEN_TEXT_ROW_ID);
  });

  test('rows are known by their place, and offer only what fits', () => {
    assert.equal(screenCodeOf(screenCodeId(0)), 0);
    assert.equal(screenCodeOf(screenCodeId(42)), 42);
    for (const bad of ['screen-code:01', 'screen-code:-1', 'screen-code:x']) {
      assert.equal(screenCodeOf(bad), null, bad);
    }
    const codes = [qr('https://example.com/'), qr('plain')];
    assert.deepEqual(rowActions(screenCodeId(1), codes, null), [
      'copy-screen-text',
    ]);
    assert.deepEqual(rowActions(screenCodeId(2), codes, null), []);
    assert.deepEqual(rowActions(SCREEN_TEXT_ROW_ID, codes, null), []);
    assert.deepEqual(rowActions(SCREEN_ALLOW_ID, null, null), [
      'allow-screen-recording',
    ]);
  });

  test('the command is listed, and a row is run only while main has it', () => {
    assert.ok(APP_COMMANDS.some(({ id }) => id === SCREEN_TEXT_COMMAND.id));
    const none = { has: () => false };
    const all = { has: () => true };
    assert.equal(checkItemId(screenCodeId(0), new Set(), none), null);
    assert.deepEqual(checkItemId(screenCodeId(0), new Set(), all), {
      kind: 'screen-code',
      itemId: screenCodeId(0),
    });
    const run = (action: string) =>
      checkRunRequest(
        { itemId: screenCodeId(0), action, query: '' },
        new Set(),
        all,
      );
    assert.ok(run('open-link'));
    assert.ok(run('copy-screen-text'));
    assert.equal(run('trash'), null);
  });
});

describe('the helper’s code reader', () => {
  test('requests name one picture, and nothing else', () => {
    assert.deepEqual(checkHelperRequest('read-codes', { image: '/a/b.png' }), {
      image: '/a/b.png',
    });
    for (const bad of [
      {},
      { image: 'b.png' },
      { image: '/a/../b.png' },
      { image: '/a/b.png', more: 1 },
    ]) {
      assert.equal(checkHelperRequest('read-codes', bad), null);
    }
  });

  test('results are codes of known kinds, with text', () => {
    const asked = { image: '/a/b.png' };
    const good = { codes: [qr('hello'), barcode('123')] };
    assert.deepEqual(checkHelperResult('read-codes', asked, good), good);
    assert.deepEqual(checkHelperResult('read-codes', asked, { codes: [] }), {
      codes: [],
    });
    for (const bad of [
      {},
      { codes: [{ type: 'qr', text: '', box }] },
      { codes: [{ type: 'other', text: 'a', box }] },
      { codes: [{ type: 'qr', text: 'a', box: [0, 0, 2, 0] }] },
      { codes: Array.from({ length: 101 }, () => qr('a')) },
    ]) {
      assert.equal(checkHelperResult('read-codes', asked, bad), null);
    }
  });
});

describe('Copy Text from Screen', () => {
  let folder: string;
  let copied: string[];
  let opened: string[];
  let overlays: OverlayView[];
  let pushed: LauncherView[];
  let asked: number;
  let allowed: boolean;
  let hidden: number;
  let captured: string[];

  beforeEach(async () => {
    const base = await realpath(
      await mkdtemp(path.join(tmpdir(), 'screen-text-')),
    );
    folder = path.join(base, 'screen-text');
    copied = [];
    opened = [];
    overlays = [];
    pushed = [];
    asked = 0;
    allowed = true;
    hidden = 0;
    captured = [];
  });

  afterEach(async () => {
    await rm(path.dirname(folder), { recursive: true, force: true });
  });

  /** A feature whose selection writes a picture, unless `cancel`, and
   *  whose readers answer as given. */
  const make = (
    options: {
      cancel?: boolean;
      read?: () => Promise<ReadOutcome>;
      codes?: () => Promise<FoundCode[] | null>;
      during?: (feature: ScreenText) => void;
    } = {},
  ) => {
    const deps: ScreenTextDeps = {
      folder,
      capture: async (file) => {
        captured.push(file);
        if (!options.cancel) await writeFile(file, 'png');
      },
      read: async () => {
        options.during?.(feature);
        return options.read
          ? options.read()
          : { ok: true, text: '', engine: 'macos' };
      },
      readCodes: async () => (options.codes ? options.codes() : []),
      screenRecording: () => allowed,
      askScreenRecording: async () => {
        asked += 1;
      },
      hidePanel: async () => {
        hidden += 1;
      },
      copy: async (text) => {
        copied.push(text);
      },
      open: (url) => {
        opened.push(url);
      },
      overlay: (view) => {
        overlays.push(view);
        return true;
      },
      push: (view): RunResult => {
        pushed.push(view);
        return { kind: 'push', viewId: 'v', view };
      },
    };
    const feature = new ScreenText(deps);
    return feature;
  };

  const leftInFolder = async () =>
    existsSync(folder) ? await readdir(folder) : [];

  test('text is copied, and the picture is gone at once', async () => {
    const feature = make({
      read: async () => {
        // It is there while it is read.
        assert.equal((await leftInFolder()).length, 1);
        return { ok: true, text: 'Hello', engine: 'macos' };
      },
    });
    assert.deepEqual(await feature.start(), { kind: 'done', hide: true });
    assert.equal(hidden, 1);
    assert.deepEqual(copied, ['Hello']);
    assert.equal(overlays.length, 1);
    assert.deepEqual(await leftInFolder(), []);
  });

  test('Esc changes nothing, and leaves nothing', async () => {
    const feature = make({ cancel: true });
    assert.deepEqual(await feature.start(), { kind: 'done', hide: true });
    assert.deepEqual(copied, []);
    assert.deepEqual(overlays, []);
    assert.deepEqual(await leftInFolder(), []);
  });

  test('a reading that fails leaves no picture', async () => {
    const feature = make({
      read: async () => {
        throw new Error('broken');
      },
    });
    await assert.rejects(feature.start(), /broken/);
    assert.deepEqual(copied, []);
    assert.deepEqual(await leftInFolder(), []);
  });

  test('turning the launcher off half-way copies nothing', async () => {
    const feature = make({
      during: (one) => one.stop(),
      read: async () => ({ ok: true, text: 'Late', engine: 'macos' }),
    });
    assert.deepEqual(await feature.start(), { kind: 'done', hide: true });
    assert.deepEqual(copied, []);
    assert.deepEqual(await leftInFolder(), []);
  });

  test('a code reader that fails still copies the text', async () => {
    const feature = make({
      read: async () => ({ ok: true, text: 'Words', engine: 'tesseract' }),
      codes: async () => {
        throw new Error('no helper');
      },
    });
    await feature.start();
    assert.deepEqual(copied, ['Words']);
  });

  test('neither text nor code says so, and copies nothing', async () => {
    const feature = make();
    await feature.start();
    assert.deepEqual(copied, []);
    assert.equal(
      overlays[0].content.kind === 'hud' && overlays[0].content.title,
      'No Text Found',
    );
  });

  test('with no engine and no code, that is said', async () => {
    const feature = make({
      read: async () => ({ ok: false, blame: 'engine' }),
    });
    await feature.start();
    assert.equal(
      overlays[0].content.kind === 'hud' && overlays[0].content.title,
      'Text Can’t Be Read Here',
    );
  });

  test('a link is shown in a view, and opened only when asked', async () => {
    const feature = make({
      codes: async () => [qr('https://example.com/x')],
    });
    const result = await feature.start();
    assert.equal(result.kind, 'push');
    assert.deepEqual(copied, []);
    assert.deepEqual(opened, []);
    const view = pushed[0] as ListView;
    const row = view.sections[0].items[0];
    assert.equal(row.title, 'https://example.com/x');
    assert.ok(feature.has(row.id));
    const actions = feature.actions({ kind: 'screen-code', itemId: row.id });
    assert.deepEqual(
      actions.map((one) => `${one.id} ${one.shortcut}`),
      ['open-link ↵', 'copy-screen-text ⌘↵'],
    );
    await feature.run({
      kind: 'screen-code',
      itemId: row.id,
      action: 'open-link',
      query: '',
    });
    assert.deepEqual(opened, ['https://example.com/x']);
    await feature.run({
      kind: 'screen-code',
      itemId: row.id,
      action: 'copy-screen-text',
      query: '',
    });
    assert.deepEqual(copied, ['https://example.com/x']);
    assert.deepEqual(await leftInFolder(), []);
  });

  test('a code that isn’t a link is never opened', async () => {
    const feature = make({
      read: async () => ({ ok: true, text: 'Label', engine: 'macos' }),
      codes: async () => [qr('javascript:alert(1)')],
    });
    await feature.start();
    const itemId = screenCodeId(0);
    await assert.rejects(
      feature.run({
        kind: 'screen-code',
        itemId,
        action: 'open-link',
        query: '',
      }),
      /isn’t offered/,
    );
    assert.deepEqual(opened, []);
    await feature.run({
      kind: 'screen-code',
      itemId: SCREEN_TEXT_ROW_ID,
      action: 'copy-screen-text',
      query: '',
    });
    assert.deepEqual(copied, ['Label']);
    // Nothing is offered once the launcher is off.
    feature.stop();
    assert.equal(feature.has(itemId), false);
  });

  test('without Screen Recording nothing is taken, and a row asks', async () => {
    allowed = false;
    const feature = make();
    const result = await feature.start();
    assert.equal(result.kind, 'push');
    assert.deepEqual(captured, []);
    assert.equal(hidden, 0);
    assert.equal(
      (pushed[0] as ListView).sections[0].items[0].id,
      SCREEN_ALLOW_ID,
    );
    await feature.run({
      kind: 'screen-code',
      itemId: SCREEN_ALLOW_ID,
      action: 'allow-screen-recording',
      query: '',
    });
    assert.equal(asked, 1);
  });

  test('a second pick while one is under way is refused', async () => {
    let release = () => {};
    const feature = make({
      read: () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, text: 'a', engine: 'macos' });
        }),
    });
    const first = feature.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(feature.start(), /being picked/);
    release();
    await first;
    assert.deepEqual(copied, ['a']);
  });

  test('pictures a stopped core left are cleared', async () => {
    const feature = make();
    await feature.start();
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'left.png'), 'png');
    await feature.clearLeftovers();
    assert.equal(existsSync(folder), false);
  });
});
