// What people who use the keyboard, VoiceOver or Reduce Motion need from the
// screens of the media, rename, picture and text tools, checked in their
// source so it stays true as they change: every control has a name, focus
// rings are drawn solid, words are dark enough to read, what moves stops
// under Reduce Motion, and a main button stays reachable while it can't be
// pressed. The screens themselves are checked in a browser by the bench's
// audit (`npm run pdf-bench -- --audit`), which a test here can't run.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

const src = path.resolve(import.meta.dirname, '..', '..');

/** The tools' own folders. */
const toolFolders = [
  'video/replace-audio',
  'video/burn-in-subtitles',
  'audio/record-audio',
  'files/batch-rename',
  'images/remove-background',
  'text/extract-text',
  'text/transcribe',
  'text/translate',
  'text/summarize',
].map((folder) => path.join(src, 'tools', folder));

/** The parts of the toolkit those tools' pages are made of. */
const toolkitParts = [
  'AudioPlayer',
  'BeforeAfter',
  'DropZone',
  'Flow',
  'NextSteps',
  'OptionsBar',
  'ReasonCard',
  'Recorder',
  'ResultCard',
  'SelectMenu',
  'SourcePlayer',
  'StepCard',
  'TextResult',
].map((name) => path.join(src, 'renderer', 'toolkit', `${name}.tsx`));

/** Every screen file, as [name from src, its text]. */
function screens(): [string, string][] {
  const files = [
    ...toolFolders.flatMap((folder) =>
      readdirSync(folder)
        .filter((name) => name.endsWith('.tsx'))
        .map((name) => path.join(folder, name)),
    ),
    ...toolkitParts,
  ];
  return files.map((file) => [
    path.relative(src, file),
    readFileSync(file, 'utf8'),
  ]);
}

/** Lines matching `pattern` that `allowed` doesn't excuse, as file:line. */
function found(
  pattern: RegExp,
  allowed: (line: string) => boolean = () => false,
): string[] {
  const lines: string[] = [];
  for (const [file, text] of screens())
    text.split('\n').forEach((line, index) => {
      if (pattern.test(line) && !allowed(line))
        lines.push(`${file}:${index + 1}: ${line.trim().slice(0, 100)}`);
    });
  return lines;
}

/** Each JSX element whose name matches `tag` in `text`: its name, its
 *  opening tag's attributes, what it holds up to its closing tag (empty
 *  when it closes itself), and the line it starts on. */
function elements(text: string, tag: string) {
  const found: {
    name: string;
    attributes: string;
    inside: string;
    line: number;
  }[] = [];
  const opening = new RegExp(`<(${tag})(?=[\\s>])`, 'g');
  for (const match of text.matchAll(opening)) {
    const start = match.index;
    const name = match[1];
    // The opening tag ends at the first > outside braces.
    let depth = 0;
    let end = start;
    for (let at = start; at < text.length; at++) {
      const c = text[at];
      if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0) {
        end = at;
        break;
      }
    }
    const attributes = text.slice(start, end + 1);
    const closes = attributes.endsWith('/>');
    const inside = closes
      ? ''
      : text.slice(end + 1, text.indexOf(`</${name}>`, end));
    const line = text.slice(0, start).split('\n').length;
    found.push({ name, attributes, inside, line });
  }
  return found;
}

