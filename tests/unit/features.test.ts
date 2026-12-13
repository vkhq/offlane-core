// SPDX-License-Identifier: GPL-3.0-or-later
// The list of what Offlane can do, as dist/features.json carries it: what
// is left out of it, that it is the same for the same sources whatever
// order they come in, that a feature's hash follows what it offers, and
// that the real list has every command, card, tweak and tool a person sees.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { version } from '../../package.json';
import { APP_COMMANDS } from '../../shared/launcher/commands';
import type { PhraseCard } from '../../shared/launcher/systemPhrases';
import { catalog, type CatalogEntry } from '../../shared/tools/catalog';
import { TWEAK_SPECS } from '../../shared/tweaks/catalog';
import type { TweakSpec } from '../../shared/tweaks/types';
import {
  cardFeatureId,
  coreFeatureSources,
  type Feature,
  type FeatureSources,
  featureList,
  featuresJson,
} from '../../src/features';
import { CARDS } from '../../src/launcher/system/cards';

const tool = (
  id: string,
  more: Partial<CatalogEntry['manifest']> = {},
  options: CatalogEntry['options'] = {
    format: {
      kind: 'select',
      label: 'Format',
      options: ['MP4', 'MOV', 'sky-player', 'beam-up'],
      value: 'MP4',
    },
    fast: { kind: 'toggle', label: 'Faster', value: false },
  },
): CatalogEntry => ({
  group: 'video',
  manifest: {
    id,
    name: `Name of ${id}`,
    description: `What ${id} does.`,
    icon: 'Video',
    ...more,
  },
  options,
});

const tweak = (id: string, more: Partial<TweakSpec> = {}): TweakSpec => ({
  id,
  group: 'mouse',
  title: `Tweak ${id}`,
  detail: `What ${id} does.`,
  needs: ['accessibility'],
  options: [
    {
      id: 'where',
      label: 'Where',
      kind: 'dropdown',
      value: 'left',
      options: [
        { value: 'left', label: 'Left' },
        { value: 'tool:sky-player', label: 'Sky Player' },
        { value: 'right', label: 'Right' },
      ],
    },
  ],
  ...more,
});

const card = (id: string): PhraseCard => ({
  id,
  title: `Card ${id}`,
  phrases: [`${id} now`, `show ${id}`],
});

/** Made-up sources, with two tools turned on by programs a person installs
 *  and a command no list shows. */
const sources = (): FeatureSources => ({
  core: '9.9.9',
  tools: [
    tool('loop-video', { requires: ['media'] }),
    // Its own option's choice names the hidden tool, so it goes too.
    tool(
      'sky-player',
      { enabledBy: 'a-program' as never },
      {
        only: { kind: 'select', label: 'Only', options: ['a'], value: 'a' },
      },
    ),
    tool('beam-up', { enabledBy: 'a-program' as never }),
    tool('blur-faces', { needs: ['vision'] as never }),
  ],
  commands: [
    { id: 'command:open-offlane', title: 'Open Offlane' },
    { id: 'command:hidden-row', title: 'Hidden Row', unlisted: true },
    { id: 'command:history', title: 'History' },
  ],
  cards: [card('uptime'), card('battery'), card('phrase:already')],
  tweaks: [tweak('split-scroll'), tweak('edge-snap', { options: undefined })],
});

const byId = (features: readonly Feature[]) =>
  new Map(features.map((feature) => [feature.id, feature]));

