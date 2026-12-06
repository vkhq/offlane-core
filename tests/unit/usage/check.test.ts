// SPDX-License-Identifier: GPL-3.0-or-later
// The gate every usage event passes. Each event is let through with good
// values, and each way of being wrong is refused: the refusals matter most,
// as they are what keeps a person's own words and files out.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  CHANGED,
  EVENTS,
  ITEM_IDS,
  ITEM_KINDS,
  PAGES,
  TRACKED_SETTINGS,
  type EventSpec,
  type TrackedSetting,
  type UsageEventName,
} from '../../../shared/usage/catalogue';
import { check, checkUserProperties } from '../../../shared/usage/check';

const events = Object.entries(EVENTS) as [UsageEventName, EventSpec][];

const [PAGE, TITLE] = [...PAGES][0];
const [ITEM, ITEM_KIND] = [...ITEM_IDS][0];

/** An event with every value it may carry, each one that goes with the
 *  others. */
function good(name: UsageEventName): Record<string, string> {
  if (name === 'page_view') return { page_location: PAGE, page_title: TITLE };
  if (name === 'launcher_item_run') {
    return { item_kind: ITEM_KIND, item_id: ITEM };
  }
  if (name === 'setting_changed') {
    return { setting: 'launcher_show_on', value: 'cursor' };
  }
  return Object.fromEntries(
    Object.entries(EVENTS[name].params as EventSpec['params']).map(
      ([key, { values }]) => [key, values[0]],
    ),
  );
}

/** What a careless or a hostile caller might put where a name belongs. */
const HOSTILE: readonly unknown[] = [
  '/Users/someone/Documents/Tax Return 2026.pdf',
  '~/Desktop/passport scan.png',
  '../../etc/passwd',
  'file:///Users/someone/Movies/holiday.mov',
  'https://example.com/watch?v=abc123&token=secret',
  'app://offlane/tools/compress-video?file=/Users/someone/a.mov',
  'app://offlane/history/4f2c',
  'someone@example.com',
  'Tax Return 2026.pdf',
  'what I typed into the search',
  "Error: ENOENT: no such file or directory, open '/Users/someone/a.mov'",
  'compress-video ',
  ' compress-video',
  'Compress-Video',
  'compress-video\n/Users/someone',
  'tool:compress-video/../../secret',
  'app:com.example.SomeApp',
  'quicklink:8d0f',
  'x'.repeat(101),
  'x'.repeat(5000),
  '',
  '__proto__',
  'constructor',
  'toString',
  0,
  42,
  Number.NaN,
  null,
  ['compress-video'],
  { toString: () => 'compress-video' },
  { value: 'done' },
];

/** Every string anywhere in what the check let through. */
const strings = (event: ReturnType<typeof check>) =>
  event ? [event.name, ...Object.entries(event.params).flat()] : [];

