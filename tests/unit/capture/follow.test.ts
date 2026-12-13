// SPDX-License-Identifier: GPL-3.0-or-later
// Making a recording easier to follow: zooms from clicks close together, at
// an edge and none; the steadier pointer; when rings and shortcuts show;
// what FFmpeg is given; the events found beside a recording and nowhere
// else; and the tool, which never changes the recording and never runs on a
// video with nothing noted.
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  concatList,
  type FollowChoices,
  FOLLOW_WORDS,
  followGraph,
  MAX_ZOOMS,
  moveCommands,
  nothingToShow,
  RING_FRAMES,
  RING_STEP,
  ringsShown,
  SHORTCUT_SECONDS,
  shortcutsShown,
  steadyPath,
  ZOOM_MOST,
  type Zoom,
  zoomExpressions,
  zoomsOf,
  zoomWeight,
} from '../../../shared/capture/follow';
import type { RecordingEvents } from '../../../shared/capture/notes';
import { eventsBeside, followWork } from '../../../src/capture/follow';
import type { Letters } from '../../../shared/images/markup';
import handler from '../../../tools/video/easier-to-follow/handler';
import { options } from '../../../tools/video/easier-to-follow/options';

const ID = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'follow-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const events = (over: Partial<RecordingEvents> = {}): RecordingEvents => ({
  v: 1,
  width: 1600,
  height: 900,
  scale: 2,
  seconds: 60,
  keys: 'on',
  pointer: [],
  clicks: [],
  shortcuts: [],
  ...over,
});

const all: FollowChoices = {
  clicks: true,
  shortcuts: true,
  pointer: true,
  zoom: true,
  zoomsOff: [],
};

describe('zooms', () => {
  test('none without clicks', () => {
    assert.deepEqual(zoomsOf(events()), []);
  });

  test('clicks close in time and place share one, centred on them', () => {
    const zooms = zoomsOf(
      events({
        clicks: [
          [10, 700, 400, 0],
          [11, 900, 500, 0],
          [12, 800, 450, 0],
        ],
      }),
    );
    assert.equal(zooms.length, 1);
    const [zoom] = zooms;
    assert.equal(zoom.number, 1);
    assert.ok(zoom.from < 10 && zoom.to > 12);
    assert.equal(zoom.width, 1600 / ZOOM_MOST);
    assert.equal(zoom.height, 900 / ZOOM_MOST);
    assert.equal(zoom.x + zoom.width / 2, 800);
    assert.equal(zoom.y + zoom.height / 2, 450);
  });

  test('clicks too far apart to fit are split, and far apart in time too', () => {
    const zooms = zoomsOf(
      events({
        clicks: [
          [10, 50, 50, 0],
          [11, 1550, 850, 0],
          [30, 1550, 850, 0],
        ],
      }),
    );
    assert.equal(zooms.length, 3);
    assert.deepEqual(
      zooms.map(({ number }) => number),
      [1, 2, 3],
    );
    // Never overlapping.
    for (const [index, zoom] of zooms.entries()) {
      assert.ok(zoom.from < zoom.to);
      if (index > 0) assert.ok(zoom.from >= zooms[index - 1].to);
    }
  });

  test('a click at an edge zooms to that edge, never past it', () => {
    const [corner] = zoomsOf(events({ clicks: [[5, 1600, 900, 0]] }));
    assert.equal(corner.x + corner.width, 1600);
    assert.equal(corner.y + corner.height, 900);
    const [start] = zoomsOf(events({ clicks: [[0, 0, 0, 0]] }));
    assert.equal(start.x, 0);
    assert.equal(start.y, 0);
    assert.equal(start.from, 0);
    const [end] = zoomsOf(events({ clicks: [[59.9, 10, 10, 0]] }));
    assert.equal(end.to, 60);
  });

  test('clicks off the picture have none', () => {
    assert.deepEqual(
      zoomsOf(
        events({
          clicks: [
            [5, -20, 10, 0],
            [6, 1700, 10, 0],
          ],
        }),
      ),
      [],
    );
  });

  test('two clicks close in time but not in place: the first ends as the next begins', () => {
    const zooms = zoomsOf(
      events({
        clicks: [
          [10, 50, 50, 0],
          [11.5, 1550, 850, 0],
        ],
      }),
    );
    assert.equal(zooms.length, 2);
    assert.ok(zooms[0].to <= zooms[1].from);
  });

  test('at most so many', () => {
    const clicks = Array.from(
      { length: MAX_ZOOMS + 50 },
      (_, n) => [n * 10, 100, 100, 0] as [number, number, number, number],
    );
    const zooms = zoomsOf(events({ seconds: 4 * 3600, clicks }));
    assert.equal(zooms.length, MAX_ZOOMS);
  });

  test('eased in and out over its ramps', () => {
    const zoom = { from: 10, to: 20 };
    assert.equal(zoomWeight(zoom, 9), 0);
    assert.equal(zoomWeight(zoom, 10), 0);
    assert.equal(zoomWeight(zoom, 15), 1);
    assert.ok(zoomWeight(zoom, 10.25) > 0 && zoomWeight(zoom, 10.25) < 1);
    assert.equal(zoomWeight(zoom, 20), 0);
  });
});

