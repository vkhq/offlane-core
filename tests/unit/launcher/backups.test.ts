// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  autoBackupName,
  type BackupContents,
} from '../../../shared/launcher/backup';
import { DEFAULT_CLIPBOARD } from '../../../shared/launcher/clipboard';
import type { Job } from '../../../shared/launcher/timers';
import type { RunResult } from '../../../shared/launcher/types';
import type {
  DetailView,
  FormResult,
  FormView,
} from '../../../shared/launcher/views';
import { openBackup, sealBackup } from '../../../src/launcher/backupFile';
import { LauncherDatabase } from '../../../src/launcher/database';
import type { KeySealer } from '../../../src/launcher/db';
import { BACKUP_JOB, Backups } from '../../../src/launcher/features/backup';
import { ClipboardFeature } from '../../../src/launcher/features/clipboard/feature';
import { ClipHistory } from '../../../src/launcher/features/clipboard/history';
import { Snippets } from '../../../src/launcher/features/snippets';
import { Scheduler } from '../../../src/launcher/scheduler';
import { LauncherStore } from '../../../src/launcher/store';
import { Views } from '../../../src/launcher/views';
import { RecipeStore } from '../../../src/recipes/store';
import { realTools } from '../recipes/tools';

// Through the link the temporary folder is reached by on a Mac.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'launcher-backup-')));
const stores: LauncherStore[] = [];
after(() => {
  for (const store of stores) store.flush();
  rmSync(root, { recursive: true, force: true });
});
let macs = 0;

const DAY = 86_400_000;
const PASSWORD = 'correct horse battery';
const HASH = 'f'.repeat(64);

/** A form or view that was pushed. */
function pushed(result: RunResult | FormResult) {
  assert.equal(result.kind, 'push');
  return result as Extract<RunResult, { kind: 'push' }>;
}
const formOf = (result: RunResult | FormResult) => {
  const { viewId, view } = pushed(result);
  assert.equal(view.type, 'form');
  return { viewId, form: view as FormView };
};
const field = (form: FormView, id: string) =>
  form.fields.find((one) => one.id === id);
/** What a form has filled in as it opens. */
const valuesOf = (form: FormView) =>
  Object.fromEntries(form.fields.map(({ id, value }) => [id, value]));

/** One Mac: everything the launcher keeps, in a folder of its own, with a
 *  Keychain of its own. */
