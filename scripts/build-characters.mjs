#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Builds the character data the launcher searches: every emoji, and the
// symbols Unicode's CLDR gives a name to (arrows, maths, currency,
// punctuation), with their names and search words in each language kept.
// Run by hand when Unicode publishes a new version; what it writes is
// committed, so nothing is downloaded when the core is built or run.
//
//   node scripts/build-characters.mjs
//
// It reads three files, each pinned by its SHA-256:
//   - emoji-test.txt: which emoji there are, their order and groups, and
//     which take a skin tone
//   - CLDR's annotations: names and search words for single characters
//   - CLDR's derived annotations: the same for flags, keycaps and currency
//
// and writes, under shared/launcher/characters/data/:
//   - base.json: the characters by group, and the light-skin-tone form of
//     each one that takes a tone
//   - <language>.json: one line per character, in base.json's order, as
//     "name|word|word". A regional file ("es-MX") holds only the lines that
//     differ from its parent's ("es"); the rest are empty.
//   - languages.ts: the languages there are files for
//   - UNICODE-LICENSE.txt: the licence the data is under
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache', 'characters');
const OUT = path.join(ROOT, 'shared', 'launcher', 'characters', 'data');

const CLDR = '49.0.0';
const UNICODE = '18.0.0';

const SOURCES = {
  emoji: {
    url: `https://unicode.org/Public/${UNICODE}/emoji/emoji-test.txt`,
    file: `emoji-test-${UNICODE}.txt`,
    sha256: '8f3735cda1f92a779d78af67cf86066bb1f07143dc22f2ac29394d9bc57ab21a',
  },
  annotations: {
    url: `https://registry.npmjs.org/cldr-annotations-full/-/cldr-annotations-full-${CLDR}.tgz`,
    file: `cldr-annotations-full-${CLDR}.tgz`,
    sha256: 'ce415a4898da7a4ca755437de2593863c05045fc6b1649d8da5ee05fa3bdc33b',
  },
  derived: {
    url: `https://registry.npmjs.org/cldr-annotations-derived-full/-/cldr-annotations-derived-full-${CLDR}.tgz`,
    file: `cldr-annotations-derived-full-${CLDR}.tgz`,
    sha256: 'e83ab0348ec09f4b5bb27f658b9c424c9c8fbf512484b728903515b9f01c3c28',
  },
};

// The languages macOS itself can be set to and CLDR has annotations for.
// English is always loaded; one of the others is loaded beside it when it is
// the Mac's language. A regional file comes after its parent here, since it
// is written as its differences from it.
const LANGUAGES = [
  'en',
  'en-GB',
  'en-AU',
  'ar',
  'ca',
  'cs',
  'da',
  'de',
  'el',
  'es',
  'es-419',
  'es-MX',
  'es-US',
  'fi',
  'fr',
  'fr-CA',
  'he',
  'hi',
  'hr',
  'hu',
  'id',
  'it',
  'ja',
  'ko',
  'ms',
  'nl',
  'no',
  'pl',
  'pt',
  'pt-PT',
  'ro',
  'ru',
  'sk',
  'sv',
  'th',
  'tr',
  'uk',
  'vi',
  'zh',
  'zh-Hant',
  'zh-Hant-HK',
];

/** The file a regional file is written against: "es-MX" → "es-419" → "es".
 *  CLDR's own parents, for the languages kept. */
function parentOf(language) {
  if (language === 'es-MX' || language === 'es-US') return 'es-419';
  if (language === 'en-AU') return 'en-GB';
  // Traditional Chinese is its own writing, not a region of Simplified.
  if (language === 'zh-Hant') return null;
  const cut = language.lastIndexOf('-');
  return cut === -1 ? null : language.slice(0, cut);
}

// The groups emoji-test.txt names, as the launcher titles them. "Component"
// (skin tones and hair on their own) is left out: nobody pastes those.
const EMOJI_GROUPS = new Map([
  ['Smileys & Emotion', 'Smileys and Emotion'],
  ['People & Body', 'People and Body'],
  ['Animals & Nature', 'Animals and Nature'],
  ['Food & Drink', 'Food and Drink'],
  ['Travel & Places', 'Travel and Places'],
  ['Activities', 'Activities'],
  ['Objects', 'Objects'],
  ['Symbols', 'Symbols'],
  ['Flags', 'Flags'],
]);

