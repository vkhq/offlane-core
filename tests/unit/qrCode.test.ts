// SPDX-License-Identifier: GPL-3.0-or-later
// QR codes: what fits in one, the escaping in a Wi-Fi joining code and the
// lengths its passwords may have, the helper's checks, and the feature
// with a pretend helper: where the text comes from, text too long for a
// code said so with nothing drawn, a network's code never copied as text,
// and a code saved under a new name, never over a file that is there.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  checkHelperRequest,
  checkHelperResult,
} from '../../shared/helper/checks';
import { APP_COMMANDS, checkRunRequest } from '../../shared/launcher/commands';
import {
  MAX_QR_BYTES,
  QR_CODE_COMMAND,
  QR_ROW_ID,
  qrActions,
  qrProblem,
  qrView,
  TOO_LONG,
  WIFI_QR_COMMAND,
  wifiCode,
  wifiEscape,
  wifiOf,
} from '../../shared/launcher/qrCode';
import { quicklinkItem } from '../../shared/launcher/quicklinks';
import type { RunResult } from '../../shared/launcher/types';
import type {
  FormResult,
  FormValues,
  LauncherView,
  ListView,
} from '../../shared/launcher/views';
import { QrCodes, type QrCodeDeps } from '../../src/launcher/features/qrCode';

describe('what fits in a QR code', () => {
  test('up to its bytes, counted as UTF-8', () => {
    assert.equal(qrProblem('a'.repeat(MAX_QR_BYTES)), null);
    assert.equal(qrProblem('a'.repeat(MAX_QR_BYTES + 1)), TOO_LONG);
    // Each of these is three bytes.
    assert.equal(qrProblem('नम'.repeat(388)), null);
    assert.equal(qrProblem('नम'.repeat(389)), TOO_LONG);
    assert.ok(qrProblem('   '));
  });
});

describe('Wi-Fi joining codes', () => {
  test('the characters that mean something are escaped', () => {
    assert.equal(wifiEscape('a;b,c:d"e\\f'), 'a\\;b\\,c\\:d\\"e\\\\f');
    assert.equal(wifiEscape('Café 5G'), 'Café 5G');
  });

  test('a network is written as phones read it', () => {
    assert.deepEqual(
      wifiCode({
        name: 'Home;Net',
        password: 'pa:ss,word"',
        security: 'WPA',
        hidden: false,
      }),
      { ok: true, code: 'WIFI:T:WPA;S:Home\\;Net;P:pa\\:ss\\,word\\";;' },
    );
    assert.deepEqual(
      wifiCode({
        name: 'Cafe',
        password: 'x',
        security: 'nopass',
        hidden: true,
      }),
      { ok: true, code: 'WIFI:T:nopass;S:Cafe;H:true;;' },
    );
    assert.deepEqual(
      wifiCode({
        name: 'Old',
        password: '12345',
        security: 'WEP',
        hidden: false,
      }),
      { ok: true, code: 'WIFI:T:WEP;S:Old;P:12345;;' },
    );
  });

  test('names and passwords of the wrong length are refused', () => {
    const errors = (network: Parameters<typeof wifiCode>[0]) => {
      const made = wifiCode(network);
      return made.ok ? {} : made.errors;
    };
    const base = {
      name: 'Home',
      password: 'longenough',
      security: 'WPA' as const,
      hidden: false,
    };
    assert.ok(errors({ ...base, name: '' }).name);
    assert.ok(errors({ ...base, name: 'n'.repeat(33) }).name);
    assert.ok(errors({ ...base, password: 'short' }).password);
    assert.ok(errors({ ...base, password: 'p'.repeat(64) }).password);
    assert.deepEqual(errors({ ...base, password: 'a'.repeat(64) }), {});
    assert.ok(
      errors({ ...base, security: 'WEP', password: '123456' }).password,
    );
  });

  test('a form’s values are read safely', () => {
    assert.deepEqual(
      wifiOf({ name: 'N', password: 'P', security: 'bogus', hidden: 'yes' }),
      { name: 'N', password: 'P', security: 'WPA', hidden: false },
    );
  });

  test('a network’s code is never offered as text', () => {
    assert.deepEqual(
      qrActions({ kind: 'wifi', network: 'Home', text: 'WIFI:…' }),
      ['copy-qr-code', 'save-qr-code'],
    );
    const view = qrView(
      { kind: 'wifi', network: 'Home', text: 'WIFI:T:WPA;S:Home;P:secret;;' },
      'AAAA',
    );
    assert.equal(JSON.stringify(view).includes('secret'), false);
  });
});

