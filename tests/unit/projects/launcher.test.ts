// Projects in the launcher and as methods: their rows, the open project's
// rows first in search (decided in the core, and only there), a link that
// only shows a project until ↵ is pressed, the form, and methods no AI app
// may call.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import { actionTitle, checkItemId } from '../../../shared/launcher/commands';
import { DEEP_LINK_KINDS } from '../../../shared/launcher/deepLink';
import type { LauncherItem, ScoredItem } from '../../../shared/launcher/types';
import type { FormValues } from '../../../shared/launcher/views';
import {
  openProjectFirst,
  projectFormFields,
  projectPartItemId,
  projectPartOf,
  readProjectForm,
} from '../../../shared/projects/launcher';
import { readProject } from '../../../shared/projects/read';
import { type Project, projectItemId } from '../../../shared/projects/types';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  ProjectRows,
  type ProjectRowsDeps,
} from '../../../src/launcher/features/projects';
import {
  addProjectMethods,
  projectMethods,
} from '../../../src/methods/projects';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

const make = (over: Record<string, unknown> = {}): Project => {
  const read = readProject({
    v: 1,
    id: ID,
    name: 'Book Launch',
    apps: [
      {
        bundleId: 'com.apple.Pages',
        name: 'Pages',
        path: '/Applications/Pages.app',
      },
    ],
    files: [{ path: '/Users/a/Draft.pages', app: 'com.apple.Pages' }],
    links: [{ url: 'https://example.com/plan', title: 'Plan' }],
    recipes: ['c'.repeat(32)],
    ...over,
  });
  assert.ok(read.ok);
  return read.project;
};

const scored = (id: string, score: number): ScoredItem => ({
  item: { id, source: 'app', title: id, actions: ['open'] } as LauncherItem,
  score,
});

function rows(options: { open?: string | null; projects?: Project[] } = {}) {
  let current = options.open ?? null;
  const calls: string[] = [];
  let kept = options.projects ?? [make(), make({ id: OTHER, name: 'Taxes' })];
  const saved: unknown[] = [];
  const pushed: unknown[] = [];
  const patched: unknown[] = [];
  const deps: ProjectRowsDeps = {
    store: {
      list: async () => kept,
      remove: async (id) => {
        calls.push(`remove ${String(id)}`);
        kept = kept.filter((one) => one.id !== id);
      },
      save: async (raw) => {
        saved.push(raw);
        return make({ name: (raw as { name: string }).name });
      },
    },
    opener: {
      switchTo: async (id) => {
        calls.push(`switch ${id}`);
        current = id;
        return 'open';
      },
      close: async (id) => {
        calls.push(`close ${id}`);
        current = null;
        return 'closed';
      },
      currentId: () => current,
      isOpen: (id) => id === current,
      busy: () => null,
    },
    views: {
      push: (view) => {
        pushed.push(view);
        return { kind: 'push', viewId: 'v', view };
      },
      pushForm: (view, submit) => {
        pushed.push({ view, submit });
        return { kind: 'push', viewId: 'f', view };
      },
      patch: (viewId, change) => {
        patched.push({ viewId, change });
        return true;
      },
    },
    open: (target) => calls.push(`open ${JSON.stringify(target)}`),
    pathOf: (bundleId) =>
      bundleId === 'com.apple.Pages' ? '/Applications/Pages.app' : null,
    hidePanel: async () => {
      calls.push('hide');
    },
    tell: () => {},
    workLists: () => ['Writing'],
    learnt: () => ({ frecency: {}, affinity: {} }),
    pins: () => ({ pinned: [], hidden: [] }),
    forget: (itemId) => calls.push(`forget ${itemId}`),
    now: () => 0,
  };
  return { feature: new ProjectRows(deps), calls, saved, pushed, patched };
}

describe('the order of search', () => {
  test('the open project’s rows come first; only the order moves', () => {
    const items = [
      scored('app:x', 3),
      scored('recipe:r', 2),
      scored('project:p', 1),
    ];
    const ordered = openProjectFirst(items, new Set(['project:p', 'recipe:r']));
    assert.deepEqual(
      ordered.map(({ item }) => item.id),
      ['recipe:r', 'project:p', 'app:x'],
    );
    assert.deepEqual(
      openProjectFirst(items, new Set()).map(({ item }) => item.id),
      ['app:x', 'recipe:r', 'project:p'],
    );
  });

  test('which rows come first is the core’s: the open project, its files, links and recipes', async () => {
    const { feature } = rows({ open: ID });
    await feature.refresh();
    assert.deepEqual(
      [...feature.firstIds()],
      [
        projectItemId(ID),
        projectPartItemId(ID, 'file', 0),
        projectPartItemId(ID, 'link', 0),
        `recipe:${'c'.repeat(32)}`,
      ],
    );
    const none = rows();
    await none.feature.refresh();
    assert.equal(none.feature.firstIds().size, 0);
  });
});