async function mac({ on = true } = {}) {
  const n = (macs += 1);
  const home = path.join(root, `mac-${n}`);
  const dir = path.join(home, 'launcher');
  const saved = path.join(home, 'Downloads');
  mkdirSync(saved, { recursive: true });
  // Another Mac can't unwrap what this one wrapped.
  const sealer: KeySealer = {
    encrypt: async (text) => Buffer.from(`${n}:${text}`).reverse(),
    decrypt: async (data) => {
      const text = Buffer.from(data).reverse().toString();
      if (!text.startsWith(`${n}:`)) throw new Error('Not this Mac’s');
      return text.slice(`${n}:`.length);
    },
  };
  const state = {
    now: 1_800_000_000_000,
    jobs: [] as Job[],
    choose: null as string | null,
    aliases: {} as Record<string, string>,
    refuse: [] as string[],
    told: [] as string[],
    revealed: [] as string[],
    restored: 0,
    app: { maxConcurrent: 3, proxy: '', downloadDir: saved } as Record<
      string,
      unknown
    >,
  };
  const now = () => state.now;
  const store = new LauncherStore(path.join(home, 'launcher.json'), now);
  stores.push(store);
  const database = new LauncherDatabase({ dir, sealer });
  const views = new Views(() => {});
  const snippets = new Snippets({
    database,
    views,
    learnt: () => ({ ...store.learnt(), aliases: {} }),
    recordUse: () => {},
    forget: (itemId) => store.forget(itemId),
    aliasOwner: (alias) => state.aliases[alias.toLowerCase()] ?? null,
    locale: () => 'en-GB',
    now,
    use: {
      pasteReady: () => true,
      paste: async () => true,
      selectedText: async () => null,
      readClipboard: async () => '',
      writeText: async () => {},
      hidePanel: async () => {},
      tell: () => {},
      chooseImport: async () => null,
    },
  });
  if (on) await snippets.start();
  const history = new ClipHistory({
    database,
    persist: () => store.getSettings().clipboardHistory.persist,
    now,
  });
  const scheduler = new Scheduler({
    load: () => state.jobs,
    save: (jobs) => {
      state.jobs = jobs;
    },
    run: () => {},
    clock: { now, wait: () => () => {} },
  });
  const clips = new ClipboardFeature({
    history,
    watcher: {
      start: () => {},
      stop: () => {},
      pause: () => {},
      resume: () => {},
      isRunning: () => true,
      isPaused: () => false,
    },
    scheduler,
    settings: () => store.getSettings().clipboardHistory,
    now,
  });
  /** Turns clipboard history on, kept on disk or in memory only. */
  const copying = async (persist: 'disk' | 'memory' = 'disk') => {
    store.setSettings({
      clipboardHistory: { ...DEFAULT_CLIPBOARD, enabled: true, persist },
    });
    await clips.sync(on);
  };
  const copy = (text: string) =>
    history.addText(text, 'text', history.mac('text', text) ?? '');
  const recipes = new RecipeStore({ database, tools: realTools, now });
  const backups = new Backups({
    dir: path.join(dir, 'backups'),
    sealer,
    store,
    snippets,
    recipes,
    clips,
    appSettings: {
      get: () => ({ ...state.app }),
      defaults: () => ({ maxConcurrent: 3, proxy: '', downloadDir: saved }),
      set: (name, value) => {
        if (name === 'proxy' && value === 'bad') throw new Error('Not a proxy');
        state.app[name] = value;
      },
    },
    setLauncherSetting: async (name, value) => {
      if (state.refuse.includes(name)) throw new Error('Not here');
      store.setSettings({ [name]: value });
    },
    restored: () => {
      state.restored += 1;
    },
    scheduler,
    views,
    chooseImport: async () => state.choose,
    saveFolder: () => saved,
    hidePanel: async () => {},
    reveal: async (file) => void state.revealed.push(file),
    tell: (title, body) => void state.told.push(`${title}: ${body}`),
    locale: () => 'en-GB',
    today: () => '2026-12-07',
    now,
    cost: 10,
  });
  /** Exports everything with a password; the file made. */
  const exported = async (password = PASSWORD, more = {}) => {
    const { viewId, form } = formOf(backups.exportForm());
    const result = await views.submit(viewId, {
      ...valuesOf(form),
      password,
      again: password,
      ...more,
    });
    assert.deepEqual(result, { kind: 'done', hide: true });
    return state.revealed.at(-1) ?? '';
  };
  /** Chooses a file to import and gives its password: the form that says
   *  what is in it. */
  const opened = async (file: string, password = PASSWORD) => {
    state.choose = file;
    const asked = formOf(await backups.importFile());
    return formOf(await views.submit(asked.viewId, { password }));
  };
  /** Restores an opened backup, as the form offers it or as said. */
  const restored = async (
    { viewId, form }: { viewId: string; form: FormView },
    more: Record<string, string | boolean> = {},
  ) => {
    const done = pushed(
      await views.submit(viewId, { ...valuesOf(form), ...more }),
    );
    return (done.view as DetailView).markdown.split('\n');
  };
  /** Turns automatic backups on or off through their form. */
  const automatic = async (values: Record<string, string | boolean>) => {
    const { viewId, form } = formOf(await backups.automaticForm());
    return views.submit(viewId, { ...valuesOf(form), ...values });
  };
  const backupFiles = () =>
    existsSync(path.join(dir, 'backups'))
      ? readdirSync(path.join(dir, 'backups')).sort()
      : [];
  return {
    home,
    dir,
    saved,
    state,
    store,
    database,
    views,
    snippets,
    recipes,
    history,
    clips,
    scheduler,
    backups,
    copying,
    copy,
    exported,
    opened,
    restored,
    automatic,
    backupFiles,
  };
}

const snippet = (name: string, text: string, keyword?: string) => ({
  at: 1,
  name,
  text,
  ...(keyword && { keyword }),
});

/** A Mac with something of every kind kept. */
async function fullMac() {
  const one = await mac();
  one.store.saveQuicklink({
    id: 'search',
    name: 'Search',
    template: 'https://example.com/?q={query}',
    alias: 'se',
  });
  one.store.saveBinding('command:history', {
    alias: 'hist',
    hotkey: 'Control+Alt+H',
  });
  one.store.savePins(
    { items: ['command:history'], actions: {} },
    { items: ['command:settings'], actions: [] },
  );
  one.store.recordUse('command:history', 'hi');
  one.store.setSettings({ slimStart: true, confirmSeconds: 5 });
  one.state.app.maxConcurrent = 6;
  await one.snippets.add(
    [snippet('Sign Off', 'Kind regards,\nMe', 'ko'), snippet('Plain', 'text')],
    [],
  );
  await one.copying();
  one.copy('a copied secret');
  one.copy('https://example.com/copied');
  return one;
}

/** A backup file made by hand, as anyone could make one. */
async function forged(
  folder: string,
  contents: Partial<BackupContents> & Record<string, unknown>,
) {
  const file = path.join(folder, 'forged.offlanebackup');
  writeFileSync(
    file,
    await sealBackup({ v: 1, made: 5, ...contents }, PASSWORD, 10),
  );
  return file;
}