describe('the steadier pointer', () => {
  test('a shaking hand is smoothed, and a straight line kept as few points', () => {
    const pointer: [number, number, number][] = [];
    for (let n = 0; n <= 90; n++) {
      const t = n / 30;
      pointer.push([t, 100 + 300 * t + (n % 2 ? 2 : -2), 200]);
    }
    const path = steadyPath(pointer, 2);
    assert.ok(path.length < 15, String(path.length));
    // Still where it went, in the end.
    const last = path.at(-1)!;
    assert.ok(Math.abs(last[1] - pointer.at(-1)![1]) < 3);
    // Never shaking: x only grows.
    for (let n = 1; n < path.length; n++) {
      assert.ok(path[n][0] > path[n - 1][0]);
      assert.ok(path[n][1] >= path[n - 1][1] - 0.5);
    }
  });

  /** Where a path is at `t`, in straight lines between its points. */
  const placeAt = (path: [number, number, number][], t: number) => {
    const next = path.findIndex((point) => point[0] >= t);
    if (next < 0) return path.at(-1)!.slice(1);
    if (next === 0) return path[0].slice(1);
    const [a, b] = [path[next - 1], path[next]];
    const share = (t - a[0]) / (b[0] - a[0]);
    return [a[1] + (b[1] - a[1]) * share, a[2] + (b[2] - a[2]) * share];
  };

  test('stays by the real pointer: while it moves, at rest and at a click', () => {
    // Across in half a second, still for two, then back.
    const across = Array.from(
      { length: 16 },
      (_, n): [number, number, number] => [1 + n / 30, n * 60, 100],
    );
    const back = Array.from(
      { length: 16 },
      (_, n): [number, number, number] => [4 + n / 30, 900 - n * 60, 100],
    );
    const path = steadyPath([...across, ...back], 2, [[4.25, 450, 100, 0]]);
    for (const [t, x] of [...across, ...back]) {
      const off = Math.abs(placeAt(path, t)[0] - x);
      assert.ok(off <= 10, `${off} away at ${t}`);
    }
    for (const t of [1.8, 2.5, 3.5]) {
      assert.ok(Math.abs(placeAt(path, t)[0] - 900) <= 2, String(t));
    }
    assert.deepEqual(placeAt(path, 4.25), [450, 100]);
  });

  test('none without a pointer noted', () => {
    assert.deepEqual(steadyPath([]), []);
  });
});

