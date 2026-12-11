// What people type, read as a calculation: everyday phrasing ("20% of 80",
// "45 mb in kb") rewritten as something the maths engine takes. Text in, text
// out: no engine here, so the launcher page can tell what isn't a
// calculation without loading one. No Electron, Node or React imports.
import { readScreen } from './screen';
import { readSpanSum } from './span';
import { labelOfUnit, type Temperature, temperatureOf, unitOf } from './units';

/** A calculation, as read. */
export interface Reading {
  /** For the engine. */
  code: string;
  /** For people: what it was read as. */
  expression: string;
  /** The unit to give the answer in: the engine's name, and its label. */
  to?: { name: string; label: string };
  /** A label for a plain number: "%" or a temperature's. */
  suffix?: string;
  /** Whether it does anything: not just "5 GB". Asked for outright with "=",
   *  anything will do; an amount with a counterpart ("5 km") is given in
   *  it. */
  worthwhile: boolean;
}

/** How a locale writes numbers. */
export interface Separators {
  decimal: string;
  group: string;
}

/** Longer than any real one. */
export const MAX_INPUT = 200;

/** Numbers as a locale writes them; its language's digits are kept Latin. */
export function numberFormat(
  locale: string | undefined,
  options: Intl.NumberFormatOptions = {},
): Intl.NumberFormat {
  const latin = { ...options, numberingSystem: 'latn' };
  try {
    return new Intl.NumberFormat(locale, latin);
  } catch {
    return new Intl.NumberFormat('en-US', latin);
  }
}

export function separatorsOf(locale: string | undefined): Separators {
  const parts = numberFormat(locale).formatToParts(1234567.5);
  const find = (type: string, fallback: string) =>
    parts.find((part) => part.type === type)?.value ?? fallback;
  return { decimal: find('decimal', '.'), group: find('group', ',') };
}

/** How many digits a locale puts in each group: the last group before the
 *  decimal sign, then each group before that. Most write threes; India
 *  writes a three and then twos ("1,00,000"). */
export interface GroupSizes {
  primary: number;
  secondary: number;
}

/** The group sizes a locale writes numbers with, read from how it writes a
 *  long one. A locale that groups no digits is read as writing threes, so
 *  that numbers typed with groups are still read. */
export function groupSizesOf(locale: string | undefined): GroupSizes {
  const groups = numberFormat(locale, { useGrouping: true })
    .formatToParts(123456789012)
    .filter((part) => part.type === 'integer')
    .map((part) => part.value.length);
  if (groups.length < 3) return { primary: 3, secondary: 3 };
  return { primary: groups.at(-1) ?? 3, secondary: groups.at(-2) ?? 3 };
}

/** The functions that can be used, by the engine's name for each. */
const FUNCTIONS: Record<string, string> = {
  sqrt: 'sqrt',
  cbrt: 'cbrt',
  abs: 'abs',
  sin: 'sin',
  cos: 'cos',
  tan: 'tan',
  asin: 'asin',
  acos: 'acos',
  atan: 'atan',
  sinh: 'sinh',
  cosh: 'cosh',
  tanh: 'tanh',
  exp: 'exp',
  ln: 'log',
  log: 'log10',
  log10: 'log10',
  log2: 'log2',
  round: 'round',
  floor: 'floor',
  ceil: 'ceil',
  min: 'min',
  max: 'max',
  mean: 'mean',
  average: 'mean',
  avg: 'mean',
  sum: 'sum',
  total: 'sum',
  gcd: 'gcd',
  lcm: 'lcm',
  mod: 'mod',
  pow: 'pow',
  hypot: 'hypot',
};

export const functionNames: ReadonlySet<string> = new Set(
  Object.values(FUNCTIONS),
);

/** Those that take several values, a comma between. */
const SEVERAL =
  'min|max|mean|average|avg|sum|total|gcd|lcm|mod|pow|hypot|round';

const CONSTANTS: Record<string, string> = {
  pi: 'pi',
  π: 'pi',
  e: 'e',
  tau: 'tau',
  phi: 'phi',
};

export const constantNames: ReadonlySet<string> = new Set(
  Object.values(CONSTANTS),
);

const MULTIPLIERS: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  million: 1e6,
  millions: 1e6,
  mn: 1e6,
  billion: 1e9,
  billions: 1e9,
  bn: 1e9,
  trillion: 1e12,
};