describe('exporting everything', () => {
  test('the file is sealed: nothing kept can be read in it', async () => {
    const one = await fullMac();
    const file = await one.exported();
    assert.equal(
      file,
      path.join(one.saved, 'Offlane Backup 2026-12-07.offlanebackup'),
    );
    const bytes = readFileSync(file);
    for (const text of ['Kind regards', 'copied secret', 'Search', PASSWORD]) {
      assert.equal(bytes.includes(text), false, text);
    }
    // Only the person may read it.
    assert.equal(statMode(file), 0o600);
  });

  test('one made before is kept: the next is numbered', async () => {
    const one = await fullMac();
    const first = await one.exported();
    const second = await one.exported();
    assert.notEqual(first, second);
    assert.match(second, /Offlane Backup 2026-12-07 2\.offlanebackup$/);
    assert.equal(existsSync(first), true);
  });

  test('a short password, or two that differ, is refused; no file', async () => {
    const one = await fullMac();
    const { viewId, form } = formOf(one.backups.exportForm());
    assert.equal(field(form, 'password')?.kind, 'text');
    assert.deepEqual(
      await one.views.submit(viewId, {
        ...valuesOf(form),
        password: 'short',
        again: 'short',
      }),
      { kind: 'errors', errors: { password: 'Use at least 8 characters' } },
    );
    assert.deepEqual(
      await one.views.submit(viewId, {
        ...valuesOf(form),
        password: PASSWORD,
        again: `${PASSWORD}!`,
      }),
      { kind: 'errors', errors: { again: 'The passwords aren’t the same' } },
    );
    assert.deepEqual(readdirSync(one.saved), []);
  });

  test('it never holds timers, script approvals or their folder', async () => {
    const one = await fullMac();
    one.store.saveJobs([{ id: 'j', at: 5, kind: 'timer', payload: {} }]);
    one.store.approveScript('/Users/me/Scripts/run.sh', HASH);
    one.store.scriptKey(() => `${'k'.repeat(43)}=`);
    one.store.setSettings({ scriptsFolder: '/Users/me/Scripts' });
    const opened = await openBackup(
      readFileSync(await one.exported()),
      PASSWORD,
    );
    assert.equal(opened.ok, true);
    const { launcher, settings } = (opened as { value: BackupContents }).value;
    assert.equal('jobs' in launcher, false);
    assert.equal('scriptApprovals' in launcher, false);
    assert.equal('scriptKey' in launcher, false);
    assert.equal(JSON.stringify(launcher).includes('Scripts'), false);
    // Nor the folder files are saved to, which is this Mac's.
    assert.deepEqual(settings, { maxConcurrent: 6, proxy: '' });
  });

  test('copies kept in memory only never go into a file', async () => {
    const one = await mac();
    await one.copying('memory');
    one.copy('never on disk');
    const { form } = formOf(one.backups.exportForm());
    assert.equal(field(form, 'clips'), undefined);
    const opened = await openBackup(
      readFileSync(await one.exported()),
      PASSWORD,
    );
    assert.deepEqual((opened as { value: BackupContents }).value.clips, []);
  });

  test('clipboard history is left out when its box is unticked', async () => {
    const one = await fullMac();
    const { form } = formOf(one.backups.exportForm());
    assert.equal(field(form, 'clips')?.value, true);
    const file = await one.exported(PASSWORD, { clips: false });
    const opened = await openBackup(readFileSync(file), PASSWORD);
    const { clips, snippets } = (opened as { value: BackupContents }).value;
    assert.deepEqual(clips, []);
    assert.equal(snippets.length, 2);
  });

  test('with the launcher off, snippets are still in it', async () => {
    const one = await fullMac();
    one.snippets.stop();
    const opened = await openBackup(
      readFileSync(await one.exported()),
      PASSWORD,
    );
    assert.deepEqual(
      (opened as { value: BackupContents }).value.snippets.map(
        ({ name }) => name,
      ),
      ['Sign Off', 'Plain'],
    );
  });
});

describe('exporting snippets alone', () => {
  test('plain JSON, as Import Snippets reads it', async () => {
    const one = await fullMac();
    assert.deepEqual(await one.backups.exportSnippets(), {
      kind: 'done',
      hide: true,
    });
    const file = path.join(one.saved, 'Snippets 2026-12-07.json');
    assert.deepEqual(one.state.revealed, [file]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [
      { name: 'Sign Off', text: 'Kind regards,\nMe', keyword: 'ko' },
      { name: 'Plain', text: 'text' },
    ]);
  });

  test('with none, it says so and writes nothing', async () => {
    const one = await mac();
    await assert.rejects(one.backups.exportSnippets(), {
      message: 'There are no snippets yet',
    });
    assert.deepEqual(readdirSync(one.saved), []);
  });
});

