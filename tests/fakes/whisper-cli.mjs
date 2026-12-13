#!/usr/bin/env node
// A stand-in for whisper.cpp's `whisper-cli`, for tests on any machine: it
// takes the same arguments, prints what the real one prints as it hears
// (each line heard on stdout, its progress on stderr) and writes the same
// JSON file, from canned lines. Its model is any file; it is only checked
// to be there.
//
// FAKE_WHISPER picks what happens:
//   ok (the default)  three lines heard, then the JSON
//   json-only         prints nothing it heard: the JSON alone has them
//   fail              says why on stderr and exits with 1
//   hang              never ends, and ignores SIGTERM
//   slow              as ok, FAKE_WHISPER_STEP_MS (default 50) between
//                     lines, ten progress lines first
//   garbage           prints lines of nothing of use, one very long, and
//                     writes a JSON file that isn't JSON
//   silence           hears only "[BLANK_AUDIO]"
//
// Given --output-json-full, the JSON has each line's pieces of words too,
// with the alignment time of each where --dtw is given, as the real one
// writes them.
//
// FAKE_WHISPER_LOG names a file each run's arguments are added to, as a
// JSON line with when it started and ended, so tests can see what was
// sent and that no two ran at once. FAKE_WHISPER_DETECTED is the language
// "auto" hears (default "en").
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

const mode = process.env.FAKE_WHISPER ?? 'ok';
const step = Number(process.env.FAKE_WHISPER_STEP_MS ?? 50);
const args = process.argv.slice(2);
const arg = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const started = Date.now();
const log = (extra) => {
  if (!process.env.FAKE_WHISPER_LOG) return;
  appendFileSync(
    process.env.FAKE_WHISPER_LOG,
    `${JSON.stringify({ args, started, ended: Date.now(), ...extra })}\n`,
  );
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const model = arg('--model');
const audio = arg('--file');
const language = arg('--language');
const out = arg('--output-file');
if (!model || !existsSync(model) || !audio || !existsSync(audio)) {
  process.stderr.write('error: failed to open the model or the file\n');
  log({ failed: true });
  process.exit(2);
}

const lines = [
  { from: 0, to: 1500, text: ' Hello.' },
  { from: 2000, to: 3500, text: ' This is a test.' },
  { from: 4000, to: 5500, text: ' Goodbye.' },
];
const clock = (ms) => {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
};
const heard =
  mode === 'silence' ? [{ from: 0, to: 2000, text: ' [BLANK_AUDIO]' }] : lines;
const detected =
  language === 'auto' ? (process.env.FAKE_WHISPER_DETECTED ?? 'en') : language;
const full = args.includes('--output-json-full');
const aligned = args.includes('--dtw');
/** A line's pieces: where it starts, each word then its full stop, and
 *  where it ends; each word's piece ends an even share of the line in. */
const tokensOf = (line) => {
  const words = line.text.trim().split(' ');
  const share = (line.to - line.from) / words.length;
  const tokens = [{ text: '[_BEG_]', id: 50364, p: 1, t_dtw: -1 }];
  for (const [index, word] of words.entries()) {
    const end = Math.round(line.from + share * (index + 1));
    const bare = word.replace(/[.,]$/, '');
    tokens.push({
      text: ` ${bare}`,
      offsets: { from: Math.round(line.from + share * index), to: end },
      id: 100 + index,
      p: 0.9,
      t_dtw: aligned ? Math.round(end / 10) : -1,
    });
    if (bare !== word) {
      tokens.push({
        text: word.slice(-1),
        offsets: { from: end, to: end },
        id: 13,
        p: 0.9,
        t_dtw: aligned ? Math.round(end / 10) : -1,
      });
    }
  }
  tokens.push({ text: `[_TT_${line.to / 20}]`, id: 50400, p: 1, t_dtw: -1 });
  return tokens;
};
const json = {
  systeminfo: 'fake',
  model: { type: 'fake' },
  params: { model, language },
  result: { language: detected },
  transcription: heard.map((line) => ({
    timestamps: { from: clock(line.from), to: clock(line.to) },
    offsets: { from: line.from, to: line.to },
    text: line.text,
    ...(full && { tokens: tokensOf(line) }),
  })),
};

process.stderr.write('whisper_init_from_file: loading model\n');

if (mode === 'fail') {
  process.stderr.write('error: something went wrong\n');
  log({ failed: true });
  process.exit(1);
}
if (mode === 'hang') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else {
  if (mode === 'slow') {
    for (let i = 1; i <= 10; i++) {
      process.stderr.write(
        `whisper_print_progress_callback: progress = ${String(i * 5).padStart(3)}%\n`,
      );
      await sleep(step);
    }
  }
  if (mode === 'garbage') {
    process.stdout.write('[nonsense --> lines]\n');
    process.stdout.write(`${'x'.repeat(200_000)}\n`);
    process.stdout.write('[99:99:99.999 --> 00:00:01.000] Not a time\n');
    process.stderr.write('progress = 400%\n');
    writeFileSync(`${out}.json`, '{ not json');
    log({});
    process.exit(0);
  }
  for (const [index, line] of heard.entries()) {
    if (mode !== 'json-only') {
      process.stdout.write(
        `[${clock(line.from)} --> ${clock(line.to)}]  ${line.text}\n`,
      );
    }
    process.stderr.write(
      `whisper_print_progress_callback: progress = ${String(Math.round(((index + 1) / heard.length) * 100)).padStart(3)}%\r`,
    );
    if (mode === 'slow') await sleep(step);
  }
  writeFileSync(`${out}.json`, JSON.stringify(json, null, 2));
  process.stderr.write(`output_json: saving output to '${out}.json'\n`);
  log({});
  process.exit(0);
}
