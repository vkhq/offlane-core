// SPDX-License-Identifier: GPL-3.0-or-later
// The guard on the Offlane folder's format. The description of every saved
// form is made from the code and must be the newest one kept; a change to
// a form that an older Offlane would misread, or to where existing things
// go, is refused against every one kept; and every kept sample folder opens
// with this version with nothing lost, migrated up from its own version.
// Every sample is opened from a copy in a temporary folder.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { CHAINS, itemToWrite, sameValue } from '../../../shared/folder/forms';
import { checkDay } from '../../../shared/folder/history';
import {
  schemeOf,
  windowSetOf,
  workListOf,
} from '../../../shared/folder/launcherItems';
import { SUPPORT } from '../../../shared/folder/layout';
import {
  checkPadPage,
  checkPadPicture,
  checkSignatureItem,
  checkSnippet,
} from '../../../shared/folder/lockedItems';
import { oneFileToWrite } from '../../../shared/folder/oneFiles';
import {
  decideVersion,
  readVersionFile,
  SUPPORT_VERSION,
} from '../../../shared/folder/version';
import {
  allProblems,
  describeForms,
  type FormsDescription,
  formProblems,
  keptForms,
  layoutProblems,
  SAMPLE_DIR,
  supportProblems,
} from '../../../scripts/folder-forms';
import { makeSample } from '../../../scripts/folder-sample';
import { workListId } from '../../../src/folder/launcherKinds';
import { MIGRATIONS } from '../../../src/folder/migrations';
import {
  copyFolder,
  formMisfits,
  holdsAll,
  readFolder,
  type ReadFile,
  strictly,
  unlockSample,
} from './formSamples';

const root = path.resolve(__dirname, '..', '..', '..');
const now = describeForms(root);
const kept = keptForms(root);

const made: string[] = [];
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

// --- The description and what is kept ----------------------------------------

describe('the forms as the code makes them', { timeout: 60_000 }, () => {
  test('are the newest kept, and fit every one kept before', () => {
    assert.ok(kept.length > 0);
    assert.deepEqual(allProblems(now, kept), []);
  });

  test('give every kind and part a form, with its number from its chain', () => {
    for (const [kind, chain] of Object.entries(CHAINS)) {
      assert.equal(now.forms[kind]?.format, chain.current, kind);
      assert.equal(now.forms[kind]?.needs, chain.needs, kind);
    }
    for (const name of ['settings', 'shortcuts', 'learnt', 'thisMac']) {
      assert.ok(now.forms[name], name);
    }
  });

  test('carry one migration for each step up, and no other', () => {
    assert.deepEqual(supportProblems(now, MIGRATIONS), []);
    assert.equal(now.support.version, SUPPORT_VERSION);
  });

  test('each kept is numbered in order, with its sample of its version', () => {
    kept.forEach((each, i) => {
      assert.equal(each.number, i + 1);
      const version = path.join(each.dir, SAMPLE_DIR, SUPPORT, 'version.json');
      assert.ok(existsSync(version), `kept forms ${each.number}`);
      const read = readVersionFile(JSON.parse(readFileSync(version, 'utf8')));
      assert.equal(read?.version, each.description.support.version);
    });
  });
});

// --- The rules, on made-up changes ---------------------------------------------

/** The description with one change made to a copy of it. */
function changed(change: (copy: FormsDescription) => void): FormsDescription {
  const copy = structuredClone(now);
  change(copy);
  return copy;
}

const snippet = (copy: FormsDescription) =>
  copy.$defs.SnippetForm as {
    properties: Record<string, unknown>;
    required: string[];
  };

