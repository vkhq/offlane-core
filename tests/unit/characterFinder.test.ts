import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { ASSETS } from '../../scripts/build';
import {
  BUILT_CHARACTERS,
  characterNamesFolder,
  NAMES_FILES,
  readCharacterNames,
} from '../../src/launcher/features/characterNames';
import {
  Characters,
  type CharactersDeps,
} from '../../src/launcher/features/characters';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';
import {
  type CharacterKept,
  KEYWORD_REFUSALS,
  MAX_OWN_KEYWORDS,
  NOTHING_KEPT,
} from '../../shared/launcher/characters/kept';
import { RECENTS_TITLE } from '../../shared/launcher/characters/search';
import { englishCharacters } from '../../shared/launcher/characters/set';
import {
  ALL_GROUPS,
  CHARACTER_COLUMNS,
  CHARACTER_FINDER_COMMAND,
  characterActions,
  characterCells,
  characterItemId,
  characterKeys,
  characterOf,
  groupFilter,
  SKIN_TONE_TITLES,
  skinToneCells,
  skinToneOf,
  wordsTyped,
} from '../../shared/launcher/characters/view';
import {
  APP_COMMANDS,
  checkItemId,
  checkRunRequest,
  type CheckedRun,
  ITEM_ACTIONS,
} from '../../shared/launcher/commands';
import type { PasteContent } from '../../shared/launcher/effects';
import { gridRows, moveInGrid } from '../../shared/launcher/grid';
import type { ActionId, RunResult } from '../../shared/launcher/types';
import type {
  FormView,
  GridSection,
  GridView,
  ViewPatch,
} from '../../shared/launcher/views';
import { FRAME_LIMITS, FrameKind } from '../../shared/core/wire';

const set = englishCharacters();
const THUMB = '👍';
const THUMB_MEDIUM = '👍🏽';
const HEART = '❤️';
const kept = (more: Partial<CharacterKept> = {}): CharacterKept => ({
  ...NOTHING_KEPT,
  ...more,
});
const ids = (sections: GridSection[]) =>
  sections.flatMap(({ cells }) => cells.map(({ id }) => id));
const glyphs = (sections: GridSection[]) =>
  sections.flatMap(({ cells }) => cells.map(({ glyph }) => glyph));

