// SPDX-License-Identifier: GPL-3.0-or-later
// The description of every form the Offlane folder is saved in, made from
// the code, and the rules a change to it must keep.
//
// The description says, for each saved form (each kind's items, each part
// that is one file, and the folder's own files), the form it is written in,
// the oldest form a reader must know, and its fields, read with the
// TypeScript compiler from the types in src/folder/savedForms.ts. It also
// says where every existing thing goes: each file's and folder's place,
// each kind's paths, what each locked file is sealed as, and which file
// keeps each setting. With it go the support version, what it needs, and
// the migrations this version carries.
//
// A copy is kept in the repository from each release that changes it, with
// a sample folder that release wrote (./folder-sample.ts), under
// KEPT_DIR/<n>. The newest must be what the code makes now, and none is
// ever edited once released. Against every one kept, a change is refused
// that:
// - removes or renames a field, changes its type, or makes a field
//   required, without raising what the form needs above what it was;
// - changes a form at all without raising its number;
// - moves anything that was already there without a higher support
//   version, its migration, and a kept sample of the new version.
//
//   npx tsx scripts/folder-forms.ts          says what is wrong, if anything
//   npx tsx scripts/folder-forms.ts --keep   keeps the forms as they are now,
//                                            with a new sample folder
//   npx tsx scripts/folder-forms.ts --again  makes the newest kept one again,
//                                            for one not yet released
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import ts from 'typescript';

import { version as appVersion } from '../package.json';
import { CHAINS } from '../shared/folder/forms';
import { KINDS, type Kind } from '../shared/folder/kinds';
import {
  DATA,
  HISTORY,
  historyPath,
  ITEM_FOLDERS,
  itemPath,
  type ItemFolder,
  RESERVED_FOLDERS,
  SCRIPTS,
  SUPPORT,
  SUPPORT_FILES,
} from '../shared/folder/layout';
import {
  FILE_CHAINS,
  ONE_FILES,
  type OneFile,
  oneFilePath,
  sealedName,
} from '../shared/folder/oneFiles';
import { APP_SETTINGS, LAUNCHER_SETTINGS } from '../shared/folder/register';
import { CHOICE_SETTINGS, SAVED_BY_KINDS } from '../shared/folder/settingParts';
import { SUPPORT_NEEDS, SUPPORT_VERSION } from '../shared/folder/version';
import { filePath } from '../src/folder/saver';
import { MIGRATIONS } from '../src/folder/migrations';
import { Converter, type Schema } from './api-schema';
import { makeSample } from './folder-sample';

/** Where the kept descriptions and their sample folders are, from the
 *  repository's root: one folder each, named by number from 1. */
export const KEPT_DIR = 'tests/fixtures/folder/kept';
/** A kept description's file, and its sample folder, in its folder. */
export const FORMS_FILE = 'forms.json';
export const SAMPLE_DIR = 'sample';

/** The file the forms' types are read from, and the type that names them. */
const TYPES_FILE = 'src/folder/savedForms.ts';
const TYPES_NAME = 'SavedForms';

/** The folder's own files that have a form, with the one each is in:
 *  `version.json`'s first three keys never change, and the others change
 *  only if it can't be helped. */
const OWN_FILE_FORMS = {
  version: { format: 1, needs: 1 },
  folder: { format: 1, needs: 1 },
  contents: { format: 1, needs: 1 },
} as const;

/** One saved form, as the description gives it. */
export interface FormEntry {
  format: number;
  needs: number;
  schema: Schema;
}

/** The whole description. */
export interface FormsDescription {
  support: { version: number; needs: number };
  /** The support version each migration carried makes. */
  migrations: number[];
  /** Where each existing thing goes, by a name of its own. */
  layout: Record<string, string>;
  forms: Record<string, FormEntry>;
  $defs: Record<string, Schema>;
}

// --- Making it ---------------------------------------------------------------

/** An item id that fits every kind but History, to show where its file goes. */
const SAMPLE_ID = 'ab12cd';
const SAMPLE_DAY = '2026-12-13';