describe('a change to a form', () => {
  test('a new optional field, with the form raised, is allowed', () => {
    const later = changed((copy) => {
      snippet(copy).properties.colour = { type: 'string' };
      copy.forms.snippet.format = 2;
    });
    assert.deepEqual(formProblems(now, later), []);
  });

  test('a new optional field without raising the form is refused', () => {
    const later = changed((copy) => {
      snippet(copy).properties.colour = { type: 'string' };
    });
    assert.match(
      formProblems(now, later).join('\n'),
      /without raising its form/,
    );
  });

  test('a field removed or renamed is refused, unless what it needs is raised', () => {
    const removed = changed((copy) => {
      delete snippet(copy).properties.keyword;
      snippet(copy).required = snippet(copy).required.filter(
        (name) => name !== 'keyword',
      );
      copy.forms.snippet.format = 2;
    });
    assert.match(formProblems(now, removed).join('\n'), /keyword was removed/);
    const renamed = changed((copy) => {
      const fields = snippet(copy).properties;
      fields.trigger = fields.keyword;
      delete fields.keyword;
      copy.forms.snippet.format = 2;
    });
    assert.match(formProblems(now, renamed).join('\n'), /keyword was removed/);
    const needing = structuredClone(removed);
    needing.forms.snippet.needs = 2;
    assert.deepEqual(formProblems(now, needing), []);
  });

  test('a field whose type changed is refused', () => {
    const later = changed((copy) => {
      snippet(copy).properties.created = { type: 'string' };
      copy.forms.snippet.format = 2;
    });
    assert.match(
      formProblems(now, later).join('\n'),
      /snippet\.created changed its type/,
    );
  });

  test('a new required field, or one made required, is refused', () => {
    const added = changed((copy) => {
      snippet(copy).properties.colour = { type: 'string' };
      snippet(copy).required.push('colour');
      copy.forms.snippet.format = 2;
    });
    assert.match(formProblems(now, added).join('\n'), /colour became required/);
    const made = changed((copy) => {
      const form = copy.$defs.QuicklinkForm as { required: string[] };
      form.required.push('alias');
      copy.forms.quicklink.format = 2;
    });
    assert.match(formProblems(now, made).join('\n'), /alias became required/);
  });

  test('a new choice is allowed; a choice taken away is refused', () => {
    const more = changed((copy) => {
      const format = snippet(copy).properties.format as { enum?: unknown[] };
      format.enum = [...(format.enum ?? ['plain']), 'later'];
      copy.forms.snippet.format = 2;
    });
    assert.deepEqual(formProblems(now, more), []);
    const fewer = changed((copy) => {
      (copy.$defs.SignatureKind as { enum: unknown[] }).enum = ['drawn'];
      copy.forms.signature.format = 2;
    });
    assert.match(formProblems(now, fewer).join('\n'), /kind changed its type/);
  });

  test('a whole number may become any number, never the other way', () => {
    const created = (type: string, format: number) =>
      changed((copy) => {
        (snippet(copy).properties.created as { type: string }).type = type;
        copy.forms.snippet.format = format;
      });
    assert.deepEqual(
      formProblems(created('integer', 1), created('number', 2)),
      [],
    );
    assert.match(
      formProblems(created('number', 2), created('integer', 3)).join('\n'),
      /created changed its type/,
    );
  });

  test('a kind removed, or a form or what it needs going back, is refused', () => {
    const gone = changed((copy) => {
      delete copy.forms.pad;
    });
    assert.match(formProblems(now, gone).join('\n'), /pad: the form is gone/);
    const later = changed((copy) => {
      copy.forms.pad.format = 3;
      copy.forms.pad.needs = 2;
    });
    assert.match(formProblems(later, now).join('\n'), /went back from 3/);
    assert.match(formProblems(later, now).join('\n'), /needs went back/);
  });

  test('a new kind is allowed', () => {
    const later = changed((copy) => {
      copy.forms.gadget = { format: 1, needs: 1, schema: { type: 'object' } };
      copy.layout['kind.gadget'] = 'support/gadgets/ab12cd.json';
    });
    assert.deepEqual(formProblems(now, later), []);
    assert.deepEqual(layoutProblems(now, later), []);
  });
});