describe('Character Finder’s cells', () => {
  test('an id names a character and where its cell is, and only that', () => {
    assert.equal(characterItemId(THUMB), `character:${THUMB}`);
    assert.deepEqual(characterOf(`character:${THUMB}`), {
      character: THUMB,
      row: 'cell',
    });
    assert.deepEqual(characterOf(characterItemId(THUMB, 'lately')), {
      character: THUMB,
      row: 'lately',
    });
    assert.deepEqual(characterOf(characterItemId(THUMB, 'tone')), {
      character: THUMB,
      row: 'tone',
    });
    for (const forged of [
      'character:',
      `character:${'a'.repeat(41)}`,
      'characters:a',
      'command:character-finder',
      7,
      null,
    ]) {
      assert.equal(characterOf(forged), null, String(forged));
    }
  });

  test('with nothing typed, every group is there under its name', () => {
    const sections = characterCells(set, kept(), '');
    assert.deepEqual(
      sections.map(({ title }) => title),
      set.groups.map(({ title }) => title),
    );
    assert.equal(ids(sections).length, set.characters.length);
    const [first] = sections[0].cells;
    assert.equal(first.id, characterItemId(first.glyph as string));
    assert.ok(first.title.length > 0);
  });

  test('those used lately come first, in cells of their own', () => {
    const sections = characterCells(
      set,
      kept({ recents: [THUMB_MEDIUM, HEART] }),
      '',
    );
    assert.equal(sections[0].title, RECENTS_TITLE);
    assert.deepEqual(ids([sections[0]]), [
      characterItemId(THUMB_MEDIUM, 'lately'),
      characterItemId(HEART, 'lately'),
    ]);
    // A cell's id is its alone, though the character is in the grid twice:
    // moving through the grid goes by id.
    const all = ids(sections);
    assert.equal(new Set(all).size, all.length);
    const rows = gridRows(sections, CHARACTER_COLUMNS);
    assert.equal(
      moveInGrid(sections, CHARACTER_COLUMNS, rows[0][0], 'down'),
      rows[1][0],
    );
  });

  test('the whole grid is far under what one answer may hold', () => {
    const sections = characterCells(set, kept({ recents: [THUMB] }), '');
    const bytes = Buffer.byteLength(JSON.stringify(sections));
    assert.ok(bytes < FRAME_LIMITS[FrameKind.json] / 4, `${bytes} bytes`);
  });

  test('“thumbs” finds 👍, in the tone chosen', () => {
    const plain = characterCells(set, kept(), 'thumbs');
    assert.equal(plain.length, 1);
    assert.equal(plain[0].title, undefined);
    assert.ok(glyphs(plain).includes(THUMB));
    const toned = characterCells(set, kept({ tone: 'medium' }), 'thumbs');
    assert.ok(glyphs(toned).includes(THUMB_MEDIUM));
    assert.ok(ids(toned).includes(characterItemId(THUMB_MEDIUM)));
    assert.equal(glyphs(toned).includes(THUMB), false);
  });

  test('what finds nothing gives no section', () => {
    assert.deepEqual(characterCells(set, kept(), 'zzzzqqqq'), []);
  });

  test('a group can be shown alone, searched or not', () => {
    const filter = groupFilter(set);
    assert.equal(filter.value, ALL_GROUPS);
    assert.deepEqual(
      filter.options.map(({ label }) => label),
      ['All Characters', ...set.groups.map(({ title }) => title)],
    );
    const group = set.byForm.get(HEART)?.group as number;
    for (const recents of [[], [THUMB]]) {
      const alone = characterCells(set, kept({ recents }), '', String(group));
      assert.deepEqual(
        alone.map(({ title }) => title),
        [set.groups[group].title],
      );
      assert.equal(alone[0].cells.length, set.groups[group].characters.length);
    }
    const found = characterCells(set, kept(), 'heart', String(group));
    assert.ok(found[0].cells.length > 0);
    for (const glyph of glyphs(found)) {
      assert.equal(set.byForm.get(glyph as string)?.group, group);
    }
    const everywhere = characterCells(set, kept(), 'heart');
    assert.ok(everywhere[0].cells.length > found[0].cells.length);
    // A choice that is none of them shows all.
    for (const odd of ['999', '-1', 'x', '1e1']) {
      assert.deepEqual(
        characterCells(set, kept(), '', odd),
        characterCells(set, kept(), ''),
      );
    }
  });

  test('↵ pastes and ⌘C copies; where nothing can be pasted, ↵ copies', () => {
    assert.deepEqual(characterKeys(true), [
      { keys: ['↵'], action: 'paste-character', label: 'Paste' },
      { keys: ['⌘', 'C'], action: 'copy-character', label: 'Copy' },
    ]);
    assert.deepEqual(characterKeys(false), [
      { keys: ['↵'], action: 'copy-character', label: 'Copy' },
    ]);
  });

  test('a cell offers only what fits it', () => {
    assert.deepEqual(
      characterActions({ canPaste: true, toned: true, recents: true }),
      [
        'paste-character',
        'copy-character',
        'set-skin-tone',
        'set-character-words',
        'clear-recent-characters',
      ],
    );
    assert.deepEqual(
      characterActions({ canPaste: false, toned: false, recents: false }),
      ['copy-character', 'set-character-words'],
    );
  });

  test('a skin tone is chosen from the character’s own six forms', () => {
    const cells = skinToneCells(set, THUMB_MEDIUM);
    assert.deepEqual(
      cells.map(({ title }) => title),
      [...SKIN_TONE_TITLES],
    );
    assert.equal(cells[0].glyph, THUMB);
    assert.equal(cells[3].glyph, THUMB_MEDIUM);
    assert.equal(cells[3].id, characterItemId(THUMB_MEDIUM, 'tone'));
    assert.equal(skinToneOf(set, THUMB), null);
    assert.equal(skinToneOf(set, THUMB_MEDIUM), 'medium');
    // Only where Unicode allows one.
    assert.deepEqual(skinToneCells(set, HEART), []);
    assert.equal(skinToneOf(set, HEART), undefined);
    assert.equal(skinToneOf(set, 'x'), undefined);
  });

  test('search words are typed with commas between', () => {
    assert.deepEqual(wordsTyped(' hooray,  well done ,,\nyes '), [
      'hooray',
      'well done',
      'yes',
    ]);
    assert.deepEqual(wordsTyped('  '), []);
  });
});

