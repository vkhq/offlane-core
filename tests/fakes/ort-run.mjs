// SPDX-License-Identifier: GPL-3.0-or-later
// A stand-in for the downloaded `ort-run`, run by Node, for tests of the
// BiRefNet Lite engine. It is called as the real one is:
//   ort-run <model.onnx> <input.f32> <shape like 1x3x1024x1024> <output.f32>
// reads the floats, and writes one raw score a pixel: strongly in front
// where the picture is red (red high and green low once normalised, as a
// red box on blue or white is), strongly behind elsewhere. Then it prints
// the output's shape as JSON, as the real one does.
//
// FAKE_ORT picks what it does instead:
//   everything  every pixel in front
//   nothing     no pixel in front
//   fail        says why on stderr and ends with 1
//   hang        never ends
//   shape       prints a shape that isn't the input's
//   short       writes half the output
// FAKE_ORT_LOG, a file, gets one line of JSON per run: its arguments, its
// process id, the names of its environment's variables, and when it began
// and ended.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const [model, input, shape, output] = process.argv.slice(2);
const mode = process.env.FAKE_ORT ?? '';
const began = Date.now();
const log = (extra) => {
  if (!process.env.FAKE_ORT_LOG) return;
  appendFileSync(
    process.env.FAKE_ORT_LOG,
    `${JSON.stringify({
      args: process.argv.slice(2),
      pid: process.pid,
      env: Object.keys(process.env).sort(),
      began,
      ...extra,
    })}\n`,
  );
};

log({ ended: null });
if (mode === 'fail') {
  process.stderr.write(`ort-run: could not load ${model}\n`);
  process.exit(1);
}
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else {
  if (!readFileSync(model, 'utf8').startsWith('fake birefnet')) {
    process.stderr.write('ort-run: not the model expected\n');
    process.exit(1);
  }
  const [n, c, h, w] = shape.split('x').map(Number);
  const bytes = readFileSync(input);
  if (n !== 1 || c !== 3 || bytes.length !== c * h * w * 4) {
    process.stderr.write('ort-run: input of the wrong size\n');
    process.exit(1);
  }
  const floats = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const plane = h * w;
  const out = Buffer.alloc(plane * 4);
  for (let pixel = 0; pixel < plane; pixel++) {
    const red = floats.getFloat32(pixel * 4, true);
    const green = floats.getFloat32((plane + pixel) * 4, true);
    const front =
      mode === 'everything' || (mode !== 'nothing' && red > 0.5 && green < 0);
    out.writeFloatLE(front ? 12 : -12, pixel * 4);
  }
  writeFileSync(
    output,
    mode === 'short' ? out.subarray(0, out.length / 2) : out,
  );
  const printed = mode === 'shape' ? [1, 1, h / 2, w / 2] : [1, 1, h, w];
  // Something said before the shape, as a real program might.
  process.stdout.write(`loaded\n${JSON.stringify({ shape: printed })}\n`);
  log({ ended: Date.now() });
}