describe('a change to where things go', () => {
  const moved = changed((copy) => {
    copy.layout['kind.snippet'] = 'support/notes/ab/ab12cd.locked';
  });

  test('is refused without a higher support version', () => {
    assert.match(
      layoutProblems(now, moved).join('\n'),
      /kind\.snippet moved .* support version wasn't raised/,
    );
    const gone = changed((copy) => {
      delete copy.layout['setting.app.maxConcurrent'];
    });
    assert.match(layoutProblems(now, gone).join('\n'), /maxConcurrent is gone/);
  });

  test('needs its migration with the higher version', () => {
    const raised = structuredClone(moved);
    raised.support.version = 2;
    assert.deepEqual(layoutProblems(now, raised), []);
    assert.match(
      supportProblems(raised, []).join('\n'),
      /No migration makes version 2/,
    );
    assert.deepEqual(supportProblems(raised, [{ to: 2, needs: 1 }]), []);
    assert.match(
      supportProblems(raised, [
        { to: 2, needs: 1 },
        { to: 2, needs: 1 },
      ]).join('\n'),
      /Two migrations/,
    );
    assert.match(
      supportProblems(raised, [{ to: 2, needs: 2 }]).join('\n'),
      /needs 1, but its migrations come to 2/,
    );
    assert.match(
      supportProblems(now, [{ to: 2, needs: 1 }]).join('\n'),
      /isn't carried/,
    );
  });

  test('and with them, a kept sample of the new version', () => {
    const raised = structuredClone(moved);
    raised.support.version = 2;
    const problems = allProblems(raised, kept, [{ to: 2, needs: 1 }]);
    assert.deepEqual(
      problems.filter((problem) => !problem.startsWith('The forms changed')),
      [],
    );
    assert.match(problems.join('\n'), /keep them with --keep/);
  });

  test('a support version going back is refused', () => {
    const later = changed((copy) => {
      copy.support.version = 2;
    });
    assert.match(layoutProblems(later, now).join('\n'), /went back from 2/);
  });
});

// --- Every kept sample opens ---------------------------------------------------

/** What each kind's own check makes of a value read from the folder, for
 *  the kinds whose checks need nothing of this Mac; null where refused. */
function ownersCheck(file: ReadFile): unknown {
  if (file.place.of !== 'item' || !file.value) return 'not checked';
  const { kind, id } = file.place;
  const value = file.value;
  switch (kind) {
    case 'snippet':
      return checkSnippet(value);
    case 'pad':
      return checkPadPage(value);
    case 'padPicture':
      return checkPadPicture(value);
    case 'signature':
      return checkSignatureItem(id, value);
    case 'scheme':
      return schemeOf(id, value);
    case 'layout':
      return windowSetOf(id, value);
    case 'session':
      return workListOf(id, value, workListId);
    case 'history':
      return checkDay(id, value, (meta) => meta as object);
    default:
      return 'not checked';
  }
}

/** Brings the copy at `root` up to this version's support version, as an
 *  update would, through every migration from its own. */
async function migrate(at: string, from: number): Promise<void> {
  for (const migration of MIGRATIONS.filter((each) => each.to > from)) {
    const into = await realpath(
      await mkdtemp(path.join(tmpdir(), 'offlane-migrate-')),
    );
    made.push(into);
    await migration.run({ from: path.join(at, SUPPORT), into });
    await rm(path.join(at, SUPPORT), { recursive: true, force: true });
    await cp(into, path.join(at, SUPPORT), { recursive: true });
  }
}

/** What a value is made of, without what it holds: each field's name, and
 *  the kind of each value. */
function shapeOf(value: unknown): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return [...new Set(value.map((each) => JSON.stringify(shapeOf(each))))]
      .sort()
      .map((each) => JSON.parse(each) as unknown);
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, each]) => [key, shapeOf(each)]),
    );
  }
  return typeof value;
}

/** Every item and part of a folder read, by its place. */
const byPlace = (files: ReadFile[]) =>
  new Map(
    files
      .filter((file) => file.place.of !== 'other' && file.place.of !== 'own')
      .map((file) => [file.relative, file]),
  );

