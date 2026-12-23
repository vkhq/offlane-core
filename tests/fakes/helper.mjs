#!/usr/bin/env node
// A stand-in for the Mac helper (offlane-helper), for tests on any machine:
// it speaks the same protocol (shared/helper/protocol.ts) and answers
// from canned data, so main's side can be tested where macOS's frameworks
// aren't. It is started as the helper is, with the command as its last
// argument and the request as one JSON line on stdin.
//
// FAKE_HELPER picks what happens:
//   ok (the default) answers each command as a Mac with everything would
//   error        answers with the error named by FAKE_HELPER_ERROR
//                (default "failed")
//   crash        writes to stderr and ends without answering
//   hang         never answers
//   stubborn     never answers and ignores SIGTERM
//   bad-json     writes a line that isn't JSON
//   long-line    writes one line longer than the protocol allows
//   flood        writes more than the protocol allows for one request
//   wrong-shape  answers with a result of the wrong shape
//   slow         as ok, with ten progress lines first, FAKE_HELPER_STEP_MS
//                apart (default 50)
//
// FAKE_HELPER_MODEL sets the language model's availability (default
// "available"); FAKE_HELPER_SUBJECTS, how many subjects lift-subject finds
// (default 1: a box in the middle of the picture, half its width and
// height); FAKE_HELPER_CAPABILITIES, a JSON object, replaces the
// capabilities outright. FAKE_HELPER_LINES, a JSON list of recognized
// lines, is what recognize-text finds on every picture ([] for none);
// FAKE_HELPER_CODES, a JSON list of codes, what read-codes finds (none by
// default); FAKE_HELPER_VOICES, a JSON list, the voices listed (by
// default, one English and one Hindi).
// FAKE_HELPER_FIRST_MARK names a file that doesn't exist yet: the first
// request makes it and waits FAKE_HELPER_FIRST_SLOW_MS (default 1000)
// before answering, as the first after macOS starts does; the rest don't.
// FAKE_HELPER_FIRST_FRACTION is the progress that first request tells
// before it waits (none known, by default), as recognize-text tells 0
// before it reads its first picture.
// FAKE_HELPER_NOT_READY, a JSON list of numbers, says which requests in
// FAKE_HELPER_LOG, counted from 1, recognize-text fails as macOS's does when
// its recognizer isn't ready: with its error on stderr, after telling the
// progress in FAKE_HELPER_NOT_READY_FRACTION (default 0).
// FAKE_HELPER_LOG names a file each request is
// added to, as "<command> <request JSON>", so tests can see what was sent.
// FAKE_HELPER_TRANSLATION_MISSING, a JSON list, names translation languages
// this Mac lists but hasn't added yet; FAKE_HELPER_DETECTED is the language
// translate finds when it isn't told one (default "en"). FAKE_HELPER_DECLINE
// is a text generate declines any prompt holding (as the model's safety
// rules do); FAKE_HELPER_PROMPT_MAX, the most characters of prompt it
// takes before answering that it is too long. FAKE_HELPER_MEDIA, a JSON
// object, is what probe-media finds in any file (default: 4 seconds of a
// 640 × 360 picture, with sound).
//
// FAKE_HELPER_AUDIO, a JSON object, is the sound devices audio-devices
// lists (default: the Mac's own speakers and microphone, and headphones);
// audio-set makes its changes to them and answers with them, failing those
// whose uids FAKE_HELPER_AUDIO_FAIL, a JSON list, names. watch-audio
// writes each state of FAKE_HELPER_AUDIO_STATES, a JSON list (default: the
// devices once), FAKE_HELPER_STEP_MS apart, then waits until its stdin
// closes; with FAKE_HELPER=crash it ends after them instead, and with
// bad-json it writes a line that isn't JSON.
//
// microphone-access answers FAKE_HELPER_MIC (default "allowed"); asked,
// one never asked is then allowed. capture-microphone writes its request
// to FAKE_HELPER_LOG as the others do, refuses as the helper does unless
// FAKE_HELPER_MIC is "allowed", says it started on the device asked for
// (or "BuiltInMic"), then writes each list of samples in
// FAKE_HELPER_CAPTURE, a JSON list of lists, FAKE_HELPER_STEP_MS apart.
// Once its stdin closes it writes FAKE_HELPER_CAPTURE_TAIL, a list of
// samples, if any, and ends well; with FAKE_HELPER=crash it ends badly
// after the samples instead, and with hang it ignores its stdin closing.
//
// record-screen writes its first part at the stem it was given and says it
// records; each pause and resume told on stdin is answered as done, a
// resume with a new part; once stdin closes it says it stopped and ends.
// With FAKE_HELPER=crash it stops by itself, as an unplugged display does.
// It notes in the file it was given, as the real one does: part n begins at
// 100·n on its clock and lasts two seconds; in each, a click half a second
// in, a key typed without a modifier (which must never get through) and,
// where keys were asked for, ⌘S a second in; and a click while paused.
//
// permission-probe answers from FAKE_HELPER_PERMISSIONS, a JSON object of
// each permission's state (default: none asked); asked, one never asked is
// then granted, after 1.5 seconds as a prompt would take. One given as
// "silent" is never asked, and asking it gets no answer in time.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const command = process.argv[process.argv.length - 1];
const mode = process.env.FAKE_HELPER ?? 'ok';
const step = Number(process.env.FAKE_HELPER_STEP_MS ?? 50);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
const fail = (code, message) => say({ type: 'error', code, message });

