// SPDX-License-Identifier: GPL-3.0-or-later
// The catalogue against Google Analytics' own rules for names and sizes,
// which it doesn't report itself: an event that breaks one is taken with a
// 2xx and then lost. And against the lists it is built from, so a tool or
// a command added later is in it without being copied.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ENGINES } from '../../../shared/engines';
import { APP_COMMANDS } from '../../../shared/launcher/commands';
import {
  isSettingId,
  settingItems,
} from '../../../shared/launcher/settingsPanes';
import { toolkitIds } from '../../../shared/toolkits';
import { catalog } from '../../../shared/tools/catalog';
import { DURATIONS } from '../../../shared/usage/buckets';
import {
  COMMON_PARAMS,
  EVENTS,
  FACES,
  ITEM_IDS,
  PAGE_ORIGIN,
  PAGES,
  TOOL_IDS,
  TRACKED_SETTINGS,
  USER_PROPERTIES,
  isAppEvent,
  type EventSpec,
  type UsageEventName,
  type UsageParams,
} from '../../../shared/usage/catalogue';

const events = Object.entries(EVENTS) as [UsageEventName, EventSpec][];

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Names Google Analytics keeps for itself. */
const RESERVED_EVENTS = [
  'ad_activeview',
  'ad_click',
  'ad_exposure',
  'ad_impression',
  'ad_query',
  'ad_reward',
  'adunit_exposure',
  'app_clear_data',
  'app_exception',
  'app_install',
  'app_remove',
  'app_store_refund',
  'app_update',
  'app_upgrade',
  'dynamic_link_app_open',
  'dynamic_link_app_update',
  'dynamic_link_first_open',
  'error',
  'firebase_campaign',
  'firebase_in_app_message_action',
  'firebase_in_app_message_dismiss',
  'firebase_in_app_message_impression',
  'first_open',
  'first_visit',
  'in_app_purchase',
  'notification_dismiss',
  'notification_foreground',
  'notification_open',
  'notification_receive',
  'os_update',
  'screen_view',
  'session_start',
  'user_engagement',
];
const RESERVED_EVENT_PREFIXES = ['app_', 'ad_', 'notification_'];
const RESERVED_PREFIXES = ['_', 'firebase_', 'ga_', 'google_'];
const RESERVED_PROPERTIES = [
  'first_open_time',
  'first_visit_time',
  'last_deep_link_referrer',
  'user_id',
  'first_open_after_install',
];

const startsWithAny = (name: string, prefixes: string[]) =>
  prefixes.some((prefix) => name.startsWith(prefix));

describe('the usage catalogue, by Google Analytics’ rules', () => {
  test('has the thirteen events, and no other', () => {
    assert.deepEqual(Object.keys(EVENTS).sort(), [
      'core_started',
      'desktop_loaded',
      'launcher_actions_opened',
      'launcher_item_run',
      'launcher_shown',
      'launcher_view_opened',
      'page_view',
      'setting_changed',
      'tool_opened',
      'tool_run',
      'toolkit_action',
      'usage_on',
      'window_shown',
    ]);
  });

  test('every event’s name is one it takes, and none it keeps', () => {
    for (const [name] of events) {
      assert.match(name, NAME, name);
      assert.ok(name.length <= 40, name);
      assert.ok(!RESERVED_EVENTS.includes(name), name);
      assert.ok(!startsWithAny(name, RESERVED_EVENT_PREFIXES), name);
      assert.ok(!startsWithAny(name, RESERVED_PREFIXES), name);
    }
  });

  test('every value’s name is one it takes, and none it keeps', () => {
    for (const [name, { params }] of events) {
      for (const key of [...Object.keys(params), ...COMMON_PARAMS]) {
        assert.match(key, NAME, `${name}.${key}`);
        assert.ok(key.length <= 40, `${name}.${key}`);
        assert.ok(!startsWithAny(key, RESERVED_PREFIXES), `${name}.${key}`);
      }
    }
  });

  test('no event carries more than 25 values, with those the core adds', () => {
    for (const [name, { params }] of events) {
      const count = Object.keys(params).length + COMMON_PARAMS.length;
      assert.ok(count <= 25, name);
      for (const key of COMMON_PARAMS) {
        assert.ok(!Object.hasOwn(params, key), `${name}.${key}`);
      }
    }
  });

  test('every value on every list is at most 100 characters, and not empty', () => {
    for (const [name, { params }] of events) {
      for (const [key, { values, otherwise }] of Object.entries(params)) {
        assert.ok(values.length > 0, `${name}.${key}`);
        assert.equal(new Set(values).size, values.length, `${name}.${key}`);
        for (const value of values) {
          assert.equal(typeof value, 'string');
          assert.ok(value.length > 0, `${name}.${key}`);
          assert.ok(value.length <= 100, `${name}.${key}: ${value}`);
        }
        if (otherwise !== undefined) assert.ok(values.includes(otherwise));
      }
    }
    for (const face of FACES) assert.ok(face.length <= 100);
  });

  test('what is said of the install fits its limits', () => {
    const names = Object.keys(USER_PROPERTIES);
    assert.deepEqual(names.sort(), [
      'app_version',
      'arch',
      'core_version',
      'launcher_kind',
      'locale',
      'macos',
    ]);
    assert.ok(names.length <= 25);
    for (const name of names) {
      assert.match(name, NAME);
      assert.ok(name.length <= 24, name);
      assert.ok(!RESERVED_PROPERTIES.includes(name), name);
      assert.ok(!startsWithAny(name, RESERVED_PREFIXES), name);
    }
    for (const spec of Object.values(USER_PROPERTIES)) {
      if (!('values' in spec)) continue;
      for (const value of spec.values) assert.ok(value.length <= 36, value);
    }
  });
});

