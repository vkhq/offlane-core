// SPDX-License-Identifier: GPL-3.0-or-later
// Skin tones for the characters Unicode gives them to: hands, people and
// the like. A tone is only ever put on a character whose toned forms
// Unicode lists, so nothing is pasted that a font would draw as two
// pictures. No Electron, Node or React imports.
import { type CharacterSet, TONE_MODIFIERS } from './set';

/** The tones, lightest first, as they are kept and sent. */
export const SKIN_TONES = [
  'light',
  'medium-light',
  'medium',
  'medium-dark',
  'dark',
] as const;

export type SkinTone = (typeof SKIN_TONES)[number];

/** A tone as read from a setting or a caller; null (no tone, the plain
 *  yellow) for anything else. */
export function skinTone(value: unknown): SkinTone | null {
  return SKIN_TONES.includes(value as SkinTone) ? (value as SkinTone) : null;
}

/** Whether a character, in any of its forms, takes a skin tone. */
export function takesSkinTone(set: CharacterSet, character: string): boolean {
  return !!set.byForm.get(character)?.toned;
}

/** A character without its tone: the form the set lists it by. One the
 *  set doesn't know is given back as it is. */
export function withoutSkinTone(set: CharacterSet, character: string): string {
  return set.byForm.get(character)?.character ?? character;
}

/**
 * A character in a tone, or plain with no tone. One that takes no tone
 * (a heart, a flag, an arrow) or that the set doesn't know is given back
 * as it is.
 */
export function withSkinTone(
  set: CharacterSet,
  character: string,
  tone: SkinTone | null,
): string {
  const known = set.byForm.get(character);
  if (!known?.toned) return character;
  if (tone === null) return known.character;
  return known.toned.replaceAll(
    TONE_MODIFIERS[0],
    TONE_MODIFIERS[SKIN_TONES.indexOf(tone)],
  );
}

/** Every form of a character, for choosing between: plain first, then each
 *  tone, lightest first. Just itself when it takes no tone. */
export function skinToneForms(set: CharacterSet, character: string): string[] {
  const known = set.byForm.get(character);
  if (!known) return [character];
  if (!known.toned) return [known.character];
  return [
    known.character,
    ...SKIN_TONES.map((tone) => withSkinTone(set, character, tone)),
  ];
}