/** Everything, as a recent Mac with Apple Intelligence on has it. */
function capabilities() {
  if (process.env.FAKE_HELPER_CAPABILITIES) {
    return JSON.parse(process.env.FAKE_HELPER_CAPABILITIES);
  }
  return {
    macos: '27.0.1',
    text: { available: true, languages: ['en-US', 'fr-FR', 'de-DE'] },
    subject: { available: true },
    speech: {
      available: true,
      languages: ['en-US', 'en-GB', 'fr-FR', 'de-DE'],
      installed: ['en-US', 'en-GB'],
    },
    translation: { available: true, languages: ['en', 'fr', 'de'] },
    model: {
      availability: process.env.FAKE_HELPER_MODEL ?? 'available',
      contextSize: 4096,
    },
  };
}

/** The Mac's own speakers and microphone, and headphones on Bluetooth,
 *  with sound going to the headphones. */
function audio() {
  if (process.env.FAKE_HELPER_AUDIO) {
    return JSON.parse(process.env.FAKE_HELPER_AUDIO);
  }
  return {
    devices: [
      {
        uid: 'BuiltInSpeakerDevice',
        name: 'MacBook Pro Speakers',
        transport: 'built-in',
        headphones: false,
        input: null,
        output: { muted: false, volume: 0.5 },
      },
      {
        uid: 'BuiltInMicrophoneDevice',
        name: 'MacBook Pro Microphone',
        transport: 'built-in',
        headphones: false,
        input: { muted: null, volume: 0.8 },
        output: null,
      },
      {
        uid: 'headphones-1',
        name: 'Headphones',
        transport: 'bluetooth',
        headphones: true,
        input: { muted: false, volume: 1 },
        output: { muted: false, volume: 0.3 },
      },
    ],
    output: 'headphones-1',
    input: 'BuiltInMicrophoneDevice',
  };
}

/** The devices with `request`'s changes made, as audio-set answers. */
function audioSet(request) {
  const state = audio();
  const refuse = JSON.parse(process.env.FAKE_HELPER_AUDIO_FAIL ?? '[]');
  const failed = [];
  for (const change of request.changes) {
    const device = state.devices.find(({ uid }) => uid === change.uid);
    const side = device?.[change.side];
    if (!side || refuse.includes(change.uid)) {
      if (!failed.includes(change.uid)) failed.push(change.uid);
      continue;
    }
    if (change.muted !== undefined) side.muted = change.muted;
    if (change.volume !== undefined) side.volume = change.volume;
  }
  if (request.output !== undefined) {
    const device = state.devices.find(({ uid }) => uid === request.output);
    if (!device?.output || refuse.includes(request.output)) {
      failed.push(request.output);
    } else state.output = request.output;
  }
  return { state, failed };
}

