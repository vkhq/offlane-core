#!/usr/bin/env node
// A stand-in for llama.cpp's two programs, for tests on any machine: it is
// started with the program's name first ("llama-completion" or
// "llama-tokenize"), then the arguments the real one is given, and answers
// as the real one does: loading messages on stderr, and on stdout the
// model's words and " [end of text]", or the tokens' ids as "[1, 2, 3]".
// It reads the text it is given from --file, as the real ones do.
//
// The completion's answer is "Summary: " and the start of the person's
// turn of the chat prompt, so tests can tell parts apart.
//
// FAKE_LLAMA picks what happens:
//   ok (the default)  answers
//   think             thinks aloud first, as a model may
//   crash             writes to stderr and ends with code 3, unanswered
//   hang              never answers
//   flood             writes without end
//   empty             answers with nothing but the end mark
// FAKE_LLAMA_PROMPT_MAX is the most characters of the person's turn it
// takes before saying the prompt is too long, as the real one does.
// FAKE_LLAMA_LOG names a file each run is added to, as a JSON line of the
// program, its arguments, the text of its file and that file's mode.
import { appendFileSync, readFileSync, statSync } from 'node:fs';

const [program, ...args] = process.argv.slice(2);
const mode = process.env.FAKE_LLAMA ?? 'ok';
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1];
};

const file = option('--file');
const text = file ? readFileSync(file, 'utf8') : '';
if (process.env.FAKE_LLAMA_LOG) {
  appendFileSync(
    process.env.FAKE_LLAMA_LOG,
    `${JSON.stringify({
      program,
      args,
      text,
      mode: file ? statSync(file).mode & 0o777 : null,
    })}\n`,
  );
}

process.stderr.write('llama_model_loader: loaded meta data from the model\n');

if (mode === 'crash') {
  process.stderr.write('GGML_ASSERT failed\n');
  process.exit(3);
}
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'flood') {
  const chunk = 'word '.repeat(10_000);
  const write = () => {
    while (process.stdout.write(chunk));
    process.stdout.once('drain', write);
  };
  write();
} else if (program === 'llama-tokenize') {
  // About four characters a token, as English is.
  const count = Math.ceil(text.length / 4);
  const ids = Array.from({ length: count }, (_, i) => 100 + (i % 50));
  process.stdout.write(`[${ids.join(', ')}]\n`);
} else if (program === 'llama-completion') {
  const user = /<\|im_start\|>user\n([\s\S]*?)<\|im_end\|>/.exec(text);
  const turn = user ? user[1] : '';
  const most = Number(process.env.FAKE_LLAMA_PROMPT_MAX ?? Infinity);
  if (turn.length > most) {
    process.stderr.write(
      `llama_completion: prompt is too long (${Math.ceil(turn.length / 4)} tokens, max ${Math.floor(most / 4)})\n`,
    );
    process.exit(1);
  }
  const answer = `Summary: ${turn.slice(0, 60)}`;
  if (mode === 'think') {
    process.stdout.write('<think>\nThe person wants a summary.\n</think>\n\n');
  }
  if (mode !== 'empty') process.stdout.write(answer);
  process.stdout.write(' [end of text]\n');
  process.stderr.write('llama_perf_context_print: total time = 1 ms\n');
} else {
  process.stderr.write(`error: unknown program ${program}\n`);
  process.exit(1);
}