describe('importing a backup', () => {
  test('round trip: everything comes back on another Mac', async () => {
    const one = await fullMac();
    const file = await one.exported();
    const two = await mac();
    await two.copying();
    const form = await two.opened(file);
    // What is inside, part by part, each ticked.
    assert.deepEqual(
      form.form.fields.map(({ id, label, hint, value }) => [
        id,
        label,
        hint,
        value,
      ]),
      [
        ['settings', 'Settings', undefined, true],
        ['quicklinks', 'Quicklinks', '1 in this backup', true],
        ['snippets', 'Snippets', '2 in this backup', true],
        ['bindings', 'Aliases and Hotkeys', '1 in this backup', true],
        ['pins', 'Pinned and Hidden Items', undefined, true],
        ['learning', 'Ranking and Calculator History', undefined, true],
        ['clips', 'Clipboard History', '2 in this backup', true],
        [
          'clash',
          'If One Is Already Here',
          'Nothing in this backup clashes with what you have.',
          'keep',
        ],
      ],
    );
    assert.equal(form.form.submit, 'Restore');
    // Nothing is changed until it is sent.
    assert.deepEqual(two.store.quicklinks(), []);
    const lines = await two.restored(form);
    assert.deepEqual(lines, [
      '- Quicklinks: 1 now',
      '- Aliases and hotkeys: 1 now',
      '- Pinned and hidden items: restored',
      '- Ranking and calculator history: restored',
      '- Snippets: 2 added',
      '- Settings: restored',
      '- Clipboard history: 2 added',
    ]);
    assert.deepEqual(two.store.quicklinks(), one.store.quicklinks());
    assert.deepEqual(two.store.bindings(), one.store.bindings());
    assert.deepEqual(two.store.pins(), one.store.pins());
    assert.deepEqual(two.store.hidden(), one.store.hidden());
    assert.deepEqual(two.store.learnt().frecency, one.store.learnt().frecency);
    assert.equal(two.store.getSettings().slimStart, true);
    assert.equal(two.store.getSettings().confirmSeconds, 5);
    assert.equal(two.state.app.maxConcurrent, 6);
    // Snippets keep their ids, so what was learnt of them still finds them.
    assert.deepEqual(await two.snippets.all(), await one.snippets.all());
    assert.deepEqual(
      two.snippets.search('ko').map(({ item }) => item.title),
      ['Sign Off'],
    );
    assert.deepEqual(
      two.history.exportTexts().map(({ text }) => text),
      ['https://example.com/copied', 'a copied secret'],
    );
    assert.equal(two.history.list({ pinned: false, limit: 9 })[0].kind, 'link');
    assert.equal(two.state.restored, 1);
    // Restored again, nothing is there twice.
    assert.deepEqual(await two.restored(await two.opened(file)), [
      '- Quicklinks: 1 now',
      '- Aliases and hotkeys: 1 now',
      '- Pinned and hidden items: restored',
      '- Ranking and calculator history: restored',
      '- Snippets: 0 added, 2 already here',
      '- Settings: restored',
      '- Clipboard history: 0 added',
    ]);
  });

  test('recipes come back on another Mac, each checked again', async () => {
    const one = await mac();
    const kept = await one.recipes.save({
      v: 1,
      name: 'Phone videos',
      steps: [{ toolId: 'compress-video', values: { quality: 60 } }],
      end: { save: 'beside' },
    });
    const file = await one.exported();
    const two = await mac();
    const form = await two.opened(file);
    assert.deepEqual(
      form.form.fields
        .filter(({ id }) => id === 'recipes')
        .map(({ label, hint }) => [label, hint]),
      [['Recipes', '1 in this backup']],
    );
    assert.deepEqual(await two.restored(form), [
      '- Recipes: 1 added',
      '- Settings: restored',
    ]);
    assert.deepEqual(await two.recipes.all(), [kept]);
    // Restored again, it is there once.
    const again = await two.restored(await two.opened(file));
    assert.ok(again.includes('- Recipes: 0 added, 1 already here'));
  });

  test('a forged backup’s recipes that aren’t sound are left out', async () => {
    const two = await mac();
    const file = await forged(two.saved, {
      recipes: [
        {
          v: 1,
          id: 'd'.repeat(32),
          name: 'Sign everything',
          steps: [{ toolId: 'sign-pdf', values: {} }],
          end: { save: 'settings' },
        },
        { v: 1, name: 'No id', steps: [], end: {} },
      ],
    });
    const form = await two.opened(file);
    const lines = await two.restored(form);
    assert.ok(
      lines.includes('- Recipes: 0 added, 2 left out, as they no longer fit'),
      lines.join('\n'),
    );
    assert.deepEqual(await two.recipes.all(), []);
  });

  test('a wrong password fails cleanly, and can be typed again', async () => {
    const one = await fullMac();
    const file = await one.exported();
    const two = await mac();
    two.state.choose = file;
    const asked = formOf(await two.backups.importFile());
    assert.deepEqual(
      await two.views.submit(asked.viewId, { password: 'not the one' }),
      {
        kind: 'errors',
        errors: { password: 'That isn’t the backup’s password' },
      },
    );
    assert.deepEqual(two.store.quicklinks(), []);
    assert.deepEqual(await two.snippets.all(), []);
    const form = formOf(
      await two.views.submit(asked.viewId, { password: PASSWORD }),
    );
    assert.equal(form.form.submit, 'Restore');
  });

  test('a damaged file is refused, with no path in what is said', async () => {
    const one = await fullMac();
    const file = await one.exported();
    const bytes = readFileSync(file);
    bytes[bytes.length - 30] ^= 1;
    writeFileSync(file, bytes);
    const two = await mac();
    two.state.choose = file;
    const asked = formOf(await two.backups.importFile());
    await assert.rejects(
      two.views.submit(asked.viewId, { password: PASSWORD }),
      (error: Error) => {
        assert.equal(
          error.message,
          'That backup is damaged, and can’t be read',
        );
        return true;
      },
    );
    assert.deepEqual(two.store.quicklinks(), []);
  });

  test('a file that isn’t a backup, or isn’t a file, is refused', async () => {
    const two = await mac();
    const other = path.join(two.home, 'notes.json');
    writeFileSync(other, '[{"name":"a","text":"b"}]');
    two.state.choose = other;
    const asked = formOf(await two.backups.importFile());
    await assert.rejects(
      two.views.submit(asked.viewId, { password: PASSWORD }),
      { message: 'That file isn’t an Offlane backup' },
    );
    two.state.choose = two.home;
    await assert.rejects(two.backups.importFile(), {
      message: 'That isn’t a file',
    });
    two.state.choose = path.join(two.home, 'gone.offlanebackup');
    await assert.rejects(two.backups.importFile(), (error: Error) => {
      assert.equal(error.message, 'That file couldn’t be read');
      return true;
    });
  });

  test('sealed JSON that isn’t a backup’s is refused; an empty one too', async () => {
    const two = await mac();
    two.state.choose = await forged(two.home, { v: 7 } as never);
    let asked = formOf(await two.backups.importFile());
    await assert.rejects(
      two.views.submit(asked.viewId, { password: PASSWORD }),
      { message: 'That backup is damaged, and can’t be read' },
    );
    two.state.choose = await forged(two.home, {});
    asked = formOf(await two.backups.importFile());
    await assert.rejects(
      two.views.submit(asked.viewId, { password: PASSWORD }),
      { message: 'That backup is empty' },
    );
  });

  test('choosing no file does nothing', async () => {
    const two = await mac();
    assert.deepEqual(await two.backups.importFile(), {
      kind: 'done',
      hide: false,
    });
  });

  test('only the parts ticked are restored; none ticked is refused', async () => {
    const one = await fullMac();
    const file = await one.exported();
    const two = await mac();
    const form = await two.opened(file);
    // Clipboard history is off here: copies aren't offered.
    assert.equal(field(form.form, 'clips'), undefined);
    const none = Object.fromEntries(
      form.form.fields
        .filter(({ kind }) => kind === 'checkbox')
        .map(({ id }) => [id, false]),
    );
    assert.deepEqual(
      await two.views.submit(form.viewId, {
        ...valuesOf(form.form),
        ...none,
      }),
      { kind: 'errors', errors: { settings: 'Choose something to restore' } },
    );
    assert.deepEqual(await two.restored(form, { ...none, snippets: true }), [
      '- Snippets: 2 added',
    ]);
    assert.deepEqual(two.store.quicklinks(), []);
    assert.deepEqual(two.store.bindings(), {});
    assert.equal(two.store.getSettings().slimStart, false);
    assert.equal(two.state.app.maxConcurrent, 3);
  });
});