describe('checking a usage event', () => {
  test('every event passes with good values, and comes out as it went in', () => {
    for (const [name] of events) {
      const params = good(name);
      assert.deepEqual(check({ name, params }), { name, params }, name);
    }
  });

  test('every listed value of every event passes', () => {
    for (const [name, spec] of events) {
      if (name === 'page_view' || name === 'setting_changed') continue;
      for (const [key, { values }] of Object.entries(spec.params)) {
        if (key === 'item_id') continue;
        for (const value of values) {
          const params: Record<string, string> = {
            ...good(name),
            [key]: value,
          };
          if (name === 'launcher_item_run') delete params.item_id;
          assert.deepEqual(check({ name, params })?.params, params);
        }
      }
    }
  });

  test('an event with no values needs none, and takes none', () => {
    assert.deepEqual(check({ name: 'usage_on' }), {
      name: 'usage_on',
      params: {},
    });
    assert.deepEqual(check({ name: 'usage_on', params: {} })?.params, {});
    assert.equal(check({ name: 'usage_on', params: { note: 'hi' } }), null);
  });

  test('what comes out is made here, not handed back', () => {
    const params = good('tool_run');
    const event = { name: 'tool_run', params };
    const checked = check(event);
    assert.notEqual(checked, event);
    assert.notEqual(checked?.params, params);
  });

  test('an unknown name is dropped', () => {
    for (const name of [
      'tool_ran',
      'TOOL_RUN',
      'tool_run ',
      'session_start',
      'first_visit',
      'toString',
      'constructor',
      '__proto__',
      '',
      7,
      null,
      undefined,
      ['tool_run'],
    ]) {
      assert.equal(check({ name, params: {} }), null, String(name));
    }
  });

  test('what isn’t an event is dropped', () => {
    for (const raw of [
      undefined,
      null,
      'tool_run',
      7,
      [],
      [{ name: 'usage_on' }],
      new Date(0),
      new Map([['name', 'usage_on']]),
      { params: {} },
      { name: 'usage_on', params: [] },
      { name: 'usage_on', params: 'none' },
      { name: 'usage_on', params: null },
      { name: 'usage_on', params: new Map() },
      { name: 'usage_on', note: '/Users/someone/a.mov' },
      { name: 'usage_on', user_id: 'someone@example.com' },
    ]) {
      assert.equal(check(raw), null);
    }
  });

  test('an unknown value drops the event, whatever it holds', () => {
    for (const [name] of events) {
      for (const key of [
        'path',
        'query',
        'file_name',
        'error',
        'message',
        'url',
        'toString',
        '__proto__',
        // What the core adds itself: a caller can't say them.
        'session_id',
        'engagement_time_msec',
        'face',
        'user_id',
      ]) {
        for (const value of ['done', '/Users/someone/a.mov', 1, true]) {
          const params = { ...good(name) };
          Object.defineProperty(params, key, { value, enumerable: true });
          assert.equal(check({ name, params }), null, `${name}.${key}`);
        }
      }
    }
  });

  test('a value another event has is not this event’s', () => {
    assert.equal(
      check({
        name: 'launcher_shown',
        params: { via: 'hotkey', tool_id: 'compress-video' },
      }),
      null,
    );
    assert.equal(
      check({ name: 'window_shown', params: { via: 'hotkey' } }),
      null,
    );
  });

  test('a missing value drops the event, but for a row’s id', () => {
    for (const [name, spec] of events) {
      for (const [key, { optional }] of Object.entries(spec.params)) {
        const params: Record<string, string | undefined> = { ...good(name) };
        delete params[key];
        const checked = check({ name, params });
        if (optional) assert.deepEqual(checked?.params, params);
        else assert.equal(checked, null, `${name}.${key}`);

        params[key] = undefined;
        if (!optional) assert.equal(check({ name, params }), null);
      }
    }
  });

  test('a value of the wrong type is dropped, never turned into a word', () => {
    for (const [name, spec] of events) {
      if (name === 'setting_changed') continue;
      for (const [key, { values }] of Object.entries(spec.params)) {
        for (const wrong of [
          1,
          0,
          true,
          false,
          null,
          [values[0]],
          { toString: () => values[0] },
          new String(values[0]),
        ]) {
          const params: Record<string, unknown> = {
            ...good(name),
            [key]: wrong,
          };
          assert.equal(check({ name, params }), null, `${name}.${key}`);
        }
      }
    }
  });

  test('nothing hostile gets through any value of any event', () => {
    let tried = 0;
    for (const [name, spec] of events) {
      for (const key of Object.keys(spec.params)) {
        for (const hostile of HOSTILE) {
          const checked = check({
            name,
            params: { ...good(name), [key]: hostile },
          });
          tried += 1;
          // A setting's value is the one that may become `changed` and
          // leave the event standing; everything else drops it whole.
          if (name === 'setting_changed' && key === 'value') {
            assert.equal(checked?.params.value, CHANGED);
          } else {
            assert.equal(checked, null, `${name}.${key}: ${String(hostile)}`);
          }
          for (const text of strings(checked)) {
            assert.notEqual(text, hostile);
            assert.doesNotMatch(text, /someone|\/Users|~|@|\?|\s/);
            assert.ok(text.length <= 100);
          }
        }
      }
    }
    assert.ok(tried > 500);
  });

  test('everything let through is on the catalogue’s lists', () => {
    const inputs: unknown[] = [...HOSTILE, true, false, 'true', 'cursor'];
    for (const [name, spec] of events) {
      for (const key of Object.keys(spec.params)) {
        for (const value of inputs) {
          const checked = check({
            name,
            params: { ...good(name), [key]: value },
          });
          if (!checked) continue;
          for (const [k, v] of Object.entries(checked.params)) {
            assert.ok(spec.params[k].values.includes(v), `${name}.${k}`);
          }
        }
      }
    }
  });
});