describe('rows', () => {
  test('projects are found by name, and the open one’s files and links too', async () => {
    const { feature } = rows({ open: ID });
    await feature.refresh();
    const found = feature.search('book').map(({ item }) => item);
    assert.equal(found[0].id, projectItemId(ID));
    assert.equal(found[0].subtitle, 'Project · Open');
    assert.ok(
      feature
        .search('plan')
        .some(({ item }) => item.id === projectPartItemId(ID, 'link', 0)),
    );
    assert.deepEqual(feature.search(''), []);
    assert.deepEqual(feature.menuLine(), {
      id: ID,
      name: 'Book Launch',
      colour: 'grey',
    });
  });

  test('a part is known only while its project is open', async () => {
    const closed = rows();
    await closed.feature.refresh();
    assert.equal(closed.feature.has(projectPartItemId(ID, 'file', 0)), false);
    const open = rows({ open: ID });
    await open.feature.refresh();
    assert.equal(open.feature.has(projectPartItemId(ID, 'file', 0)), true);
    assert.equal(open.feature.has(projectPartItemId(ID, 'file', 1)), false);
    assert.equal(open.feature.has(projectItemId('f'.repeat(32))), false);
    assert.equal(projectPartOf('project:x:file:0'), null);
  });

  test('a project’s item id is checked as any other', () => {
    const known = { has: (id: string) => id === projectItemId(ID) };
    assert.deepEqual(checkItemId(projectItemId(ID), new Set(), known), {
      kind: 'project',
      itemId: projectItemId(ID),
      id: ID,
    });
    assert.equal(checkItemId(projectItemId(OTHER), new Set(), known), null);
    assert.ok(DEEP_LINK_KINDS.includes('project'));
    assert.equal(
      actionTitle('open', 'project', projectItemId(ID)),
      'Open Project',
    );
    assert.equal(
      actionTitle('open', 'project', projectPartItemId(ID, 'link', 0)),
      'Open',
    );
  });
});

describe('opening from the launcher, a hotkey and a link', () => {
  test('↵ or a hotkey opens it, closing the one open before', async () => {
    const { feature, calls } = rows();
    await feature.refresh();
    const run = { itemId: projectItemId(ID), action: 'open' as const };
    assert.deepEqual(await feature.run(run, 'panel'), {
      kind: 'done',
      hide: true,
    });
    await feature.run(
      { itemId: projectItemId(OTHER), action: 'open' },
      'hotkey',
    );
    assert.deepEqual(calls, [
      'hide',
      `switch ${ID}`,
      'hide',
      `switch ${OTHER}`,
    ]);
  });

  test('a link only shows the project, to be opened with ↵', async () => {
    const { feature, calls, pushed } = rows();
    await feature.refresh();
    const result = await feature.run(
      { itemId: projectItemId(ID), action: 'open' },
      'link',
    );
    assert.equal(result.kind, 'push');
    assert.deepEqual(calls, []);
    const view = pushed[0] as {
      title: string;
      sections: { items: LauncherItem[] }[];
    };
    assert.equal(view.title, 'Open Project?');
    assert.equal(view.sections[0].items[0].id, projectItemId(ID));
  });

  test('Delete Project asks twice, then forgets it and leaves the list', async () => {
    const { feature, calls, patched } = rows();
    await feature.refresh();
    feature.view();
    const itemId = projectItemId(ID);
    assert.equal(actionTitle('delete', 'project', itemId), 'Delete Project');
    const run = { itemId, action: 'delete' as const };
    const first = await feature.run(run, 'panel');
    assert.ok(first.kind === 'done' && first.confirm && !first.hide);
    assert.deepEqual(calls, []);
    assert.deepEqual(await feature.run(run, 'panel'), {
      kind: 'done',
      hide: false,
      toast: 'Project deleted',
    });
    assert.deepEqual(calls, [`remove ${ID}`, `forget ${itemId}`]);
    assert.equal(feature.has(itemId), false);
    const [{ viewId, change }] = patched as {
      viewId: string;
      change: { op: string; payload: { items: LauncherItem[] }[] };
    }[];
    assert.equal(viewId, 'v');
    assert.equal(change.op, 'set-items');
    assert.deepEqual(
      change.payload[0].items.map(({ id }) => id),
      [projectItemId(OTHER)],
    );
  });

  test('a link or a hotkey never deletes a project', async () => {
    const { feature, calls } = rows();
    await feature.refresh();
    const run = { itemId: projectItemId(ID), action: 'delete' as const };
    for (const from of ['link', 'hotkey'] as const) {
      await assert.rejects(feature.run(run, from), /only in the launcher/);
      await assert.rejects(feature.run(run, from), /only in the launcher/);
    }
    assert.deepEqual(calls, []);
  });

  test('a part opens only from the launcher, and only while open', async () => {
    const { feature, calls } = rows({ open: ID });
    await feature.refresh();
    const file = {
      itemId: projectPartItemId(ID, 'file', 0),
      action: 'open' as const,
    };
    await assert.rejects(feature.run(file, 'link'), /only in the launcher/);
    await assert.rejects(feature.run(file, 'hotkey'), /only in the launcher/);
    await feature.run(file, 'panel');
    await feature.run(
      { itemId: projectPartItemId(ID, 'link', 0), action: 'open' },
      'panel',
    );
    assert.deepEqual(calls, [
      'open {"path":"/Users/a/Draft.pages","app":"/Applications/Pages.app"}',
      'open {"url":"https://example.com/plan"}',
    ]);
  });

  test('Close Project puts away the open one, and says when none is', async () => {
    const none = rows();
    await none.feature.refresh();
    assert.deepEqual(await none.feature.closeOpen(), {
      kind: 'done',
      hide: false,
      toast: 'No project is open',
    });
    const { feature, calls } = rows({ open: ID });
    await feature.refresh();
    await feature.closeOpen();
    assert.deepEqual(calls, ['hide', `close ${ID}`]);
  });
});