describe('Character Finder’s ids, from a page', () => {
  const tools = new Set<string>();
  const all = { has: () => true };

  test('its command is one of the launcher’s', () => {
    assert.ok(
      APP_COMMANDS.some(({ id }) => id === CHARACTER_FINDER_COMMAND.id),
    );
    assert.equal(
      checkItemId(CHARACTER_FINDER_COMMAND.id, tools)?.kind,
      'command',
    );
  });

  test('a cell is taken only while main has it out', () => {
    const itemId = characterItemId(THUMB);
    assert.equal(checkItemId(itemId, tools), null);
    assert.deepEqual(checkItemId(itemId, tools, all), {
      kind: 'character',
      itemId,
      character: THUMB,
      row: 'cell',
    });
  });

  test('only a character’s own actions are taken', () => {
    const itemId = characterItemId(THUMB);
    for (const action of ITEM_ACTIONS.character) {
      assert.ok(checkRunRequest({ itemId, action, query: '' }, tools, all));
    }
    for (const action of ['trash', 'run', 'paste-clip', 'copy-file', 7]) {
      assert.equal(
        checkRunRequest({ itemId, action, query: '' }, tools, all),
        null,
        String(action),
      );
    }
  });
});

/** The feature over fakes of everything outside it. */
function made(
  given: {
    canPaste?: boolean;
    pasteReady?: boolean;
    pastes?: boolean;
    kept?: CharacterKept;
    preferred?: string[];
    names?: CharactersDeps['names'];
  } = {},
) {
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const did: string[] = [];
  const pasted: PasteContent[] = [];
  const copied: string[] = [];
  const told: string[] = [];
  let remembered = given.kept ?? kept();
  const characters = new Characters({
    views,
    use: {
      canPaste: () => given.canPaste ?? true,
      pasteReady: () => given.pasteReady ?? true,
      paste: async (content) => {
        did.push('paste');
        pasted.push(content);
        return given.pastes ?? true;
      },
      writeText: async (text) => {
        did.push('copy');
        copied.push(text);
      },
      hidePanel: async () => {
        did.push('hide');
      },
      tell: (title, body) => void told.push(`${title}: ${body}`),
    },
    kept: () => remembered,
    keep: (next) => {
      remembered = next;
    },
    preferred: () => given.preferred ?? ['en-GB'],
    names: given.names,
  });
  const run = async (itemId: string, action: ActionId) => {
    const checked = checkRunRequest(
      { itemId, action, query: '' },
      new Set<string>(),
      { has: (id) => characters.has(id) },
    );
    if (checked?.kind !== 'character') throw new Error('Refused at the door');
    return characters.run(
      checked as Extract<CheckedRun, { kind: 'character' }>,
    );
  };
  const open = () => {
    const pushed = characters.open();
    assert.equal(pushed.kind, 'push');
    const { viewId, view } = pushed as Extract<RunResult, { kind: 'push' }>;
    return { viewId, view: view as GridView };
  };
  return {
    characters,
    views,
    patches,
    did,
    pasted,
    copied,
    told,
    kept: () => remembered,
    run,
    open,
  };
}

