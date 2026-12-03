// Filling in a form on Sign PDF's pages: which fields can be filled in, the
// order Tab takes, what a change makes, what a run sends and the handler's
// check of it, a hostile page's included.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { setPdfJobs } from '../../../main/pdf/pool';
import { ToolQueue, type ToolHandler } from '../../../main/tools/queue';
import {
  fillWork,
  filledCount,
  filledList,
  fits,
  formEntries,
  inTabOrder,
  isEmpty,
  keptFilled,
  neededEmpty,
  nextPlace,
  placeKey,
  readFilled,
  titleOf,
  valueOf,
  withValue,
} from '../../../shared/pdf/fill';
import { type PdfJob, checkJob } from '../../../shared/pdf/jobs';
import { type FormField, checkFields } from '../../../shared/pdf/text';
import { type ToolJob, parseValues } from '../../../shared/tools';
import handler from '../../../tools/pdf/sign-pdf/handler';
import { options } from '../../../tools/pdf/sign-pdf/options';
import {
  NOTHING_DONE,
  NOTHING_PLACED,
  UNREADABLE,
  doneWords,
  mainLabel,
  readWork,
  runValues,
  saveReason,
} from '../../../tools/pdf/sign-pdf/work';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fill-tool-')));
after(() => rmSync(root, { recursive: true, force: true }));

/** A field's place as the reader tells it, with `over` changed. */
const field = (over: Partial<FormField>): FormField => ({
  name: 'f',
  kind: 'text',
  page: 0,
  box: [72, 100, 200, 20],
  value: '',
  choices: [],
  option: null,
  readOnly: false,
  needed: false,
  multiline: false,
  maxLength: null,
  ...over,
});

/** A form of every kind, its places told out of order. */
const told: FormField[] = [
  field({ name: 'last', page: 1, box: [72, 50, 200, 20] }),
  field({
    name: 'size',
    kind: 'radio',
    box: [300, 200, 12, 12],
    option: 'L',
  }),
  field({
    name: 'size',
    kind: 'radio',
    box: [260, 200, 12, 12],
    option: 'M',
    value: true,
  }),
  field({
    name: 'form1[0].Page1[0].Surname_Name[0]',
    box: [72, 100, 200, 20],
    needed: true,
    maxLength: 5,
  }),
  field({ name: 'agree', kind: 'tick', box: [72, 200, 12, 12] }),
  field({
    name: 'colour',
    kind: 'choice',
    box: [72, 250, 200, 20],
    choices: ['Red', 'Green'],
    value: 'Green',
  }),
  field({
    name: 'fruits',
    kind: 'list',
    box: [72, 300, 200, 60],
    choices: ['Apple', 'Pear'],
    value: [],
    several: true,
  }),
  field({ name: 'locked', box: [300, 100, 100, 20], readOnly: true }),
  field({ name: 'sig', kind: 'signature', box: [72, 400, 200, 40] }),
  field({ name: 'total', box: [72, 450, 100, 20], calculated: true }),
  // The same place a little lower in its row still comes after one left of
  // it.
  field({ name: 'first', box: [10, 102, 50, 20], label: 'First Name' }),
];

const entries = formEntries(told);
const entry = (name: string) => entries.find((one) => one.name === name)!;

describe('a form’s fields', () => {
  test('those that can be filled in, in reading order, one for each name', () => {
    assert.deepEqual(
      entries.map((one) => one.name),
      [
        'first',
        'form1[0].Page1[0].Surname_Name[0]',
        'agree',
        'size',
        'colour',
        'fruits',
        'total',
        'last',
      ],
    );
    // Its two radio buttons are one field, in order across the page.
    assert.deepEqual(
      entry('size').places.map((place) => place.option),
      ['M', 'L'],
    );
    assert.equal(entry('size').start, 'M');
    assert.equal(entry('colour').start, 'Green');
    assert.equal(entry('total').calculated, true);
    assert.equal(entry('fruits').several, true);
  });

  test('named for a person', () => {
    assert.equal(entry('first').title, 'First Name');
    assert.equal(
      entry('form1[0].Page1[0].Surname_Name[0]').title,
      'Surname Name',
    );
    assert.equal(titleOf({ name: 'Plain' }), 'Plain');
    assert.equal(titleOf({ name: '[0]' }), '[0]');
  });

  test('places of one name with another kind are left out', () => {
    const odd = formEntries([
      field({ name: 'x' }),
      field({ name: 'x', kind: 'tick', page: 1 }),
    ]);
    assert.equal(odd.length, 1);
    assert.equal(odd[0].places.length, 1);
  });

  test('Tab goes through every place in order, and stops at either end', () => {
    const order = inTabOrder(entries.flatMap((one) => one.places));
    const keys = order.map(placeKey);
    assert.equal(nextPlace(order, keys[0], false), order[1]);
    assert.equal(nextPlace(order, keys[1], true), order[0]);
    assert.equal(nextPlace(order, keys[0], true), null);
    assert.equal(nextPlace(order, keys.at(-1)!, false), null);
    assert.equal(nextPlace(order, 'nowhere', false), null);
    // To the next page, which may not be drawn.
    assert.equal(order.at(-1)!.page, 1);
  });

  test('the places of a field on two pages are told apart', () => {
    const a = field({ name: 'n', page: 0 });
    const b = field({ name: 'n', page: 1 });
    assert.notEqual(placeKey(a), placeKey(b));
  });
});