describe('rings and shortcuts in time', () => {
  const total = (shown: { seconds: number }[]) =>
    Math.round(shown.reduce((sum, { seconds }) => sum + seconds, 0) * 1000) /
    1000;

  test('a ring’s frames from each click, then nothing, to the end', () => {
    const shown = ringsShown([[1], [1.1], [5]], 10);
    assert.equal(total(shown), 10);
    assert.deepEqual(shown[0], { picture: null, seconds: 1 });
    // The second click starts the ring again.
    assert.deepEqual(
      shown.slice(1, 4).map(({ picture }) => picture),
      [0, 1, 0],
    );
    assert.equal(shown.at(-1)?.picture, null);
    const frames = shown.filter(({ picture }) => picture !== null);
    assert.ok(frames.length <= 2 + 2 * RING_FRAMES);
    assert.ok(frames.every(({ seconds }) => seconds <= RING_STEP + 1e-9));
  });

  test('each shortcut until the next, or for a while', () => {
    const shown = shortcutsShown(
      [
        [2, ['command'], 'S'],
        [2.5, ['command', 'shift'], '4'],
        [8, ['command'], 'S'],
      ],
      20,
    );
    assert.deepEqual(shown, [
      { picture: null, seconds: 2 },
      { picture: 0, seconds: 0.5 },
      { picture: 1, seconds: SHORTCUT_SECONDS },
      { picture: null, seconds: 8 - 2.5 - SHORTCUT_SECONDS },
      { picture: 0, seconds: SHORTCUT_SECONDS },
      { picture: null, seconds: 20 - 8 - SHORTCUT_SECONDS },
    ]);
  });

  test('FFmpeg’s list names the last twice', () => {
    const list = concatList(
      [
        { picture: null, seconds: 1 },
        { picture: 2, seconds: 0.5 },
      ],
      (picture) => (picture === null ? 'none.png' : `p${picture}.png`),
    );
    assert.equal(
      list,
      'ffconcat version 1.0\nfile none.png\nduration 1.000\nfile p2.png\nduration 0.500\nfile p2.png\n',
    );
  });
});