describe('Character Finder, opened', () => {
  test('it is a grid main searches, with a choice of group', async () => {
    const { open, views } = made({ kept: kept({ recents: [HEART] }) });
    const { viewId, view } = open();
    assert.equal(view.type, 'grid');
    assert.equal(view.title, 'Character Finder');
    assert.equal(view.columns, CHARACTER_COLUMNS);
    assert.equal(view.search, 'main');
    assert.equal(view.filter?.value, ALL_GROUPS);
    assert.deepEqual(view.keys, characterKeys(true));
    assert.equal(view.sections[0].title, RECENTS_TITLE);
    const found = await views.searchGrid(viewId, 'thumbs');
    assert.ok(glyphs(found).includes(THUMB));
    const group = String(set.byForm.get(HEART)?.group);
    const hearts = await views.searchGrid(viewId, 'heart', group);
    assert.ok(glyphs(hearts).includes(HEART));
  });

  test('a search that isn’t one is refused', async () => {
    const { open, views } = made();
    const { viewId } = open();
    await assert.rejects(views.searchGrid(viewId, 7), /Not a search/);
    await assert.rejects(
      views.searchGrid(viewId, 'x'.repeat(1001)),
      /Not a search/,
    );
    await assert.rejects(
      views.searchGrid(viewId, '', 'no-such-group'),
      /Not one of its filters/,
    );
    await assert.rejects(views.searchGrid('nowhere', ''), /Not a grid/);
    // A grid's cells aren't a list's rows.
    await assert.rejects(views.search(viewId, ''), /Not a view/);
  });

  test('a cell is known only while a grid is open', () => {
    const { characters, open } = made();
    const itemId = characterItemId(THUMB);
    assert.equal(characters.has(itemId), false);
    open();
    assert.equal(characters.has(itemId), true);
    assert.equal(characters.has(characterItemId(THUMB_MEDIUM, 'lately')), true);
    assert.equal(characters.has(characterItemId('x')), false);
    assert.equal(characters.has(characterItemId(THUMB, 'tone')), false);
    assert.equal(characters.has('command:character-finder'), false);
    characters.clear();
    assert.equal(characters.has(itemId), false);
  });

  test('where nothing can be pasted, ↵ copies and Paste isn’t offered', async () => {
    const { open, run, copied } = made({ canPaste: false });
    assert.deepEqual(open().view.keys, characterKeys(false));
    await assert.rejects(
      run(characterItemId(THUMB), 'paste-character'),
      /Not an action for this character/,
    );
    await run(characterItemId(THUMB), 'copy-character');
    assert.deepEqual(copied, [THUMB]);
  });
});

describe('using a character', () => {
  test('↵ pastes the character shown, once the panel has hidden', async () => {
    const {
      open,
      run,
      did,
      pasted,
      copied,
      kept: now,
      views,
    } = made({
      kept: kept({ tone: 'medium' }),
    });
    const { viewId } = open();
    const [found] = await views.searchGrid(viewId, 'thumbs up');
    const cell = found.cells.find(({ glyph }) => glyph === THUMB_MEDIUM);
    assert.ok(cell);
    const result = await run(cell.id, 'paste-character');
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.deepEqual(did, ['hide', 'paste']);
    assert.deepEqual(pasted, [{ text: THUMB_MEDIUM }]);
    assert.deepEqual(copied, []);
    // Remembered in the form it was used in.
    assert.deepEqual(now().recents, [THUMB_MEDIUM]);
  });

  test('a symbol is pasted as it is', async () => {
    const { open, run, pasted, views } = made();
    const { viewId } = open();
    const [found] = await views.searchGrid(viewId, 'euro');
    const cell = found.cells.find(({ glyph }) => glyph === '€');
    assert.ok(cell);
    await run(cell.id, 'paste-character');
    assert.deepEqual(pasted, [{ text: '€' }]);
  });

  test('without Accessibility it is copied instead, and that is said', async () => {
    const { open, run, did, copied, kept: now } = made({ pasteReady: false });
    open();
    const result = await run(characterItemId(THUMB), 'paste-character');
    assert.deepEqual(did, ['copy']);
    assert.deepEqual(copied, [THUMB]);
    assert.equal(result.kind, 'done');
    assert.match(
      (result as { toast?: string }).toast ?? '',
      /Copied: press ⌘V.*Accessibility/,
    );
    assert.deepEqual(now().recents, [THUMB]);
  });

  test('where the app in front won’t take it, it is copied and that is told', async () => {
    const { open, run, did, copied, told } = made({ pastes: false });
    open();
    const result = await run(characterItemId(THUMB), 'paste-character');
    assert.deepEqual(did, ['hide', 'paste', 'copy']);
    assert.deepEqual(copied, [THUMB]);
    assert.deepEqual(told, ['Copied: It couldn’t be pasted there. Press ⌘V.']);
    assert.deepEqual(result, { kind: 'done', hide: true });
  });

  test('⌘C copies it, and the grid shows it as used lately', async () => {
    const { open, run, did, copied, patches, kept: now } = made();
    const { viewId } = open();
    const result = await run(characterItemId(HEART), 'copy-character');
    assert.deepEqual(did, ['copy']);
    assert.deepEqual(copied, [HEART]);
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'Copied',
      thenHide: true,
    });
    assert.deepEqual(now().recents, [HEART]);
    const patch = patches.at(-1);
    assert.equal(patch?.viewId, viewId);
    assert.equal(patch?.op, 'set-cells');
    const sections = patch?.payload as GridSection[];
    assert.equal(sections[0].title, RECENTS_TITLE);
    assert.deepEqual(glyphs([sections[0]]), [HEART]);
  });

  test('a cell of those used lately is used as any other', async () => {
    const { open, run, pasted } = made({ kept: kept({ recents: [HEART] }) });
    open();
    await run(characterItemId(HEART, 'lately'), 'paste-character');
    assert.deepEqual(pasted, [{ text: HEART }]);
  });

  test('a character that isn’t listed is refused, and nothing is pasted', async () => {
    const { open, run, did, characters } = made();
    open();
    await assert.rejects(
      run(characterItemId('rm -rf'), 'paste-character'),
      /Refused at the door/,
    );
    await assert.rejects(
      characters.run({
        kind: 'character',
        itemId: characterItemId('x'),
        character: 'x',
        row: 'cell',
        action: 'paste-character',
        query: '',
      }),
      /isn’t one Character Finder lists/,
    );
    assert.deepEqual(did, []);
  });

  test('with no grid open, nothing is run', async () => {
    const { run } = made();
    await assert.rejects(
      run(characterItemId(THUMB), 'paste-character'),
      /Refused at the door/,
    );
  });

  test('⌘K lists what a cell has, with its keys', () => {
    const { open, characters } = made({ kept: kept({ recents: [HEART] }) });
    open();
    const item = (character: string) => ({
      kind: 'character' as const,
      itemId: characterItemId(character),
      character,
      row: 'cell' as const,
    });
    assert.deepEqual(
      characters.actions(item(THUMB)).map((one) => [one.title, one.shortcut]),
      [
        ['Paste', '↵'],
        ['Copy to Clipboard', '⌘C'],
        ['Choose Skin Tone…', undefined],
        ['Set Search Words…', undefined],
        ['Clear Used Lately', undefined],
      ],
    );
    assert.deepEqual(
      characters.actions(item(HEART)).map((one) => one.id),
      [
        'paste-character',
        'copy-character',
        'set-character-words',
        'clear-recent-characters',
      ],
    );
  });

  test('Clear Used Lately forgets them, and only them', async () => {
    const start = kept({
      recents: [HEART, THUMB],
      tone: 'dark',
      own: { [HEART]: ['love'] },
    });
    const { open, run, kept: now, patches } = made({ kept: start });
    open();
    const result = await run(characterItemId(HEART), 'clear-recent-characters');
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'Used Lately cleared',
    });
    assert.deepEqual(now(), { ...start, recents: [] });
    const sections = patches.at(-1)?.payload as GridSection[];
    assert.notEqual(sections[0].title, RECENTS_TITLE);
    // With none left there is nothing to clear.
    await assert.rejects(
      run(characterItemId(HEART), 'clear-recent-characters'),
      /Not an action for this character/,
    );
  });
});