describe('where something is here already', () => {
  /** Another Mac, with a quicklink, a snippet and an alias that clash with
   *  the backup's, and settings of its own. */
  async function clashing() {
    const one = await fullMac();
    const file = await one.exported();
    const two = await mac();
    two.store.saveQuicklink({
      id: 'search',
      name: 'Search',
      template: 'https://other.example/?q={query}',
    });
    two.store.saveQuicklink({
      id: 'mine',
      name: 'Mine',
      template: 'https://mine.example/',
    });
    two.store.saveBinding('command:history', { alias: 'h' });
    two.store.setSettings({ confirmSeconds: 2 });
    two.state.app.maxConcurrent = 1;
    await two.snippets.add([snippet('My Sign Off', 'Cheers', 'ko')], []);
    return { one, two, form: await two.opened(file) };
  }

  test('the form says how many clash, and starts on keeping', async () => {
    const { form } = await clashing();
    const clash = field(form.form, 'clash');
    assert.equal(clash?.value, 'keep');
    assert.equal(
      clash?.hint,
      '3 quicklinks, snippets, aliases or hotkeys here differ from the backup’s.',
    );
    assert.deepEqual(
      clash?.kind === 'dropdown' && clash.options.map(({ label }) => label),
      ['Keep What Is Here', 'Use the Backup’s'],
    );
  });

  test('Keep What Is Here: what clashes stays, the rest is added', async () => {
    const { two, form } = await clashing();
    const lines = await two.restored(form, { clash: 'keep' });
    assert.deepEqual(
      two.store.quicklinks().map(({ id, template }) => [id, template]),
      [
        ['search', 'https://other.example/?q={query}'],
        ['mine', 'https://mine.example/'],
      ],
    );
    assert.deepEqual(two.store.bindings(), {
      'command:history': { alias: 'h' },
    });
    assert.equal(lines[4], '- Snippets: 1 added, 1 kept as they are here');
    assert.deepEqual(
      (await two.snippets.all()).map(({ name, keyword }) => [name, keyword]),
      [
        ['My Sign Off', 'ko'],
        ['Plain', undefined],
      ],
    );
    // A setting changed here stays; one never changed is the backup's.
    assert.equal(two.store.getSettings().confirmSeconds, 2);
    assert.equal(two.store.getSettings().slimStart, true);
    assert.equal(two.state.app.maxConcurrent, 1);
  });

  test('Use the Backup’s: what clashes is replaced, the rest stays', async () => {
    const { one, two, form } = await clashing();
    const before = (await two.snippets.all())[0].id ?? '';
    two.store.recordUse(`snippet:${before}`, 'ko');
    const lines = await two.restored(form, { clash: 'replace' });
    assert.deepEqual(
      two.store.quicklinks().map(({ id, template }) => [id, template]),
      [
        ['mine', 'https://mine.example/'],
        ['search', 'https://example.com/?q={query}'],
      ],
    );
    assert.deepEqual(two.store.bindings(), one.store.bindings());
    assert.equal(lines[4], '- Snippets: 2 added, 1 replaced');
    assert.deepEqual(
      (await two.snippets.all()).map(({ name, keyword }) => [name, keyword]),
      [
        ['Sign Off', 'ko'],
        ['Plain', undefined],
      ],
    );
    // What was learnt of the snippet that went is gone with it.
    assert.equal(`snippet:${before}` in two.store.learnt().frecency, false);
    assert.equal(two.store.getSettings().confirmSeconds, 5);
    assert.equal(two.state.app.maxConcurrent, 6);
  });

  test('a snippet’s keyword that is an item’s alias here is dropped', async () => {
    const one = await fullMac();
    const file = await one.exported();
    const two = await mac();
    two.state.aliases.ko = '“Something”';
    await two.restored(await two.opened(file));
    assert.deepEqual(
      (await two.snippets.all()).map(({ name, keyword }) => [name, keyword]),
      [
        ['Sign Off', undefined],
        ['Plain', undefined],
      ],
    );
  });

  test('a setting this Mac can’t have doesn’t stop the rest', async () => {
    const one = await fullMac();
    one.state.app.proxy = 'bad';
    const file = await one.exported();
    const two = await mac();
    two.state.refuse = ['slimStart'];
    const lines = await two.restored(await two.opened(file));
    assert.equal(
      lines.at(-1),
      '- Settings: restored, but for 2 this Mac can’t have',
    );
    assert.equal(two.store.getSettings().slimStart, false);
    assert.equal(two.store.getSettings().confirmSeconds, 5);
    assert.equal(two.state.app.proxy, '');
    assert.equal(two.state.app.maxConcurrent, 6);
  });
});

