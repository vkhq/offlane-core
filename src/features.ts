// SPDX-License-Identifier: GPL-3.0-or-later
// The list of what Offlane can do, as each build writes it to
// dist/features.json: every tool, launcher command, command card and tweak,
// with the words and settings a person sees. Its documentation is checked
// against the list of a release, so the same sources always give the same
// list, sorted, with nothing in it of the machine or the day it was built.

import { createHash } from 'node:crypto';

import { version } from '../package.json';
import { APP_COMMANDS } from '../shared/launcher/commands';
import type { PhraseCard } from '../shared/launcher/systemPhrases';
import type { Setting } from '../shared/tools';
import { catalog, type CatalogEntry } from '../shared/tools/catalog';
import { TWEAK_SPECS } from '../shared/tweaks/catalog';
import type { OptionSpec, TweakSpec } from '../shared/tweaks/types';
import { CARDS } from './launcher/system/cards';

export const FEATURE_KINDS = ['tool', 'command', 'card', 'tweak'] as const;
export type FeatureKind = (typeof FEATURE_KINDS)[number];

/** One of a tool's options or a tweak's settings. */
export interface FeatureOption {
  key: string;
  label: string;
  kind: string;
  value?: unknown;
  choices?: string[];
}

export interface Feature {
  id: string;
  kind: FeatureKind;
  group?: string;
  name: string;
  description?: string;
  phrases?: string[];
  needs?: string[];
  options?: FeatureOption[];
  /** A short hash of everything above but the id, so a change to a
   *  feature shows even where its words read the same. */
  hash: string;
}

export interface FeatureList {
  v: 1;
  /** The core's package version. */
  core: string;
  features: Feature[];
}

/** A launcher command, as APP_COMMANDS holds it. */
export interface CommandSource {
  id: string;
  title: string;
  unlisted?: boolean;
}

/** Everything the list is made from. */
export interface FeatureSources {
  core: string;
  tools: readonly CatalogEntry[];
  commands: readonly CommandSource[];
  cards: readonly PhraseCard[];
  tweaks: readonly TweakSpec[];
}

/** The sources this build of the core has. */
export const coreFeatureSources = (): FeatureSources => ({
  core: version,
  tools: catalog,
  commands: APP_COMMANDS,
  cards: CARDS,
  tweaks: TWEAK_SPECS,
});

/** The fields of a feature in the one order they are hashed and written. */
const FIELD_ORDER = [
  'id',
  'kind',
  'group',
  'name',
  'description',
  'phrases',
  'needs',
  'options',
  'hash',
] as const;

const OPTION_ORDER = ['key', 'label', 'kind', 'value', 'choices'] as const;

/** `value` as JSON with every object's keys sorted, so the order things
 *  were written in never changes the hash. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, inner]) => inner !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** A copy of `object` with only the fields in `order` that are set, in
 *  that order, so the file reads the same from build to build. */
function ordered<T extends object>(object: T, order: readonly string[]): T {
  const fields = object as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of order) {
    if (fields[key] !== undefined) out[key] = fields[key];
  }
  return out as T;
}

const hashOf = (feature: Omit<Feature, 'id' | 'hash'>): string =>
  createHash('sha256').update(canonical(feature)).digest('hex').slice(0, 12);

/**
 * What a tool that is turned on by a program the person installs leaves
 * behind it: its id, as the tool and as a feature, and the program's. A
 * choice with one of these as its value exists only for such a tool, so it
 * is left out with the tool.
 */
function hiddenMarks(tools: readonly CatalogEntry[]): Set<string> {
  const marks = new Set<string>();
  for (const { manifest } of tools) {
    if (manifest.enabledBy === undefined) continue;
    marks.add(manifest.id);
    marks.add(`tool:${manifest.id}`);
    marks.add(manifest.enabledBy);
  }
  // A program a listed tool also names isn't only the hidden tool's.
  for (const { manifest } of tools) {
    if (manifest.enabledBy !== undefined) continue;
    for (const need of [
      ...(manifest.requires ?? []),
      ...(manifest.needs ?? []),
    ]) {
      marks.delete(need);
    }
  }
  return marks;
}