describe('choosing a skin tone', () => {
  test('it is chosen from a grid of the character’s forms, for every character', async () => {
    const { open, run, kept: now, patches, characters } = made();
    const { viewId } = open();
    const pushed = await run(characterItemId(THUMB), 'set-skin-tone');
    assert.equal(pushed.kind, 'push');
    const { view } = pushed as Extract<RunResult, { kind: 'push' }>;
    const grid = view as GridView;
    assert.equal(grid.type, 'grid');
    assert.equal(grid.columns, 6);
    assert.equal(grid.search, undefined);
    assert.deepEqual(grid.keys, [
      { keys: ['↵'], action: 'use-skin-tone', label: 'Use This Skin Tone' },
    ]);
    const cell = grid.sections[0].cells[3];
    assert.equal(cell.glyph, THUMB_MEDIUM);
    assert.deepEqual(
      characters
        .actions({
          kind: 'character',
          itemId: cell.id,
          character: THUMB_MEDIUM,
          row: 'tone',
        })
        .map((one) => [one.id, one.shortcut]),
      [['use-skin-tone', '↵']],
    );
    const result = await run(cell.id, 'use-skin-tone');
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'Skin tone chosen',
    });
    assert.equal(now().tone, 'medium');
    // The grid it was opened from shows every such character in it.
    const patch = patches.at(-1);
    assert.equal(patch?.viewId, viewId);
    assert.equal(patch?.op, 'set-cells');
    const shown = glyphs(patch?.payload as GridSection[]);
    assert.ok(shown.includes(THUMB_MEDIUM));
    assert.ok(shown.includes('👋🏽'));
    assert.equal(shown.includes(THUMB), false);
    // Its cells are gone with it.
    assert.equal(characters.has(cell.id), false);
  });

  test('the first cell takes the tone away', async () => {
    const { open, run, kept: now } = made({ kept: kept({ tone: 'dark' }) });
    open();
    const pushed = await run(characterItemId(THUMB), 'set-skin-tone');
    const grid = (pushed as Extract<RunResult, { kind: 'push' }>)
      .view as GridView;
    await run(grid.sections[0].cells[0].id, 'use-skin-tone');
    assert.equal(now().tone, null);
  });

  test('a character that takes none is refused', async () => {
    const { open, run, kept: now } = made();
    open();
    await assert.rejects(
      run(characterItemId(HEART), 'set-skin-tone'),
      /Not an action for this character/,
    );
    // Nor is a tone taken from a cell that was never handed out, or a
    // cell of the tones pasted.
    await assert.rejects(
      run(characterItemId(THUMB_MEDIUM, 'tone'), 'use-skin-tone'),
      /Refused at the door/,
    );
    await assert.rejects(
      run(characterItemId(THUMB_MEDIUM), 'use-skin-tone'),
      /Not an action for this character/,
    );
    const pushed = await run(characterItemId(THUMB), 'set-skin-tone');
    const grid = (pushed as Extract<RunResult, { kind: 'push' }>)
      .view as GridView;
    await assert.rejects(
      run(grid.sections[0].cells[1].id, 'paste-character'),
      /Not an action for this character/,
    );
    assert.equal(now().tone, null);
  });
});

