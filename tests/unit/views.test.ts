import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Views } from '../../main/launcher/service/views';
import type { LauncherItem } from '../../shared/launcher/types';
import {
  applyPatch,
  type DetailView,
  filterSections,
  type ListView,
  type OpenView,
  type StackAction,
  stackReducer,
  type ViewPatch,
} from '../../shared/launcher/views';

const item = (title: string): LauncherItem => ({
  id: `tool:${title}`,
  source: 'tool',
  title,
  actions: ['open'],
});
const list: ListView = {
  type: 'list',
  title: 'Things',
  sections: [
    { title: 'A', items: [item('Trim Video'), item('Merge PDFs')] },
    { title: 'B', items: [item('Trim Audio')] },
  ],
};
const detail: DetailView = { type: 'detail', title: 'About', markdown: 'one' };

const run = (...actions: StackAction[]) =>
  actions.reduce(stackReducer, [] as readonly OpenView[]);

describe('the stack', () => {
  test('pushes and pops, each keeping its own query and selection', () => {
    const stack = run(
      { type: 'push', viewId: 'a', view: list },
      { type: 'query', query: 'trim' },
      { type: 'select', itemId: 'tool:Trim Audio' },
      { type: 'push', viewId: 'b', view: detail },
      { type: 'query', query: 'other' },
      { type: 'pop' },
    );
    assert.deepEqual(stack, [
      {
        viewId: 'a',
        view: list,
        query: 'trim',
        selectedId: 'tool:Trim Audio',
      },
    ]);
  });

  test('typing selects the first row again', () => {
    const [top] = run(
      { type: 'push', viewId: 'a', view: list },
      { type: 'select', itemId: 'x' },
      { type: 'query', query: 't' },
    );
    assert.equal(top.selectedId, null);
  });

  test('popping, typing or patching with nothing open is harmless', () => {
    assert.deepEqual(
      run(
        { type: 'pop' },
        { type: 'query', query: 'x' },
        { type: 'select', itemId: 'x' },
        {
          type: 'patch',
          patch: { viewId: 'a', op: 'append-markdown', payload: 'x' },
        },
      ),
      [],
    );
    assert.deepEqual(
      run({ type: 'push', viewId: 'a', view: list }, { type: 'clear' }),
      [],
    );
  });

  test('a patch changes only its own view, wherever it is', () => {
    const stack = run(
      { type: 'push', viewId: 'a', view: detail },
      { type: 'push', viewId: 'b', view: detail },
      {
        type: 'patch',
        patch: { viewId: 'a', op: 'append-markdown', payload: ' two' },
      },
    );
    assert.deepEqual(
      stack.map(({ view }) => view.type === 'detail' && view.markdown),
      ['one two', 'one'],
    );
  });
});

describe('applyPatch', () => {
  const patch = (change: object) =>
    ({ viewId: 'a', ...change }) as unknown as ViewPatch;

  test('replace, append, set', () => {
    assert.equal(
      applyPatch(detail, patch({ op: 'replace', payload: list })),
      list,
    );
    const sections = [{ items: [item('New')] }];
    assert.deepEqual(
      applyPatch(list, patch({ op: 'set-items', payload: sections })),
      { ...list, sections },
    );
  });

  test('plain text is added to a detail view’s own, never its markdown', () => {
    const once = applyPatch(
      detail,
      patch({ op: 'append-text', payload: '# not a heading\n' }),
    );
    const twice = applyPatch(once, patch({ op: 'append-text', payload: 'b' }));
    assert.equal(twice.type === 'detail' && twice.text, '# not a heading\nb');
    assert.equal(twice.type === 'detail' && twice.markdown, detail.markdown);
    assert.equal(
      applyPatch(list, patch({ op: 'append-text', payload: 'x' })),
      list,
    );
  });

  test('one that doesn’t fit the view changes nothing', () => {
    assert.equal(
      applyPatch(list, patch({ op: 'append-markdown', payload: 'x' })),
      list,
    );
    assert.equal(
      applyPatch(detail, patch({ op: 'set-items', payload: [] })),
      detail,
    );
  });
});