describe('the tools’ screens, for the keyboard and VoiceOver', () => {
  test('there are screens to look at', () => {
    assert.ok(screens().length >= 25);
  });

  test('every button has a name', () => {
    // A button holding only an icon (or nothing) needs aria-label, or
    // VoiceOver says "button" and nothing more.
    const unnamed: string[] = [];
    for (const [file, text] of screens())
      for (const { attributes, inside, line } of elements(text, 'button')) {
        if (/aria-label(ledby)?=/.test(attributes)) continue;
        const words = inside
          // Icons and other elements that close themselves say nothing.
          .replace(/<[A-Z][\w.]*(?:[^>{}]|\{[^{}]*\})*\/>/g, '')
          .replace(/<\/?[\w.]+[^>]*>/g, '')
          .trim();
        if (!words) unnamed.push(`${file}:${line}`);
      }
    assert.deepEqual(unnamed, []);
  });

  test('every field has a name', () => {
    // A field is named by aria-label, or by the label it sits in.
    const unnamed: string[] = [];
    for (const [file, text] of screens())
      for (const { attributes, line } of elements(text, 'input')) {
        if (/\bhidden\b|type="file"/.test(attributes)) continue;
        if (/aria-label(ledby)?=/.test(attributes)) continue;
        const before = text.slice(
          0,
          text.split('\n').slice(0, line).join('\n').length,
        );
        const opened = before.lastIndexOf('<label');
        if (opened >= 0 && opened > before.lastIndexOf('</label>')) continue;
        unnamed.push(`${file}:${line}`);
      }
    assert.deepEqual(unnamed, []);
  });

  test('what a menu button is set to is in its name', () => {
    // SelectMenu's button is named by its hint, or else its label alone,
    // so without a hint VoiceOver would never say what is chosen.
    const bare: string[] = [];
    for (const [file, text] of screens())
      for (const { attributes, line } of elements(text, 'SelectMenu'))
        if (!/\bhint=|\{\.\.\.menu\}/.test(attributes))
          bare.push(`${file}:${line}`);
    assert.deepEqual(bare, []);
  });

  test('a focus outline is drawn: outline-none is never left to hide it', () => {
    const hidden = found(
      /outline-none.*(focus|focus-visible|focus-within):outline-[0-9]/,
      (line) => /(focus|focus-visible|focus-within):outline-solid/.test(line),
    );
    assert.deepEqual(hidden, []);
  });

  test('a focus shown only as a faint tint is never all there is', () => {
    // A row lit at 8% can't be seen at 3:1; it needs a ring or an outline.
    const tinted = found(
      /(focus|focus-visible|focus-within):bg-(accent|ink|brand)\/\d+/,
      (line) => /(focus|focus-visible|focus-within):(ring|outline)-/.test(line),
    );
    assert.deepEqual(tinted, []);
  });

  test('focus rings are solid, so they stand out at 3:1', () => {
    const faint = found(
      /(focus|focus-visible|focus-within):(ring|outline)-(accent|brand|ink)\/\d+/,
    );
    assert.deepEqual(faint, []);
  });

  test('focus is shown in the accent, never in the brand colour', () => {
    const brand = found(/(focus|focus-visible|focus-within):ring-brand\b/);
    assert.deepEqual(brand, []);
  });

  test('words are never in the faintest grey, which is 2.3:1 on white', () => {
    // Allowed: what is off (disabled:, or a greyed choice that can't be
    // made), a field's placeholder, a line through words, an icon (a
    // component) beside words that say the same, and what is hidden from
    // a screen reader as only a picture.
    const faint: string[] = [];
    for (const [file, text] of screens())
      for (const { name, attributes, line } of elements(
        text,
        '[A-Za-z][\\w.]*',
      ))
        if (
          /(?<![\w:-])text-ink-faint/.test(attributes) &&
          !/^[A-Z]/.test(name) &&
          !/\baria-hidden\b|\bgreyed\b/.test(attributes)
        )
          faint.push(`${file}:${line}`);
    assert.deepEqual(faint, []);
  });

  test('what moves stops under Reduce Motion', () => {
    const moving = found(
      /transition-transform|transition-\[|transition-all|animate-(?!none)/,
      (line) => /motion-reduce:|motion-safe:/.test(line),
    );
    assert.deepEqual(moving, []);
  });

  test('a main button is said to be off, never made so', () => {
    // A disabled button can't be reached by Tab, so a screen reader never
    // reads why it can't be pressed; and disabling it as it is pressed
    // throws the focus out of the page.
    const made: string[] = [];
    for (const [file, text] of screens())
      for (const { attributes, line } of elements(text, 'button'))
        if (
          /data-run-button|bg-ink px-4/.test(attributes) &&
          /\sdisabled=/.test(attributes)
        )
          made.push(`${file}:${line}`);
    assert.deepEqual(made, []);
  });

  test('the rename list’s button says why it is held', () => {
    const list = readFileSync(
      path.join(src, 'tools', 'files', 'batch-rename', 'RenameList.tsx'),
      'utf8',
    );
    const [run] = elements(list, 'button').filter(({ attributes }) =>
      attributes.includes('data-run-button'),
    );
    assert.ok(run);
    assert.match(run.attributes, /aria-disabled=/);
    assert.match(run.attributes, /aria-describedby=/);
  });
});