/** Phrases, in the order they are tried. Each is replaced wherever it is. */
const RULES: [RegExp, string][] = [
  // What is asked, without the asking.
  [/^(?:what(?:'s|’s| is)|whats|how much is|calculate|calc|compute)\s+/i, ''],
  [/\s*(?:\?|=)\s*$/, ''],
  // Symbols.
  [/[×∗⋅·]/g, '*'],
  [/÷/g, '/'],
  [/[−–—]/g, '-'],
  [/\s*(?:→|->|=>)\s*/g, ' to '],
  [/²/g, '^2'],
  [/³/g, '^3'],
  [/\*\*/g, '^'],
  [/√\s*/g, ' sqrt '],
  [/º/g, '°'],
  [/°\s+(?=[cfk]\b)/gi, '°'],
  [/\bdegrees?\s+(?=(?:c|f|celsius|fahrenheit)\b)/gi, ''],
  // Feet and inches: 5'10"
  [/(\d)\s*['’′]\s*(\d+(?:\.\d+)?)\s*["”″]/g, '$1 ft $2 in'],
  [/(\d)\s*["”″]/g, '$1 in'],
  [/(\d)\s*['’′](?!\w)/g, '$1 ft'],
  // Percentages.
  [/\s*\b(?:percent|per cent|pct)\b/gi, '%'],
  [/^(.+?)%\s*off\s+(?:of\s+)?(.+)$/i, '($2) - $1%'],
  [/^(.+?)%\s*(?:more than|on top of)\s+(.+)$/i, '($2) + $1%'],
  [/^(.+?)%\s*less than\s+(.+)$/i, '($2) - $1%'],
  [/%\s*tip\s+(?:on|for)\s+/gi, '% of '],
  // Inverses, however they are written: arcsin, inverse sin, sin⁻¹, sin^-1.
  [/\b(?:arc ?|inverse )(sin|cos|tan)\b/gi, 'a$1'],
  [/\b(sin|cos|tan) ?(?:⁻¹|\^ ?\(?- ?1\)?)(?!\d)/gi, 'a$1'],
  // Words for sums.
  [/\bsquare root (?:of )?/gi, 'sqrt '],
  [/\bcube root (?:of )?/gi, 'cbrt '],
  [/\b(?:a )?half (?:of )?(?=[\d(])/gi, '0.5 * '],
  [/\b(?:a |one )?third of /gi, '1/3 * '],
  [/\b(?:a |one )?quarter of /gi, '0.25 * '],
  [/\b(?:double|twice) (?=[\d(])/gi, '2 * '],
  [/\btriple (?=[\d(])/gi, '3 * '],
  [/\bplus\b/gi, '+'],
  [/\bminus\b/gi, '-'],
  [/\b(?:times|multiplied by)\b/gi, '*'],
  [/\b(?:divided by|over)\b/gi, '/'],
  [/(?<=[\d)]\s*)\bmod(?:ulo)?\b(?=\s*[\d(])/gi, '%'],
  [/\b(?:to the power(?: of)?|raised to)\b/gi, '^'],
  [/\bsquared\b/gi, '^2'],
  [/\bcubed\b/gi, '^3'],
  // Units in more than one word.
  [/\b(square|metric|nautical|fluid|fl) (?=[a-z])/gi, '$1'],
  [/\bsq (?=[a-z])/gi, 'sq'],
  [/\b(watt|kilowatt) hour/gi, '$1hour'],
  [/\b(mm|cm|m|km|in|ft|yd|mi)([23])\b/g, '$1^$2'],
  [/\bper\b/gi, '/'],
];

/** A value among others: a plain number needs no brackets. */
const inBrackets = (value: string) =>
  /^[\d.]+$/.test(value.trim()) ? value.trim() : `(${value})`;

/** Reads of a whole phrase as two values, and what is worked out of them. */
const RATIOS: [RegExp, (a: string, b: string) => string][] = [
  // 30 as a % of 120; 30 is what % of 120
  [
    /^(.+?)\s+(?:as an?|as|is what|what|=)\s*(?:%|percentage)\s*of\s+(.+)$/i,
    (a, b) => `${inBrackets(a)} / ${inBrackets(b)}`,
  ],
  // what % of 120 is 30
  [
    /^(?:what\s*)?(?:%|percentage)\s*of\s+(.+?)\s+is\s+(.+)$/i,
    (a, b) => `${inBrackets(b)} / ${inBrackets(a)}`,
  ],
  // % change from 50 to 75
  [
    /^(?:%|percentage)\s*(?:change|increase|decrease|difference)\s+(?:from\s+)?(.+?)\s+to\s+(.+)$/i,
    (a, b) => `(${inBrackets(b)} - ${inBrackets(a)}) / ${inBrackets(a)}`,
  ],
];

const WORD_LISTS = /^(average|avg|mean|sum|total|min|max) of\s+(.+)$/i;

/** Dates, phone numbers and versions, which only look like sums. */
const NOT_SUMS = [
  /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/,
  /^\d{1,2}([-/.])\d{1,2}\1\d{2,4}$/,
  /^\+?\(?\d{1,4}\)?([-. ])\d{2,4}\1\d{2,4}([-. ]\d{2,5})*$/,
  /^0x[0-9a-f]+$/i,
];

const STARTS =
  /^\s*(?:=|[\d.,(√π+−-]|(?:what|how much|calc|percent|square root|cube root|half|a half|third|a third|quarter|a quarter|double|twice|triple|average|total|sum|pi|tau|arc|inverse|ppi|dpi|pixel density)\b|[a-z]+\d*\s*\(|(?:sin|cos|tan)\s*(?:⁻¹|\^))/i;

/** How a question of times or dates starts, if not with a number. */
const TIMELY =
  /^\s*=?\s*(?:(?:how many |number of )?(?:days|weeks)|how long|what (?:time|day)|time|now|today|tomorrow|yesterday|noon|midnight|(?:next|this|last) (?:mon|tue|wed|thu|fri|sat|sun)[a-z]*)(?:\b|$)|\btime\s*\??\s*$/i;

/** Whether something could be a calculation: cheap, and often wrong. The
 *  engine is loaded for nothing else. */
export function looksNumeric(input: string): boolean {
  if (input.length > MAX_INPUT) return false;
  if (TIMELY.test(input)) return true;
  if (!/[\dπ]|\b(?:pi|tau|phi)\b/i.test(input)) return false;
  // "sqrt 16", "log 100", "sin pi"
  return (
    STARTS.test(input) ||
    /^\s*[a-z]+\d*\s+(?:[\d.(π]|(?:pi|tau)\b)/i.test(input)
  );
}

/** Numbers as the locale writes them, made plain: 1.234,5 → 1234.5. Commas
 *  between a function's values stay. */
export function plainNumbers(
  input: string,
  { decimal, group }: Separators,
): string {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Any kind of space groups where one does, and either apostrophe.
  const groups = /\s/u.test(group)
    ? '[ \\u00a0\\u202f]'
    : /['’]/.test(group)
      ? "['’]"
      : escape(group);
  const grouped = new RegExp(
    `(?<![\\d.,])\\d{1,3}(?:${groups}\\d{2,3})*${groups}\\d{3}(?!\\d)`,
    'g',
  );
  // "max(1,500)" is two values, not one.
  const several = new RegExp(`\\b(?:${SEVERAL})\\s*\\(`, 'i').test(input);
  let text = input;
  if (!(several && group === ',')) {
    text = text.replace(grouped, (number) =>
      number.replace(new RegExp(groups, 'g'), ''),
    );
  }
  if (decimal !== '.') {
    text = text.replace(
      new RegExp(`(\\d)?${escape(decimal)}(?=\\d)`, 'g'),
      (_, before?: string) => `${before ?? ''}.`,
    );
  }
  // Where a comma is the decimal sign, values have semicolons between.
  return text.replace(/;/g, ',');
}

type Token =
  | { kind: 'number'; text: string }
  | { kind: 'op'; text: string }
  /** A name for the engine, and how it is shown. */
  | { kind: 'function' | 'constant' | 'unit'; text: string; label: string }
  | { kind: 'temperature'; scale: Temperature };

const TOKEN =
  /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+(?![\d.]))?|\.\d+)|(log10|log2|°?[a-zµμπ]+|°)|([-+*/^%!(),]))/iy;

type RawToken = { kind: 'number' | 'word' | 'op'; text: string };

function split(text: string): RawToken[] | null {
  const tokens: RawToken[] = [];
  const trimmed = text.trimEnd();
  let at = 0;
  while (at < trimmed.length) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(trimmed);
    if (!match) return null;
    const [, number, word, op] = match;
    if (number) tokens.push({ kind: 'number', text: number });
    else if (word) tokens.push({ kind: 'word', text: word });
    else tokens.push({ kind: 'op', text: op });
    at = TOKEN.lastIndex;
  }
  return tokens;
}

/** Words that want something after them. */
const DANGLING = new Set(['x', 'of', 'to', 'as', 'into']);

/** What has been typed so far of a sum, as one that could end there: "2 + 3 +"
 *  is 2 + 3, and brackets left open are closed. */
function finish(tokens: readonly RawToken[]): RawToken[] {
  const done = [...tokens];
  for (let last = done.at(-1); last; last = done.at(-1)) {
    const { kind, text } = last;
    const word = text.toLowerCase();
    const dangles =
      kind === 'op'
        ? '+-*/^(,'.includes(text)
        : kind === 'word' &&
          (DANGLING.has(word) ||
            // "in" is inches too, but not after another unit.
            (word === 'in' &&
              done.at(-2)?.kind === 'word' &&
              !CONNECTORS.has(done.at(-2)?.text.toLowerCase() ?? '')) ||
            // "sqrt(", its bracket gone.
            (Object.hasOwn(FUNCTIONS, word) && !unitOf(word)));
    if (!dangles) break;
    done.pop();
  }
  let open = 0;
  for (const { text } of done) {
    if (text === '(') open += 1;
    if (text === ')') open -= 1;
  }
  for (; open > 0; open -= 1) done.push({ kind: 'op', text: ')' });
  return done;
}

const CONNECTORS = new Set(['to', 'in', 'as', 'into']);

const isWord = (token: RawToken | undefined) => token?.kind === 'word';

/** The unit an answer is wanted in: "km", "km/h", "m^2". */
function targetOf(tokens: RawToken[]): Reading['to'] | null {
  if (tokens.length === 0) return null;
  let name = '';
  let label = '';
  for (const [index, token] of tokens.entries()) {
    // Units with one operator between, or a power after.
    if (token.kind === 'word') {
      const unit = unitOf(token.text);
      if (!unit || isWord(tokens[index - 1])) return null;
      name += unit.name;
      label += unit.label;
    } else if (token.kind === 'op') {
      if (index === 0 || !/[*/^]/.test(token.text)) return null;
      name += token.text;
      label += token.text === '*' ? '·' : token.text === '^' ? '' : token.text;
    } else {
      if (tokens[index - 1]?.text !== '^') return null;
      name += token.text;
      label += powerLabel(token.text);
    }
  }
  return name ? { name, label } : null;
}

export const powerLabel = (power: string) =>
  power === '2' ? '²' : power === '3' ? '³' : `^${power}`;

/** Where "… in km" turns from what is worked out to what it's wanted in. */
function splitTarget(tokens: RawToken[]) {
  for (let index = tokens.length - 2; index > 0; index -= 1) {
    const { kind, text } = tokens[index];
    if (kind !== 'word' || !CONNECTORS.has(text.toLowerCase())) continue;
    const after = tokens.slice(index + 1);
    const temperature =
      after.length === 1 && isWord(after[0])
        ? temperatureOf(after[0].text)
        : undefined;
    const to = targetOf(after);
    if (to || temperature) {
      return { before: tokens.slice(0, index), to, temperature };
    }
    return null;
  }
  return null;
}

/** A number in full: the engine would read "1e+21" too, but people wouldn't. */
const plain = (value: number) => {
  const text = String(Number(value.toPrecision(15)));
  return text.replace('e+', 'e');
};

/** Each word as what it names; null if one names nothing. */
function resolve(raw: RawToken[], kelvin: boolean): Token[] | null {
  const tokens: Token[] = [];
  for (const [index, { kind, text }] of raw.entries()) {
    if (kind !== 'word') {
      tokens.push({ kind, text });
      continue;
    }
    const word = text.toLowerCase();
    const next = raw[index + 1];
    const last = tokens.at(-1);
    const value = last?.kind === 'number' ? last : undefined;
    if (
      Object.hasOwn(FUNCTIONS, word) &&
      (next?.text === '(' ||
        // "sqrt 16": brackets it goes without. Not "min", which is minutes.
        (!unitOf(word) &&
          (next?.kind === 'number' ||
            Object.hasOwn(CONSTANTS, next?.text ?? ''))))
    ) {
      tokens.push({ kind: 'function', text: FUNCTIONS[word], label: word });
    } else if (word === 'x' || word === 'of') {
      tokens.push({ kind: 'op', text: '*' });
    } else if (Object.hasOwn(CONSTANTS, text)) {
      const label = text === 'pi' ? 'π' : text;
      tokens.push({ kind: 'constant', text: CONSTANTS[text], label });
    } else if (
      value &&
      Object.hasOwn(MULTIPLIERS, word) &&
      !(kelvin && word === 'k')
    ) {
      // "20k", "3 million": part of the number.
      value.text = plain(Number(value.text) * MULTIPLIERS[word]);
    } else {
      const unit = unitOf(text);
      if (unit) {
        // "1h 20m": minutes, after hours.
        const hours = tokens.some(
          (token) => token.kind === 'unit' && token.text === 'hour',
        );
        const named =
          unit.name === 'm' && hours && value
            ? { name: 'minute', label: 'min' }
            : unit;
        tokens.push({ kind: 'unit', text: named.name, label: named.label });
        continue;
      }
      const scale = temperatureOf(text);
      if (!scale) return null;
      tokens.push({ kind: 'temperature', scale });
    }
  }
  return tokens;
}

/** "5 ft 10 in": amounts side by side are added up, as one. */
function addUp(tokens: Token[]): Token[] {
  const out: Token[] = [];
  const isAmount = (index: number) =>
    tokens[index]?.kind === 'number' && tokens[index + 1]?.kind === 'unit';
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isAmount(index) || !isAmount(index + 2)) {
      out.push(tokens[index]);
      continue;
    }
    out.push({ kind: 'op', text: '(' }, tokens[index], tokens[index + 1]);
    index += 2;
    while (isAmount(index)) {
      out.push({ kind: 'op', text: '+' }, tokens[index], tokens[index + 1]);
      index += 2;
    }
    out.push({ kind: 'op', text: ')' });
    index -= 1;
  }
  return out;
}

const isOp = (token: Token | undefined, ...ops: string[]) =>
  token?.kind === 'op' && ops.includes(token.text);

/** Those that take an angle, by the engine's names. */
const TAKE_ANGLES: ReadonlySet<string> = new Set(['sin', 'cos', 'tan']);

/** Those that give one. The engine's are plain numbers, in radians. */
const GIVE_ANGLES: ReadonlySet<string> = new Set(['asin', 'acos', 'atan']);

const isAngle = (token: Token | undefined): token is Token & { kind: 'unit' } =>
  token?.kind === 'unit' && (token.text === 'deg' || token.text === 'rad');

/** Whether a token can start a value. */
const opensValue = (token: Token | undefined) =>
  token !== undefined && (token.kind !== 'op' || token.text === '(');

/**
 * The engine's text for a run of tokens. Percentages are worked out here, as
 * the engine takes "50% + 10" for a remainder: added to something or taken
 * from it, a percentage is of that thing; elsewhere, it is a hundredth.
 */
function toCode(tokens: Token[]): string | null {
  /** The parts of each bracket open, the innermost last. */
  const open: { parts: string[]; before: string }[] = [
    { parts: [], before: '' },
  ];
  let bareFunction: string | null = null;
  let taken = false;
  const push = (part: string) => {
    open.at(-1)?.parts.push(bareFunction ? `${bareFunction}(${part})` : part);
    bareFunction = null;
  };
  for (const [index, token] of tokens.entries()) {
    const next = tokens[index + 1];
    const here = open.at(-1);
    if (!here) return null;
    const { parts } = here;
    if (taken) {
      taken = false;
      continue;
    }
    if (token.kind === 'temperature') return null;
    if (token.kind === 'function') {
      if (isOp(next, '(')) here.before = token.text;
      else bareFunction = token.text;
    } else if (isOp(token, '(')) {
      // A bracket after a value multiplies it, said outright so that nothing
      // is ever taken for a call.
      const before = here.before;
      here.before = '';
      if (!before && opensAfterValue(tokens[index - 1])) parts.push('*');
      open.push({ parts: [], before });
    } else if (isOp(token, ')')) {
      const closed = open.pop();
      if (!closed || open.length === 0 || closed.parts.length === 0) {
        return null;
      }
      // A logarithm is base ten, unless it is given a base.
      const name =
        closed.before === 'log10' && closed.parts.includes(',')
          ? 'log'
          : closed.before;
      open.at(-1)?.parts.push(`${name}(${closed.parts.join(' ')})`);
    } else if (isOp(token, '%')) {
      const value = parts.pop();
      if (value === undefined || /^[-+*/^%,]$/.test(value)) return null;
      // Between two values, a remainder.
      if (opensValue(next) && next.kind !== 'unit') {
        parts.push(value, '%');
        continue;
      }
      const sign = parts.at(-1);
      const before = lastValueStart(parts);
      if (
        (sign === '+' || sign === '-') &&
        before !== null &&
        !isOp(next, '*', '/', '^')
      ) {
        parts.pop();
        const base = parts.splice(before).join(' ');
        parts.push(`((${base}) * (1 ${sign} ${value} / 100))`);
      } else parts.push(`(${value} / 100)`);
    } else if (token.kind === 'op') {
      if (bareFunction) return null;
      parts.push(token.text);
    } else {
      // "5 m 2" is nothing.
      if (token.kind === 'number' && tokens[index - 1]?.kind === 'unit') {
        return null;
      }
      // "sin 30°": the angle is what is taken, its unit with it.
      if (
        bareFunction &&
        TAKE_ANGLES.has(bareFunction) &&
        token.kind === 'number' &&
        isAngle(next)
      ) {
        push(`${token.text} ${next.text}`);
        taken = true;
      } else push(token.text);
    }
  }
  if (open.length !== 1 || bareFunction) return null;
  return open[0].parts.join(' ') || null;
}

/** Where what a percentage is added to starts: after the last comma. Null if
 *  there is nothing, as in "-5%". */
function lastValueStart(parts: string[]): number | null {
  const start = parts.lastIndexOf(',') + 1;
  return parts.length - 1 > start ? start : null;
}

const opensAfterValue = (token: Token | undefined) =>
  token !== undefined &&
  (token.kind === 'number' ||
    token.kind === 'constant' ||
    isOp(token, ')', '%', '!'));

/** What was read, for people: "20% × 80", "(5 ft + 10 in) → cm". */
function toText(tokens: Token[], { decimal }: Separators): string {
  let text = '';
  for (const [index, token] of tokens.entries()) {
    const last = tokens[index - 1];
    if (token.kind === 'number') {
      if (last?.kind === 'function') text += ' ';
      text += token.text.replace('.', decimal);
    } else if (token.kind === 'temperature') {
      text += ` ${temperatureLabel(token.scale)}`;
    } else if (token.kind === 'op') {
      const sign =
        (token.text === '-' || token.text === '+') &&
        (last === undefined || isOp(last, '(', ',', '+', '-', '*', '/', '^'));
      const remainder =
        token.text === '%' &&
        opensValue(tokens[index + 1]) &&
        tokens[index + 1].kind !== 'unit';
      if (sign) text += token.text;
      else if (token.text === ',') text += decimal === ',' ? '; ' : ', ';
      else if (remainder) text += ' mod ';
      else if ('()^!%'.includes(token.text)) text += token.text;
      // As units are written: km/h.
      else if (
        token.text === '/' &&
        last?.kind === 'unit' &&
        tokens[index + 1]?.kind === 'unit'
      )
        text += '/';
      else
        text += ` ${token.text === '*' ? '×' : token.text === '/' ? '÷' : token.text} `;
    } else {
      if (last?.kind === 'number' || last?.kind === 'unit') text += ' ';
      else if (last?.kind === 'function') text += ' ';
      text += token.label;
    }
  }
  return text.replace(/ °(?!C|F)/g, '°');
}

const temperatureLabel = (scale: Temperature) =>
  scale === 'K' ? 'K' : `°${scale}`;

const TO_CELSIUS: Record<Temperature, (value: string) => string> = {
  C: (value) => value,
  F: (value) => `((${value}) - 32) * 5 / 9`,
  K: (value) => `(${value}) - 273.15`,
};

const FROM_CELSIUS: Record<Temperature, (value: string) => string> = {
  C: (value) => value,
  F: (value) => `(${value}) * 9 / 5 + 32`,
  K: (value) => `(${value}) + 273.15`,
};

/** Reads something typed as a calculation; null if it isn't one. */
export function readCalculation(
  input: string,
  separators: Separators,
): Reading | null {
  if (input.length > MAX_INPUT) return null;
  const typed = input.trim();
  const asked = typed.startsWith('=');
  let text = typed.replace(/^=+/, '').trim();
  if (!text) return null;
  if (!asked && NOT_SUMS.some((pattern) => pattern.test(text))) return null;
  text = plainNumbers(text, separators);
  for (const [pattern, replacement] of RULES) {
    text = text.replace(pattern, replacement);
  }
  // Lengths of time added up are answered as times are, not by the engine,
  // which would give "3h 20m + 45m" as a decimal of an hour.
  if (readSpanSum(text)) return null;
  const screen = readScreen(text, separators);
  if (screen) return screen;
  const list = WORD_LISTS.exec(text);
  if (list) text = `${list[1]}(${list[2].replace(/,?\s+and\s+/gi, ', ')})`;
  let suffix: string | undefined;
  for (const [pattern, rewrite] of RATIOS) {
    const match = pattern.exec(text);
    if (!match) continue;
    text = rewrite(match[1], match[2]);
    suffix = '%';
    break;
  }

  const whole = split(text.replace(/(?<=\d)[.,]\s*$/, ''));
  const raw = whole && finish(whole);
  if (!raw || raw.length === 0) return null;
  const target = suffix ? null : splitTarget(raw);
  const resolved = resolve(
    target?.before ?? raw,
    target?.temperature !== undefined,
  );
  if (!resolved) return null;
  // "6 ft" alone: what it is in the other system of measurement.
  if (!asked && !target && !suffix) {
    const counterpart = readCounterpart(resolved, separators);
    if (counterpart) return counterpart;
  }
  if (target?.temperature)
    return readTemperature(resolved, target.temperature, separators);
  if (target && !target.to) return null;
  const angle = readAngle(resolved, target?.to ?? undefined, separators);
  if (angle) return angle;
  const tokens = addUp(resolved);
  const code = toCode(tokens);
  if (!code) return null;
  const to = target?.to ?? undefined;
  const expression =
    toText(tokens, separators) + (to ? ` → ${to.label}` : suffix ? ' → %' : '');
  return {
    code: suffix ? `(${code}) * 100` : code,
    expression,
    to,
    suffix,
    worthwhile: asked || to !== undefined || works(tokens),
  };
}

/**
 * Where a bare amount is answered, by the engine's name for its unit: the
 * unit's counterpart in the other system of measurement, and the word it is
 * written with after "to", as someone would type it. Metric units go to
 * their US counterparts and US and imperial units to metric ones, so the
 * answer is always the one the amount alone doesn't say. Units with no
 * counterpart (time, data, energy, angles) are left out: an amount of one
 * alone still does nothing.
 */
const COUNTERPARTS: Record<string, { name: string; word: string }> = {
  inch: { name: 'cm', word: 'centimeter' },
  cm: { name: 'inch', word: 'inch' },
  ft: { name: 'm', word: 'meter' },
  m: { name: 'ft', word: 'foot' },
  yd: { name: 'm', word: 'meter' },
  mi: { name: 'km', word: 'kilometer' },
  km: { name: 'mi', word: 'mile' },
  oz: { name: 'g', word: 'gram' },
  g: { name: 'oz', word: 'ounce' },
  lb: { name: 'kg', word: 'kilogram' },
  kg: { name: 'lb', word: 'pound' },
  stone: { name: 'kg', word: 'kilogram' },
  floz: { name: 'ml', word: 'milliliter' },
  ml: { name: 'floz', word: 'fl oz' },
  cup: { name: 'ml', word: 'milliliter' },
  pint: { name: 'l', word: 'liter' },
  quart: { name: 'l', word: 'liter' },
  gallon: { name: 'l', word: 'liter' },
  l: { name: 'gallon', word: 'gallon' },
  sqft: { name: 'sqm', word: 'm²' },
  sqm: { name: 'sqft', word: 'ft²' },
  acre: { name: 'hectare', word: 'hectare' },
  hectare: { name: 'acre', word: 'acre' },
  mph: { name: 'kph', word: 'km/h' },
  kph: { name: 'mph', word: 'mph' },
};

/** The same for temperatures; kelvin has none people would want. */
const TEMPERATURE_COUNTERPARTS: Partial<
  Record<Temperature, { scale: Temperature; word: string }>
> = {
  F: { scale: 'C', word: 'celsius' },
  C: { scale: 'F', word: 'fahrenheit' },
};

/** "6 ft", "-5 kg", "72 f": an amount alone, in the unit it is the
 *  counterpart of. Null for anything more, or a unit with no counterpart. */
function readCounterpart(
  tokens: Token[],
  separators: Separators,
): Reading | null {
  const signed = isOp(tokens[0], '-');
  const [amount, unit, ...more] = signed ? tokens.slice(1) : tokens;
  if (amount?.kind !== 'number' || unit === undefined || more.length > 0) {
    return null;
  }
  if (unit.kind === 'temperature') {
    const to = TEMPERATURE_COUNTERPARTS[unit.scale];
    if (!to) return null;
    const value = `${signed ? '-' : ''}${amount.text}`;
    return {
      code: FROM_CELSIUS[to.scale](TO_CELSIUS[unit.scale](value)),
      expression: `${toText(tokens, separators)} to ${to.word}`,
      suffix: temperatureLabel(to.scale),
      worthwhile: true,
    };
  }
  if (unit.kind !== 'unit' || !Object.hasOwn(COUNTERPARTS, unit.text)) {
    return null;
  }
  const code = toCode(tokens);
  if (!code) return null;
  const { name, word } = COUNTERPARTS[unit.text];
  return {
    code,
    expression: `${toText(tokens, separators)} to ${word}`,
    to: { name, label: labelOfUnit(name) },
    worthwhile: true,
  };
}

/** "72 f in c". */
function readTemperature(
  tokens: Token[],
  to: Temperature,
  separators: Separators,
): Reading | null {
  const last = tokens.at(-1);
  if (last?.kind !== 'temperature') return null;
  const value = toCode(tokens.slice(0, -1));
  if (!value) return null;
  return {
    code: FROM_CELSIUS[to](TO_CELSIUS[last.scale](value)),
    expression: `${toText(tokens, separators)} → ${temperatureLabel(to)}`,
    suffix: temperatureLabel(to),
    worthwhile: true,
  };
}

/** "asin 0.5 in deg", "atan(1) rad": an angle worked out, in the unit asked
 *  for. Null for anything else, an angle with no unit asked for included. */
function readAngle(
  tokens: Token[],
  to: Reading['to'],
  separators: Separators,
): Reading | null {
  const gives = tokens.some(
    (token) => token.kind === 'function' && GIVE_ANGLES.has(token.text),
  );
  if (!gives) return null;
  // The unit may come last with nothing before it: "asin 0.5 deg".
  const last = tokens.at(-1);
  const wanted = to?.name ?? (isAngle(last) ? last.text : undefined);
  const sum = to ? tokens : tokens.slice(0, -1);
  if (wanted !== 'deg' && wanted !== 'rad') return null;
  // Units inside it are a sum of something else.
  if (sum.some(({ kind }) => kind === 'unit' || kind === 'temperature')) {
    return null;
  }
  const code = toCode(sum);
  if (!code) return null;
  return {
    code: wanted === 'deg' ? `(${code}) * 180 / pi` : code,
    expression: `${toText(sum, separators)} → ${wanted === 'deg' ? '°' : 'rad'}`,
    suffix: wanted === 'deg' ? '°' : 'rad',
    worthwhile: true,
  };
}

/** Whether tokens do a sum: more than an amount, a speed or a minus sign. */
function works(tokens: Token[]): boolean {
  return tokens.some((token, index) => {
    if (token.kind === 'function') return true;
    // "2 pi". Not "2 e", which is the start of something else.
    if (token.kind === 'constant') {
      return token.text !== 'e' && tokens.length > 1;
    }
    if (token.kind !== 'op') return false;
    const last = tokens[index - 1];
    const next = tokens[index + 1];
    if (token.text === '!') return true;
    if (token.text === '%') return opensValue(next) && next.kind !== 'unit';
    if (!'+-*/^'.includes(token.text)) return false;
    // A sign, or a unit's own: km/h, m^2.
    return last !== undefined && last.kind !== 'unit'
      ? next !== undefined
      : last !== undefined &&
          next !== undefined &&
          next.kind !== 'unit' &&
          token.text !== '^';
  });
}