describe('a person’s own search words', () => {
  const form = async (from: ReturnType<typeof made>, character: string) => {
    const pushed = await from.run(
      characterItemId(character),
      'set-character-words',
    );
    assert.equal(pushed.kind, 'push');
    const { viewId, view } = pushed as Extract<RunResult, { kind: 'push' }>;
    return { viewId, view: view as FormView };
  };

  test('they are typed in a form, kept by the character whatever its tone, and found by', async () => {
    const from = made({ kept: kept({ tone: 'medium' }) });
    const { viewId: gridId } = from.open();
    const { viewId, view } = await form(from, THUMB_MEDIUM);
    assert.equal(view.type, 'form');
    assert.equal(view.title, `Search Words for ${THUMB}`);
    assert.equal(view.fields[0].kind, 'tags');
    assert.equal(view.fields[0].value, '');
    const result = await from.views.submit(viewId, {
      words: 'Nice One, agreed',
    });
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'Search words saved',
    });
    assert.deepEqual(from.kept().own, { [THUMB]: ['nice one', 'agreed'] });
    const found = await from.views.searchGrid(gridId, 'agreed');
    assert.deepEqual(glyphs(found), [THUMB_MEDIUM]);
    // The form shows them the next time.
    const again = await form(from, THUMB);
    assert.equal(again.view.fields[0].value, 'nice one, agreed');
    assert.deepEqual(await from.views.submit(again.viewId, { words: ' ' }), {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'Search words removed',
    });
    assert.deepEqual(from.kept().own, {});
  });

  test('words that can’t be kept are said in the field, and nothing changes', async () => {
    const from = made();
    from.open();
    const { viewId } = await form(from, HEART);
    const many = Array.from(
      { length: MAX_OWN_KEYWORDS + 1 },
      (_, at) => `word${at}`,
    ).join(',');
    assert.deepEqual(await from.views.submit(viewId, { words: many }), {
      kind: 'errors',
      errors: { words: KEYWORD_REFUSALS['too-many'] },
    });
    assert.deepEqual(await from.views.submit(viewId, { words: '!!!' }), {
      kind: 'errors',
      errors: { words: KEYWORD_REFUSALS['not-words'] },
    });
    assert.deepEqual(
      await from.views.submit(viewId, { words: 'x'.repeat(33) }),
      { kind: 'errors', errors: { words: KEYWORD_REFUSALS['too-long'] } },
    );
    assert.deepEqual(from.kept().own, {});
    await assert.rejects(
      from.views.submit(viewId, { words: 7 }),
      /Not what the form asks for/,
    );
  });
});

