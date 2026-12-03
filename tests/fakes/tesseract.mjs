// SPDX-License-Identifier: GPL-3.0-or-later
// A stand-in for the downloaded `tesseract`, run as it is:
//
//   tesseract <picture> stdout --tessdata-dir <dir> -l <codes> tsv
//
// It checks what the real one would (each language's file in the folder,
// a PNG to read) and fails with the real one's words, then prints its TSV
// table for the text the picture holds: the "picture" is a PNG's first
// eight bytes followed by its lines of text, one word table row each word,
// each line 50 pixels below the last on a 1000 × 1000 page.
//
// A picture whose text is HANG never ends, until it is stopped. With
// FAKE_TESSERACT_LOG set, each run's arguments, and where each language
// file in the folder leads, are added to that file as a line of JSON.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const args = process.argv.slice(2);
const [picture] = args;
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const tessdata = option('--tessdata-dir') ?? '';
const codes = (option('-l') ?? 'eng').split('+');

if (process.env.FAKE_TESSERACT_LOG) {
  const files = existsSync(tessdata)
    ? Object.fromEntries(
        readdirSync(tessdata).map((name) => [
          name,
          realpathSync(path.join(tessdata, name)),
        ]),
      )
    : {};
  appendFileSync(
    process.env.FAKE_TESSERACT_LOG,
    `${JSON.stringify({ args, files })}\n`,
  );
}

process.stderr.write('Estimating resolution as 300\n');
for (const code of codes) {
  if (!existsSync(path.join(tessdata, `${code}.traineddata`))) {
    process.stderr.write(
      `Failed loading language '${code}'\nTesseract couldn't load any languages!\nCould not initialize tesseract.\n`,
    );
    process.exit(1);
  }
}

let bytes;
try {
  bytes = readFileSync(picture);
} catch {
  process.stderr.write(`Error, cannot read input file ${picture}\n`);
  process.exit(1);
}
if (!bytes.subarray(0, 8).equals(PNG)) {
  process.stderr.write(
    'Error in pixReadStream: Unknown format: no pix returned\nError in pixRead: pix not read\nError during processing.\n',
  );
  process.exit(1);
}
const text = bytes.subarray(8).toString('utf8');
if (text.trim() === 'HANG') {
  setInterval(() => {}, 1000);
} else {
  const rows = [
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '1\t1\t0\t0\t0\t0\t0\t0\t1000\t1000\t-1\t',
    '2\t1\t1\t0\t0\t0\t100\t100\t800\t800\t-1\t',
    '3\t1\t1\t1\t0\t0\t100\t100\t800\t800\t-1\t',
  ];
  const lines = text.split('\n').filter((line) => line.trim());
  for (const [index, line] of lines.entries()) {
    const top = 100 + index * 50;
    rows.push(`4\t1\t1\t1\t${index + 1}\t0\t100\t${top}\t800\t30\t-1\t`);
    for (const [at, word] of line.trim().split(/\s+/).entries()) {
      rows.push(
        `5\t1\t1\t1\t${index + 1}\t${at + 1}\t${100 + at * 100}\t${top}\t90\t30\t90.5\t${word}`,
      );
    }
  }
  process.stdout.write(`${rows.join('\n')}\n`);
}