/** A tool's option, as the list gives it, or null where it exists only for
 *  a hidden tool. */
function toolOption(
  key: string,
  setting: Setting,
  hidden: ReadonlySet<string>,
): FeatureOption | null {
  const value = 'value' in setting ? setting.value : undefined;
  if (typeof value === 'string' && hidden.has(value)) return null;
  const choices =
    setting.kind === 'select'
      ? setting.options.filter((choice) => !hidden.has(choice))
      : undefined;
  return ordered(
    { key, label: setting.label, kind: setting.kind, value, choices },
    OPTION_ORDER,
  );
}

/** A tweak's setting, as the list gives it, or null where it exists only
 *  for a hidden tool. */
function tweakOption(
  spec: OptionSpec,
  hidden: ReadonlySet<string>,
): FeatureOption | null {
  if (typeof spec.value === 'string' && hidden.has(spec.value)) return null;
  const choices =
    spec.kind === 'dropdown'
      ? spec.options
          .map((choice) => choice.value)
          .filter((choice) => !hidden.has(choice))
      : undefined;
  return ordered(
    {
      key: spec.id,
      label: spec.label,
      kind: spec.kind,
      value: spec.value,
      choices,
    },
    OPTION_ORDER,
  );
}

const present = <T>(items: readonly (T | null)[]): T[] =>
  items.filter((item): item is T => item !== null);

/** A list, or nothing where it is empty, so an empty one doesn't show. */
const some = <T>(items: readonly T[] | undefined): T[] | undefined =>
  items && items.length > 0 ? [...items] : undefined;

/** A card's id as a feature's: its own where it already has a prefix. */
export const cardFeatureId = (id: string): string =>
  id.includes(':') ? id : `card:${id}`;

/**
 * The list of what Offlane can do, from `sources`. Commands that no list
 * shows are left out, and so is every tool that a program the person
 * installs turns on, with any option choice that exists only for one.
 * Throws if two features would have the same id.
 */
export function featureList(sources: FeatureSources): FeatureList {
  const hidden = hiddenMarks(sources.tools);
  const drafts: Omit<Feature, 'hash'>[] = [];

  for (const { group, manifest, options } of sources.tools) {
    if (manifest.enabledBy !== undefined) continue;
    drafts.push({
      id: `tool:${manifest.id}`,
      kind: 'tool',
      group,
      name: manifest.name,
      description: manifest.description,
      needs: some([...(manifest.requires ?? []), ...(manifest.needs ?? [])]),
      options: some(
        present(
          Object.entries(options ?? {}).map(([key, setting]) =>
            toolOption(key, setting, hidden),
          ),
        ),
      ),
    });
  }
  for (const command of sources.commands) {
    if (command.unlisted) continue;
    drafts.push({ id: command.id, kind: 'command', name: command.title });
  }
  for (const card of sources.cards) {
    drafts.push({
      id: cardFeatureId(card.id),
      kind: 'card',
      name: card.title,
      phrases: some(card.phrases),
    });
  }
  for (const tweak of sources.tweaks) {
    drafts.push({
      id: `tweak:${tweak.id}`,
      kind: 'tweak',
      group: tweak.group,
      name: tweak.title,
      description: tweak.detail,
      needs: some(tweak.needs),
      options: some(
        present((tweak.options ?? []).map((spec) => tweakOption(spec, hidden))),
      ),
    });
  }

  const seen = new Set<string>();
  for (const { id } of drafts) {
    if (seen.has(id)) throw new Error(`Two features have the id ${id}.`);
    seen.add(id);
  }

  const rank = (kind: FeatureKind) => FEATURE_KINDS.indexOf(kind);
  const features = drafts
    .map((draft): Feature => {
      const { id: _id, ...offered } = draft;
      return ordered({ ...draft, hash: hashOf(offered) }, FIELD_ORDER);
    })
    .sort(
      (a, b) =>
        rank(a.kind) - rank(b.kind) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  return { v: 1, core: sources.core, features };
}

/** The list as dist/features.json holds it. */
export const featuresJson = (list: FeatureList): string =>
  `${JSON.stringify(list, null, 2)}\n`;