test('filterSections keeps the order, and drops empty sections', () => {
  const titles = (query: string) =>
    filterSections(list.sections, query).map((section) => [
      section.title,
      section.items.map(({ title }) => title),
    ]);
  assert.deepEqual(titles('trim'), [
    ['A', ['Trim Video']],
    ['B', ['Trim Audio']],
  ]);
  assert.deepEqual(titles('pdf'), [['A', ['Merge PDFs']]]);
  assert.deepEqual(titles('zzz'), []);
  assert.equal(filterSections(list.sections, ' ').length, 2);
});

describe('Views, in main', () => {
  test('patches only a view that is open', () => {
    const sent: ViewPatch[] = [];
    const views = new Views((patch) => sent.push(patch));
    const { viewId, view, kind } = views.push(detail);
    assert.deepEqual([kind, view], ['push', detail]);
    assert.ok(views.patch(viewId, { op: 'append-markdown', payload: 'x' }));
    views.clear();
    assert.equal(
      views.patch(viewId, { op: 'append-markdown', payload: 'y' }),
      false,
    );
    assert.deepEqual(sent, [{ viewId, op: 'append-markdown', payload: 'x' }]);
  });

  test('searches only a view that asked for it, with a sane query', async () => {
    const views = new Views(() => {});
    const found = [{ items: [item('Found')] }];
    const { viewId } = views.push(list, async (query) =>
      query === 'f' ? found : [],
    );
    const plain = views.push(list).viewId;
    assert.deepEqual(await views.search(viewId, 'f'), found);
    for (const [id, query] of [
      [plain, 'f'],
      ['nope', 'f'],
      [viewId, 3],
      [viewId, 'x'.repeat(1001)],
      [null, 'f'],
    ]) {
      await assert.rejects(views.search(id, query));
    }
    views.clear();
    await assert.rejects(views.search(viewId, 'f'));
  });
});

describe('forms', () => {
  const form = {
    type: 'form' as const,
    title: 'New',
    submit: 'Save',
    fields: [
      { id: 'name', label: 'Name', kind: 'text' as const, value: '' },
      {
        id: 'app',
        label: 'App',
        kind: 'dropdown' as const,
        value: '',
        options: [
          { value: '', label: 'None' },
          { value: 'a', label: 'A' },
        ],
      },
      { id: 'on', label: 'On', kind: 'checkbox' as const, value: false },
    ],
  };
  const values = { name: 'x', app: 'a', on: true };
  const done = { kind: 'done', hide: false } as const;

  test('what is filled in is checked, and only its own fields are taken', async () => {
    const views = new Views(() => {});
    const taken: unknown[] = [];
    const { viewId, view } = views.pushForm(form, (given) => {
      taken.push(given);
      return { kind: 'errors', errors: { name: 'No' } };
    });
    assert.deepEqual(view, form);
    for (const bad of [
      null,
      'x',
      {},
      { ...values, name: 1 },
      { ...values, name: 'x'.repeat(4001) },
      { ...values, app: 'b' },
      { ...values, on: 'yes' },
    ]) {
      await assert.rejects(views.submit(viewId, bad));
    }
    assert.deepEqual(await views.submit(viewId, { ...values, more: 1 }), {
      kind: 'errors',
      errors: { name: 'No' },
    });
    assert.deepEqual(taken, [values]);
  });

  test('one accepted, or gone with the panel, isn’t taken again', async () => {
    const views = new Views(() => {});
    const first = views.pushForm(form, () => done);
    assert.deepEqual(await views.submit(first.viewId, values), done);
    await assert.rejects(views.submit(first.viewId, values));
    const second = views.pushForm(form, () => done);
    views.clear();
    await assert.rejects(views.submit(second.viewId, values));
    await assert.rejects(views.submit(undefined, values));
    const list = views.push({ type: 'detail', title: '', markdown: '' });
    await assert.rejects(views.submit(list.viewId, values));
  });

  test('twice at once is taken once; a failure can be tried again', async () => {
    const views = new Views(() => {});
    let fail = true;
    const { viewId } = views.pushForm(form, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (fail) throw new Error('No luck');
      return done;
    });
    const [one, two] = await Promise.allSettled([
      views.submit(viewId, values),
      views.submit(viewId, values),
    ]);
    assert.match(String((one as PromiseRejectedResult).reason), /No luck/);
    assert.match(String((two as PromiseRejectedResult).reason), /on its way/);
    fail = false;
    assert.deepEqual(await views.submit(viewId, values), done);
  });
});