/** Where every existing thing goes, made from the code that puts it there. */
export function layoutOf(): Record<string, string> {
  const layout: [string, string][] = [
    ['folder.data', DATA],
    ['folder.support', SUPPORT],
    ['folder.scripts', `${SUPPORT}/${SCRIPTS}`],
    ['folder.history', `${SUPPORT}/${HISTORY}`],
  ];
  for (const name of RESERVED_FOLDERS) {
    layout.push([`folder.${name}`, `${SUPPORT}/${name}`]);
  }
  for (const [name, file] of Object.entries(SUPPORT_FILES)) {
    layout.push([`file.${name}`, `${SUPPORT}/${file}`]);
  }
  for (const [folder, shape] of Object.entries(ITEM_FOLDERS)) {
    layout.push([
      `items.${folder}`,
      `${itemPath(folder as ItemFolder, SAMPLE_ID)} ${shape.locked ? 'locked' : 'readable'}`,
    ]);
  }
  layout.push(['items.history', `${historyPath(SAMPLE_DAY)} locked`]);
  for (const kind of Object.keys(KINDS) as Kind[]) {
    const id = kind === 'history' ? SAMPLE_DAY : SAMPLE_ID;
    layout.push([`kind.${kind}`, `${filePath(kind, id)} sealed as ${kind}`]);
  }
  for (const [file, shape] of Object.entries(ONE_FILES)) {
    const sealed = sealedName(file as OneFile);
    layout.push([
      `part.${file}`,
      `${oneFilePath(file as OneFile)} ${
        shape.locked ? `sealed as ${sealed.kind}/${sealed.id}` : 'readable'
      }`,
    ]);
  }
  // Which file each setting is kept in: one saved by a kind's own file is
  // there, and the rest by where the register says they belong.
  const byKind = new Map<string, string>();
  for (const [kind, names] of Object.entries(SAVED_BY_KINDS)) {
    for (const name of names) byKind.set(name, kind);
  }
  for (const [choice, names] of Object.entries(CHOICE_SETTINGS)) {
    for (const name of names) byKind.set(name, `choice ${choice}`);
  }
  const settingPlace = (name: string, belongs: string) =>
    byKind.get(name) ??
    (belongs === 'moves' ? SUPPORT_FILES.settings : SUPPORT_FILES.thisMac);
  for (const [name, placed] of Object.entries(APP_SETTINGS)) {
    if (placed.belongs === 'never') continue;
    layout.push([
      `setting.app.${name}`,
      settingPlace(`app.${name}`, placed.belongs),
    ]);
  }
  for (const [name, placed] of Object.entries(LAUNCHER_SETTINGS)) {
    if (placed.belongs === 'never') continue;
    layout.push([
      `setting.launcher.${name}`,
      settingPlace(`launcher.${name}`, placed.belongs),
    ]);
  }
  return Object.fromEntries(layout.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The form each saved form's name is written in, from the kinds' and the
 *  parts' chains. */
function formNumbers(): Record<string, { format: number; needs: number }> {
  const numbers: Record<string, { format: number; needs: number }> = {};
  for (const [kind, chain] of Object.entries(CHAINS)) {
    numbers[kind] = { format: chain.current, needs: chain.needs };
  }
  for (const [file, chain] of Object.entries(FILE_CHAINS)) {
    numbers[file] = { format: chain.current, needs: chain.needs };
  }
  return { ...numbers, ...OWN_FILE_FORMS };
}

/** A form's schema written in place, with only the fields `keep` keeps. */
function placedOnly(
  schema: Schema,
  defs: Record<string, Schema>,
  keep: (name: string) => boolean,
): Schema {
  const at = schema.$ref
    ? (defs[schema.$ref.replace(/^#\/\$defs\//, '')] ?? {})
    : schema;
  const properties = Object.fromEntries(
    Object.entries(at.properties ?? {}).filter(([name]) => keep(name)),
  );
  const required = (at.required ?? []).filter((name) => keep(name));
  return {
    ...at,
    properties,
    ...(at.required && { required }),
  };
}

/** Reads the description from the code of the project at `root`. Throws
 *  when a kind or part has no type, or a type names no kind or part. */
export function describeForms(root: string): FormsDescription {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(root, 'tsconfig.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!config) throw new Error('tsconfig.json could not be read.');
  const file = path.join(root, TYPES_FILE);
  const program = ts.createProgram([file], {
    ...config.options,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  const module = source && checker.getSymbolAtLocation(source);
  const symbol =
    module &&
    checker.getExportsOfModule(module).find((each) => each.name === TYPES_NAME);
  if (!symbol) throw new Error(`${TYPES_FILE} exports no ${TYPES_NAME}.`);
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  const converter = new Converter(checker, { mapped: true });
  const numbers = formNumbers();
  const forms: Record<string, FormEntry> = {};
  const named = new Set<string>();
  for (const property of checker.getPropertiesOfType(type)) {
    const name = property.name;
    const at = property.valueDeclaration ?? property.declarations?.[0];
    if (!at) continue;
    if (!numbers[name]) {
      throw new Error(`${TYPES_NAME} names ${name}, which nothing saves.`);
    }
    named.add(name);
    forms[name] = {
      ...numbers[name],
      schema: converter.schema(checker.getTypeOfSymbolAtLocation(property, at)),
    };
  }
  for (const name of Object.keys(numbers)) {
    if (!named.has(name)) {
      throw new Error(`${TYPES_NAME} has no type for ${name}.`);
    }
  }
  const layout = layoutOf();
  // The settings files hold only the settings the register places in them:
  // one that never goes in the folder, or goes in another file, is no
  // field of theirs.
  for (const [form, file] of [
    ['settings', SUPPORT_FILES.settings],
    ['thisMac', SUPPORT_FILES.thisMac],
  ] as const) {
    forms[form].schema = placedOnly(
      forms[form].schema,
      converter.defs,
      (name) =>
        /^(app|launcher)\./.test(name)
          ? layout[`setting.${name}`] === file
          : true,
    );
  }
  return {
    support: { version: SUPPORT_VERSION, needs: SUPPORT_NEEDS },
    migrations: MIGRATIONS.map((each) => each.to),
    layout,
    forms: Object.fromEntries(
      Object.entries(forms).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    $defs: Object.fromEntries(
      Object.entries(converter.defs).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  };
}

// --- Comparing two -----------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A schema with its $ref followed, in the description it is from. */
function deref(schema: Schema, defs: Record<string, Schema>): Schema {
  let at = schema;
  for (let hops = 0; at.$ref && hops < 64; hops += 1) {
    at = defs[at.$ref.replace(/^#\/\$defs\//, '')] ?? {};
  }
  return at;
}

/** The ways a value may be, as a list: a union's parts, an enum's values,
 *  or the one schema. */
function variants(schema: Schema, defs: Record<string, Schema>): Schema[] {
  const at = deref(schema, defs);
  if (at.anyOf) return at.anyOf.flatMap((each) => variants(each, defs));
  if (at.enum) return at.enum.map((value) => ({ const: value }));
  return [at];
}

/** Whether a schema takes any value at all. */
const takesAnything = (schema: Schema) =>
  schema.type === undefined &&
  !('const' in schema) &&
  !schema.anyOf &&
  !schema.enum &&
  !schema.not &&
  !schema.$ref;

const sameJson = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Two descriptions being compared, and the pairs of types already being
 *  compared, so a type that holds itself is compared once. */
interface Sides {
  before: Record<string, Schema>;
  now: Record<string, Schema>;
  seen: Set<string>;
}

/**
 * What a reader of `before` would misread in a value written as `now`
 * describes: a field gone (removed or renamed), one whose type changed, or
 * one that is now required but wasn't. A new optional field, a new choice
 * of a field that holds one of several, and a number that may now have a
 * fraction, are not: an older Offlane shows a choice it doesn't know as its
 * default, and keeps it as it was.
 */
function misread(
  before: Schema,
  now: Schema,
  sides: Sides,
  at: string,
): string[] {
  const key = `${JSON.stringify(before)}\u0000${JSON.stringify(now)}`;
  if (before.$ref && now.$ref) {
    if (sides.seen.has(key)) return [];
    sides.seen.add(key);
  }
  const was = variants(before, sides.before);
  const is = variants(now, sides.now);
  if (is.some(takesAnything)) return [];
  const problems: string[] = [];
  for (const each of was) {
    if (takesAnything(each)) {
      problems.push(`${at} could hold anything, and now can't`);
      continue;
    }
    // Each way it could be before must still be a way it can be, and the
    // closest match is the one told of.
    let best: string[] | null = null;
    for (const candidate of is) {
      const found = sameKind(each, candidate, sides, at);
      if (found === null) continue;
      if (best === null || found.length < best.length) best = found;
      if (found.length === 0) break;
    }
    if (best === null) problems.push(`${at} changed its type`);
    else problems.push(...best);
  }
  return [...new Set(problems)];
}

/** What is misread between two schemas of the same kind of value; null
 *  where they aren't of the same kind at all. */
function sameKind(
  before: Schema,
  now: Schema,
  sides: Sides,
  at: string,
): string[] | null {
  if ('const' in before || 'const' in now) {
    return 'const' in before && 'const' in now
      ? sameJson(before.const, now.const)
        ? []
        : null
      : // A choice that was free text, or text that was a choice, is not
        // the same kind of value.
        null;
  }
  if (before.not || now.not) return sameJson(before, now) ? [] : null;
  if (before.type !== now.type) {
    // A whole number may become any number; never the other way.
    if (before.type === 'integer' && now.type === 'number') return [];
    return null;
  }
  if (before.type === 'array') {
    const problems: string[] = [];
    const wasItems = before.items;
    const isItems = now.items;
    if (wasItems && isItems) {
      problems.push(...misread(wasItems, isItems, sides, `${at}[]`));
    } else if (wasItems !== isItems && isItems === false) {
      problems.push(`${at} can hold no more items`);
    }
    (before.prefixItems ?? []).forEach((item, index) => {
      const next = now.prefixItems?.[index];
      if (next) problems.push(...misread(item, next, sides, `${at}[${index}]`));
      else problems.push(`${at}[${index}] is gone`);
    });
    return problems;
  }
  if (before.type === 'object') {
    const problems: string[] = [];
    const was = before.properties ?? {};
    const is = now.properties ?? {};
    for (const [name, field] of Object.entries(was)) {
      const next = is[name];
      if (!next) {
        // A field may go into a list of named fields, as when a fixed set
        // of names becomes any name, if what it holds still fits there.
        const fits =
          isObject(now.additionalProperties) &&
          misread(field, now.additionalProperties, sides, `${at}.${name}`)
            .length === 0;
        if (!fits) problems.push(`${at}.${name} was removed or renamed`);
        continue;
      }
      problems.push(...misread(field, next, sides, `${at}.${name}`));
    }
    const required = new Set(before.required ?? []);
    for (const name of now.required ?? []) {
      if (!required.has(name)) problems.push(`${at}.${name} became required`);
    }
    if (isObject(before.additionalProperties)) {
      if (isObject(now.additionalProperties)) {
        problems.push(
          ...misread(
            before.additionalProperties,
            now.additionalProperties,
            sides,
            `${at}[*]`,
          ),
        );
      } else {
        problems.push(`${at} can no longer hold fields of any name`);
      }
    }
    return problems;
  }
  return [];
}

/** A schema written out in full, each type in place, for telling whether
 *  two are the same. A type that holds itself is cut short at its name. */
function inFull(
  schema: Schema,
  defs: Record<string, Schema>,
  inside: ReadonlySet<string> = new Set(),
): unknown {
  if (schema.$ref) {
    const name = schema.$ref.replace(/^#\/\$defs\//, '');
    if (inside.has(name)) return { $ref: name };
    return inFull(defs[name] ?? {}, defs, new Set([...inside, name]));
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'description') continue;
    if (key === 'properties' && isObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([name, each]) => [name, inFull(each as Schema, defs, inside)]),
      );
    } else if (
      (key === 'anyOf' || key === 'prefixItems') &&
      Array.isArray(value)
    ) {
      out[key] = value.map((each) => inFull(each as Schema, defs, inside));
    } else if (
      (key === 'items' || key === 'additionalProperties' || key === 'not') &&
      isObject(value)
    ) {
      out[key] = inFull(value as Schema, defs, inside);
    } else if (key === 'required' && Array.isArray(value)) {
      out[key] = [...value].sort();
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Whether a form is the same in two descriptions. */
export function sameForm(
  before: FormsDescription,
  now: FormsDescription,
  name: string,
): boolean {
  return sameJson(
    inFull(before.forms[name].schema, before.$defs),
    inFull(now.forms[name].schema, now.$defs),
  );
}

/**
 * What is wrong with the forms as `now` describes them, against a
 * description kept from before. Empty when an Offlane that wrote `before`
 * reads everything written as `now` says as it was meant.
 */
export function formProblems(
  before: FormsDescription,
  now: FormsDescription,
): string[] {
  const problems: string[] = [];
  for (const [name, was] of Object.entries(before.forms)) {
    const is = now.forms[name];
    if (!is) {
      problems.push(`${name}: the form is gone; a kind is never removed`);
      continue;
    }
    if (is.format < was.format) {
      problems.push(`${name}: its form went back from ${was.format}`);
    }
    if (is.needs < was.needs) {
      problems.push(`${name}: what it needs went back from ${was.needs}`);
    }
    if (sameForm(before, now, name)) continue;
    if (is.format <= was.format) {
      problems.push(`${name}: it changed without raising its form`);
    }
    // A reader of the form before must refuse a file that it would misread:
    // what it needs must be above the form it knew.
    if (is.needs > was.format) continue;
    const sides: Sides = {
      before: before.$defs,
      now: now.$defs,
      seen: new Set(),
    };
    for (const change of misread(was.schema, is.schema, sides, name)) {
      problems.push(`${change}, and what it needs wasn't raised`);
    }
  }
  return problems;
}

/**
 * What is wrong with where things go as `now` describes it, against a
 * description kept from before: anything already there that moved, unless
 * the support version is higher.
 */
export function layoutProblems(
  before: FormsDescription,
  now: FormsDescription,
): string[] {
  const problems: string[] = [];
  if (now.support.version < before.support.version) {
    problems.push(
      `The support version went back from ${before.support.version}`,
    );
  }
  if (now.support.needs < before.support.needs) {
    problems.push(`What the support folder needs went back`);
  }
  if (now.support.version > before.support.version) return problems;
  for (const [name, place] of Object.entries(before.layout)) {
    const next = now.layout[name];
    if (next === place) continue;
    problems.push(
      next === undefined
        ? `${name} is gone from ${place}, and the support version wasn't raised`
        : `${name} moved from ${place} to ${next}, and the support version wasn't raised`,
    );
  }
  return problems;
}

/**
 * What is wrong with the support version and the migrations carried, on
 * their own: one migration for each step up from version 1, each making a
 * folder no more needed than it is, and the version needed being the most
 * any migration needs.
 */
export function supportProblems(
  description: FormsDescription,
  migrations: readonly { to: number; needs: number }[],
): string[] {
  const problems: string[] = [];
  const { version, needs } = description.support;
  if (!Number.isSafeInteger(version) || version < 1) {
    problems.push('The support version must be a whole number from 1');
    return problems;
  }
  for (let to = 2; to <= version; to += 1) {
    const found = migrations.filter((each) => each.to === to);
    if (found.length === 0) problems.push(`No migration makes version ${to}`);
    if (found.length > 1) problems.push(`Two migrations make version ${to}`);
  }
  for (const each of migrations) {
    if (each.to < 2 || each.to > version) {
      problems.push(
        `A migration makes version ${each.to}, which isn't carried`,
      );
    }
    if (each.needs < 1 || each.needs > each.to) {
      problems.push(`The migration to ${each.to} needs more than it makes`);
    }
  }
  const most = Math.max(1, ...migrations.map((each) => each.needs));
  if (needs !== most) {
    problems.push(
      `The support folder needs ${needs}, but its migrations come to ${most}`,
    );
  }
  return problems;
}

// --- What is kept ------------------------------------------------------------

/** One kept description, with where it and its sample are. */
export interface Kept {
  number: number;
  dir: string;
  description: FormsDescription;
}

/** Every kept description under `root`, oldest first. */
export function keptForms(root: string): Kept[] {
  const dir = path.join(root, KEPT_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^[1-9]\d{0,5}$/.test(name))
    .map(Number)
    .sort((a, b) => a - b)
    .map((number) => {
      const at = path.join(dir, String(number));
      return {
        number,
        dir: at,
        description: JSON.parse(
          readFileSync(path.join(at, FORMS_FILE), 'utf8'),
        ) as FormsDescription,
      };
    });
}

/** Every problem with the code's description, against what is kept. */
export function allProblems(
  now: FormsDescription,
  kept: readonly Kept[],
  migrations: readonly { to: number; needs: number }[] = MIGRATIONS,
): string[] {
  const problems = supportProblems(now, migrations);
  for (const each of kept) {
    const from = `against kept forms ${each.number}`;
    for (const problem of [
      ...formProblems(each.description, now),
      ...layoutProblems(each.description, now),
    ]) {
      problems.push(`${problem} (${from})`);
    }
  }
  const newest = kept.at(-1);
  if (!newest) {
    problems.push('No forms are kept: keep them with --keep');
  } else if (!sameJson(newest.description, now)) {
    problems.push(
      `The forms changed since kept forms ${newest.number}: keep them with --keep, or --again if those weren't released`,
    );
  }
  return problems;
}

/** Writes the description and a sample folder into `dir`, made afresh. */
async function keepInto(dir: string, description: FormsDescription) {
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), 'offlane-keep-')),
  );
  try {
    const sample = path.join(work, 'Offlane');
    await makeSample(sample, appVersion);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, FORMS_FILE),
      `${JSON.stringify(description, null, 2)}\n`,
    );
    // Only `support` is kept: `data` is empty in a new folder.
    await cp(path.join(sample, SUPPORT), path.join(dir, SAMPLE_DIR, SUPPORT), {
      recursive: true,
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main(root: string, args: readonly string[]) {
  const now = describeForms(root);
  const kept = keptForms(root);
  if (args.includes('--keep') || args.includes('--again')) {
    const again = args.includes('--again');
    const newest = kept.at(-1);
    if (again && !newest) throw new Error('Nothing is kept to make again.');
    const number = again ? newest!.number : (newest?.number ?? 0) + 1;
    // Kept against what came before it, not against itself.
    const before = again ? kept.slice(0, -1) : kept;
    const problems = allProblems(now, before).filter(
      (problem) => !problem.startsWith('The forms changed since'),
    );
    if (problems.length > 0 && before.length > 0) {
      throw new Error(problems.join('\n'));
    }
    const dir = path.join(root, KEPT_DIR, String(number));
    await keepInto(dir, now);
    console.log(`Kept the forms as ${path.relative(root, dir)}.`);
    return;
  }
  const problems = allProblems(now, kept);
  if (problems.length > 0) throw new Error(problems.join('\n'));
  console.log('The forms are as kept.');
}

if (require.main === module) {
  main(path.resolve(__dirname, '..'), process.argv.slice(2)).catch(
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
