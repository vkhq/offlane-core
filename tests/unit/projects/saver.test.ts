// Save as Project against a fake Mac: what is open becomes a list to
// untick; a browser not allowed is never asked and says why; private
// windows are passed over by the scripts that read tabs; a hundred tabs
// are kept whole. No test here can reach a real app or browser.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { FormField, FormValues } from '../../../shared/launcher/views';
import { readDocuments } from '../../../shared/projects/save';
import type { RunScript } from '../../../src/launcher/applescript';
import {
  ProjectSaver,
  type ProjectSaverDeps,
} from '../../../src/projects/saver';

const CHROME = 'com.google.Chrome';
const SAFARI = 'com.apple.Safari';
const OWN = 'app.offlane';

const running = [
  {
    pid: 1,
    bundleId: 'com.apple.Pages',
    path: '/Applications/Pages.app',
    hidden: false,
    front: true,
  },
  {
    pid: 2,
    bundleId: CHROME,
    path: '/Applications/Google Chrome.app',
    hidden: false,
    front: false,
  },
  {
    pid: 3,
    bundleId: SAFARI,
    path: '/Applications/Safari.app',
    hidden: false,
    front: false,
  },
  {
    pid: 4,
    bundleId: 'com.apple.finder',
    path: '/System/Library/CoreServices/Finder.app',
    hidden: false,
    front: false,
  },
  {
    pid: 5,
    bundleId: OWN,
    path: '/Applications/Offlane.app',
    hidden: false,
    front: false,
  },
];

const windows = [
  {
    pid: 1,
    bundleId: 'com.apple.Pages',
    name: 'Pages',
    windows: [
      {
        title: 'Draft',
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        minimised: false,
        fullScreen: false,
        document: '/Users/a/Draft.pages',
      },
      {
        title: 'Setup',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        minimised: false,
        fullScreen: false,
        document: '/Users/a/setup.command',
      },
    ],
  },
  {
    pid: 2,
    bundleId: CHROME,
    name: 'Google Chrome',
    windows: [
      {
        title: 'Plan',
        x: 10,
        y: 10,
        width: 900,
        height: 700,
        minimised: false,
        fullScreen: false,
      },
    ],
  },
  {
    pid: 5,
    bundleId: OWN,
    name: 'Offlane',
    windows: [
      {
        title: 'Offlane',
        x: 0,
        y: 0,
        width: 500,
        height: 500,
        minimised: false,
        fullScreen: false,
        document: '/Users/a/Own.pdf',
      },
    ],
  },
];

/** What a Chromium browser's read script answers: window, front, address,
 *  title, each ended by a NUL. */
const tabsOutput = (count: number) =>
  Array.from(
    { length: count },
    (_, at) =>
      `1\0${at === 0 ? 1 : 0}\0https://example.com/${at}\0Page ${at}\0`,
  ).join('');

function setUp(options: {
  allowed?: string[];
  answer?: Awaited<ReturnType<RunScript>>;
  trusted?: boolean;
}) {
  const scripts: string[] = [];
  const saved: Record<string, unknown>[] = [];
  const allowedNow: string[] = [];
  let pushed: {
    fields: FormField[];
    submit: (values: FormValues) => Promise<unknown>;
  } | null = null;
  const deps: ProjectSaverDeps = {
    native: () => ({
      runningApps: () => running,
      regularApps: () =>
        running.map(({ pid, bundleId }) => ({ pid, bundleId })),
      appWindows: () => windows,
    }),
    trusted: () => options.trusted ?? true,
    store: {
      list: async () => [],
      browsers: async () => options.allowed ?? [],
      allowBrowser: async (bundleId) => {
        allowedNow.push(bundleId as string);
        return [];
      },
      save: async (raw) => {
        saved.push(raw as Record<string, unknown>);
        return { name: (raw as { name: string }).name } as never;
      },
    },
    views: {
      pushForm: (view, submit) => {
        pushed = {
          fields: view.fields,
          submit: async (values) => submit(values),
        };
        return { kind: 'push', viewId: 'f', view };
      },
    },
    run: async (script) => {
      scripts.push(script);
      return options.answer ?? { stdout: tabsOutput(2), failure: null };
    },
    nameOf: () => null,
    ownBundleId: OWN,
  };
  return {
    saver: new ProjectSaver(deps),
    scripts,
    saved,
    allowedNow,
    form: () => {
      assert.ok(pushed);
      return pushed as {
        fields: FormField[];
        submit: (values: FormValues) => Promise<unknown>;
      };
    },
  };
}

const ticked = (
  fields: readonly FormField[],
  over: FormValues = {},
): FormValues => ({
  ...Object.fromEntries(fields.map((field) => [field.id, field.value])),
  ...over,
});