describe('what FFmpeg is given', () => {
  /** What FFmpeg would work out: where a drawing is at `t`, by the command
   *  given at `given`. */
  const placeBy = (text: string, name: string, given: number, t: number) => {
    const lines = text
      .split('\n')
      .filter((line) => line.includes(`@${name} `))
      .map((line) =>
        /^(\S+) overlay@\w+ x '([^' ]+)', overlay@\w+ y '([^' ]+)';$/.exec(
          line,
        ),
      );
    assert.ok(lines.every(Boolean), 'each command reads as sendcmd reads it');
    const said = lines.filter((line) => Number(line![1]) <= given).at(-1)!;
    const work = (expression: string) =>
      new Function('t', 'gte', 'lt', `return ${expression}`)(
        t,
        (a: number, b: number) => Number(a >= b),
        (a: number, b: number) => Number(a < b),
      ) as number;
    return [work(said[2]), work(said[3])].map((value) => Math.round(value));
  };

  test('the pointer and rings are in place, even by a command come early', () => {
    const text = moveCommands({
      path: [
        [1, 10, 20],
        [2, 30, 20],
        [6.5, 30, 20],
        [7, 530, 1020],
      ],
      tip: [3, 3],
      clicks: [
        [1.5, 100, 200, 0],
        [6.9, 300, 400, 0],
      ],
      ring: 50,
    });
    // How much later than the command the frame is.
    for (const early of [0, 0.4, 0.9]) {
      const pointer = (t: number) => placeBy(text, 'pointer', t + early, t);
      assert.deepEqual(pointer(1.5), [17, 17]);
      assert.deepEqual(pointer(2.5), [27, 17]);
      assert.deepEqual(pointer(6.4), [27, 17]);
      assert.deepEqual(pointer(6.75), [277, 517]);
      assert.deepEqual(pointer(9), [527, 1017]);
      const ring = (t: number) => placeBy(text, 'ring', t + early, t);
      assert.ok(ring(1.4)[0] < -1000);
      assert.deepEqual(ring(1.6), [50, 150]);
      assert.deepEqual(ring(6.8), [50, 150]);
      assert.deepEqual(ring(7), [250, 350]);
    }
  });

  test('no zooms, no zoompan; a zoom turned off is left out of it', () => {
    assert.equal(zoomExpressions([], 1600), null);
    const zoom: Zoom = {
      number: 1,
      from: 1,
      to: 4,
      x: 400,
      y: 225,
      width: 800,
      height: 450,
    };
    const made = zoomExpressions([zoom], 1600);
    assert.ok(made);
    assert.match(made.z, /^1600\/\(1600-\(if\(between\(\(on\/30\),1,4\)/);
    assert.match(made.x, /\*400,0\)$/);
    const graph = followGraph({
      width: 1600,
      height: 900,
      commands: null,
      rings: null,
      pointer: null,
      shortcuts: null,
      margin: 56,
      zooms: null,
    });
    assert.equal(
      graph,
      '[0:v]setpts=PTS-STARTPTS,fps=30[v0];[v0]format=yuv420p[follow]',
    );
  });

  test('rings and the pointer before the zoom, shortcuts after it', () => {
    const graph = followGraph({
      width: 1600,
      height: 900,
      commands: '/tmp/m.txt',
      rings: 1,
      pointer: 2,
      shortcuts: 3,
      margin: 56,
      zooms: { z: '1', x: '0', y: '0' },
    });
    const at = (part: string) => graph.indexOf(part);
    assert.ok(at('sendcmd=f=/tmp/m.txt') > 0);
    assert.ok(at('overlay@ring') < at('overlay@pointer'));
    assert.ok(at('overlay@pointer') < at('zoompan'));
    assert.ok(at('zoompan') < at('overlay@keys'));
    assert.match(graph, /s=1600x900/);
    assert.match(graph, /\[follow\]$/);
  });

  test('nothing to show: nothing chosen, or nothing noted for what is', () => {
    const noted = events({ clicks: [[1, 10, 10, 0]] });
    const zooms = zoomsOf(noted);
    assert.equal(nothingToShow(noted, all, zooms), false);
    const none = {
      ...all,
      clicks: false,
      shortcuts: false,
      pointer: false,
      zoom: false,
    };
    assert.equal(nothingToShow(noted, none, zooms), true);
    assert.equal(
      nothingToShow(noted, { ...none, shortcuts: true, pointer: true }, zooms),
      true,
    );
    assert.equal(
      nothingToShow(noted, { ...none, zoom: true, zoomsOff: [1] }, zooms),
      true,
    );
  });

  test('words for the person hold no path, and use British spelling', () => {
    const words = JSON.stringify(FOLLOW_WORDS);
    assert.ok(!/\//.test(words));
    assert.ok(!/\b(color|center|canceled)\b/i.test(words));
  });
});

/** Letters for tests: every letter a box, half a size across. */
const letters: Letters = {
  ascent: 0.8,
  descent: 0.2,
  capHeight: 0.7,
  advance: () => 0.5,
  outline: (letter) => (letter === '?' ? null : 'M0,0H0.4V-0.7H0Z'),
};

/** A capture folder with a recording, its link and its events. */
function folderWith(kept: RecordingEvents | null) {
  const dir = path.join(root, `f${dirs++}`);
  mkdirSync(path.join(dir, 'named', ID), { recursive: true });
  const own = path.join(dir, `${ID}.mov`);
  writeFileSync(own, 'recorded');
  const named = path.join(
    dir,
    'named',
    ID,
    'Recording 2026-12-13 at 14.05.32.mov',
  );
  linkSync(own, named);
  if (kept)
    writeFileSync(path.join(dir, `${ID}.events.json`), JSON.stringify(kept));
  return { dir, own, named };
}

describe('the events beside a recording', () => {
  test('found from its own file, or the link it leaves the folder by', async () => {
    const kept = events({ clicks: [[1, 10, 10, 0]] });
    const { own, named } = folderWith(kept);
    assert.deepEqual(await eventsBeside(own), kept);
    assert.deepEqual(await eventsBeside(named), kept);
  });

  test('none for any other video, or events that are a link out of the folder', async () => {
    const { dir, own } = folderWith(null);
    assert.equal(await eventsBeside(own), null);
    const other = path.join(root, 'holiday.mov');
    writeFileSync(other, 'x');
    assert.equal(await eventsBeside(other), null);
    const elsewhere = path.join(root, `elsewhere-${dirs}.json`);
    writeFileSync(elsewhere, JSON.stringify(events()));
    symlinkSync(elsewhere, path.join(dir, `${ID}.events.json`));
    assert.equal(await eventsBeside(own), null);
  });
});

describe('the drawing', () => {
  test('pictures and lists for what is chosen, and only that', async () => {
    const noted = events({
      pointer: [
        [0, 10, 10],
        [1, 100, 10],
      ],
      clicks: [[1, 100, 10, 0]],
      shortcuts: [[2, ['command'], 'S']],
    });
    const folder = mkdtempSync(path.join(root, 'work-'));
    const work = await followWork(
      folder,
      noted,
      all,
      zoomsOf(noted),
      async () => letters,
    );
    assert.deepEqual(work.inputs.filter((one) => one === '-i').length, 3);
    const files = readdirSync(folder).sort();
    for (const name of [
      'ring0.png',
      `ring${RING_FRAMES - 1}.png`,
      'ring-none.png',
      'pointer.png',
      'key0.png',
      'key-none.png',
      'rings.txt',
      'keys.txt',
      'moves.txt',
    ]) {
      assert.ok(files.includes(name), name);
    }
    assert.match(work.graph, /zoompan/);
    assert.match(
      readFileSync(path.join(folder, 'keys.txt'), 'utf8'),
      /key0\.png/,
    );

    const only = mkdtempSync(path.join(root, 'work-'));
    const clicksOnly = await followWork(
      only,
      noted,
      { ...all, shortcuts: false, pointer: false, zoomsOff: [1] },
      zoomsOf(noted),
      async () => {
        throw new Error('Letters aren’t needed.');
      },
    );
    assert.doesNotMatch(
      clicksOnly.graph,
      /zoompan|overlay@pointer|overlay@keys/,
    );
    assert.ok(!existsSync(path.join(only, 'pointer.png')));
  });
});

describe('the tool', () => {
  // Asked only which encoders it has; the rest is run through the context.
  const ffmpeg = path.join(root, 'ffmpeg');
  writeFileSync(
    ffmpeg,
    '#!/bin/sh\necho " V....D libx264 H.264"\necho " A....D aac AAC"\n',
    { mode: 0o755 },
  );

  /** Runs the tool with FFmpeg and ffprobe stood in for. */
  async function run(input: string, values = {}) {
    const ran: string[][] = [];
    const notes: string[] = [];
    const outputs: string[] = [];
    const context = {
      input,
      inputs: [input],
      values: {
        clicks: true,
        shortcuts: true,
        pointer: false,
        zoom: true,
        zoomsOff: '',
        ...values,
      },
      signal: new AbortController().signal,
      progress: () => {},
      note: (text: string) => notes.push(text),
      outputPath: (suffix: string, ext: string) => {
        const out = path.join(root, `out${outputs.length}${suffix}.${ext}`);
        outputs.push(out);
        return out;
      },
      ffmpeg: () => ({ ffmpeg, ffprobe: '/fake/ffprobe' }),
      run: async (
        program: string,
        args: string[],
        opts: { onStdout?: (line: string) => void },
      ) => {
        ran.push([program, ...args]);
        if (program.endsWith('ffprobe')) {
          opts.onStdout?.(
            JSON.stringify({
              format: { duration: '60', bit_rate: '8000000' },
              streams: [
                {
                  codec_type: 'video',
                  codec_name: 'h264',
                  width: 1600,
                  height: 900,
                },
              ],
            }),
          );
        }
        return { code: 0, killed: false, stderrTail: [] };
      },
    } as unknown as Parameters<typeof handler.run>[0];
    await handler.run(context);
    return { ran, notes, outputs };
  }

  test('never runs on a video with nothing noted', async () => {
    const { own } = folderWith(null);
    await assert.rejects(run(own), { message: FOLLOW_WORDS.notNoted });
  });

  test('says when there is nothing to show', async () => {
    const { named } = folderWith(events({ shortcuts: [] }));
    await assert.rejects(run(named, { clicks: false }), {
      message: FOLLOW_WORDS.nothing,
    });
  });

  test('makes a new file and never touches the recording; says where shortcuts weren’t noted', async () => {
    const { named, own } = folderWith(
      events({ keys: 'refused', clicks: [[3, 800, 450, 0]] }),
    );
    const { ran, notes, outputs } = await run(named);
    const args = ran.filter(([program]) => program === ffmpeg).at(-1);
    assert.ok(args);
    assert.ok(args.includes(`file:${named}`));
    assert.equal(args.at(-1), outputs[0]);
    assert.match(outputs[0], /-follow\.mp4$/);
    assert.ok(args.includes('[follow]'));
    assert.deepEqual(notes, [FOLLOW_WORDS.keysRefused]);
    assert.equal(readFileSync(own, 'utf8'), 'recorded');
  });

  test('its options are all it takes', () => {
    assert.deepEqual(Object.keys(options).sort(), [
      'clicks',
      'pointer',
      'shortcuts',
      'zoom',
      'zoomsOff',
    ]);
  });
});