describe('the usage catalogue, by the lists it is built from', () => {
  test('a tool’s id is taken from the tools', () => {
    assert.ok(TOOL_IDS.length > 0);
    assert.deepEqual(
      TOOL_IDS,
      catalog.map(({ manifest }) => manifest.id),
    );
    assert.equal(EVENTS.tool_run.params.tool_id.values, TOOL_IDS);
    assert.equal(EVENTS.tool_opened.params.tool_id.values, TOOL_IDS);
  });

  test('a row’s id is a tool’s, a command’s or a settings pane’s, and nothing else', () => {
    const expected = [
      ...catalog.map(({ manifest }) => `tool:${manifest.id}`),
      ...APP_COMMANDS.map(({ id }) => id),
      ...settingItems.map(({ id }) => id),
    ];
    assert.deepEqual([...ITEM_IDS.keys()].sort(), expected.sort());
    assert.equal(ITEM_IDS.size, expected.length);
    for (const [id, kind] of ITEM_IDS) {
      if (id.startsWith('tool:')) assert.equal(kind, 'tool');
      else if (id.startsWith('command:')) assert.equal(kind, 'command');
      else assert.ok(isSettingId(id) && kind === 'setting', id);
    }
    // None of the kinds that are the person's own has an id to send.
    for (const id of ITEM_IDS.keys()) {
      assert.doesNotMatch(
        id,
        /^(app|file|quicklink|script|snippet|clip|held|run|output):/,
      );
    }
  });

  test('a screen’s address is under the one origin, with nothing after its path', () => {
    for (const [location, title] of PAGES) {
      assert.ok(location.startsWith(`${PAGE_ORIGIN}/`), location);
      assert.match(
        location.slice(PAGE_ORIGIN.length),
        /^(\/[a-z0-9-]+)+$|^\/$/,
      );
      assert.ok(title.length > 0);
    }
    for (const { manifest } of catalog) {
      assert.equal(
        PAGES.get(`${PAGE_ORIGIN}/tools/${manifest.id}`),
        manifest.name,
      );
    }
    assert.equal(PAGES.get(`${PAGE_ORIGIN}/history`), 'History');
    assert.equal(PAGES.get(`${PAGE_ORIGIN}/`), 'Home');
  });

  test('what is installed is a toolkit or a downloaded engine', () => {
    const { values } = EVENTS.toolkit_action.params.id;
    for (const id of toolkitIds) assert.ok(values.includes(id), id);
    for (const { id, kind } of ENGINES) {
      assert.equal(values.includes(id), kind === 'download', id);
    }
  });

  test('a run’s duration is one of the ranges', () => {
    assert.deepEqual(EVENTS.tool_run.params.duration.values, DURATIONS);
  });

  test('no setting that holds something of the person’s is counted', () => {
    const names = Object.keys(TRACKED_SETTINGS).join(' ');
    assert.doesNotMatch(
      names,
      /dir|folder|proxy|rate|cookie|browser|script|exclude/,
    );
    // A hotkey's keys are the person's choice: only that it changed.
    assert.deepEqual(TRACKED_SETTINGS.launcher_hotkey, []);
  });

  test('the app may report what the window sees, and nothing of the core’s', () => {
    const fromApp = events.map(([name]) => name).filter(isAppEvent);
    assert.deepEqual(fromApp.sort(), [
      'desktop_loaded',
      'page_view',
      'setting_changed',
      'tool_opened',
      'window_shown',
    ]);
  });

  test('an event’s values are typed from the catalogue', () => {
    const run: UsageParams<'tool_run'> = {
      tool_id: 'compress-video',
      source: 'mcp',
      outcome: 'done',
      duration: '1-5s',
    };
    // @ts-expect-error a source that isn't listed doesn't compile.
    const wrong: UsageParams<'tool_run'> = { ...run, source: 'browser' };
    // @ts-expect-error nor does a value the event doesn't have.
    const extra: UsageParams<'launcher_shown'> = { via: 'dock', query: 'x' };
    const kindOnly: UsageParams<'launcher_item_run'> = { item_kind: 'app' };
    assert.ok(run && wrong && extra && kindOnly);
  });
});