describe('what is open', () => {
  test('a browser not allowed is never asked, and says so plainly', async () => {
    const { saver, scripts, form } = setUp({});
    const open = await saver.openNow();
    assert.deepEqual(scripts, []);
    assert.deepEqual(open.tabs, []);
    assert.deepEqual(
      open.unread.map(({ name, why }) => [name, why]),
      [
        ['Google Chrome', 'not-allowed'],
        ['Safari', 'not-allowed'],
      ],
    );
    await saver.form();
    const allow = form().fields.find(({ id }) => id === `allow:${CHROME}`);
    assert.equal(allow?.label, 'Allow Reading Tabs in Google Chrome');
    assert.equal(allow?.value, false);
    assert.match(allow?.hint ?? '', /Private windows are never read/);
  });

  test('an allowed browser is read with the script that passes over private windows', async () => {
    const { saver, scripts } = setUp({ allowed: [CHROME] });
    const open = await saver.openNow();
    assert.equal(scripts.length, 1);
    assert.match(scripts[0], /mode of oneWindow is not "incognito"/);
    assert.match(
      scripts[0],
      new RegExp(`application id "${CHROME.replaceAll('.', '\\.')}"`),
    );
    assert.deepEqual(
      open.tabs.map(({ url }) => url),
      ['https://example.com/0', 'https://example.com/1'],
    );
    // Safari wasn't allowed, so it wasn't asked.
    assert.ok(open.unread.some(({ bundleId }) => bundleId === SAFARI));
  });

  test('a browser macOS won’t let Offlane control says where to allow it', async () => {
    const { saver, form } = setUp({
      allowed: [CHROME],
      answer: {
        stdout: '',
        failure:
          'Not authorized to send Apple events to Google Chrome. (-1743)',
      },
    });
    await saver.form();
    assert.match(form().fields[0].hint ?? '', /Google Chrome: .*Automation/);
  });

  test('Offlane, Finder and what would run something are never offered', async () => {
    const { saver } = setUp({});
    const open = await saver.openNow();
    assert.deepEqual(
      open.apps.map(({ bundleId }) => bundleId),
      ['com.apple.Pages', CHROME, SAFARI],
    );
    assert.deepEqual(open.documents, [
      { bundleId: 'com.apple.Pages', path: '/Users/a/Draft.pages' },
    ]);
    assert.ok(open.windows.every(({ bundleId }) => bundleId !== OWN));
    assert.deepEqual(
      readDocuments([{ bundleId: 'x.y', windows: [{ document: 'relative' }] }]),
      [],
    );
  });

  test('without Accessibility, windows and documents aren’t read, and that is said', async () => {
    const { saver, form } = setUp({ trusted: false });
    const open = await saver.openNow();
    assert.deepEqual(open.windows, []);
    assert.deepEqual(open.documents, []);
    await saver.form();
    assert.match(form().fields[0].hint ?? '', /Accessibility/);
  });
});

describe('saving', () => {
  test('a hundred tabs are each listed, and kept', async () => {
    const { saver, saved, form } = setUp({
      allowed: [CHROME],
      answer: { stdout: tabsOutput(100), failure: null },
    });
    await saver.form();
    const { fields, submit } = form();
    assert.equal(fields.filter(({ id }) => id.startsWith('tab:')).length, 100);
    await submit(ticked(fields, { name: 'Research' }));
    assert.equal((saved[0].links as unknown[]).length, 100);
    assert.deepEqual((saved[0].links as unknown[])[0], {
      url: 'https://example.com/0',
      title: 'Page 0',
      browser: CHROME,
    });
  });

  test('a browser’s window is kept by where it is, never by its title', async () => {
    // Its title is the page it shows, which may be a private one.
    const { saver, saved, form } = setUp({ allowed: [CHROME] });
    await saver.form();
    const open = await saver.openNow();
    const browser = open.windows.filter(({ bundleId }) => bundleId === CHROME);
    assert.equal(browser.length, 1);
    assert.equal(browser[0].title, '');
    assert.equal(browser[0].frame.width, 900);
    await form()!.submit({ name: 'Work' });
    assert.ok(!JSON.stringify(saved).includes('"Plan"'));
    assert.ok(JSON.stringify(saved).includes('"Draft"'));
  });

  test('what is unticked is left out, and windows only of apps kept', async () => {
    const { saver, saved, form } = setUp({ allowed: [CHROME] });
    await saver.form();
    const { fields, submit } = form();
    const answer = await submit(
      ticked(fields, {
        name: 'Book',
        [`app:${CHROME}`]: false,
        'tab:1': false,
        'doc:0': false,
      }),
    );
    assert.deepEqual(answer, {
      kind: 'done',
      hide: false,
      toast: 'Book saved',
      pop: true,
    });
    const project = saved[0];
    assert.deepEqual(
      (project.apps as { bundleId: string }[]).map(({ bundleId }) => bundleId),
      ['com.apple.Pages', SAFARI],
    );
    assert.deepEqual(project.files, []);
    assert.deepEqual(
      (project.links as { url: string }[]).map(({ url }) => url),
      ['https://example.com/0'],
    );
    assert.deepEqual(
      (project.windows as { bundleId: string }[]).map(
        ({ bundleId }) => bundleId,
      ),
      ['com.apple.Pages', 'com.apple.Pages'],
    );
  });

  test('a name is needed, and a browser ticked is allowed for next time', async () => {
    const { saver, saved, allowedNow, form } = setUp({});
    await saver.form();
    const { fields, submit } = form();
    assert.deepEqual(await submit(ticked(fields, { name: '' })), {
      kind: 'errors',
      errors: { name: 'Give it a name' },
    });
    const answer = (await submit(
      ticked(fields, { name: 'Book', [`allow:${SAFARI}`]: true }),
    )) as {
      toast: string;
    };
    assert.deepEqual(allowedNow, [SAFARI]);
    assert.match(answer.toast, /Run Save as Project again/);
    assert.deepEqual(saved[0].links, []);
  });

  test('without the Mac’s native part nothing is read', async () => {
    const { saver } = setUp({});
    const bare = new ProjectSaver({
      ...(saver as unknown as { deps: ProjectSaverDeps }).deps,
      native: () => null,
    });
    await assert.rejects(bare.openNow(), /can’t be saved on this Mac/);
  });
});