describe('filling in', () => {
  test('a change is kept; back to what the PDF holds, it is none', () => {
    const colour = entry('colour');
    let filled = withValue({}, colour, 'Red');
    assert.deepEqual(filled, { colour: 'Red' });
    assert.equal(valueOf(colour, filled), 'Red');
    filled = withValue(filled, colour, 'Green');
    assert.deepEqual(filled, {});
    assert.equal(valueOf(colour, filled), 'Green');
    // The same value twice is the same object, so nothing draws again.
    const once = withValue({}, entry('agree'), true);
    assert.equal(withValue(once, entry('agree'), true), once);
  });

  test('a value that doesn’t fit its field changes nothing', () => {
    const none = {};
    assert.equal(withValue(none, entry('colour'), 'Purple'), none);
    assert.equal(withValue(none, entry('agree'), 'yes'), none);
    assert.equal(withValue(none, entry('size'), 'XL'), none);
    assert.equal(withValue(none, entry('fruits'), ['Kiwi']), none);
    assert.equal(withValue(none, entry('fruits'), ['Pear', 'Pear']), none);
    const one = formEntries([
      field({ name: 'one', kind: 'list', choices: ['A', 'B'], value: [] }),
    ])[0];
    assert.equal(fits(one, ['A', 'B']), false);
    assert.equal(fits(one, ['B']), true);
    const typed = formEntries([
      field({ name: 'city', kind: 'choice', choices: ['Oslo'], typed: true }),
    ])[0];
    assert.equal(fits(typed, 'Bergen'), true);
  });

  test('text is cut to the most a field takes', () => {
    const surname = entry('form1[0].Page1[0].Surname_Name[0]');
    const filled = withValue({}, surname, 'Lovelace');
    assert.equal(filled[surname.name], 'Lovel');
    // A field that says no most is held to the longest a value is told.
    const free = entry('last');
    const long = withValue({}, free, '😀'.repeat(6_000))[free.name];
    assert.equal(typeof long === 'string' && long.length, 10_000);
    // Whole letters, never half of one.
    assert.equal(withValue({}, surname, 'Zoë😀😀😀')[surname.name], 'Zoë😀😀');
  });

  test('needed fields still empty, and what counts as empty', () => {
    const surname = entry('form1[0].Page1[0].Surname_Name[0]');
    assert.deepEqual(neededEmpty(entries, {}), [surname]);
    assert.deepEqual(neededEmpty(entries, withValue({}, surname, '  ')), [
      surname,
    ]);
    assert.deepEqual(neededEmpty(entries, withValue({}, surname, 'Ada')), []);
    assert.equal(isEmpty(false), true);
    assert.equal(isEmpty([]), true);
    assert.equal(isEmpty(['a']), false);
  });

  test('what the tab kept is read against the fields there are', () => {
    const kept = keptFilled(
      {
        colour: 'Red',
        agree: 'not a tick',
        nobody: 'x',
        locked: 'Changed',
        fruits: ['Apple'],
        ['__proto__']: 'x',
      },
      entries,
    );
    assert.deepEqual(kept, { colour: 'Red', fruits: ['Apple'] });
    assert.deepEqual(keptFilled(null, entries), {});
    assert.deepEqual(keptFilled(['x'], entries), {});
  });
});