describe('every kept sample folder', { timeout: 120_000 }, () => {
  const strict = strictly(now);

  for (const each of kept) {
    test(`kept forms ${each.number} opens with this version, nothing lost`, async () => {
      const { base, root: copy } = await copyFolder(
        path.join(each.dir, SAMPLE_DIR),
      );
      made.push(base);
      const { key } = await unlockSample(copy);
      const before = byPlace(await readFolder(copy, key));

      const version = readVersionFile(
        JSON.parse(
          readFileSync(path.join(copy, SUPPORT, 'version.json'), 'utf8'),
        ),
      );
      assert.ok(version, 'its version file reads');
      const decision = decideVersion(version);
      assert.ok(
        decision.action === 'carry-on' || decision.action === 'migrate',
        decision.action,
      );
      if (decision.action === 'migrate') await migrate(copy, decision.from);

      const files = await readFolder(copy, key);
      const after = byPlace(files);
      // Nothing that was there is gone, and each holds all it held.
      for (const [relative, was] of before) {
        const is = after.get(relative);
        assert.ok(is, `${relative} is still there`);
        assert.ok(holdsAll(is.value, was.onDisk), `${relative} holds all`);
      }
      for (const file of files) {
        if (file.place.of === 'other') continue;
        assert.equal(file.status, 'ok', file.relative);
        // As this version describes it, and as its kind's owner takes it.
        assert.deepEqual(
          formMisfits(strict, file.form!, file.value),
          [],
          file.relative,
        );
        assert.notEqual(ownersCheck(file), null, file.relative);
        assert.ok(holdsAll(file.value, file.onDisk), file.relative);
        // Opened and left as it was, it isn't written again.
        if (file.place.of === 'item') {
          const raw = file.raw!;
          const again = itemToWrite(
            {
              item: {
                envelope: {
                  kind: file.place.kind,
                  id: file.place.id,
                  format: raw.format as number,
                  needs: raw.needs as number,
                  changed: raw.changed as number,
                  value: file.onDisk!,
                },
                value: file.value!,
                extra: {},
              },
              understood: file.value!,
            },
            {
              kind: file.place.kind,
              id: file.place.id,
              value: file.value!,
              changed: raw.changed as number,
            },
            CHAINS[file.place.kind],
          );
          assert.ok(sameValue(again, raw), file.relative);
        }
        if (file.place.of === 'part') {
          const raw = file.raw!;
          const again = oneFileToWrite(
            {
              read: {
                format: raw.format as number,
                needs: raw.needs as number,
                changed: raw.changed as number,
                onDisk: file.onDisk!,
                value: file.value!,
                extra: {},
              },
              understood: file.value!,
            },
            {
              file: file.place.file,
              value: file.value!,
              changed: raw.changed as number,
            },
          );
          assert.ok(sameValue(again, raw), file.relative);
        }
      }
    });
  }

  test('a folder made now is written in the forms described, as kept', async () => {
    const work = await realpath(
      await mkdtemp(path.join(tmpdir(), 'offlane-made-')),
    );
    made.push(work);
    const fresh = path.join(work, 'Offlane');
    await makeSample(fresh, '0.0.0-test');
    const newest = kept.at(-1)!;
    const { root: copy, base } = await copyFolder(
      path.join(newest.dir, SAMPLE_DIR),
    );
    made.push(base);

    const freshFiles = await readFolder(fresh, (await unlockSample(fresh)).key);
    const keptFiles = await readFolder(copy, (await unlockSample(copy)).key);
    assert.deepEqual(
      freshFiles.map((file) => file.relative),
      keptFiles.map((file) => file.relative),
    );
    const keptOf = new Map(keptFiles.map((file) => [file.relative, file]));
    for (const file of freshFiles) {
      if (file.place.of === 'other') continue;
      assert.equal(file.status, 'ok', file.relative);
      assert.deepEqual(
        formMisfits(strict, file.form!, file.value),
        [],
        file.relative,
      );
      // Written in the same shape as the newest kept, field for field: a
      // writer that changed what it writes needs its forms kept again. A
      // value may differ, as a default may change.
      assert.deepEqual(
        shapeOf(file.value),
        shapeOf(keptOf.get(file.relative)!.value),
        `${file.relative} is written as the newest kept forms have it`,
      );
    }
  });

  test('a value with a field the description lacks doesn’t fit it', () => {
    assert.match(
      formMisfits(strict, 'snippet', {
        name: 'A',
        text: 'B',
        keyword: null,
        tags: [],
        format: 'plain',
        created: 1,
        colour: 'red',
      }).join('\n'),
      /has no colour/,
    );
  });
});