/** watch-audio: the states, one by one, then nothing until stdin closes,
 *  as the helper waits for main to end it. */
async function watchAudio() {
  const states = process.env.FAKE_HELPER_AUDIO_STATES
    ? JSON.parse(process.env.FAKE_HELPER_AUDIO_STATES)
    : [audio()];
  if (mode === 'bad-json') process.stdout.write('this is not JSON\n');
  for (const state of states) {
    say({ type: 'devices', value: state });
    await sleep(step);
  }
  if (mode === 'crash') {
    process.exitCode = 6;
    process.exit();
  }
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}

/** One chunk of a PNG: its length, type, data and checksum. */
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, sum]);
}

/** A PNG of `width` × `height` RGBA pixels, `pixel(x, y)` giving each. */
function png(width, height, pixel) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const at = y * (width * 4 + 1);
    for (let x = 0; x < width; x++) rows.set(pixel(x, y), at + 1 + x * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A PNG's size from its header; one of 64 × 48 for anything else. */
function sizeOf(file) {
  const bytes = readFileSync(file);
  if (bytes.length >= 24 && bytes.toString('latin1', 12, 16) === 'IHDR') {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  return { width: 64, height: 48 };
}

/** The colour of the made-up subject. */
const SUBJECT = [200, 40, 40, 255];
const CLEAR = [0, 0, 0, 0];

/** The error the model's availability gives, if it can't be used. */
const MODEL_ERRORS = {
  'not-enabled': 'not-enabled',
  'not-eligible': 'not-eligible',
  'not-ready': 'model-not-ready',
  'unsupported-os': 'unsupported-os',
};

/** Whether this Mac can translate from `from` to `to`: both listed, and
 *  neither still to be added. */
function translationStatus(caps, from, to) {
  const known = caps.translation.languages;
  if (!known.includes(from) || !known.includes(to)) return 'unsupported';
  const missing = JSON.parse(
    process.env.FAKE_HELPER_TRANSLATION_MISSING ?? '[]',
  );
  return missing.includes(from) || missing.includes(to)
    ? 'downloadable'
    : 'installed';
}

/** Fails this request as a recognizer that isn't ready does, if it is one
 *  that should; whether it did. */
async function notReady() {
  const fails = JSON.parse(process.env.FAKE_HELPER_NOT_READY ?? '[]');
  if (fails.length === 0) return false;
  const log = readFileSync(process.env.FAKE_HELPER_LOG, 'utf8');
  if (!fails.includes(log.trim().split('\n').length)) return false;
  const fraction = Number(process.env.FAKE_HELPER_NOT_READY_FRACTION ?? 0);
  say({ type: 'progress', fraction });
  process.stderr.write(
    'recognize-text: e5rtError("e5rt_execution_stream_operation_create_precompiled_compute_operation_with_options call failed", 13)\n',
  );
  // The real one tries again itself between its error and its answer.
  await sleep(200);
  fail('failed', "macOS couldn't read the text in this picture. Try again.");
  return true;
}

async function answer(request) {
  const caps = capabilities();
  switch (command) {
    case 'capabilities':
      return say({ type: 'result', value: caps });

    case 'recognize-text': {
      if (await notReady()) return;
      const pages = [];
      for (const image of request.images) {
        if (!existsSync(image)) {
          return fail('unreadable', `Can't open ${path.basename(image)}.`);
        }
        pages.push({
          lines: process.env.FAKE_HELPER_LINES
            ? JSON.parse(process.env.FAKE_HELPER_LINES)
            : [
                {
                  text: 'Offlane',
                  box: [0.1, 0.1, 0.5, 0.1],
                  confidence: 0.98,
                },
                {
                  text: 'on this Mac',
                  box: [0.1, 0.25, 0.6, 0.1],
                  confidence: 0.9,
                },
              ],
          language: 'en-US',
        });
        say({
          type: 'progress',
          fraction: pages.length / request.images.length,
        });
      }
      return say({ type: 'result', value: { pages } });
    }

    case 'read-codes': {
      if (!existsSync(request.image)) {
        return fail('unreadable', "Can't open the picture.");
      }
      const codes = process.env.FAKE_HELPER_CODES
        ? JSON.parse(process.env.FAKE_HELPER_CODES)
        : [];
      return say({ type: 'result', value: { codes } });
    }

    case 'voices':
      return say({
        type: 'result',
        value: {
          voices: process.env.FAKE_HELPER_VOICES
            ? JSON.parse(process.env.FAKE_HELPER_VOICES)
            : [
                {
                  id: 'com.apple.voice.compact.en-GB.Daniel',
                  name: 'Daniel',
                  language: 'en-GB',
                  quality: 'default',
                },
                {
                  id: 'com.apple.voice.compact.hi-IN.Lekha',
                  name: 'Lekha',
                  language: 'hi-IN',
                  quality: 'default',
                },
              ],
        },
      });

    case 'make-qr': {
      // A one-pixel PNG: what it says isn't drawn here.
      const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      return say({ type: 'result', value: { png, size: 1000 } });
    }

    case 'lift-subject': {
      if (!existsSync(request.image)) {
        return fail('unreadable', "Can't open the picture.");
      }
      const subjects = Number(process.env.FAKE_HELPER_SUBJECTS ?? 1);
      const { width, height } = sizeOf(request.image);
      if (subjects === 0) {
        return say({ type: 'result', value: { width, height, subjects } });
      }
      // The subject: the middle half of the picture each way.
      const box = {
        left: Math.floor(width / 4),
        top: Math.floor(height / 4),
        width: Math.max(1, Math.floor(width / 2)),
        height: Math.max(1, Math.floor(height / 2)),
      };
      say({ type: 'progress', fraction: 0.5 });
      if (request.crop) {
        writeFileSync(
          request.out,
          png(box.width, box.height, () => SUBJECT),
        );
      } else {
        writeFileSync(
          request.out,
          png(width, height, (x, y) =>
            x >= box.left &&
            x < box.left + box.width &&
            y >= box.top &&
            y < box.top + box.height
              ? SUBJECT
              : CLEAR,
          ),
        );
      }
      return say({
        type: 'result',
        value: request.crop
          ? { width: box.width, height: box.height, subjects }
          : { width, height, subjects },
      });
    }

    case 'transcribe': {
      if (!existsSync(request.audio)) {
        return fail('unreadable', "Can't open the audio.");
      }
      if (!caps.speech.installed.includes(request.language)) {
        return fail('language-missing', `${request.language} isn't installed.`);
      }
      say({ type: 'progress', fraction: null });
      const lines = ['Hello.', 'This is a test.', 'Goodbye.'];
      for (const [i, text] of lines.entries()) {
        say({ type: 'segment', start: i * 2, end: i * 2 + 1.5, text });
        say({ type: 'progress', fraction: (i + 1) / lines.length });
      }
      return say({
        type: 'result',
        value: { language: request.language, seconds: 6 },
      });
    }

    case 'speech-language': {
      const { language, install } = request;
      if (caps.speech.installed.includes(language)) {
        return say({ type: 'result', value: { status: 'installed' } });
      }
      if (!caps.speech.languages.includes(language)) {
        return say({ type: 'result', value: { status: 'unsupported' } });
      }
      if (install) say({ type: 'progress', fraction: 0.5 });
      return say({
        type: 'result',
        value: { status: install ? 'installed' : 'downloadable' },
      });
    }

    case 'translate': {
      const from = request.from ?? process.env.FAKE_HELPER_DETECTED ?? 'en';
      const status = translationStatus(caps, from, request.to);
      if (status === 'downloadable') {
        return fail(
          'language-missing',
          `${from} or ${request.to} isn't added.`,
        );
      }
      if (status === 'unsupported') {
        return fail('language-unsupported', `${from} to ${request.to}.`);
      }
      return say({
        type: 'result',
        value: {
          from,
          texts: request.texts.map((text) => `[${request.to}] ${text}`),
        },
      });
    }

    case 'translation-language':
      return say({
        type: 'result',
        value: { status: translationStatus(caps, request.from, request.to) },
      });

    case 'generate': {
      const code = MODEL_ERRORS[caps.model.availability];
      if (code) return fail(code, 'The model can’t be used.');
      const decline = process.env.FAKE_HELPER_DECLINE;
      if (decline && request.prompt.includes(decline)) {
        return fail('refused-by-model', 'The model declined.');
      }
      const most = Number(process.env.FAKE_HELPER_PROMPT_MAX ?? Infinity);
      if (request.prompt.length > most) {
        return fail('too-long', 'The prompt is too long.');
      }
      return say({
        type: 'result',
        value: { text: `Summary: ${request.prompt.slice(0, 40)}` },
      });
    }

    case 'count-tokens':
      return say({
        type: 'result',
        value: { tokens: Math.ceil(request.text.length / 3.5) },
      });

    case 'audio-devices':
      return say({ type: 'result', value: audio() });

    case 'audio-set':
      return say({ type: 'result', value: audioSet(request) });

    case 'microphone-access': {
      const access = process.env.FAKE_HELPER_MIC ?? 'allowed';
      return say({
        type: 'result',
        value: {
          access: access === 'not-asked' && request.ask ? 'allowed' : access,
        },
      });
    }

    case 'permission-probe': {
      const states = JSON.parse(process.env.FAKE_HELPER_PERMISSIONS ?? '{}');
      const silent = states[request.permission] === 'silent';
      const before = silent
        ? 'not-asked'
        : (states[request.permission] ?? 'not-asked');
      const after =
        before === 'not-asked' && request.ask && !silent ? 'granted' : before;
      if (silent && request.ask) {
        return say({
          type: 'result',
          value: {
            process: {
              pid: process.pid,
              path: process.argv[1],
              id: 'offlane-helper',
              team: null,
            },
            before,
            answer: null,
            ms: 30_000,
            after,
          },
        });
      }
      return say({
        type: 'result',
        value: {
          process: {
            pid: process.pid,
            path: process.argv[1],
            id: 'offlane-helper',
            team: null,
          },
          before,
          answer: request.ask ? after : null,
          ms: request.ask ? (before === 'not-asked' ? 1500 : 3) : null,
          after,
        },
      });
    }

    case 'probe-media':
      if (!existsSync(request.file)) {
        return fail('unreadable', "macOS can't read this file.");
      }
      return say({
        type: 'result',
        value: process.env.FAKE_HELPER_MEDIA
          ? JSON.parse(process.env.FAKE_HELPER_MEDIA)
          : { seconds: 4, video: { width: 640, height: 360 }, audio: true },
      });

    case 'extract-audio':
      if (!existsSync(request.media)) {
        return fail('unreadable', "macOS can't read this file.");
      }
      writeFileSync(request.out, 'RIFF');
      return say({ type: 'result', value: { seconds: 4 } });

    case 'replace-audio':
    case 'burn-subtitles': {
      const inputs =
        command === 'replace-audio'
          ? [request.video, request.audio]
          : [request.video, request.subtitles];
      if (!inputs.every((file) => existsSync(file))) {
        return fail('unreadable', "Can't open the video.");
      }
      say({ type: 'progress', fraction: 0.5 });
      writeFileSync(request.out, 'video');
      return say({ type: 'result', value: { seconds: 4 } });
    }

    default:
      fail('failed', `Unknown command ${command}.`);
      process.exitCode = 64;
  }
}

/** Samples as the helper writes them: 16-bit, little-endian, in base64. */
function samplesOf(list) {
  const bytes = Buffer.alloc(list.length * 2);
  list.forEach((sample, i) => bytes.writeInt16LE(sample, i * 2));
  return bytes.toString('base64');
}

/** capture-microphone: started, the samples, then what is held once stdin
 *  closes. */
/** Reads aloud as the helper does: a line for each word, FAKE_HELPER_STEP_MS
 *  apart, then one once all is said, and an end at once when stdin closes.
 *  Each word's start is appended to FAKE_HELPER_LOG, if set, as it goes. */
async function speak() {
  let input = '';
  process.stdin.setEncoding('utf8');
  const request = await new Promise((resolve) => {
    process.stdin.on('data', (chunk) => {
      input += chunk;
      const at = input.indexOf('\n');
      if (at >= 0) resolve(JSON.parse(input.slice(0, at)));
    });
  });
  process.stdin.on('end', () => process.exit(0));
  for (const word of request.text.matchAll(/\S+/g)) {
    if (process.env.FAKE_HELPER_LOG) {
      appendFileSync(process.env.FAKE_HELPER_LOG, `speak ${word.index}\n`);
    }
    say({ type: 'speaking', from: word.index, length: word[0].length });
    await sleep(step);
  }
  say({ type: 'spoken' });
  process.exit(0);
}

async function captureMicrophone() {
  let input = '';
  let seq = 0;
  let closed = false;
  let told = false;
  const tail = () => {
    if (told || mode === 'hang') return;
    told = true;
    const last = JSON.parse(process.env.FAKE_HELPER_CAPTURE_TAIL ?? '[]');
    if (last.length > 0) {
      say({ type: 'audio', seq: seq++, samples: samplesOf(last) });
    }
    process.exit(0);
  };
  process.stdin.setEncoding('utf8');
  const request = await new Promise((resolve) => {
    process.stdin.on('data', (chunk) => {
      input += chunk;
      const at = input.indexOf('\n');
      if (at >= 0) resolve(JSON.parse(input.slice(0, at)));
    });
  });
  process.stdin.on('end', () => {
    closed = true;
  });
  if (process.env.FAKE_HELPER_LOG) {
    appendFileSync(
      process.env.FAKE_HELPER_LOG,
      `${command} ${JSON.stringify(request)}\n`,
    );
  }
  if ((process.env.FAKE_HELPER_MIC ?? 'allowed') !== 'allowed') {
    fail('not-enabled', 'Offlane isn’t allowed to use the microphone.');
    process.exit(1);
  }
  if (mode === 'bad-json') process.stdout.write('this is not JSON\n');
  say({ type: 'started', device: request.device ?? 'BuiltInMic', name: 'Mic' });
  const chunks = JSON.parse(process.env.FAKE_HELPER_CAPTURE ?? '[]');
  for (const chunk of chunks) {
    if (closed) break;
    await sleep(step);
    say({ type: 'audio', seq: seq++, samples: samplesOf(chunk) });
  }
  if (mode === 'crash') {
    process.exitCode = 6;
    process.exit();
  }
  if (closed) return tail();
  process.stdin.on('end', tail);
  setInterval(() => {}, 60_000);
}

/** record-screen: says it records, writes each part as a small file at
 *  the stem it was given, pauses and resumes as told on stdin (a new part
 *  for each resume), and once stdin closes, says it stopped and ends. */
async function recordScreen() {
  let input = '';
  let part = 1;
  let request = null;
  let stopped = false;
  const lines = [];
  const note = (line) => {
    if (request?.notes)
      appendFileSync(request.notes, `${JSON.stringify(line)}\n`);
  };
  const begin = (n) => {
    note({ t: 'part', n, at: 100 * n });
    note({ t: 'm', at: 100 * n + 0.2, x: 10 * n, y: 20 });
    note({ t: 'c', at: 100 * n + 0.5, x: 100 * n, y: 50, b: 0 });
    note({ t: 'k', at: 100 * n + 0.7, m: [], k: 'p' });
    note({ t: 'k', at: 100 * n + 0.8, m: ['shift'], k: 'w' });
    if (request.keys) note({ t: 'k', at: 100 * n + 1, m: ['command'], k: 's' });
  };
  const end = (n) => {
    note({ t: 'end', n, s: 2 });
    note({ t: 'c', at: 100 * n + 3, x: 1, y: 1, b: 0 });
  };
  const stop = (why) => {
    if (stopped) return;
    stopped = true;
    end(part);
    say({ type: 'stopped', why, parts: part, seconds: 2 * part });
    process.exit(0);
  };
  const heard = (line) => {
    const message = JSON.parse(line);
    if (process.env.FAKE_HELPER_LOG) {
      appendFileSync(process.env.FAKE_HELPER_LOG, `told ${line}\n`);
    }
    if (message.do === 'pause') {
      end(part);
      say({ type: 'paused' });
    }
    if (message.do === 'resume') {
      part += 1;
      begin(part);
      writeFileSync(`${request.parts}${part}.mov`, 'recorded');
      say({ type: 'resumed' });
    }
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    input += chunk;
    for (let at = input.indexOf('\n'); at >= 0; at = input.indexOf('\n')) {
      lines.push(input.slice(0, at));
      input = input.slice(at + 1);
    }
    if (request === null && lines.length > 0)
      request = JSON.parse(lines.shift());
    if (request !== null) while (lines.length > 0) heard(lines.shift());
  });
  process.stdin.on('end', () => {
    if (request !== null) stop('asked');
  });
  while (request === null) await sleep(5);
  if (process.env.FAKE_HELPER_LOG) {
    appendFileSync(
      process.env.FAKE_HELPER_LOG,
      `${command} ${JSON.stringify(request)}\n`,
    );
  }
  if (mode === 'error') {
    fail(process.env.FAKE_HELPER_ERROR ?? 'failed', 'No.');
    process.exit(1);
  }
  writeFileSync(`${request.parts}1.mov`, 'recorded');
  note({ t: 'begin', w: 800, h: 450, keys: request.keys ? 'on' : 'off' });
  begin(1);
  say({
    type: 'recording',
    width: 1600,
    height: 900,
    scale: 2,
    app: 'Notes',
    keys: request.keys ? 'on' : 'off',
  });
  if (mode === 'crash') {
    await sleep(step);
    stop('screen');
  }
  setInterval(() => {}, 60_000);
}

async function main() {
  if (command === 'record-screen') return recordScreen();
  if (command === 'watch-audio') return watchAudio();
  if (command === 'capture-microphone') return captureMicrophone();
  if (command === 'speak') return speak();
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const request = JSON.parse(input);
  if (process.env.FAKE_HELPER_LOG) {
    appendFileSync(
      process.env.FAKE_HELPER_LOG,
      `${command} ${JSON.stringify(request)}\n`,
    );
  }
  // As macOS getting its models ready: only the first request waits.
  const mark = process.env.FAKE_HELPER_FIRST_MARK;
  if (mark && !existsSync(mark)) {
    writeFileSync(mark, '');
    const fraction = process.env.FAKE_HELPER_FIRST_FRACTION;
    say({ type: 'progress', fraction: fraction ? Number(fraction) : null });
    await sleep(Number(process.env.FAKE_HELPER_FIRST_SLOW_MS ?? 1000));
  }

  switch (mode) {
    case 'error':
      return fail(process.env.FAKE_HELPER_ERROR ?? 'failed', 'As asked.');
    case 'crash':
      // Ends once stderr is written, as nothing else is left to do.
      process.stderr.write('fake helper: something broke\n');
      process.exitCode = 6;
      return;
    case 'stubborn':
      process.on('SIGTERM', () => {});
    // falls through
    case 'hang':
      say({ type: 'progress', fraction: null });
      setInterval(() => {}, 60_000);
      return;
    case 'bad-json':
      process.stdout.write('this is not JSON\n');
      return;
    case 'long-line':
      process.stdout.write(`"${'x'.repeat(2 * 1024 * 1024)}"\n`);
      return;
    case 'flood': {
      // Each line is a valid progress line padded with spaces to just under
      // the limit of one line, so only the total is too much.
      const line = `{"type":"progress","fraction":0.5}${' '.repeat(1000 * 1000)}\n`;
      for (let i = 0; i < 70; i++) {
        if (!process.stdout.write(line)) {
          await new Promise((resolve) => process.stdout.once('drain', resolve));
        }
      }
      setInterval(() => {}, 60_000);
      return;
    }
    case 'wrong-shape':
      return say({ type: 'result', value: { surprise: true } });
    case 'slow':
      for (let i = 1; i <= 10; i++) {
        await sleep(step);
        say({ type: 'progress', fraction: i / 10 });
      }
      return answer(request);
    default:
      return answer(request);
  }
}

main().catch((error) => {
  process.stderr.write(`fake helper: ${error.message}\n`);
  process.exitCode = 1;
});