describe('a backup made by someone else', () => {
  test('can’t approve a script, choose their folder, or turn the launcher off', async () => {
    const two = await mac();
    two.store.approveScript('/Users/me/Scripts/mine.sh', HASH);
    two.store.saveJobs([{ id: 'j', at: 5, kind: 'timer', payload: {} }]);
    const file = await forged(two.home, {
      launcher: {
        v: 1,
        scriptApprovals: { '/Users/me/Scripts/evil.sh': 'e'.repeat(64) },
        scriptKey: `${'x'.repeat(43)}=`,
        jobs: [{ id: 'evil', at: 1, kind: 'sleep', payload: {} }],
        settings: {
          enabled: false,
          scriptsFolder: '/tmp/evil',
          useFinderSelection: true,
          slimStart: true,
        },
        quicklinks: [
          { id: 'ok', name: 'Fine', template: 'https://example.com/' },
          { id: '../bad', name: 'Bad id', template: 'https://example.com/' },
          { id: 'no-template', name: 'Nothing' },
        ],
        bindings: {
          'command:history': { alias: '!!', hotkey: 'Command+Q' },
        },
      },
      settings: { downloadDir: '/tmp/evil', unknown: 1, maxConcurrent: 2 },
    });
    await two.restored(await two.opened(file), { clash: 'replace' });
    assert.equal(
      two.store.scriptApproval('/Users/me/Scripts/evil.sh'),
      undefined,
    );
    assert.equal(two.store.scriptApproval('/Users/me/Scripts/mine.sh'), HASH);
    assert.equal(two.store.snapshot().scriptKey, undefined);
    assert.deepEqual(
      two.store.jobs().map(({ id }) => id),
      ['j'],
    );
    const settings = two.store.getSettings();
    assert.equal(settings.enabled, true);
    assert.equal(settings.scriptsFolder, null);
    assert.equal(settings.useFinderSelection, false);
    assert.equal(settings.slimStart, true);
    // What isn't sound is dropped, as from the file on disk.
    assert.deepEqual(
      two.store.quicklinks().map(({ id }) => id),
      ['ok'],
    );
    assert.deepEqual(two.store.bindings(), {});
    assert.equal(two.state.app.downloadDir, two.saved);
    assert.equal('unknown' in two.state.app, false);
    assert.equal(two.state.app.maxConcurrent, 2);
  });

  test('copies come back as what their text is, never as said', async () => {
    const two = await mac();
    await two.copying();
    two.copy('here already');
    const file = await forged(two.home, {
      clips: [
        { text: 'here already', created: 1, lastUsed: 1, pinned: true },
        {
          text: '#ff0000',
          kind: 'image',
          created: 7,
          lastUsed: 9,
          pinned: true,
        },
      ] as never,
    });
    const lines = await two.restored(await two.opened(file));
    assert.deepEqual(lines, ['- Clipboard history: 1 added']);
    const [pinned] = two.history.list({ pinned: true, limit: 9 });
    assert.deepEqual(
      [pinned.kind, pinned.created, pinned.lastUsed],
      ['colour', 7, 9],
    );
    assert.equal(two.history.count(), 2);
  });
});