describe('the features list', () => {
  test('leaves out unlisted commands, hidden tools and what is only theirs', () => {
    const list = featureList(sources());
    const ids = list.features.map(({ id }) => id);
    assert.ok(!ids.includes('command:hidden-row'));
    assert.ok(!ids.includes('tool:sky-player'));
    assert.ok(!ids.includes('tool:beam-up'));
    assert.ok(ids.includes('tool:loop-video'));
    const text = featuresJson(list);
    assert.doesNotMatch(text, /sky-player|beam-up|a-program|Hidden Row/);
    const loop = byId(list.features).get('tool:loop-video');
    assert.deepEqual(loop?.options?.[0]?.choices, ['MP4', 'MOV']);
    const scroll = byId(list.features).get('tweak:split-scroll');
    assert.deepEqual(scroll?.options?.[0]?.choices, ['left', 'right']);
  });

  test('names each kind as it should, sorted by kind and then id', () => {
    const list = featureList(sources());
    assert.equal(list.v, 1);
    assert.equal(list.core, '9.9.9');
    assert.deepEqual(
      list.features.map(({ id }) => id),
      [
        'tool:blur-faces',
        'tool:loop-video',
        'command:history',
        'command:open-offlane',
        'card:battery',
        'card:uptime',
        'phrase:already',
        'tweak:edge-snap',
        'tweak:split-scroll',
      ],
    );
    const features = byId(list.features);
    assert.deepEqual(features.get('tool:loop-video')?.needs, ['media']);
    assert.equal(features.get('tool:loop-video')?.group, 'video');
    assert.deepEqual(features.get('card:uptime')?.phrases, [
      'uptime now',
      'show uptime',
    ]);
    assert.equal(features.get('tweak:edge-snap')?.options, undefined);
    assert.equal(cardFeatureId('uptime'), 'card:uptime');
  });

  test('refuses two features with one id', () => {
    const twice = sources();
    twice.cards = [card('uptime'), card('uptime')];
    assert.throws(() => featureList(twice), /card:uptime/);
  });

  test('is the same whatever order the sources come in', () => {
    const forwards = sources();
    const backwards: FeatureSources = {
      core: forwards.core,
      tools: [...forwards.tools].reverse(),
      commands: [...forwards.commands].reverse(),
      cards: [...forwards.cards].reverse(),
      tweaks: [...forwards.tweaks].reverse(),
    };
    assert.equal(
      featuresJson(featureList(forwards)),
      featuresJson(featureList(backwards)),
    );
  });
  test('a hash follows an option’s default and choices, and nothing else', () => {
    const hashOf = (changed: FeatureSources) =>
      byId(featureList(changed).features).get('tool:loop-video')?.hash;
    /** The made-up sources, with the first tool's format option as given. */
    const withFormat = (value: string, options: string[]) => {
      const changed = sources();
      const [loop, ...rest] = changed.tools;
      changed.tools = [
        {
          ...loop,
          options: {
            ...loop.options,
            format: { kind: 'select', label: 'Format', options, value },
          },
        },
        ...rest,
      ];
      return changed;
    };
    const choices = ['MP4', 'MOV', 'sky-player', 'beam-up'];
    const before = hashOf(sources());
    assert.match(before ?? '', /^[0-9a-f]{12}$/);
    assert.equal(hashOf(withFormat('MP4', choices)), before);
    assert.notEqual(hashOf(withFormat('MOV', choices)), before);
    assert.notEqual(hashOf(withFormat('MP4', [...choices, 'MKV'])), before);

    // The order of the manifest's own fields is not part of what it offers.
    const shuffled = sources();
    const [loop, ...rest] = shuffled.tools;
    const { id, name, description, icon, requires } = loop.manifest;
    shuffled.tools = [
      { ...loop, manifest: { requires, icon, description, name, id } },
      ...rest,
    ];
    assert.equal(hashOf(shuffled), before);
  });

  test('the real list has every listed command, card, tweak and tool', () => {
    const list = featureList(coreFeatureSources());
    assert.equal(list.core, version);
    const ids = list.features.map(({ id }) => id);
    assert.equal(new Set(ids).size, ids.length);

    const expected = new Set([
      ...APP_COMMANDS.filter((command) => !('unlisted' in command)).map(
        ({ id }) => id,
      ),
      ...CARDS.map(({ id }) => cardFeatureId(id)),
      ...TWEAK_SPECS.map(({ id }) => `tweak:${id}`),
      ...catalog
        .filter(({ manifest }) => manifest.enabledBy === undefined)
        .map(({ manifest }) => `tool:${manifest.id}`),
    ]);
    assert.deepEqual(new Set(ids), expected);

    const hidden = catalog
      .filter(({ manifest }) => manifest.enabledBy !== undefined)
      .map(({ manifest }) => manifest.id);
    const text = featuresJson(list);
    for (const id of hidden) assert.ok(!text.includes(id));

    // Built twice, the same to the byte.
    assert.equal(featuresJson(featureList(coreFeatureSources())), text);
  });
});