describe('a screen shown', () => {
  test('its name goes with its address', () => {
    for (const [page_location, page_title] of PAGES) {
      assert.ok(
        check({ name: 'page_view', params: { page_location, page_title } }),
      );
    }
    const pages = [...PAGES];
    const other = pages.find(([, title]) => title !== TITLE);
    assert.ok(other);
    assert.equal(
      check({
        name: 'page_view',
        params: { page_location: PAGE, page_title: other[1] },
      }),
      null,
    );
  });

  test('an address with anything more on it is dropped', () => {
    for (const page_location of [
      `${PAGE}?file=a.mov`,
      `${PAGE}#/Users/someone`,
      `${PAGE}/4f2c`,
      'app://offlane/tools/a-tool-there-is-not',
      'app://offlane/history/8812',
      'https://offlane.app/',
      '/history',
    ]) {
      assert.equal(
        check({
          name: 'page_view',
          params: { page_location, page_title: TITLE },
        }),
        null,
        page_location,
      );
    }
  });
});

describe('a row run from the launcher', () => {
  test('every id that may be sent passes with its own kind, and no other', () => {
    for (const [item_id, kind] of ITEM_IDS) {
      for (const item_kind of ITEM_KINDS) {
        const checked = check({
          name: 'launcher_item_run',
          params: { item_kind, item_id },
        });
        if (item_kind === kind) assert.ok(checked, item_id);
        else assert.equal(checked, null, `${item_kind} ${item_id}`);
      }
    }
  });

  test('a kind that is the person’s own never carries an id', () => {
    for (const item_kind of ITEM_KINDS) {
      assert.deepEqual(
        check({ name: 'launcher_item_run', params: { item_kind } })?.params,
        { item_kind },
      );
    }
    for (const [item_kind, item_id] of [
      ['app', 'app:com.example.SomeApp'],
      ['file', 'file:/Users/someone/Documents/a.pdf'],
      ['quicklink', 'quicklink:8d0f'],
      ['script', 'script:tidy-desktop.sh'],
      ['clip', 'clip:42'],
      ['other', 'snippet:3'],
      ['app', ITEM],
      ['other', ITEM],
    ]) {
      assert.equal(
        check({ name: 'launcher_item_run', params: { item_kind, item_id } }),
        null,
        item_id,
      );
    }
  });
});