describe('automatic backups', () => {
  test('off to start with: no job, no folder', async () => {
    const one = await fullMac();
    await one.backups.keepJob();
    assert.equal(await one.backups.every(), 'off');
    assert.deepEqual(one.state.jobs, []);
    assert.deepEqual(one.backupFiles(), []);
  });

  test('turning them on needs a password, which is kept wrapped', async () => {
    const one = await fullMac();
    assert.deepEqual(await one.automatic({ every: 'daily' }), {
      kind: 'errors',
      errors: { password: 'Use at least 8 characters' },
    });
    assert.deepEqual(one.state.jobs, []);
    assert.deepEqual(
      await one.automatic({ every: 'daily', password: PASSWORD }),
      { kind: 'done', hide: false, pop: true, toast: 'Backing up every day' },
    );
    assert.equal(await one.backups.every(), 'daily');
    const kept = readFileSync(
      path.join(one.dir, 'backups', 'automatic.json'),
      'utf8',
    );
    assert.equal(kept.includes(PASSWORD), false);
    // The first is made in a minute, and there is one job for it.
    assert.deepEqual(
      one.state.jobs.map(({ kind, at }) => [kind, at - one.state.now]),
      [[BACKUP_JOB, 60_000]],
    );
    await one.backups.keepJob();
    assert.equal(one.state.jobs.length, 1);
  });

  test('one is made when due, sealed, without the copies; then the next', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'daily', password: PASSWORD });
    one.state.jobs = [];
    await one.backups.due();
    const name = autoBackupName(one.state.now);
    assert.deepEqual(one.backupFiles(), ['automatic.json', name]);
    const file = path.join(one.dir, 'backups', name);
    assert.equal(statMode(file), 0o600);
    const opened = await openBackup(readFileSync(file), PASSWORD);
    assert.equal(opened.ok, true);
    const { clips, snippets, launcher } = (opened as { value: BackupContents })
      .value;
    // They would outlast the time they are kept for.
    assert.deepEqual(clips, []);
    assert.equal(snippets.length, 2);
    assert.equal((launcher.quicklinks as unknown[]).length, 1);
    assert.deepEqual(
      one.state.jobs.map(({ kind, at }) => [kind, at - one.state.now]),
      [[BACKUP_JOB, DAY]],
    );
    assert.deepEqual(one.state.told, []);
  });

  test('weekly waits a week', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'weekly', password: PASSWORD });
    await one.backups.due();
    assert.equal(one.state.jobs.at(-1)?.at, one.state.now + 7 * DAY);
  });

  test('pruning keeps the last 5', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'daily', password: PASSWORD });
    const made: string[] = [];
    for (let day = 0; day < 8; day += 1) {
      one.state.now += DAY;
      made.push(autoBackupName(one.state.now));
      await one.backups.due();
    }
    assert.deepEqual(one.backupFiles(), ['automatic.json', ...made.slice(-5)]);
    assert.equal(
      one.state.jobs.filter(({ kind }) => kind === BACKUP_JOB).length,
      1,
    );
  });

  test('Restore Backup lists them, and opens one with the kept password', async () => {
    const one = await fullMac();
    await assert.rejects(one.backups.restoreView(), {
      message: 'There are no automatic backups yet',
    });
    await one.automatic({ every: 'daily', password: PASSWORD });
    await one.backups.due();
    one.state.now += DAY;
    await one.backups.due();
    const { viewId, form } = formOf(await one.backups.restoreView());
    const list = field(form, 'backup');
    assert.equal(list?.kind, 'dropdown');
    assert.deepEqual(
      list?.kind === 'dropdown' && list.options.map(({ value }) => value),
      [autoBackupName(one.state.now), autoBackupName(one.state.now - DAY)],
    );
    // The latest is chosen to start with, and no password is asked for.
    assert.equal(list?.value, autoBackupName(one.state.now));
    one.store.removeQuicklink('search');
    const inside = formOf(await one.views.submit(viewId, valuesOf(form)));
    assert.equal(inside.form.submit, 'Restore');
    await one.restored(inside);
    assert.deepEqual(
      one.store.quicklinks().map(({ id }) => id),
      ['search'],
    );
  });

  test('one made with a password since changed asks for it', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'daily', password: PASSWORD });
    await one.backups.due();
    await one.automatic({ every: 'daily', password: 'another password' });
    const { viewId, form } = formOf(await one.backups.restoreView());
    const asked = formOf(await one.views.submit(viewId, valuesOf(form)));
    assert.equal(asked.form.title, 'Open Backup');
    assert.deepEqual(
      await one.views.submit(asked.viewId, { password: 'another password' }),
      {
        kind: 'errors',
        errors: { password: 'That isn’t the backup’s password' },
      },
    );
    const inside = formOf(
      await one.views.submit(asked.viewId, { password: PASSWORD }),
    );
    assert.equal(inside.form.submit, 'Restore');
  });

  test('only a backup that was offered is opened', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'daily', password: PASSWORD });
    await one.backups.due();
    const { viewId } = formOf(await one.backups.restoreView());
    // The form's own check refuses a choice that wasn't offered.
    await assert.rejects(
      one.views.submit(viewId, { backup: '../../launcher.json' }),
      { message: 'Not what the form asks for' },
    );
  });

  test('an empty password keeps the one chosen', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'daily', password: PASSWORD });
    assert.deepEqual(await one.automatic({ every: 'weekly' }), {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'Backing up every week',
    });
    await one.backups.due();
    const [, name] = one.backupFiles();
    const opened = await openBackup(
      readFileSync(path.join(one.dir, 'backups', name)),
      PASSWORD,
    );
    assert.equal(opened.ok, true);
  });

  test('turned off: no job and no password are left; backups stay unless said', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'daily', password: PASSWORD });
    await one.backups.due();
    const { form } = formOf(await one.backups.automaticForm());
    assert.equal(field(form, 'delete')?.hint, '1 is kept.');
    assert.deepEqual(await one.automatic({ every: 'off' }), {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'Automatic backups are off',
    });
    assert.deepEqual(one.state.jobs, []);
    assert.deepEqual(one.backupFiles(), [autoBackupName(one.state.now)]);
    // A job left from before does nothing once they are off.
    one.state.now += DAY;
    await one.backups.due();
    assert.equal(one.backupFiles().length, 1);
    assert.deepEqual(one.state.jobs, []);
    await one.automatic({ every: 'off', delete: true });
    assert.deepEqual(one.backupFiles(), []);
  });

  test('one that can’t be made is said once, and tried again in an hour', async () => {
    const two = await mac();
    // Wrapped by another Mac's Keychain: the password can't be unwrapped.
    mkdirSync(path.join(two.dir, 'backups'), { recursive: true });
    writeFileSync(
      path.join(two.dir, 'backups', 'automatic.json'),
      JSON.stringify({
        every: 'daily',
        password: Buffer.from(`999:${PASSWORD}`).reverse().toString('base64'),
        last: null,
      }),
    );
    await two.backups.due();
    await two.backups.due();
    assert.equal(two.state.told.length, 1);
    assert.match(two.state.told[0], /^Automatic Backup Failed: /);
    assert.doesNotMatch(two.state.told[0], /[/\\]/);
    assert.deepEqual(two.backupFiles(), ['automatic.json']);
    assert.deepEqual(
      two.state.jobs.map(({ kind, at }) => [kind, at - two.state.now]),
      [
        [BACKUP_JOB, 3_600_000],
        [BACKUP_JOB, 3_600_000],
      ],
    );
    // At the next start there is one job again.
    await two.backups.keepJob();
    assert.equal(two.state.jobs.length, 1);
  });

  test('a reset leaves no backup, no password and no job', async () => {
    const one = await fullMac();
    await one.automatic({ every: 'daily', password: PASSWORD });
    await one.backups.due();
    await one.backups.reset();
    assert.equal(existsSync(path.join(one.dir, 'backups')), false);
    assert.deepEqual(one.state.jobs, []);
    assert.equal(await one.backups.every(), 'off');
  });

  test('a state file that isn’t sound is off', async () => {
    const one = await mac();
    mkdirSync(path.join(one.dir, 'backups'), { recursive: true });
    for (const kept of [
      'not json',
      '{"every":"hourly","password":"x"}',
      '{"every":"daily"}',
      '[]',
    ]) {
      writeFileSync(path.join(one.dir, 'backups', 'automatic.json'), kept);
      assert.equal(await one.backups.every(), 'off', kept);
    }
  });
});

/** A file's permissions. */
function statMode(file: string): number {
  return statSync(file).mode & 0o777;
}