describe('the helper’s QR codes', () => {
  test('requests are text, and nothing else', () => {
    assert.deepEqual(checkHelperRequest('make-qr', { text: 'hi' }), {
      text: 'hi',
    });
    for (const bad of [{}, { text: '' }, { text: 'a', more: 1 }, { text: 7 }]) {
      assert.equal(checkHelperRequest('make-qr', bad), null);
    }
  });

  test('results are base64 PNGs of a sane size', () => {
    const asked = { text: 'hi' };
    assert.deepEqual(
      checkHelperResult('make-qr', asked, { png: 'iVBORw==', size: 1000 }),
      { png: 'iVBORw==', size: 1000 },
    );
    for (const bad of [
      { png: 'not base64!', size: 1000 },
      { png: '', size: 1000 },
      { png: 'iVBORw==', size: 0 },
      { png: 'A'.repeat(900_004), size: 1000 },
    ]) {
      assert.equal(checkHelperResult('make-qr', asked, bad), null);
    }
  });
});

describe('the commands and rows', () => {
  test('both commands are listed', () => {
    for (const command of [QR_CODE_COMMAND, WIFI_QR_COMMAND]) {
      assert.ok(APP_COMMANDS.some(({ id }) => id === command.id));
    }
  });

  test('a quicklink offers a code only when it takes nothing', () => {
    const plain = quicklinkItem({
      id: 'a',
      name: 'Site',
      arguments: [],
      icon: 'link',
    });
    assert.ok(plain.actions.includes('show-qr-code'));
    const filled = quicklinkItem({
      id: 'b',
      name: 'Search',
      arguments: [{ name: 'query' }],
      icon: 'link',
    });
    assert.equal(filled.actions.includes('show-qr-code'), false);
  });

  test('the code’s row is run only while it is shown', () => {
    const run = (has: boolean, action: string) =>
      checkRunRequest({ itemId: QR_ROW_ID, action, query: '' }, new Set(), {
        has: () => has,
      });
    assert.equal(run(false, 'copy-qr-code'), null);
    assert.ok(run(true, 'save-qr-code'));
    assert.equal(run(true, 'trash'), null);
  });
});