describe('the form', () => {
  const values = (over: FormValues = {}): FormValues => ({
    name: 'Book Launch',
    colour: 'blue',
    links: 'https://example.com/plan\nhttps://example.com/two',
    workList: 'Writing',
    'app:com.apple.Pages': true,
    'file:0': false,
    ...over,
  });

  test('links are http or https only', () => {
    const read = readProjectForm(
      values({ links: 'file:///etc/hosts' }),
      make(),
      [],
    );
    assert.ok('errors' in read);
    assert.match(read.errors.links, /http/);
    for (const bad of [
      'javascript:alert(1)',
      'offlane://run/command:x',
      'ssh://host',
    ]) {
      assert.ok(
        'errors' in readProjectForm(values({ links: bad }), make(), []),
        bad,
      );
    }
  });

  test('what is unticked is left out, and what was kept stays', () => {
    const read = readProjectForm(values(), make(), ['Taxes']);
    assert.ok('project' in read);
    assert.equal(read.project.colour, 'blue');
    assert.deepEqual(read.project.files, []);
    assert.equal((read.project.apps as unknown[]).length, 1);
    assert.deepEqual(read.project.links, [
      { url: 'https://example.com/plan', title: 'Plan' },
      { url: 'https://example.com/two', title: '' },
    ]);
    assert.ok(
      'errors' in readProjectForm(values({ name: 'taxes' }), make(), ['Taxes']),
    );
  });

  test('its fields say plainly what each is', () => {
    const fields = projectFormFields(make(), ['Writing']);
    assert.deepEqual(
      fields.map(({ label }) => label),
      ['Name', 'Colour', 'Links', 'Work Session List', 'Pages', 'Draft.pages'],
    );
  });

  test('New Project saves through the store', async () => {
    const { feature, pushed, saved } = rows();
    await feature.refresh();
    feature.newForm();
    const { submit } = pushed[0] as {
      submit: (values: FormValues) => Promise<unknown>;
    };
    const answer = await submit({
      name: 'Fresh',
      colour: 'grey',
      links: '',
      workList: '',
    });
    assert.deepEqual(answer, {
      kind: 'done',
      hide: false,
      toast: 'Fresh saved',
      pop: true,
    });
    assert.equal((saved[0] as { name: string }).name, 'Fresh');
  });
});

describe('methods', () => {
  const context = (
    principal: Principal,
    held: ReadonlySet<Scope> = scopesFor(principal),
  ): CallContext => ({
    principal,
    scopes: held,
    owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
    signal: new AbortController().signal,
    audit: () => {},
  });
  const names = [
    'projects.list',
    'projects.get',
    'projects.save',
    'projects.remove',
    'projects.open',
    'projects.close',
    'projects.browsers',
    'projects.allowBrowser',
  ];
  const opened: string[] = [];
  const deps = {
    store: {
      list: async () => [make()],
      get: async () => make(),
      save: async () => make(),
      remove: async () => {},
      browsers: async () => [],
      allowBrowser: async () => [],
    },
    opener: {
      switchTo: async (id: string) => {
        opened.push(id);
        return 'open';
      },
      close: async () => 'closed',
      currentId: () => null,
    },
  };

  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = projectMethods(deps);
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods)
      assert.equal(scope, 'launcher', name);
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const registry = new Registry({ hidden: [] });
    addProjectMethods(registry, deps);
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { id: ID });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(opened, []);
  });

  test('anything more than a call takes is refused', async () => {
    const registry = new Registry({ hidden: [] });
    addProjectMethods(registry, deps);
    const app = context({ kind: 'app' });
    for (const [name, params] of [
      ['projects.list', { extra: 1 }],
      ['projects.open', { id: '../x' }],
      ['projects.open', { id: ID, extra: 1 }],
      ['projects.save', { project: 'text' }],
      ['projects.save', { project: { name: 'x'.repeat(300_000) } }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, name);
    }
    const outcome = await registry.call('projects.open', app, { id: ID });
    assert.ok('result' in outcome);
    assert.deepEqual(opened, [ID]);
  });
});
