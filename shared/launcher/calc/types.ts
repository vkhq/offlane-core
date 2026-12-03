// The calculator's types and limits, apart from the calculator, so that main
// and the launcher page have them without loading its maths engine.

/** A calculation and its answer, all as text. */
export interface CalcAnswer {
  /** The answer as it is shown: "1,234.5 km". */
  result: string;
  /** The answer as it is copied: the same, its digits not grouped. */
  copy: string;
  /** What was worked out: "1.234 × 1000 km". */
  expression: string;
}

/** An answer as the calculator gives it. */
export interface CalcOutcome extends CalcAnswer {
  /** The tool that does something about it, if one does. */
  tool?: 'compress-video' | 'change-aspect-ratio';
}

/** When and where it is, for times and dates. */
export interface Moment {
  now: number;
  /** An IANA time zone. */
  timeZone: string;
}

/** One kept for Calculator History. */
export interface CalcEntry extends CalcAnswer {
  /** When it was copied (ms); its id, too. */
  at: number;
}

/** The item id of the answer to what is typed now. */
export const CALC_ANSWER_ID = 'calc:answer';

/** The item id of one kept. */
export const calcItemId = (entry: CalcEntry) => `calc:${entry.at}`;

/** The most kept. */
export const MAX_CALC_HISTORY = 50;

/** Longer than any answer or sum can be. */
const MAX_TEXT = 1000;

// Control characters and line breaks: no sum has them, and what is copied
// may be pasted into a terminal.
const isLine = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_TEXT &&
  !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);

/** An answer from the launcher page or from disk, neither of them trusted;
 *  null if it isn't one. */
export function checkAnswer(value: unknown): CalcAnswer | null {
  if (!value || typeof value !== 'object') return null;
  const { result, copy, expression } = value as Record<string, unknown>;
  if (!isLine(result) || !isLine(copy) || !isLine(expression)) return null;
  return { result, copy, expression };
}