describe('Show as QR Code', () => {
  let folder: string;
  let drawn: string[];
  let copied: (string | Uint8Array)[];
  let revealed: string[];
  let pushed: LauncherView[];
  let submit: ((values: FormValues) => Promise<FormResult>) | null;

  beforeEach(async () => {
    folder = await realpath(await mkdtemp(path.join(tmpdir(), 'qr-code-')));
    drawn = [];
    copied = [];
    revealed = [];
    pushed = [];
    submit = null;
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const make = (from: {
    selected?: string | null;
    tab?: string | 'refused' | 'none';
    copied?: string;
    draw?: QrCodeDeps['draw'];
  }) => {
    const deps: QrCodeDeps = {
      draw:
        from.draw === undefined
          ? async (text) => {
              drawn.push(text);
              return { png: Buffer.from('png').toString('base64') };
            }
          : from.draw,
      selectedText: async () => from.selected ?? null,
      browserTab: async () => {
        if (from.tab === undefined || from.tab === 'none') {
          throw new Error('No browser is in front');
        }
        if (from.tab === 'refused') {
          return { kind: 'refused', browser: 'Safari' };
        }
        return { kind: 'tab', tab: { url: from.tab, title: 'Page' } } as never;
      },
      clipboardText: async () => from.copied ?? '',
      views: {
        push: (view) => {
          pushed.push(view);
          return { kind: 'push', viewId: 'v', view };
        },
        pushForm: (view, onSubmit) => {
          pushed.push(view);
          submit = onSubmit as typeof submit;
          return { kind: 'push', viewId: 'f', view };
        },
      },
      copy: async (text) => {
        copied.push(text);
      },
      copyPng: async (png) => {
        copied.push(png);
      },
      saveFolder: () => folder,
      reveal: (file) => {
        revealed.push(file);
      },
    };
    return new QrCodes(deps);
  };

  test('the selected text comes first', async () => {
    const codes = make({
      selected: 'Chosen',
      tab: 'https://example.com/',
      copied: 'Copied',
    });
    await codes.start();
    assert.deepEqual(drawn, ['Chosen']);
  });

  test('then the browser’s page, then what was copied', async () => {
    await make({ tab: 'https://example.com/', copied: 'Copied' }).start();
    await make({ tab: 'refused', copied: 'Copied' }).start();
    await make({ tab: 'none', copied: 'Copied' }).start();
    assert.deepEqual(drawn, ['https://example.com/', 'Copied', 'Copied']);
  });

  test('with nothing, a form; too long there says so', async () => {
    const codes = make({});
    const result = await codes.start();
    assert.equal(result.kind, 'push');
    assert.equal(pushed[0].type, 'form');
    assert.ok(submit);
    assert.deepEqual(await submit({ text: 'x'.repeat(MAX_QR_BYTES + 1) }), {
      kind: 'errors',
      errors: { text: TOO_LONG },
    });
    assert.deepEqual(drawn, []);
    await submit({ text: 'Typed' });
    assert.deepEqual(drawn, ['Typed']);
  });

  test('text too long for a code is said so, and nothing is drawn', async () => {
    await assert.rejects(
      make({ selected: 'x'.repeat(MAX_QR_BYTES + 1) }).start(),
      /Too long for a QR code/,
    );
    assert.deepEqual(drawn, []);
  });

  test('a Mac that can’t draw one says so', async () => {
    await assert.rejects(
      make({ selected: 'hi', draw: null }).start(),
      /can’t be made/,
    );
  });

  test('the code is shown large, and copied as a picture or text', async () => {
    const codes = make({ selected: 'Hello' });
    await codes.start();
    const view = pushed[0] as ListView;
    const row = view.sections[0].items[0];
    assert.equal(row.id, QR_ROW_ID);
    assert.ok(row.detail?.image?.startsWith('data:image/png;base64,'));
    assert.ok(codes.has(QR_ROW_ID));
    const run = (action: 'copy-qr-code' | 'copy-qr-text' | 'save-qr-code') =>
      codes.run({ kind: 'qr-code', itemId: QR_ROW_ID, action, query: '' });
    await run('copy-qr-code');
    await run('copy-qr-text');
    assert.deepEqual(copied, [Buffer.from('png'), 'Hello']);
    codes.stop();
    assert.equal(codes.has(QR_ROW_ID), false);
    await assert.rejects(run('copy-qr-code'), /isn’t offered/);
  });

  test('a network’s code is shown, never copied as text', async () => {
    const codes = make({});
    await codes.wifi();
    assert.ok(submit);
    const refused = await submit({
      name: 'Home',
      password: 'short',
      security: 'WPA',
      hidden: false,
    });
    assert.equal(refused.kind, 'errors');
    await submit({
      name: 'Home',
      password: 'longenough',
      security: 'WPA',
      hidden: false,
    });
    assert.deepEqual(drawn, ['WIFI:T:WPA;S:Home;P:longenough;;']);
    await assert.rejects(
      codes.run({
        kind: 'qr-code',
        itemId: QR_ROW_ID,
        action: 'copy-qr-text',
        query: '',
      }),
      /isn’t offered/,
    );
    assert.deepEqual(copied, []);
  });

  test('saved under a new name, never over a file there', async () => {
    await writeFile(path.join(folder, 'QR Code.png'), 'mine');
    const codes = make({ selected: 'Hello' });
    await codes.start();
    const result: RunResult = await codes.run({
      kind: 'qr-code',
      itemId: QR_ROW_ID,
      action: 'save-qr-code',
      query: '',
    });
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.deepEqual((await readdir(folder)).sort(), [
      'QR Code 2.png',
      'QR Code.png',
    ]);
    assert.deepEqual(revealed, [path.join(folder, 'QR Code 2.png')]);
  });
});
