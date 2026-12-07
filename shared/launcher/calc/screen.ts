// SPDX-License-Identifier: GPL-3.0-or-later
// Pixels on a screen, as lengths: "1920px at 220ppi in cm", "5 in at 326 ppi
// in px", "2560 x 1440 at 27 in" for the density itself. Text in, text out:
// the maths engine has no pixels, so each is written as plain arithmetic. No
// Electron, Node or React imports.
import type { Reading, Separators } from './nl';
import { labelOfUnit, unitOf } from './units';

/** A length in inches, for the engine, by the engine's name for its unit. */
const INCHES: Record<string, (value: string) => string> = {
  mm: (value) => `${value} / 25.4`,
  cm: (value) => `${value} / 2.54`,
  m: (value) => `${value} / 0.0254`,
  inch: (value) => value,
  ft: (value) => `${value} * 12`,
};

const NUMBER = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const PIXELS = String.raw`(?:px|pixels?|dots?)`;
// "pixels per inch" has had its "per" made a stroke by now.
const DENSITY = String.raw`(?:ppi|dpi|(?:px|pixels?|dots?) ?\/ ?in(?:ch)?)`;
const AT = String.raw`(?:at|@|on|with)`;
const INTO = String.raw`(?:in|to|as|into)`;

const pattern = (source: string) => new RegExp(`^${source}$`, 'i');

// 1920px at 220ppi in cm
const LENGTH = pattern(
  `${NUMBER} ?${PIXELS} ?${AT} ?${NUMBER} ?${DENSITY}(?: ${INTO}(?: ([a-z]+))?)?`,
);
// 10 cm at 220 ppi in px
const COUNT = pattern(
  `${NUMBER} ?([a-z]+) ?${AT} ?${NUMBER} ?${DENSITY}(?: ${INTO}(?: ${PIXELS})?)?`,
);
// 2560 x 1440 at 27 in; ppi of 2560 x 1440 at 27 in
const SCREEN = pattern(
  `(?:(?:${DENSITY}|pixel density) (?:of|for) )?${NUMBER} ?(?:x|\\*|by) ?${NUMBER}(?: ?${PIXELS})?,? ?${AT} ?${NUMBER} ?([a-z]+)(?: (?:screen|display|monitor|diagonal))?(?: ${INTO}(?: ${DENSITY})?)?`,
);

/** The length a word names, if it is one a screen is measured in. */
const lengthOf = (word: string | undefined) => {
  const unit = word === undefined ? undefined : unitOf(word);
  return unit && Object.hasOwn(INCHES, unit.name) ? unit : undefined;
};

/**
 * Reads a sum of pixels, a density and a length, any two of them given. The
 * text has the calculator's phrases rewritten already: inch marks are "in",
 * and numbers are plain. Null if it isn't one.
 */
export function readScreen(
  input: string,
  { decimal }: Separators,
): Reading | null {
  const text = input.trim().replace(/\s+/g, ' ');
  const shown = (value: string) => value.replace('.', decimal);

  let match = LENGTH.exec(text);
  if (match) {
    const [, pixels, density, wanted] = match;
    const to = lengthOf(wanted ?? 'in');
    if (!to || Number(density) === 0) return null;
    return {
      code: `(${pixels} / ${density}) inch`,
      expression: `${shown(pixels)} px at ${shown(density)} ppi → ${to.label}`,
      to: { name: to.name, label: to.label },
      worthwhile: true,
    };
  }

  match = COUNT.exec(text);
  if (match) {
    const [, amount, word, density] = match;
    const unit = lengthOf(word);
    if (!unit) return null;
    return {
      code: `${INCHES[unit.name](amount)} * ${density}`,
      expression: `${shown(amount)} ${unit.label} at ${shown(density)} ppi → px`,
      suffix: 'px',
      worthwhile: true,
    };
  }

  match = SCREEN.exec(text);
  if (match) {
    const [, width, height, diagonal, word] = match;
    const unit = lengthOf(word);
    if (!unit || Number(diagonal) === 0) return null;
    return {
      code: `hypot(${width}, ${height}) / (${INCHES[unit.name](diagonal)})`,
      expression: `${shown(width)} × ${shown(height)} px at ${shown(diagonal)} ${labelOfUnit(unit.name)} → ppi`,
      suffix: 'ppi',
      worthwhile: true,
    };
  }
  return null;
}
