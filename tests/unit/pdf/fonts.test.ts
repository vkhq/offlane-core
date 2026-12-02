import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';

import { WorkFailure } from '../../../main/pdf/worker/context';
import { loadEngine } from '../../../main/pdf/worker/engine';
import {
  FONT_BROKEN,
  FONT_FILES,
  Faces,
  decodeWoff2,
  fontFolder,
  letterName,
  noLetter,
  trueType,
} from '../../../main/pdf/worker/fonts';

/** The bytes of one of the faces the app ships. */
async function shipped(index: number): Promise<Uint8Array> {
  const folder = fontFolder();
  assert.ok(folder, 'the faces are installed');
  return new Uint8Array(await readFile(path.join(folder, FONT_FILES[index])));
}

/** A letter each face has that the ones before it don't. */
const lettersBy: Record<string, string> = {
  latin: 'A',
  'latin-ext': 'ő',
  vietnamese: 'ệ',
  greek: 'α',
  'greek-ext': 'ἀ',
  cyrillic: 'Ж',
  'cyrillic-ext': 'Ꙋ',
};

const scriptOf = (file: string) =>
  file.replace(/^noto-sans-/, '').replace(/-wght-normal\.woff2$/, '');

describe('the faces the app ships', () => {
  test('are found beside the code, and not where there are none', () => {
    assert.ok(fontFolder());
    assert.equal(fontFolder('/'), null);
  });

  test('each is read, and the engine writes its letters with it', async () => {
    const engine = await loadEngine();
    for (const [index, file] of FONT_FILES.entries()) {
      const decoded = decodeWoff2(await shipped(index));
      const font = new engine.Font('NotoSans', trueType(decoded).slice());
      const letter = lettersBy[scriptOf(file)];
      assert.ok(letter, `a letter for ${file}`);
      const glyph = font.encodeCharacter(letter.codePointAt(0)!);
      assert.ok(glyph > 0, `${file} has ${letter}`);
      assert.ok(font.advanceGlyph(glyph) > 0.2, `${letter} has a width`);
      // Every outline is there, as many as the face says it has.
      const maxp = decoded.tables.get('maxp')!;
      const count = new DataView(maxp.buffer).getUint16(4);
      assert.equal(decoded.outlines?.glyphs.length, count);
    }
  });

  test('what makes the face vary is left out', async () => {
    const decoded = decodeWoff2(await shipped(0));
    assert.ok(decoded.tables.has('fvar'), 'the face is a variable one');
    const bytes = trueType(decoded);
    const tags = new Set<string>();
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < view.getUint16(4); i++) {
      tags.add(
        new TextDecoder().decode(bytes.subarray(12 + i * 16, 16 + i * 16)),
      );
    }
    for (const tag of ['fvar', 'gvar', 'avar', 'HVAR', 'MVAR', 'STAT']) {
      assert.ok(!tags.has(tag), `no ${tag}`);
    }
    for (const tag of [
      'head',
      'hhea',
      'hmtx',
      'maxp',
      'cmap',
      'glyf',
      'loca',
    ]) {
      assert.ok(tags.has(tag), `has ${tag}`);
    }
  });

  test('a file with only some letters keeps theirs, and their numbers', async () => {
    const engine = await loadEngine();
    const decoded = decodeWoff2(await shipped(0));
    const whole = new engine.Font('NotoSans', trueType(decoded).slice());
    const letters = [...'Hé'].map((c) =>
      whole.encodeCharacter(c.codePointAt(0)!),
    );
    const full = trueType(decoded);
    const part = trueType(decoded, letters);
    assert.ok(part.length < full.length / 2, `${part.length} < ${full.length}`);
    const font = new engine.Font('NotoSans', part.slice());
    for (const [i, letter] of [...'Hé'].entries()) {
      assert.equal(font.encodeCharacter(letter.codePointAt(0)!), letters[i]);
      assert.equal(
        font.advanceGlyph(letters[i]),
        whole.advanceGlyph(letters[i]),
      );
    }
  });

  test('a letter made of others keeps those others too', async () => {
    const decoded = decodeWoff2(await shipped(1));
    const outlines = decoded.outlines!;
    const made = outlines.parts.findIndex((parts) => parts.length > 1);
    assert.ok(made > 0, 'the face has a letter made of others');
    const part = outlineLengths(trueType(decoded, [made]));
    for (const id of [made, ...outlines.parts[made]]) {
      assert.ok(part[id] > 0, `outline ${id} kept`);
    }
    const others = part.filter((length) => length > 0).length;
    assert.ok(others <= outlines.parts[made].length + 2);
  });

  test('a broken or foreign file is turned away', async () => {
    const good = await shipped(0);
    assert.throws(() => decodeWoff2(new Uint8Array(100)));
    assert.throws(() => decodeWoff2(good.subarray(0, 200)));
    assert.throws(() => decodeWoff2(good.subarray(0, good.length - 50)));
    const bad = good.slice();
    // The packed tables, made into something Brotli doesn't read.
    bad.fill(0xff, bad.length - 400, bad.length - 10);
    assert.throws(() => decodeWoff2(bad));
  });
});

/** Each outline's length in a TrueType file's `loca`, read plainly. */
function outlineLengths(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const tables = new Map<string, [number, number]>();
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16;
    const tag = new TextDecoder().decode(bytes.subarray(at, at + 4));
    tables.set(tag, [view.getUint32(at + 8), view.getUint32(at + 12)]);
  }
  const [locaAt, locaLength] = tables.get('loca')!;
  const offsets: number[] = [];
  for (let i = 0; i < locaLength / 4; i++) {
    offsets.push(view.getUint32(locaAt + i * 4));
  }
  return offsets.slice(1).map((end, i) => end - offsets[i]);
}

describe('choosing a face for each letter', () => {
  test('takes the first face that has it', async () => {
    const faces = new Faces(await loadEngine());
    const chosen = await faces.choose([...'Aőệαἀ Ж']);
    assert.equal(chosen.get('A')?.index, 0);
    assert.equal(chosen.get(' ')?.index, 0);
    assert.equal(chosen.get('ő')?.index, 1);
    assert.equal(chosen.get('α')?.index, 3);
    assert.equal(chosen.get('Ж')?.index, 5);
  });

  test('names a letter no face has', async () => {
    const faces = new Faces(await loadEngine());
    await assert.rejects(
      faces.choose([...'Hi 中']),
      (error: unknown) =>
        error instanceof WorkFailure && error.message === noLetter('中'),
    );
    assert.match(noLetter('中'), /“中”/);
  });

  test('says the app is damaged if its faces are missing', async () => {
    const faces = new Faces(await loadEngine(), null);
    await assert.rejects(
      faces.choose(['A']),
      (error: unknown) =>
        error instanceof WorkFailure && error.message === FONT_BROKEN,
    );
    const elsewhere = new Faces(await loadEngine(), '/nowhere');
    await assert.rejects(elsewhere.choose(['A']), WorkFailure);
  });

  test('a letter that can’t be seen is named by its code', () => {
    assert.equal(letterName('中'), '“中”');
    assert.equal(letterName('é'), '“é”');
    assert.equal(letterName('​'), 'U+200B');
    assert.equal(letterName('\u0007'), 'U+0007');
    assert.equal(letterName('😀'), '“😀”');
  });
});