describe('names in the Mac’s language', () => {
  test('they are found beside English ones', async () => {
    const from = made({
      preferred: ['de-DE', 'en'],
      names: (language) => readCharacterNames(language),
    });
    const { viewId } = from.open();
    const german = await from.views.searchGrid(viewId, 'daumen');
    assert.ok(glyphs(german).includes(THUMB));
    const english = await from.views.searchGrid(viewId, 'thumbs');
    assert.ok(glyphs(english).includes(THUMB));
    const cell = german[0].cells.find(({ glyph }) => glyph === THUMB);
    assert.match(cell?.title ?? '', /Daumen/);
  });

  test('a file that is missing, or for other characters, leaves English', async () => {
    for (const names of [
      () => null,
      () => ({ language: 'de', parent: null, lines: ['Daumen'] }),
      undefined,
    ]) {
      const from = made({ preferred: ['de-DE'], names });
      const { viewId } = from.open();
      assert.deepEqual(await from.views.searchGrid(viewId, 'daumen'), []);
      const found = await from.views.searchGrid(viewId, 'thumbs');
      assert.ok(glyphs(found).includes(THUMB));
    }
  });

  test('only a language there is a file for is ever read', () => {
    const folder = characterNamesFolder();
    assert.ok(folder);
    assert.ok(readCharacterNames('de', folder));
    for (const odd of [
      'en',
      'xx',
      '../base',
      '../../../../package',
      '',
      'de.json',
    ]) {
      assert.equal(readCharacterNames(odd, folder), null, odd);
    }
    assert.equal(readCharacterNames('de', null), null);
    assert.equal(readCharacterNames('de', path.join(folder, 'nowhere')), null);
  });

  test('a file that can’t be read as JSON is passed over', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'character-names-'));
    after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, 'de.json'), '{ not json');
    assert.equal(readCharacterNames('de', dir), null);
  });

  test('the build puts every language’s file beside the core', () => {
    const built = new Set(ASSETS.map(({ to }) => to));
    for (const language of NAMES_FILES) {
      assert.ok(built.has(`${BUILT_CHARACTERS}/${language}.json`), language);
    }
    assert.ok(built.has(`${BUILT_CHARACTERS}/UNICODE-LICENSE.txt`));
    assert.equal(NAMES_FILES.includes('en'), false);
  });
});

describe('what Character Finder keeps', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-characters-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('it is kept in the launcher’s file, and read back as untrusted', () => {
    const file = path.join(dir, 'kept.json');
    const first = new LauncherStore(file, () => 0);
    assert.deepEqual(first.characters(), NOTHING_KEPT);
    first.saveCharacters({
      recents: [THUMB_MEDIUM, 'not a character', HEART],
      own: { [THUMB]: ['agreed'], nothing: ['x'] },
      tone: 'medium',
    });
    first.flush();
    const want = {
      recents: [THUMB_MEDIUM, HEART],
      own: { [THUMB]: ['agreed'] },
      tone: 'medium',
    };
    assert.deepEqual(first.characters(), want);
    assert.deepEqual(new LauncherStore(file, () => 0).characters(), want);
  });

  test('a file changed by hand can’t put in what isn’t a character', () => {
    const file = path.join(dir, 'forged.json');
    writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        characters: {
          recents: ['<script>', 7, HEART],
          own: { [HEART]: 'love', [THUMB]: [null] },
          tone: 'green',
        },
      }),
    );
    assert.deepEqual(new LauncherStore(file, () => 0).characters(), {
      recents: [HEART],
      own: {},
      tone: null,
    });
    writeFileSync(file, JSON.stringify({ v: 1, characters: 'all of them' }));
    assert.deepEqual(
      new LauncherStore(file, () => 0).characters(),
      NOTHING_KEPT,
    );
  });

  test('resetting what was learnt forgets those used lately, not what was chosen', () => {
    const store = new LauncherStore(path.join(dir, 'learnt.json'), () => 0);
    store.saveCharacters({
      recents: [HEART],
      own: { [THUMB]: ['agreed'] },
      tone: 'dark',
    });
    store.clearLearning();
    assert.deepEqual(store.characters(), {
      recents: [],
      own: { [THUMB]: ['agreed'] },
      tone: 'dark',
    });
    store.reset();
    assert.deepEqual(store.characters(), NOTHING_KEPT);
  });
});