/** The group a character that isn't an emoji goes in, by what Unicode says
 *  it is. The order here is the order the groups are shown in. */
const SYMBOL_GROUPS = [
  ['Arrows', (c) => /^[←-⇿⟰-⟿⤀-⥿]/u.test(c)],
  ['Currency', (c) => /^\p{Sc}/u.test(c) || c === '₨' || c === '﷼'],
  ['Maths', (c) => /^[\p{Sm}∀-⋿⨀-⫿¹²³µ°]/u.test(c)],
  ['Shapes', (c) => /^[■-◿]/u.test(c)],
  ['Punctuation', (c) => /^[\p{P}`´^¨]/u.test(c)],
  ['Other Signs', () => true],
];

const TONES = ['\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];
// Two patterns, since one that finds every tone keeps its place between
// calls and so can't be used to ask whether there is one.
const TONE = /[\u{1F3FB}-\u{1F3FF}]/u;
const TONES_IN = /[\u{1F3FB}-\u{1F3FF}]/gu;
const HAIR = /^[\u{1F9B0}-\u{1F9B3}]$/u;

const unqualified = (text) => text.replaceAll('️', '');

async function download(source) {
  const to = path.join(CACHE, source.file);
  if (!existsSync(to)) {
    const response = await fetch(source.url);
    if (!response.ok) throw new Error(`${source.url}: ${response.status}`);
    await fs.writeFile(to, Buffer.from(await response.arrayBuffer()));
  }
  const hash = createHash('sha256')
    .update(await fs.readFile(to))
    .digest('hex');
  if (hash !== source.sha256) {
    await fs.rm(to);
    throw new Error(`${source.file} is not the file that was pinned.`);
  }
  return to;
}

async function unpack(archive) {
  const to = archive.replace(/\.tgz$/, '');
  if (!existsSync(to)) {
    await fs.mkdir(to, { recursive: true });
    const done = spawnSync('tar', ['-xzf', archive, '-C', to]);
    if (done.status !== 0) throw new Error(`Could not unpack ${archive}.`);
  }
  return path.join(to, 'package');
}

/** The emoji a person picks from, in Unicode's order, each with its group
 *  and (where it takes one) its light-skin-tone form. */
function readEmoji(text) {
  const groups = [];
  const tonedForms = new Set();
  const lightOf = new Map();
  let group = null;
  for (const line of text.split('\n')) {
    const heading = /^# group: (.+)$/.exec(line);
    if (heading) {
      const title = EMOJI_GROUPS.get(heading[1]);
      group = title ? { title, emoji: true, characters: [] } : null;
      if (group) groups.push(group);
      continue;
    }
    const entry = /^([0-9A-F ]+?)\s*; fully-qualified\s*# \S+ E\S+ (.+)$/.exec(
      line,
    );
    if (!entry || !group) continue;
    const character = String.fromCodePoint(
      ...entry[1].split(' ').map((hex) => Number.parseInt(hex, 16)),
    );
    if (!TONE.test(character)) {
      group.characters.push({ character, name: entry[2] });
      continue;
    }
    tonedForms.add(character);
    // The form where every tone is the light one stands for all five: the
    // forms with two different tones are not offered.
    const tones = character.match(TONES_IN);
    if (tones.every((tone) => tone === TONES[0])) {
      lightOf.set(unqualified(character.replace(TONES_IN, '')), character);
    }
  }
  const toned = {};
  for (const { characters } of groups) {
    for (const { character } of characters) {
      const light = lightOf.get(unqualified(character));
      if (!light) continue;
      // Every tone of it must be a sequence Unicode lists, or a font would
      // draw two pictures side by side.
      for (const tone of TONES) {
        if (!tonedForms.has(light.replaceAll(TONES[0], tone))) {
          throw new Error(`${character} lacks a tone Unicode should list.`);
        }
      }
      toned[character] = light;
    }
  }
  return { groups, toned };
}

async function readAnnotations(folder, kind, language) {
  const file = path.join(folder, kind, language, 'annotations.json');
  if (!existsSync(file)) return {};
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  return data[kind].annotations;
}

/** One character's line: its name, then the search words its name doesn't
 *  already hold. Empty when the language has no name for it. */
function lineFor(character, sources) {
  let found = null;
  for (const source of sources) {
    found = source[character] ?? source[unqualified(character)];
    if (found) break;
  }
  const name = found?.tts?.[0];
  if (!name) return '';
  const clean = (text) => text.replaceAll('|', ' ').trim();
  const inName = new Set(words(name));
  const extra = [];
  for (const word of found.default ?? []) {
    const kept = clean(word);
    if (!kept || extra.includes(kept)) continue;
    // A word the name already has adds nothing to search by.
    if (words(kept).every((part) => inName.has(part))) continue;
    extra.push(kept);
  }
  return [clean(name), ...extra].join('|');
}

function words(text) {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}+]+/u)
    .filter(Boolean);
}

async function main() {
  await fs.mkdir(CACHE, { recursive: true });
  await fs.mkdir(OUT, { recursive: true });
  const emojiFile = await download(SOURCES.emoji);
  const annotations = await unpack(await download(SOURCES.annotations));
  const derived = await unpack(await download(SOURCES.derived));

  const { groups, toned } = readEmoji(await fs.readFile(emojiFile, 'utf8'));
  const english = [
    await readAnnotations(annotations, 'annotations', 'en'),
    await readAnnotations(derived, 'annotationsDerived', 'en'),
  ];

  // Every other character CLDR names in English, sorted into its group.
  const emoji = new Set(
    groups.flatMap((group) =>
      group.characters.map((one) => unqualified(one.character)),
    ),
  );
  const symbols = SYMBOL_GROUPS.map(([title]) => ({
    title,
    emoji: false,
    characters: [],
  }));
  for (const source of english) {
    for (const character of Object.keys(source)) {
      if (emoji.has(unqualified(character))) continue;
      if (TONE.test(character) || HAIR.test(character)) continue;
      const at = SYMBOL_GROUPS.findIndex(([, belongs]) => belongs(character));
      symbols[at].characters.push({ character, name: '' });
    }
  }
  groups.push(...symbols.filter((group) => group.characters.length > 0));

  const all = groups.flatMap((group) => group.characters);
  const base = {
    unicode: UNICODE,
    cldr: CLDR,
    groups: groups.map((group) => ({
      title: group.title,
      emoji: group.emoji,
      characters: group.characters.map((one) => one.character),
    })),
    toned,
  };
  await fs.writeFile(
    path.join(OUT, 'base.json'),
    `${JSON.stringify(base, null, 2)}\n`,
  );

  const written = new Map();
  for (const language of LANGUAGES) {
    const sources = [
      await readAnnotations(annotations, 'annotations', language),
      await readAnnotations(derived, 'annotationsDerived', language),
    ];
    if (Object.keys(sources[0]).length === 0) {
      throw new Error(`CLDR has no annotations for ${language}.`);
    }
    const full = all.map((one) => {
      const line = lineFor(one.character, sources);
      // English names every emoji, if only by Unicode's own name for it.
      return line || (language === 'en' ? one.name : '');
    });
    written.set(language, full);
    const parent = parentOf(language);
    const against = parent ? written.get(parent) : null;
    if (parent && !against) throw new Error(`${parent} must come first.`);
    const lines = against
      ? full.map((line, at) => (line === against[at] ? '' : line))
      : full;
    await fs.writeFile(
      path.join(OUT, `${language}.json`),
      `${JSON.stringify({ language, parent, lines }, null, 2)}\n`,
    );
  }

  const list = LANGUAGES.map(
    (language) =>
      `  { language: '${language}', parent: ${
        parentOf(language) ? `'${parentOf(language)}'` : 'null'
      } },`,
  ).join('\n');
  await fs.writeFile(
    path.join(OUT, 'languages.ts'),
    `// SPDX-License-Identifier: GPL-3.0-or-later
// Written by scripts/build-characters.mjs: the languages there is a file of
// character names for, each with the file it is written against.
export const CHARACTER_LANGUAGES = [
${list}
] as const;
`,
  );
  // Unicode's licence asks that its notice goes with the data.
  await fs.copyFile(
    path.join(annotations, 'LICENSE'),
    path.join(OUT, 'UNICODE-LICENSE.txt'),
  );
  // Written the way the formatter would, so the check passes as it stands.
  const formatted = spawnSync(
    path.join(ROOT, 'node_modules', '.bin', 'oxfmt'),
    ['--write', OUT],
    { stdio: 'inherit' },
  );
  if (formatted.status !== 0) throw new Error('Could not format the data.');
  process.stdout.write(
    `${all.length} characters, ${Object.keys(toned).length} with skin tones, ${LANGUAGES.length} languages.\n`,
  );
}

await main();