describe('what a run sends', () => {
  const filled = withValue(
    withValue(withValue({}, entry('size'), 'L'), entry('agree'), true),
    entry('fruits'),
    ['Pear'],
  );

  test('the fields changed, in order, read back whole', () => {
    const list = filledList(entries, filled);
    assert.deepEqual(list, [
      { name: 'agree', value: true },
      { name: 'size', value: 'L' },
      { name: 'fruits', value: ['Pear'] },
    ]);
    assert.equal(filledCount(entries, filled), 3);
    assert.equal(fillWork([]), '');
    assert.deepEqual(readFilled(fillWork(list)), list);
    assert.deepEqual(readFilled(''), []);
  });

  test('a hostile page’s fields are refused whole', () => {
    const bad: unknown[] = [
      undefined,
      42,
      'not json',
      '{}',
      '[null]',
      '[["name", "x"]]',
      '[{"name": "", "value": "x"}]',
      '[{"name": "a", "value": 3}]',
      '[{"name": "a", "value": {"x": 1}}]',
      '[{"name": "a", "value": [1]}]',
      '[{"name": "a", "value": "x"}, {"name": "a", "value": "y"}]',
      JSON.stringify([{ name: 'a'.repeat(1_001), value: '' }]),
      JSON.stringify([{ name: 'a', value: 'x'.repeat(10_001) }]),
      JSON.stringify(
        Array.from({ length: 5_001 }, (_, i) => ({ name: `f${i}`, value: '' })),
      ),
    ];
    for (const text of bad) assert.equal(readFilled(text), null, String(text));
  });

  test('things, fields, or both; never neither', () => {
    const fields = [{ name: 'agree', value: true }];
    assert.deepEqual(readWork('[]', fields), { things: [], fields });
    assert.deepEqual(readWork('', fields), { things: [], fields });
    assert.equal(readWork('[]', []), null);
    assert.equal(readWork('[]', null), null);
    const tick = '[{"kind":"tick","page":0,"box":[1,1,14,14]}]';
    assert.equal(readWork(tick, fields)?.things.length, 1);
    assert.equal(readWork(tick, null), null);
  });

  test('the main button and what a save says', () => {
    const tick = { page: 0, kind: 'tick' as const };
    assert.equal(mainLabel([], 0), 'Sign');
    assert.equal(mainLabel([], 1), 'Fill In 1 Field');
    assert.equal(mainLabel([], 3), 'Fill In 3 Fields');
    assert.equal(mainLabel([tick], 3), 'Sign 1 Page');
    assert.equal(doneWords([], 2), '2 fields filled in');
    assert.equal(doneWords([tick], 1), '1 page signed, 1 field filled in');
    assert.equal(doneWords([], 0), '');
    const have = new Set<string>();
    assert.equal(saveReason([], have, true, null), NOTHING_PLACED);
    assert.equal(saveReason([], have, true, 0), NOTHING_DONE);
    assert.equal(saveReason([], have, true, 2), '');
  });
});

describe('what the reader tells of a field', () => {
  test('its label and facts are kept only as they should be', () => {
    const [kept] = checkFields([
      { ...field({}), label: 'Name', calculated: true, several: false },
    ])!;
    assert.equal(kept.label, 'Name');
    assert.equal(kept.calculated, true);
    assert.equal('several' in kept, false);
    assert.equal(checkFields([{ ...field({}), calculated: 'yes' }]), null);
    assert.equal(checkFields([{ ...field({}), label: 3 }]), null);
    assert.equal(
      checkFields([{ ...field({}), label: 'x'.repeat(1_001) }]),
      null,
    );
  });
});

// The handler, through the queue.

function catchJobs() {
  const jobs: PdfJob[] = [];
  setPdfJobs({
    run: async (job, { dir }) => {
      assert.ok(checkJob(job), 'a job the worker would take');
      jobs.push(job);
      const file = path.join(dir, 'filled.pdf');
      writeFileSync(file, '%PDF-1.7 made up');
      return { files: [file] };
    },
  });
  return jobs;
}

function ended(queue: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const look = (job: ToolJob) => {
      if (job.id !== id) return;
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        queue.off('job-updated', look);
        resolve(job);
      }
    };
    queue.on('job-updated', look);
  });
}

let cases = 0;
async function runFill(values: Record<string, unknown>) {
  const at = path.join(root, `case-${cases++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const input = path.join(at, 'Form.pdf');
  writeFileSync(input, await made.withForm());
  const queue = new ToolQueue({
    handlers: new Map([['sign-pdf', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const [job] = queue.run('sign-pdf', { files: [input], links: [], values });
  return { job: await ended(queue, job.id), save };
}

describe('saving a filled-in copy', () => {
  const fields = [
    { name: 'Form-text', value: 'Ada' },
    { name: 'Form-tick', value: false },
  ];

  test('fields alone are filled in, nothing placed', async () => {
    const jobs = catchJobs();
    const values = runValues([], '', false, fillWork(fields));
    // As the page's values are checked on their way in.
    assert.equal(parseValues(options, values).fields, values.fields);
    const { job, save } = await runFill(values);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(jobs.length, 1);
    const sent = jobs[0];
    assert.ok(sent.kind === 'place');
    assert.deepEqual(sent.things, []);
    assert.deepEqual(sent.fields, fields);
    assert.deepEqual(readdirSync(save), ['Form-signed.pdf']);
  });

  test('fields it can’t read are refused before anything runs', async () => {
    const jobs = catchJobs();
    const tick = '[{"kind":"tick","page":0,"box":[1,1,14,14]}]';
    for (const values of [
      { things: tick, fields: 'not json', name: '', flatten: true },
      {
        things: tick,
        fields: '[{"name":"a","value":7}]',
        name: '',
        flatten: true,
      },
      { things: '[]', fields: '[]', name: '', flatten: true },
    ]) {
      const { job, save } = await runFill(values);
      assert.equal(job.status, 'failed');
      assert.equal(job.error, UNREADABLE);
      assert.deepEqual(readdirSync(save), []);
    }
    assert.equal(jobs.length, 0);
  });
});
