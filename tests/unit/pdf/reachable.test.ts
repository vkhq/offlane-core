// What people who use the keyboard, a screen reader or larger text need from
// the PDF screens, checked in their source so it stays true as they change:
// focus rings that are drawn and can be seen, text that can be read,
// movement that Reduce Motion stops, and a main button the keyboard reaches.
// The screens themselves are checked in a browser by the bench's audit
// (`npm run pdf-bench -- --audit`), which a test here can't run.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

const src = path.resolve(import.meta.dirname, '..', '..', '..');

/** Every screen file of the PDF tools, as [name from src, its lines]. */
function screens(): [string, string[]][] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.tsx') ? [full] : [];
    });
  return [
    ...walk(path.join(src, 'renderer', 'pdf')),
    ...walk(path.join(src, 'tools', 'pdf')),
  ].map((file) => [
    path.relative(src, file),
    readFileSync(file, 'utf8').split('\n'),
  ]);
}

/** Lines matching `pattern` that `allowed` doesn't excuse, as file:line. */
function found(
  pattern: RegExp,
  allowed: (line: string) => boolean = () => false,
): string[] {
  const lines: string[] = [];
  for (const [file, text] of screens())
    text.forEach((line, index) => {
      if (pattern.test(line) && !allowed(line))
        lines.push(`${file}:${index + 1}: ${line.trim().slice(0, 100)}`);
    });
  return lines;
}

describe('the PDF screens, for the keyboard and screen readers', () => {
  test('there are screens to look at', () => {
    assert.ok(screens().length > 50);
  });

  test('a focus outline is drawn: outline-none is never left to hide it', () => {
    // outline-none sets the outline's style to none through the variable
    // that a width class such as focus-visible:outline-2 reads, so the
    // focus would show nothing unless the style is set again.
    const hidden = found(
      /outline-none.*(focus|focus-visible|focus-within):outline-[0-9]/,
      (line) => /(focus|focus-visible|focus-within):outline-solid/.test(line),
    );
    assert.deepEqual(hidden, []);
  });

  test('focus rings are solid, so they stand out at 3:1', () => {
    // Half see-through, the accent is about 2:1 on white.
    const faint = found(
      /(focus|focus-visible|focus-within):(ring|outline)-(accent|brand|ink)\/\d+/,
    );
    assert.deepEqual(faint, []);
  });

  test('focus is shown in the accent, never in the brand colour', () => {
    // Brand is what is chosen and the main button's colour, so a brand
    // ring couldn't be told from either.
    const brand = found(/(focus|focus-visible|focus-within):ring-brand\b/);
    assert.deepEqual(brand, []);
  });

  test('words are never in the faintest grey, which is 2.3:1 on white', () => {
    // Allowed: what is off (disabled:, or a dimmed choice that can't be
    // made), a field's placeholder, an icon beside words that say the same,
    // and a bookmark to nowhere, which is dimmed because it can't be used.
    const faint = found(
      /text-ink-faint/,
      (line) =>
        !/(?<![\w:-])text-ink-faint/.test(line) ||
        /size=\{\d+\}/.test(line) ||
        /'text-ink-faint'\}/.test(line) ||
        /\? '' : 'text-ink-faint'/.test(line) ||
        /^\s*\? 'text-ink-faint'$/.test(line),
    );
    assert.deepEqual(faint, []);
  });

  test('what moves stops under Reduce Motion', () => {
    const moving = found(
      /transition-transform|transition-\[|animate-(?!none)/,
      (line) => /motion-reduce:|motion-safe:/.test(line),
    );
    assert.deepEqual(moving, []);
  });

  test('the main button is said to be off, never made so', () => {
    // A disabled button can't be reached by Tab, so a screen reader never
    // reads why it can't be pressed; and disabling it as it is pressed
    // throws the focus out of the page.
    const panel = readFileSync(
      path.join(src, 'renderer', 'pdf', 'desk', 'Panel.tsx'),
      'utf8',
    );
    const main = panel.slice(panel.indexOf('export function MainButton'));
    const button = main.slice(
      main.indexOf('<button'),
      main.indexOf('</button>'),
    );
    assert.match(button, /aria-disabled=/);
    assert.doesNotMatch(button, /\sdisabled=/);
    assert.match(button, /aria-describedby=/);
  });
});