describe('a setting changed', () => {
  const change = (setting: string, value: unknown) =>
    check({ name: 'setting_changed', params: { setting, value } });

  test('a choice on the setting’s list is sent as it is', () => {
    for (const [setting, values] of Object.entries(TRACKED_SETTINGS)) {
      for (const value of values) {
        assert.deepEqual(change(setting, value)?.params, { setting, value });
      }
    }
  });

  test('on and off are sent as words', () => {
    assert.equal(change('embed_metadata', true)?.params.value, 'true');
    assert.equal(change('embed_metadata', false)?.params.value, 'false');
    assert.equal(change('embed_metadata', 'true')?.params.value, 'true');
  });

  test('anything else is sent as changed, and never as it was', () => {
    assert.equal(change('max_concurrent', 4)?.params.value, CHANGED);
    assert.equal(change('launcher_hotkey', '⌥Space')?.params.value, CHANGED);
    assert.equal(change('launcher_hotkey', CHANGED)?.params.value, CHANGED);
    // Another setting's choice isn't this one's.
    assert.equal(change('launcher_show_on', 'true')?.params.value, CHANGED);
    assert.equal(change('embed_metadata', 'cursor')?.params.value, CHANGED);
    assert.equal(change('launcher_confirm_seconds', 5)?.params.value, CHANGED);
    assert.equal(change('launcher_confirm_seconds', '5')?.params.value, '5');
    for (const setting of Object.keys(TRACKED_SETTINGS) as TrackedSetting[]) {
      for (const value of [
        null,
        {},
        [],
        '/Users/someone',
        'socks5://10.0.0.1',
      ]) {
        assert.equal(change(setting, value)?.params.value, CHANGED);
      }
    }
  });

  test('a setting off the list sends nothing, whatever its value', () => {
    for (const setting of [
      'downloadDir',
      'download_dir',
      'proxy',
      'rate_limit',
      'cookies_browser',
      'launcher_scripts_folder',
      'launcher_excluded_apps',
      'toString',
      '',
    ]) {
      for (const value of [true, 'changed', '/Users/someone/Downloads']) {
        assert.equal(change(setting, value), null, setting);
      }
    }
  });

  test('a change with no value sends nothing', () => {
    assert.equal(
      check({ name: 'setting_changed', params: { setting: 'embed_metadata' } }),
      null,
    );
  });
});

describe('what is said of the install', () => {
  const all = {
    app_version: '1.7.0',
    core_version: '1.7.0-beta.2',
    launcher_kind: 'native',
    macos: '26',
    arch: 'arm64',
    locale: 'en-GB',
  };

  test('good values are kept as they are', () => {
    assert.deepEqual(checkUserProperties(all), all);
    assert.deepEqual(checkUserProperties({ locale: 'zh-Hant-TW' }), {
      locale: 'zh-Hant-TW',
    });
  });

  test('an unknown one is left out', () => {
    assert.deepEqual(
      checkUserProperties({
        ...all,
        user_id: 'someone@example.com',
        hostname: 'Someones-MacBook-Pro',
        user_name: 'someone',
        home: '/Users/someone',
      }),
      all,
    );
  });

  test('a bad value leaves that one out, and keeps the rest', () => {
    const bad: Record<keyof typeof all, unknown[]> = {
      app_version: ['1.7', 'v1.7.0', '1.7.0 (/Users/someone)', 1.7, null],
      core_version: ['1.7.0-' + 'x'.repeat(40), '1.7.0\n', '', {}],
      launcher_kind: ['other', 'Classic', true],
      macos: ['26.1', 'macOS 26', '25F71', 26, 'Someones-MacBook-Pro'],
      arch: ['arm', 'ia32', 'x64 ', ['x64']],
      locale: [
        'en_GB',
        'english',
        'en-GB@currency=GBP',
        'my-secret',
        'en-gb',
        'en-GB-oxendict',
        'x'.repeat(37),
        5,
      ],
    };
    for (const [key, values] of Object.entries(bad)) {
      for (const value of [...values, ...HOSTILE]) {
        const { [key as keyof typeof all]: _gone, ...rest } = all;
        assert.deepEqual(
          checkUserProperties({ ...all, [key]: value }),
          rest,
          `${key}: ${String(value)}`,
        );
      }
    }
  });

  test('every value kept is at most 36 characters', () => {
    const longest = {
      app_version: '9999.9999.9999-abcdefghijklmnop',
      core_version: '9999.9999.9999-abcdefghijklmnop',
      locale: 'abc-Abcd-419',
      macos: '999',
    };
    const kept = checkUserProperties(longest);
    assert.deepEqual(kept, longest);
    for (const value of Object.values(kept)) assert.ok(value.length <= 36);
  });

  test('what isn’t a set of properties gives none', () => {
    for (const raw of [undefined, null, 'en-GB', 7, [all], new Map()]) {
      assert.deepEqual(checkUserProperties(raw), {});
    }
  });
});
